#![allow(clippy::missing_safety_doc)]

use std::cell::RefCell;

use compressz_ai_common::{
    ctc_greedy_decode, dbnet_extract_boxes, detect_text_lines_rgba, finish_json_bytes,
    rgba_to_nchw_f32, OcrBox,
};
use compressz_ffi::{finish_status, nonempty_slice, run_rgba_status};
use rten::{Dimension, Model as RtenModel, NodeId, Value, ValueOrView};
use rten_tensor::{AsView, Layout, Tensor as RtenTensor};
use serde::Serialize;
use tokenizers::{DecodeOptions, Tokenizer};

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
struct PaddleBboxOut {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}

#[derive(Debug, Serialize)]
struct PaddleLineOut {
    text: String,
    confidence: u32,
    bbox: PaddleBboxOut,
}

#[derive(Debug, Serialize)]
struct PaddleResultOut {
    text: String,
    lines: Vec<PaddleLineOut>,
}

unsafe fn load_rten_model(ptr: *const u8, len: usize, label: &str) -> Result<RtenModel, String> {
    let bytes = unsafe { nonempty_slice(ptr, len, "Missing model bytes") }.map_err(str::to_string)?;
    RtenModel::load(bytes.to_vec()).map_err(|e| format!("{label} load failed: {e}"))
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
    unsafe {
        run_rgba_status(rgba_ptr, src_w, src_h, out_len_ptr, |rgba, w, h| {
            finish_json_bytes(Ok(detect_text_lines_rgba(rgba, w, h)))
        })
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
    let res = (|| -> Result<Vec<u8>, String> {
        let tok_bytes = unsafe { nonempty_slice(tok_ptr, tok_len, "Missing TrOCR model or tokenizer bytes") }
            .map_err(str::to_string)?;
        let encoder = unsafe { load_rten_model(enc_ptr, enc_len, "TrOCR encoder") }?;
        let decoder = unsafe { load_rten_model(dec_ptr, dec_len, "TrOCR decoder") }?;
        let tokenizer = tokenizers::from_bytes(tok_bytes)
            .map_err(|e| format!("Tokenizer parse failed: {e}"))?;

        TROCR_STATE.with(|cell| {
            *cell.borrow_mut() = Some(LoadedTrOcr {
                encoder,
                decoder,
                tokenizer,
                eos_token_id,
                start_token_id,
            });
        });
        Ok(b"ok".to_vec())
    })();
    unsafe { finish_status(res, out_len_ptr) }
}

/// Runs TrOCR greedy decoding on a single cropped handwriting line RGBA image (bounded to 128 tokens).
#[no_mangle]
pub unsafe extern "C" fn cz_ocr_run_trocr_line(
    rgba_ptr: *const u8,
    src_w: u32,
    src_h: u32,
    out_len_ptr: *mut u32,
) -> *mut u8 {
    unsafe {
        run_rgba_status(rgba_ptr, src_w, src_h, out_len_ptr, |rgba, w, h| {
            let text = TROCR_STATE.with(|cell| {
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
                    .decode(&u32_ids, &DecodeOptions::default())
                    .map_err(|e| format!("Tokenizer decode failed: {e}"))
            })?;
            Ok(text.into_bytes())
        })
    }
}

/// Initializes Rust PaddleOCR PP-OCRv5 (`det.onnx` + `rec.onnx` + `dict.txt`).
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
    let res = (|| -> Result<Vec<u8>, String> {
        let dict_bytes = unsafe {
            nonempty_slice(dict_ptr, dict_len, "Missing PaddleOCR model or dictionary bytes")
        }
        .map_err(str::to_string)?;
        let det = unsafe { load_rten_model(det_ptr, det_len, "Paddle det") }?;
        let rec = unsafe { load_rten_model(rec_ptr, rec_len, "Paddle rec") }?;
        let dict_str = core::str::from_utf8(dict_bytes)
            .map_err(|_| "Paddle dictionary is not valid UTF-8".to_string())?;
        let mut dict: Vec<String> = dict_str.lines().map(|l| l.trim_end_matches('\r').to_string()).collect();
        if dict.is_empty() {
            return Err("Paddle dictionary is empty".to_string());
        }
        dict.push(" ".to_string()); // PP-OCR trailing space token

        if let Some(Dimension::Fixed(vocab_size)) = rec
            .output_ids()
            .first()
            .and_then(|id| rec.node_info(*id))
            .and_then(|info| info.shape())
            .as_deref()
            .and_then(|shape| shape.last())
        {
            let expected_dict_entries = vocab_size.saturating_sub(1);
            if dict.len() != expected_dict_entries {
                return Err(format!(
                    "Paddle dictionary entry count ({}) does not match recognition vocabulary ({vocab_size}; expected {expected_dict_entries})",
                    dict.len()
                ));
            }
        }

        PADDLE_STATE.with(|cell| {
            *cell.borrow_mut() = Some(LoadedPaddle { det, rec, dict });
        });
        Ok(b"ok".to_vec())
    })();
    unsafe { finish_status(res, out_len_ptr) }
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

/// Runs Rust PaddleOCR PP-OCRv5 (`det` DBNet + pure-Rust polygon unclip + `rec` SVTR + CTC decode).
#[no_mangle]
pub unsafe extern "C" fn cz_ocr_run_paddle(
    rgba_ptr: *const u8,
    src_w: u32,
    src_h: u32,
    out_len_ptr: *mut u32,
) -> *mut u8 {
    unsafe {
        run_rgba_status(rgba_ptr, src_w, src_h, out_len_ptr, |rgba, w, h| {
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
                    if paddle.dict.len() + 1 != vocab_size {
                        return Err(format!(
                            "Paddle dictionary size ({}) does not match model vocabulary ({vocab_size})",
                            paddle.dict.len() + 1
                        ));
                    }
                    let (text, conf) = ctc_greedy_decode(&logits.to_vec(), seq_len, vocab_size, &dict_refs);
                    let clean = text.trim().to_string();
                    if !clean.is_empty() {
                        lines.push(PaddleLineOut {
                            text: clean,
                            confidence: (conf * 100.0).round() as u32,
                            bbox: PaddleBboxOut {
                                x: scaled.x.round() as i32,
                                y: scaled.y.round() as i32,
                                w: scaled.w.round() as i32,
                                h: scaled.h.round() as i32,
                            },
                        });
                    }
                }

                let full_text = lines
                    .iter()
                    .map(|l| l.text.as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                Ok(PaddleResultOut {
                    text: full_text,
                    lines,
                })
            });
            finish_json_bytes(res)
        })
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
        let slice = unsafe { core::slice::from_raw_parts(ptr, len as usize) };
        assert_eq!(slice[0], 0);
        unsafe { cz_free(ptr, len as usize) };
    }

    #[test]
    fn paddle_result_serializes_top_level_text_and_bbox() {
        let empty = serde_json::to_value(PaddleResultOut {
            text: String::new(),
            lines: Vec::new(),
        })
        .unwrap();
        assert_eq!(empty["text"], "");
        assert_eq!(empty["lines"].as_array().unwrap().len(), 0);

        let populated = serde_json::to_value(PaddleResultOut {
            text: "Hello".to_string(),
            lines: vec![PaddleLineOut {
                text: "Hello".to_string(),
                confidence: 95,
                bbox: PaddleBboxOut {
                    x: 10,
                    y: 20,
                    w: 50,
                    h: 16,
                },
            }],
        })
        .unwrap();
        assert_eq!(populated["text"], "Hello");
        assert_eq!(populated["lines"][0]["bbox"]["x"], 10);
        assert_eq!(populated["lines"][0]["bbox"]["w"], 50);
    }

    #[test]
    fn trocr_tokenizer_parses_v1_bpe_and_decodes() {
        let json = r#"{
            "version": "1.0",
            "truncation": null,
            "padding": null,
            "added_tokens": [
                {"id": 0, "content": "<s>", "single_word": false, "lstrip": false, "rstrip": false, "normalized": false, "special": true},
                {"id": 2, "content": "</s>", "single_word": false, "lstrip": false, "rstrip": false, "normalized": false, "special": true}
            ],
            "normalizer": null,
            "pre_tokenizer": {"type": "ByteLevel", "add_prefix_space": false, "trim_offsets": true, "use_regex": true},
            "post_processor": null,
            "decoder": {"type": "ByteLevel", "add_prefix_space": true, "trim_offsets": true, "use_regex": true},
            "model": {
                "type": "BPE",
                "dropout": null,
                "unk_token": null,
                "continuing_subword_prefix": null,
                "end_of_word_suffix": null,
                "fuse_unk": false,
                "byte_fallback": false,
                "ignore_merges": false,
                "vocab": {"<s>": 0, "</s>": 2, "H": 3, "i": 4, "Hi": 5, "Ġ": 6, "world": 7, "Ġworld": 8},
                "merges": ["H i", "Ġ world"]
            }
        }"#.as_bytes();
        let tok = tokenizers::from_bytes(json).expect("v1.0 ByteLevel BPE tokenizer should parse");
        let text = tok
            .decode(&[0, 5, 8, 2], &DecodeOptions::default())
            .expect("decode should succeed");
        assert_eq!(text, "Hi world");
    }
}
