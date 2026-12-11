#![allow(clippy::missing_safety_doc)]

use core::{ptr, slice};
use std::cell::RefCell;

use compressz_ai_common::{
    ctc_greedy_decode, dbnet_extract_boxes, detect_text_lines_rgba, rgba_to_nchw_f32, OcrBox,
};
use rten::{Model as RtenModel, NodeId, Value, ValueOrView};
use rten_tensor::{AsView, Layout, Tensor as RtenTensor};
use serde::Serialize;
use tokenizers::Tokenizer;

compressz_ffi::export_cz_allocator!();

const MAX_DECODE_TOKENS: usize = 128;

struct LoadedTrOcr {
    encoder: RtenModel,
    decoder: RtenModel,
    tokenizer: Tokenizer,
    eos_token_id: u32,
    start_token_id: u32,
}

struct LoadedPaddle {
    det: RtenModel,
    rec: RtenModel,
    dict: Vec<String>,
}

thread_local! {
    static TROCR_STATE: RefCell<Option<LoadedTrOcr>> = const { RefCell::new(None) };
    static PADDLE_STATE: RefCell<Option<LoadedPaddle>> = const { RefCell::new(None) };
}

#[derive(Debug, Serialize)]
struct PaddleWordOut {
    text: String,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    confidence: u32,
}

#[derive(Debug, Serialize)]
struct PaddleResultOut {
    lines: Vec<PaddleWordOut>,
}

fn pack_status(status: u8, payload: &[u8], out_len_ptr: *mut u32) -> *mut u8 {
    let total = payload.len().saturating_add(1);
    let ptr = compressz_ffi::alloc_bytes(total);
    if ptr.is_null() {
        if !out_len_ptr.is_null() {
            unsafe { *out_len_ptr = 0 };
        }
        return ptr::null_mut();
    }
    unsafe {
        *ptr = status;
        if !payload.is_empty() {
            ptr::copy_nonoverlapping(payload.as_ptr(), ptr.add(1), payload.len());
        }
        if !out_len_ptr.is_null() {
            *out_len_ptr = u32::try_from(total).unwrap_or(0);
        }
    }
    ptr
}

#[no_mangle]
pub extern "C" fn cz_ai_ocr_abi_version() -> u32 {
    1
}

/// Detects horizontal line bands for handwriting recognition in pure Rust.
#[no_mangle]
pub unsafe extern "C" fn cz_ocr_detect_lines(
    rgba_ptr: *const u8,
    src_w: u32,
    src_h: u32,
    out_len_ptr: *mut u32,
) -> *mut u8 {
    let w = src_w as usize;
    let h = src_h as usize;
    let Some(byte_len) = w.checked_mul(h).and_then(|p| p.checked_mul(4)) else {
        return pack_status(1, b"Image dimension overflow", out_len_ptr);
    };
    if rgba_ptr.is_null() || byte_len == 0 {
        return pack_status(1, b"Empty image buffer", out_len_ptr);
    }
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, byte_len) };
    let bands = detect_text_lines_rgba(rgba, w, h);
    match serde_json::to_vec(&bands) {
        Ok(json) => pack_status(0, &json, out_len_ptr),
        Err(e) => pack_status(1, format!("Serialize error: {e}").as_bytes(), out_len_ptr),
    }
}

/// Initializes TrOCR ONNX encoder + decoder + Hugging Face Tokenizer.
#[no_mangle]
pub unsafe extern "C" fn cz_ocr_init_trocr(
    enc_ptr: *const u8,
    enc_len: usize,
    dec_ptr: *const u8,
    dec_len: usize,
    tok_ptr: *const u8,
    tok_len: usize,
    start_token_id: u32,
    eos_token_id: u32,
    out_len_ptr: *mut u32,
) -> *mut u8 {
    if enc_ptr.is_null()
        || enc_len == 0
        || dec_ptr.is_null()
        || dec_len == 0
        || tok_ptr.is_null()
        || tok_len == 0
    {
        return pack_status(1, b"Missing TrOCR model or tokenizer bytes", out_len_ptr);
    }
    let enc_bytes = unsafe { slice::from_raw_parts(enc_ptr, enc_len) }.to_vec();
    let dec_bytes = unsafe { slice::from_raw_parts(dec_ptr, dec_len) }.to_vec();
    let tok_bytes = unsafe { slice::from_raw_parts(tok_ptr, tok_len) };

    let encoder = match RtenModel::load(enc_bytes) {
        Ok(m) => m,
        Err(e) => return pack_status(1, format!("TrOCR encoder load failed: {e}").as_bytes(), out_len_ptr),
    };
    let decoder = match RtenModel::load(dec_bytes) {
        Ok(m) => m,
        Err(e) => return pack_status(1, format!("TrOCR decoder load failed: {e}").as_bytes(), out_len_ptr),
    };
    let tokenizer = match Tokenizer::from_bytes(tok_bytes) {
        Ok(t) => t,
        Err(e) => return pack_status(1, format!("Tokenizer parse failed: {e}").as_bytes(), out_len_ptr),
    };

    TROCR_STATE.with(|cell| {
        *cell.borrow_mut() = Some(LoadedTrOcr {
            encoder,
            decoder,
            tokenizer,
            eos_token_id,
            start_token_id,
        });
    });
    pack_status(0, b"ok", out_len_ptr)
}

