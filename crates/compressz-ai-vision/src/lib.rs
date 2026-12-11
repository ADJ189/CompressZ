#![allow(clippy::missing_safety_doc)]

use core::{ptr, slice};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::sync::Arc;

use candle_core::{DType, Device, Module, Tensor as CandleTensor};
use candle_nn::VarBuilder;
use candle_transformers::models::depth_anything_v2::{DepthAnythingV2, DepthAnythingV2Config};
use candle_transformers::models::dinov2::vit_small;
use candle_transformers::models::segment_anything::sam::Sam;
use compressz_ai_common::{
    rgba_to_nchw_f32, validate_safetensors_bytes, MAX_SAFETENSORS_HEADER_BYTES,
};
use rten::{Model as RtenModel, Value, ValueOrView};
use rten_tensor::{AsView, Layout, Tensor as RtenTensor};
use serde::{Deserialize, Serialize};

compressz_ffi::export_cz_allocator!();

struct SamSession {
    model: Sam,
    cached_embeddings: Option<CandleTensor>,
    src_w: usize,
    src_h: usize,
}

#[derive(Debug, Deserialize)]
struct DetrConfig {
    #[serde(default)]
    id2label: BTreeMap<String, String>,
}

#[derive(Debug, Serialize)]
struct PrivacyBoxOut {
    label: String,
    score: f32,
    box_: DetBox,
}

#[derive(Debug, Serialize)]
struct DetBox {
    xmin: f32,
    ymin: f32,
    xmax: f32,
    ymax: f32,
}