/// Runs TrOCR greedy decoding on a single cropped handwriting line RGBA image (bounded to 128 tokens).
#[no_mangle]
pub unsafe extern "C" fn cz_ocr_run_trocr_line(
    rgba_ptr: *const u8,
    src_w: u32,
    src_h: u32,
    out_len_ptr: *mut u32,
) -> *mut u8 {
    let w = src_w as usize;
    let h = src_h as usize;
    let Some(byte_len) = w.checked_mul(h).and_then(|p| p.checked_mul(4)) else {
        return pack_status(1, b"Line dimension overflow", out_len_ptr);
    };
    if rgba_ptr.is_null() || byte_len == 0 {
        return pack_status(1, b"Empty line image", out_len_ptr);
    }
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, byte_len) };

    let res: Result<String, String> = TROCR_STATE.with(|cell| {
        let borrow = cell.borrow();
        let Some(trocr) = borrow.as_ref() else {
            return Err("TrOCR not initialized".to_string());
        };
        let nchw = rgba_to_nchw_f32(rgba, w, h, 384, 384, [0.5, 0.5, 0.5], [0.5, 0.5, 0.5])
            .map_err(|e| e.to_string())?;
        let enc_in = RtenTensor::from_data(&[1, 3, 384, 384], nchw);
        let enc_out = trocr
            .encoder
            .run_one(ValueOrView::Value(Value::from(enc_in)), None)
            .map_err(|e| format!("TrOCR encoder failed: {e}"))?;
        let enc_hidden: RtenTensor<f32> = enc_out
            .try_into()
            .map_err(|e| format!("TrOCR encoder output invalid: {e:?}"))?;

        let mut token_ids: Vec<i32> = vec![trocr.start_token_id as i32];
        let dec_inputs = trocr.decoder.input_ids();
        let dec_outputs = trocr.decoder.output_ids();
        if dec_inputs.len() < 2 || dec_outputs.is_empty() {
            return Err("Unexpected TrOCR decoder signature".to_string());
        }
        let ids_node: NodeId = dec_inputs[0];
        let enc_node: NodeId = dec_inputs[1];
        let logits_node: NodeId = dec_outputs[0];

        for _step in 0..MAX_DECODE_TOKENS {
            let seq = token_ids.len();
            let ids_tensor = RtenTensor::from_data(&[1, seq], token_ids.clone());
            let inputs = vec![
                (ids_node, ValueOrView::View(ids_tensor.view().into())),
                (enc_node, ValueOrView::View(enc_hidden.view().into())),
            ];
            let outs = trocr
                .decoder
                .run(inputs, &[logits_node], None)
                .map_err(|e| format!("TrOCR decoder step failed: {e}"))?;
            let logits: RtenTensor<f32> = outs
                .into_iter()
                .next()
                .ok_or_else(|| "Missing decoder logits".to_string())?
                .try_into()
                .map_err(|e| format!("Decoder logits invalid: {e:?}"))?;
            let shape = logits.shape();
            let vocab = *shape.last().ok_or_else(|| "Empty logits shape".to_string())?;
            let data = logits.to_vec();
            let last_off = (seq - 1).saturating_mul(vocab);
            let row = data.get(last_off..last_off + vocab).ok_or_else(|| "Logits slice OOB".to_string())?;
            let mut best_id = 0usize;
            let mut best_val = f32::NEG_INFINITY;
            for (i, &v) in row.iter().enumerate() {
                if v > best_val {
                    best_val = v;
                    best_id = i;
                }
            }
            let next_tok = best_id as u32;
            if next_tok == trocr.eos_token_id {
                break;
            }
            token_ids.push(next_tok as i32);
        }

        let u32_ids: Vec<u32> = token_ids.into_iter().skip(1).map(|v| v.max(0) as u32).collect();
        trocr
            .tokenizer
            .decode(&u32_ids, true)
            .map_err(|e| format!("Tokenizer decode failed: {e}"))
    });

    match res {
        Ok(text) => pack_status(0, text.as_bytes(), out_len_ptr),
        Err(msg) => pack_status(1, msg.as_bytes(), out_len_ptr),
    }
}

/// Initializes Rust PaddleOCR PP-OCRv4 (`det.onnx` + `rec.onnx` + `dict.txt`).
#[no_mangle]
pub unsafe extern "C" fn cz_ocr_init_paddle(
    det_ptr: *const u8,
    det_len: usize,
    rec_ptr: *const u8,
    rec_len: usize,
    dict_ptr: *const u8,
    dict_len: usize,
    out_len_ptr: *mut u32,
) -> *mut u8 {
    if det_ptr.is_null()
        || det_len == 0
        || rec_ptr.is_null()
        || rec_len == 0
        || dict_ptr.is_null()
        || dict_len == 0
    {
        return pack_status(1, b"Missing PaddleOCR model or dictionary bytes", out_len_ptr);
    }
    let det_bytes = unsafe { slice::from_raw_parts(det_ptr, det_len) }.to_vec();
    let rec_bytes = unsafe { slice::from_raw_parts(rec_ptr, rec_len) }.to_vec();
    let dict_bytes = unsafe { slice::from_raw_parts(dict_ptr, dict_len) };

    let det = match RtenModel::load(det_bytes) {
        Ok(m) => m,
        Err(e) => return pack_status(1, format!("Paddle det load failed: {e}").as_bytes(), out_len_ptr),
    };
    let rec = match RtenModel::load(rec_bytes) {
        Ok(m) => m,
        Err(e) => return pack_status(1, format!("Paddle rec load failed: {e}").as_bytes(), out_len_ptr),
    };
    let dict_str = match core::str::from_utf8(dict_bytes) {
        Ok(s) => s,
        Err(_) => return pack_status(1, b"Paddle dictionary is not valid UTF-8", out_len_ptr),
    };
    let mut dict: Vec<String> = dict_str.lines().map(|l| l.trim_end_matches('\r').to_string()).collect();
    dict.push(" ".to_string()); // PP-OCR trailing space token

    PADDLE_STATE.with(|cell| {
        *cell.borrow_mut() = Some(LoadedPaddle { det, rec, dict });
    });
    pack_status(0, b"ok", out_len_ptr)
}

fn crop_rgba_region(
    rgba: &[u8],
    src_w: usize,
    src_h: usize,
    bx: &OcrBox,
) -> (Vec<u8>, usize, usize) {
    let x0 = (bx.x.floor() as usize).min(src_w.saturating_sub(1));
    let y0 = (bx.y.floor() as usize).min(src_h.saturating_sub(1));
    let x1 = (bx.x + bx.w).ceil().clamp(1.0, src_w as f32) as usize;
    let y1 = (bx.y + bx.h).ceil().clamp(1.0, src_h as f32) as usize;
    let cw = (x1.saturating_sub(x0)).max(1);
    let ch = (y1.saturating_sub(y0)).max(1);
    let mut crop = vec![255u8; cw * ch * 4];
    for cy in 0..ch {
        let src_off = ((y0 + cy) * src_w + x0) * 4;
        let dst_off = cy * cw * 4;
        crop[dst_off..dst_off + cw * 4].copy_from_slice(&rgba[src_off..src_off + cw * 4]);
    }
    (crop, cw, ch)
}