thread_local! {
    static DEPTH_STATE: RefCell<Option<DepthAnythingV2>> = const { RefCell::new(None) };
    static SAM_STATE: RefCell<Option<SamSession>> = const { RefCell::new(None) };
    static RMBG_STATE: RefCell<Option<RtenModel>> = const { RefCell::new(None) };
    static UPSCALE_STATE: RefCell<Option<RtenModel>> = const { RefCell::new(None) };
    static DETR_STATE: RefCell<Option<(RtenModel, BTreeMap<usize, String>)>> = const { RefCell::new(None) };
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
pub extern "C" fn cz_ai_vision_abi_version() -> u32 {
    1
}

/// Initializes Depth-Anything-V2-Small from validated Safetensors bytes via Hugging Face Candle.
#[no_mangle]
pub unsafe extern "C" fn cz_vision_init_depth(
    st_ptr: *const u8,
    st_len: usize,
    out_len_ptr: *mut u32,
) -> *mut u8 {
    if st_ptr.is_null() || st_len == 0 {
        return pack_status(1, b"Empty depth safetensors buffer", out_len_ptr);
    }
    let st_slice = unsafe { slice::from_raw_parts(st_ptr, st_len) };
    if let Err(e) = validate_safetensors_bytes(st_slice, MAX_SAFETENSORS_HEADER_BYTES) {
        return pack_status(1, e.to_string().as_bytes(), out_len_ptr);
    }
    let vb = match VarBuilder::from_buffered_safetensors(st_slice.to_vec(), DType::F32, &Device::Cpu) {
        Ok(v) => v,
        Err(e) => return pack_status(1, format!("Depth safetensors failed: {e}").as_bytes(), out_len_ptr),
    };
    let backbone = match vit_small(vb.pp("backbone")) {
        Ok(b) => Arc::new(b),
        Err(e) => return pack_status(1, format!("DINOv2 backbone failed: {e}").as_bytes(), out_len_ptr),
    };
    let model = match DepthAnythingV2::new(backbone, DepthAnythingV2Config::vit_small(), vb) {
        Ok(m) => m,
        Err(e) => return pack_status(1, format!("DepthAnythingV2 head failed: {e}").as_bytes(), out_len_ptr),
    };
    DEPTH_STATE.with(|c| *c.borrow_mut() = Some(model));
    pack_status(0, b"ok", out_len_ptr)
}

/// Runs Depth-Anything-V2-Small and returns `[u32_le w][u32_le h][w*h u8 depth]`.
#[no_mangle]
pub unsafe extern "C" fn cz_vision_run_depth(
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

    let res: Result<Vec<u8>, String> = DEPTH_STATE.with(|cell| {
        let borrow = cell.borrow();
        let Some(model) = borrow.as_ref() else {
            return Err("Depth model not initialized".to_string());
        };
        let nchw = rgba_to_nchw_f32(
            rgba,
            w,
            h,
            518,
            518,
            [0.485, 0.456, 0.406],
            [0.229, 0.224, 0.225],
        )
        .map_err(|e| e.to_string())?;
        let xs = CandleTensor::from_vec(nchw, (1, 3, 518, 518), &Device::Cpu)
            .map_err(|e| format!("Depth tensor failed: {e}"))?;
        let out = model.forward(&xs).map_err(|e| format!("Depth forward failed: {e}"))?;
        let resized = out
            .interpolate2d(h, w)
            .map_err(|e| format!("Depth resize failed: {e}"))?;
        let flat = resized
            .flatten_all()
            .and_then(|t| t.to_vec1::<f32>())
            .map_err(|e| format!("Depth extract failed: {e}"))?;
        let min_v = flat.iter().copied().fold(f32::INFINITY, f32::min);
        let max_v = flat.iter().copied().fold(f32::NEG_INFINITY, f32::max);
        let span = (max_v - min_v).max(1e-6);

        let mut payload = Vec::with_capacity(8 + w * h);
        payload.extend_from_slice(&(w as u32).to_le_bytes());
        payload.extend_from_slice(&(h as u32).to_le_bytes());
        for v in flat {
            payload.push((((v - min_v) / span) * 255.0).round().clamp(0.0, 255.0) as u8);
        }
        Ok(payload)
    });

    match res {
        Ok(p) => pack_status(0, &p, out_len_ptr),
        Err(msg) => pack_status(1, msg.as_bytes(), out_len_ptr),
    }
}

/// Initializes MobileSAM (`mobile_sam-tiny-vitt.safetensors`) via Hugging Face Candle.
#[no_mangle]
pub unsafe extern "C" fn cz_vision_init_sam(
    st_ptr: *const u8,
    st_len: usize,
    out_len_ptr: *mut u32,
) -> *mut u8 {
    if st_ptr.is_null() || st_len == 0 {
        return pack_status(1, b"Empty MobileSAM safetensors buffer", out_len_ptr);
    }
    let st_slice = unsafe { slice::from_raw_parts(st_ptr, st_len) };
    if let Err(e) = validate_safetensors_bytes(st_slice, MAX_SAFETENSORS_HEADER_BYTES) {
        return pack_status(1, e.to_string().as_bytes(), out_len_ptr);
    }
    let vb = match VarBuilder::from_buffered_safetensors(st_slice.to_vec(), DType::F32, &Device::Cpu) {
        Ok(v) => v,
        Err(e) => return pack_status(1, format!("SAM safetensors failed: {e}").as_bytes(), out_len_ptr),
    };
    let model = match Sam::new_tiny(vb) {
        Ok(m) => m,
        Err(e) => return pack_status(1, format!("MobileSAM init failed: {e}").as_bytes(), out_len_ptr),
    };
    SAM_STATE.with(|c| {
        *c.borrow_mut() = Some(SamSession {
            model,
            cached_embeddings: None,
            src_w: 0,
            src_h: 0,
        });
    });
    pack_status(0, b"ok", out_len_ptr)
}

/// Runs MobileSAM image encoder + prompt mask decoder at `(pt_x, pt_y)` and returns `[u32 w][u32 h][w*h u8 alpha]`.
#[no_mangle]
pub unsafe extern "C" fn cz_vision_run_sam(
    rgba_ptr: *const u8,
    src_w: u32,
    src_h: u32,
    pt_x: f32,
    pt_y: f32,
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

    let res: Result<Vec<u8>, String> = SAM_STATE.with(|cell| {
        let mut borrow = cell.borrow_mut();
        let Some(sam) = borrow.as_mut() else {
            return Err("MobileSAM not initialized".to_string());
        };

        if sam.cached_embeddings.is_none() || sam.src_w != w || sam.src_h != h {
            let mut rgb_u8 = Vec::with_capacity(w * h * 3);
            for p in 0..w * h {
                rgb_u8.push(rgba[p * 4]);
                rgb_u8.push(rgba[p * 4 + 1]);
                rgb_u8.push(rgba[p * 4 + 2]);
            }
            let img = CandleTensor::from_vec(rgb_u8, (h, w, 3), &Device::Cpu)
                .and_then(|t| t.permute((2, 0, 1)))
                .map_err(|e| format!("SAM image tensor failed: {e}"))?;
            let emb = sam.model.embeddings(&img).map_err(|e| format!("SAM encode failed: {e}"))?;
            sam.cached_embeddings = Some(emb);
            sam.src_w = w;
            sam.src_h = h;
        }

        let emb = sam.cached_embeddings.as_ref().ok_or_else(|| "Missing SAM embeddings".to_string())?;
        let nx = (pt_x / w.max(1) as f32).clamp(0.0, 1.0) as f64;
        let ny = (pt_y / h.max(1) as f32).clamp(0.0, 1.0) as f64;
        let (masks, _iou) = sam
            .model
            .forward_for_embeddings(emb, h, w, &[(nx, ny, true)], false)
            .map_err(|e| format!("SAM decode failed: {e}"))?;
        let mask_up = masks
            .interpolate2d(h, w)
            .map_err(|e| format!("SAM mask resize failed: {e}"))?;
        let flat = mask_up
            .flatten_all()
            .and_then(|t| t.to_vec1::<f32>())
            .map_err(|e| format!("SAM mask extract failed: {e}"))?;

        let mut payload = Vec::with_capacity(8 + w * h);
        payload.extend_from_slice(&(w as u32).to_le_bytes());
        payload.extend_from_slice(&(h as u32).to_le_bytes());
        for v in flat.into_iter().take(w * h) {
            payload.push(if v > 0.0 { 255 } else { 0 });
        }
        Ok(payload)
    });

    match res {
        Ok(p) => pack_status(0, &p, out_len_ptr),
        Err(msg) => pack_status(1, msg.as_bytes(), out_len_ptr),
    }
}

/// Initializes an ONNX Vision model (`0 = rmbg`, `1 = upscale`, `2 = detr`) via RTen.
#[no_mangle]
pub unsafe extern "C" fn cz_vision_init_onnx(
    kind: u32,
    onnx_ptr: *const u8,
    onnx_len: usize,
    cfg_ptr: *const u8,
    cfg_len: usize,
    out_len_ptr: *mut u32,
) -> *mut u8 {
    if onnx_ptr.is_null() || onnx_len == 0 {
        return pack_status(1, b"Empty ONNX vision buffer", out_len_ptr);
    }
    let onnx_bytes = unsafe { slice::from_raw_parts(onnx_ptr, onnx_len) }.to_vec();
    let model = match RtenModel::load(onnx_bytes) {
        Ok(m) => m,
        Err(e) => return pack_status(1, format!("ONNX load failed: {e}").as_bytes(), out_len_ptr),
    };

    match kind {
        0 => RMBG_STATE.with(|c| *c.borrow_mut() = Some(model)),
        1 => UPSCALE_STATE.with(|c| *c.borrow_mut() = Some(model)),
        2 => {
            let mut label_map = BTreeMap::new();
            if !cfg_ptr.is_null() && cfg_len > 0 {
                let cfg_bytes = unsafe { slice::from_raw_parts(cfg_ptr, cfg_len) };
                if let Ok(cfg) = serde_json::from_slice::<DetrConfig>(cfg_bytes) {
                    for (k, v) in cfg.id2label {
                        if let Ok(idx) = k.parse::<usize>() {
                            label_map.insert(idx, v);
                        }
                    }
                }
            }
            DETR_STATE.with(|c| *c.borrow_mut() = Some((model, label_map)));
        }
        _ => return pack_status(1, b"Unsupported vision kind", out_len_ptr),
    }
    pack_status(0, b"ok", out_len_ptr)
}

/// Runs RMBG-1.4 background removal and returns `[u32 w][u32 h][w*h u8 alpha]`.
#[no_mangle]
pub unsafe extern "C" fn cz_vision_run_rmbg(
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

    let res: Result<Vec<u8>, String> = RMBG_STATE.with(|cell| {
        let borrow = cell.borrow();
        let Some(model) = borrow.as_ref() else {
            return Err("RMBG model not initialized".to_string());
        };
        let nchw = rgba_to_nchw_f32(rgba, w, h, 1024, 1024, [0.5, 0.5, 0.5], [1.0, 1.0, 1.0])
            .map_err(|e| e.to_string())?;
        let tensor = RtenTensor::from_data(&[1, 3, 1024, 1024], nchw);
        let out = model
            .run_one(ValueOrView::Value(Value::from(tensor)), None)
            .map_err(|e| format!("RMBG failed: {e}"))?;
        let out_t: RtenTensor<f32> = out.try_into().map_err(|e| format!("RMBG output error: {e:?}"))?;
        let data = out_t.to_vec();
        let min_v = data.iter().copied().fold(f32::INFINITY, f32::min);
        let max_v = data.iter().copied().fold(f32::NEG_INFINITY, f32::max);
        let span = (max_v - min_v).max(1e-6);

        let mut payload = Vec::with_capacity(8 + w * h);
        payload.extend_from_slice(&(w as u32).to_le_bytes());
        payload.extend_from_slice(&(h as u32).to_le_bytes());
        for y in 0..h {
            let sy = (y * 1024 / h.max(1)).min(1023);
            for x in 0..w {
                let sx = (x * 1024 / w.max(1)).min(1023);
                let v = data[sy * 1024 + sx];
                payload.push((((v - min_v) / span) * 255.0).round().clamp(0.0, 255.0) as u8);
            }
        }
        Ok(payload)
    });

    match res {
        Ok(p) => pack_status(0, &p, out_len_ptr),
        Err(msg) => pack_status(1, msg.as_bytes(), out_len_ptr),
    }
}

/// Runs Swin2SR 2x super-resolution in 64x64 tiles and returns `[u32 w2][u32 h2][w2*h2*3 u8 rgb]`.
#[no_mangle]
pub unsafe extern "C" fn cz_vision_run_upscale(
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

    let res: Result<Vec<u8>, String> = UPSCALE_STATE.with(|cell| {
        let borrow = cell.borrow();
        let Some(model) = borrow.as_ref() else {
            return Err("Upscale model not initialized".to_string());
        };
        let out_w = w.saturating_mul(2);
        let out_h = h.saturating_mul(2);
        let mut acc = vec![0.0_f32; out_w * out_h * 3];
        let mut weights = vec![0.0_f32; out_w * out_h];

        let tile = 64usize;
        let stride = 48usize;
        let mut ty = 0usize;
        while ty < h {
            let mut tx = 0usize;
            let sy = ty.min(h.saturating_sub(tile));
            while tx < w {
                let sx = tx.min(w.saturating_sub(tile));
                let tw = (w - sx).min(tile);
                let th = (h - sy).min(tile);

                let mut tile_in = vec![0.0_f32; 3 * tile * tile];
                for py in 0..tile {
                    let src_y = sy + py.min(th - 1);
                    for px in 0..tile {
                        let src_x = sx + px.min(tw - 1);
                        let i = (src_y * w + src_x) * 4;
                        let p_idx = py * tile + px;
                        tile_in[p_idx] = rgba[i] as f32 / 255.0;
                        tile_in[tile * tile + p_idx] = rgba[i + 1] as f32 / 255.0;
                        tile_in[2 * tile * tile + p_idx] = rgba[i + 2] as f32 / 255.0;
                    }
                }

                let t_tensor = RtenTensor::from_data(&[1, 3, tile, tile], tile_in);
                let out = model
                    .run_one(ValueOrView::Value(Value::from(t_tensor)), None)
                    .map_err(|e| format!("Swin2SR tile failed: {e}"))?;
                let out_t: RtenTensor<f32> = out.try_into().map_err(|e| format!("Swin2SR output error: {e:?}"))?;
                let o_shape = out_t.shape();
                let o_h = o_shape.get(2).copied().unwrap_or(128);
                let o_w = o_shape.get(3).copied().unwrap_or(128);
                let data = out_t.to_vec();
                let o_plane = o_w * o_h;

                for py in 0..(th * 2).min(o_h) {
                    let dy = sy * 2 + py;
                    if dy >= out_h {
                        continue;
                    }
                    for px in 0..(tw * 2).min(o_w) {
                        let dx = sx * 2 + px;
                        if dx >= out_w {
                            continue;
                        }
                        let dst_p = dy * out_w + dx;
                        let src_p = py * o_w + px;
                        for c in 0..3 {
                            acc[dst_p * 3 + c] += data[c * o_plane + src_p];
                        }
                        weights[dst_p] += 1.0;
                    }
                }
                if tx + tile >= w {
                    break;
                }
                tx += stride;
            }
            if ty + tile >= h {
                break;
            }
            ty += stride;
        }

        let mut payload = Vec::with_capacity(8 + out_w * out_h * 3);
        payload.extend_from_slice(&(out_w as u32).to_le_bytes());
        payload.extend_from_slice(&(out_h as u32).to_le_bytes());
        for p in 0..(out_w * out_h) {
            let wt = weights[p].max(1.0);
            for c in 0..3 {
                let v = (acc[p * 3 + c] / wt).clamp(0.0, 1.0);
                payload.push((v * 255.0).round() as u8);
            }
        }
        Ok(payload)
    });

    match res {
        Ok(p) => pack_status(0, &p, out_len_ptr),
        Err(msg) => pack_status(1, msg.as_bytes(), out_len_ptr),
    }
}

/// Runs DETR-ResNet-50 object detection and returns JSON detections `[ { label, score, box } ]`.
#[no_mangle]
pub unsafe extern "C" fn cz_vision_run_privacy(
    rgba_ptr: *const u8,
    src_w: u32,
    src_h: u32,
    threshold: f32,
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

    let res: Result<Vec<PrivacyBoxOut>, String> = DETR_STATE.with(|cell| {
        let borrow = cell.borrow();
        let Some((model, labels)) = borrow.as_ref() else {
            return Err("DETR model not initialized".to_string());
        };
        let nchw = rgba_to_nchw_f32(
            rgba,
            w,
            h,
            800,
            800,
            [0.485, 0.456, 0.406],
            [0.229, 0.224, 0.225],
        )
        .map_err(|e| e.to_string())?;
        let tensor = RtenTensor::from_data(&[1, 3, 800, 800], nchw);
        let out_ids = model.output_ids();
        let in_ids = model.input_ids();
        if in_ids.is_empty() || out_ids.len() < 2 {
            return Err("Unexpected DETR ONNX I/O signature".to_string());
        }
        let outs = model
            .run(
                vec![(in_ids[0], ValueOrView::Value(Value::from(tensor)))],
                &out_ids[..2],
                None,
            )
            .map_err(|e| format!("DETR run failed: {e}"))?;
        let logits_t: RtenTensor<f32> = outs[0].clone().try_into().map_err(|e| format!("DETR logits: {e:?}"))?;
        let boxes_t: RtenTensor<f32> = outs[1].clone().try_into().map_err(|e| format!("DETR boxes: {e:?}"))?;

        let l_shape = logits_t.shape();
        let queries = l_shape.get(1).copied().unwrap_or(0);
        let classes = l_shape.get(2).copied().unwrap_or(0);
        let l_data = logits_t.to_vec();
        let b_data = boxes_t.to_vec();

        let mut results = Vec::new();
        for q in 0..queries {
            if classes < 2 {
                continue;
            }
            let row = &l_data[q * classes..(q + 1) * classes];
            let max_v = row.iter().copied().fold(f32::NEG_INFINITY, f32::max);
            let mut exps: Vec<f32> = row.iter().map(|&v| (v - max_v).exp()).collect();
            let sum: f32 = exps.iter().sum();
            if sum > 0.0 {
                for v in &mut exps {
                    *v /= sum;
                }
            }
            // Last class index is "no-object" in DETR
            let mut best_c = 0usize;
            let mut best_p = 0.0_f32;
            for (c, &p) in exps[..classes - 1].iter().enumerate() {
                if p > best_p {
                    best_p = p;
                    best_c = c;
                }
            }
            if best_p < threshold {
                continue;
            }
            let cx = b_data[q * 4] * w as f32;
            let cy = b_data[q * 4 + 1] * h as f32;
            let bw = b_data[q * 4 + 2] * w as f32;
            let bh = b_data[q * 4 + 3] * h as f32;
            let label = labels
                .get(&best_c)
                .cloned()
                .unwrap_or_else(|| format!("object_{best_c}"));
            results.push(PrivacyBoxOut {
                label,
                score: best_p,
                box_: DetBox {
                    xmin: (cx - bw * 0.5).max(0.0),
                    ymin: (cy - bh * 0.5).max(0.0),
                    xmax: (cx + bw * 0.5).min(w as f32),
                    ymax: (cy + bh * 0.5).min(h as f32),
                },
            });
        }
        Ok(results)
    });

    match res {
        Ok(boxes) => match serde_json::to_vec(&boxes) {
            Ok(json) => pack_status(0, &json, out_len_ptr),
            Err(e) => pack_status(1, format!("Serialize error: {e}").as_bytes(), out_len_ptr),
        },
        Err(msg) => pack_status(1, msg.as_bytes(), out_len_ptr),
    }
}

#[no_mangle]
pub extern "C" fn cz_vision_unload() {
    DEPTH_STATE.with(|c| *c.borrow_mut() = None);
    SAM_STATE.with(|c| *c.borrow_mut() = None);
    RMBG_STATE.with(|c| *c.borrow_mut() = None);
    UPSCALE_STATE.with(|c| *c.borrow_mut() = None);
    DETR_STATE.with(|c| *c.borrow_mut() = None);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn abi_smoke() {
        assert_eq!(cz_ai_vision_abi_version(), 1);
    }
}