/// Runs Rust PaddleOCR PP-OCRv4 (`det` DBNet + pure-Rust polygon unclip + `rec` SVTR + CTC decode).
#[no_mangle]
pub unsafe extern "C" fn cz_ocr_run_paddle(
    rgba_ptr: *const u8,
    src_w: u32,
    src_h: u32,
    out_len_ptr: *mut u32,
) -> *mut u8 {
    let w = src_w as usize;
    let h = src_h as usize;
    let Some(byte_len) = w.checked_mul(h).and_then(|p| p.checked_mul(4)) else {
        return pack_status(1, b"Image dimension overflow", out_len_ptr);
    };
    if rgba_ptr.is_null() || byte_len == 0 {
        return pack_status(1, b"Empty image buffer", out_len_ptr);
    }
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, byte_len) };

    let res: Result<PaddleResultOut, String> = PADDLE_STATE.with(|cell| {
        let borrow = cell.borrow();
        let Some(paddle) = borrow.as_ref() else {
            return Err("PaddleOCR not initialized".to_string());
        };

        // Resize to multiple of 32 capped at 960px on long edge for DBNet
        let max_side = w.max(h) as f32;
        let ratio = if max_side > 960.0 { 960.0 / max_side } else { 1.0 };
        let det_w = (((w as f32 * ratio) / 32.0).round().max(1.0) as usize) * 32;
        let det_h = (((h as f32 * ratio) / 32.0).round().max(1.0) as usize) * 32;

        let det_in = rgba_to_nchw_f32(
            rgba,
            w,
            h,
            det_w,
            det_h,
            [0.485, 0.456, 0.406],
            [0.229, 0.224, 0.225],
        )
        .map_err(|e| e.to_string())?;
        let det_tensor = RtenTensor::from_data(&[1, 3, det_h, det_w], det_in);
        let det_out = paddle
            .det
            .run_one(ValueOrView::Value(Value::from(det_tensor)), None)
            .map_err(|e| format!("Paddle det failed: {e}"))?;
        let prob_tensor: RtenTensor<f32> = det_out
            .try_into()
            .map_err(|e| format!("Paddle det output invalid: {e:?}"))?;
        let prob_data = prob_tensor.to_vec();
        let raw_boxes = dbnet_extract_boxes(&prob_data, det_w, det_h, 0.3, 0.5, 1.5);

        let sx = w as f32 / det_w as f32;
        let sy = h as f32 / det_h as f32;
        let dict_refs: Vec<&str> = paddle.dict.iter().map(String::as_str).collect();
        let mut lines = Vec::new();

        for bx in raw_boxes.into_iter().take(256) {
            let scaled = OcrBox {
                x: bx.x * sx,
                y: bx.y * sy,
                w: bx.w * sx,
                h: bx.h * sy,
                score: bx.score,
            };
            let (crop, cw, ch) = crop_rgba_region(rgba, w, h, &scaled);
            let rec_h = 48usize;
            let rec_w = (((cw as f32 / ch as f32) * rec_h as f32).ceil() as usize).clamp(48, 640);
            let rec_in = rgba_to_nchw_f32(&crop, cw, ch, rec_w, rec_h, [0.5, 0.5, 0.5], [0.5, 0.5, 0.5])
                .map_err(|e| e.to_string())?;
            let rec_tensor = RtenTensor::from_data(&[1, 3, rec_h, rec_w], rec_in);
            let rec_out = paddle
                .rec
                .run_one(ValueOrView::Value(Value::from(rec_tensor)), None)
                .map_err(|e| format!("Paddle rec failed: {e}"))?;
            let logits: RtenTensor<f32> = rec_out
                .try_into()
                .map_err(|e| format!("Paddle rec output invalid: {e:?}"))?;
            let shape = logits.shape();
            if shape.len() < 3 {
                continue;
            }
            let seq_len = shape[1];
            let vocab_size = shape[2];
            let (text, conf) = ctc_greedy_decode(&logits.to_vec(), seq_len, vocab_size, &dict_refs);
            let clean = text.trim().to_string();
            if !clean.is_empty() {
                lines.push(PaddleWordOut {
                    text: clean,
                    x: scaled.x.round() as i32,
                    y: scaled.y.round() as i32,
                    w: scaled.w.round() as i32,
                    h: scaled.h.round() as i32,
                    confidence: (conf * 100.0).round() as u32,
                });
            }
        }

        Ok(PaddleResultOut { lines })
    });

    match res {
        Ok(out) => match serde_json::to_vec(&out) {
            Ok(json) => pack_status(0, &json, out_len_ptr),
            Err(e) => pack_status(1, format!("Serialize error: {e}").as_bytes(), out_len_ptr),
        },
        Err(msg) => pack_status(1, msg.as_bytes(), out_len_ptr),
    }
}

#[no_mangle]
pub extern "C" fn cz_ocr_unload() {
    TROCR_STATE.with(|c| *c.borrow_mut() = None);
    PADDLE_STATE.with(|c| *c.borrow_mut() = None);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn abi_and_line_detect_smoke() {
        assert_eq!(cz_ai_ocr_abi_version(), 1);
        let rgba = vec![255u8; 32 * 32 * 4];
        let mut len = 0u32;
        let ptr = unsafe { cz_ocr_detect_lines(rgba.as_ptr(), 32, 32, &mut len) };
        assert!(!ptr.is_null());
        let slice = unsafe { slice::from_raw_parts(ptr, len as usize) };
        assert_eq!(slice[0], 0);
        unsafe { cz_free(ptr, len as usize) };
    }
}
