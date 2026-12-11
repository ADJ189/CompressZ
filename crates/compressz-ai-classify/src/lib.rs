#![allow(clippy::missing_safety_doc)]

use core::{ptr, slice};
use std::cell::RefCell;
use std::collections::BTreeMap;

use candle_core::{DType, Device, Tensor as CandleTensor};
use candle_nn::VarBuilder;
use candle_transformers::models::vit::{Config as VitConfig, Model as VitModel};
use compressz_ai_common::{
    rgba_to_nchw_f32, validate_safetensors_bytes, MAX_SAFETENSORS_HEADER_BYTES,
};
use rten::{Model as RtenModel, Value, ValueOrView};
use rten_tensor::{AsView, Tensor as RtenTensor};
use serde::{Deserialize, Serialize};

compressz_ffi::export_cz_allocator!();

#[derive(Debug, Deserialize)]
struct HfClassifyConfig {
    #[serde(default)]
    id2label: BTreeMap<String, String>,
    #[serde(default = "default_hidden_size")]
    hidden_size: usize,
    #[serde(default = "default_num_layers")]
    num_hidden_layers: usize,
    #[serde(default = "default_num_heads")]
    num_attention_heads: usize,
    #[serde(default = "default_intermediate")]
    intermediate_size: usize,
    #[serde(default = "default_image_size")]
    image_size: usize,
    #[serde(default = "default_patch_size")]
    patch_size: usize,
    #[serde(default = "default_channels")]
    num_channels: usize,
    #[serde(default = "default_eps")]
    layer_norm_eps: f64,
    #[serde(default = "default_qkv_bias")]
    qkv_bias: bool,
}

fn default_hidden_size() -> usize { 768 }
fn default_num_layers() -> usize { 12 }
fn default_num_heads() -> usize { 12 }
fn default_intermediate() -> usize { 3072 }
fn default_image_size() -> usize { 224 }
fn default_patch_size() -> usize { 16 }
fn default_channels() -> usize { 3 }
fn default_eps() -> f64 { 1e-12 }
fn default_qkv_bias() -> bool { true }

#[derive(Debug, Serialize)]
struct ClassifyPrediction {
    label: String,
    score: f32,
}

enum LoadedClassifier {
    Onnx {
        model: RtenModel,
        labels: Vec<String>,
        input_size: usize,
    },
    Vit {
        model: VitModel,
        labels: Vec<String>,
        input_size: usize,
    },
}

thread_local! {
    static CLASSIFIER_STATE: RefCell<Option<LoadedClassifier>> = const { RefCell::new(None) };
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

fn parse_labels(cfg: &HfClassifyConfig) -> Vec<String> {
    if cfg.id2label.is_empty() {
        return Vec::new();
    }
    let max_idx = cfg
        .id2label
        .keys()
        .filter_map(|k| k.parse::<usize>().ok())
        .max()
        .unwrap_or(0);
    let mut out = vec![String::new(); max_idx.saturating_add(1)];
    for (k, v) in &cfg.id2label {
        if let Ok(idx) = k.parse::<usize>() {
            if let Some(slot) = out.get_mut(idx) {
                *slot = v.clone();
            }
        }
    }
    out
}

fn softmax_topk(logits: &[f32], labels: &[String], topk: usize) -> Vec<ClassifyPrediction> {
    if logits.is_empty() || topk == 0 {
        return Vec::new();
    }
    let max_val = logits.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let mut exps: Vec<f32> = logits.iter().map(|&v| (v - max_val).exp()).collect();
    let sum: f32 = exps.iter().sum();
    if sum > 0.0 && sum.is_finite() {
        for v in &mut exps {
            *v /= sum;
        }
    }
    let mut indexed: Vec<(usize, f32)> = exps.into_iter().enumerate().collect();
    indexed.sort_by(|a, b| b.1.total_cmp(&a.1));
    indexed
        .into_iter()
        .take(topk)
        .map(|(idx, score)| ClassifyPrediction {
            label: labels
                .get(idx)
                .filter(|s| !s.is_empty())
                .cloned()
                .unwrap_or_else(|| format!("class_{idx}")),
            score: score.clamp(0.0, 1.0),
        })
        .collect()
}

/// Smoke-check ABI version exported for host integrity handshake.
#[no_mangle]
pub extern "C" fn cz_ai_classify_abi_version() -> u32 {
    1
}

/// Validates a Safetensors buffer header before model instantiation (`1` valid, `0` invalid).
#[no_mangle]
pub unsafe extern "C" fn cz_ai_validate_safetensors(ptr: *const u8, len: usize) -> u32 {
    if ptr.is_null() || len == 0 {
        return 0;
    }
    let slice = unsafe { slice::from_raw_parts(ptr, len) };
    u32::from(validate_safetensors_bytes(slice, MAX_SAFETENSORS_HEADER_BYTES).is_ok())
}

/// Initializes an ONNX classification model (e.g., MobileNetV2) via pure-Rust RTen.
#[no_mangle]
pub unsafe extern "C" fn cz_ai_classify_init_onnx(
    onnx_ptr: *const u8,
    onnx_len: usize,
    cfg_ptr: *const u8,
    cfg_len: usize,
    out_len_ptr: *mut u32,
) -> *mut u8 {
    if onnx_ptr.is_null() || onnx_len == 0 || cfg_ptr.is_null() || cfg_len == 0 {
        return pack_status(1, b"Empty ONNX model or config buffer", out_len_ptr);
    }
    let onnx_bytes = unsafe { slice::from_raw_parts(onnx_ptr, onnx_len) }.to_vec();
    let cfg_bytes = unsafe { slice::from_raw_parts(cfg_ptr, cfg_len) };

    let cfg: HfClassifyConfig = match serde_json::from_slice(cfg_bytes) {
        Ok(c) => c,
        Err(e) => return pack_status(1, format!("Invalid config.json: {e}").as_bytes(), out_len_ptr),
    };
    let model = match RtenModel::load(onnx_bytes) {
        Ok(m) => m,
        Err(e) => return pack_status(1, format!("Failed to load ONNX model: {e}").as_bytes(), out_len_ptr),
    };

    let labels = parse_labels(&cfg);
    let input_size = cfg.image_size.clamp(64, 512);
    CLASSIFIER_STATE.with(|cell| {
        *cell.borrow_mut() = Some(LoadedClassifier::Onnx {
            model,
            labels,
            input_size,
        });
    });
    pack_status(0, b"ok", out_len_ptr)
}

/// Initializes a Safetensors ViT classifier via Hugging Face Candle after header bounds validation.
#[no_mangle]
pub unsafe extern "C" fn cz_ai_classify_init_vit(
    st_ptr: *const u8,
    st_len: usize,
    cfg_ptr: *const u8,
    cfg_len: usize,
    out_len_ptr: *mut u32,
) -> *mut u8 {
    if st_ptr.is_null() || st_len == 0 || cfg_ptr.is_null() || cfg_len == 0 {
        return pack_status(1, b"Empty safetensors or config buffer", out_len_ptr);
    }
    let st_slice = unsafe { slice::from_raw_parts(st_ptr, st_len) };
    if let Err(e) = validate_safetensors_bytes(st_slice, MAX_SAFETENSORS_HEADER_BYTES) {
        return pack_status(1, e.to_string().as_bytes(), out_len_ptr);
    }
    let cfg_bytes = unsafe { slice::from_raw_parts(cfg_ptr, cfg_len) };
    let cfg: HfClassifyConfig = match serde_json::from_slice(cfg_bytes) {
        Ok(c) => c,
        Err(e) => return pack_status(1, format!("Invalid ViT config.json: {e}").as_bytes(), out_len_ptr),
    };
    let num_labels = cfg.id2label.len().max(1000);
    let vit_cfg = VitConfig {
        hidden_size: cfg.hidden_size,
        num_hidden_layers: cfg.num_hidden_layers,
        num_attention_heads: cfg.num_attention_heads,
        intermediate_size: cfg.intermediate_size,
        hidden_act: candle_nn::Activation::Gelu,
        layer_norm_eps: cfg.layer_norm_eps,
        image_size: cfg.image_size,
        patch_size: cfg.patch_size,
        num_channels: cfg.num_channels,
        qkv_bias: cfg.qkv_bias,
    };

    let vb = match VarBuilder::from_buffered_safetensors(st_slice.to_vec(), DType::F32, &Device::Cpu) {
        Ok(v) => v,
        Err(e) => return pack_status(1, format!("Safetensors load failed: {e}").as_bytes(), out_len_ptr),
    };
    let model = match VitModel::new(&vit_cfg, num_labels, vb) {
        Ok(m) => m,
        Err(e) => return pack_status(1, format!("ViT init failed: {e}").as_bytes(), out_len_ptr),
    };

    let labels = parse_labels(&cfg);
    let input_size = cfg.image_size.clamp(64, 512);
    CLASSIFIER_STATE.with(|cell| {
        *cell.borrow_mut() = Some(LoadedClassifier::Vit {
            model,
            labels,
            input_size,
        });
    });
    pack_status(0, b"ok", out_len_ptr)
}

/// Runs classification on an RGBA8 buffer and returns JSON `[ { "label", "score" }, ... ]`.
#[no_mangle]
pub unsafe extern "C" fn cz_ai_classify_run(
    rgba_ptr: *const u8,
    src_w: u32,
    src_h: u32,
    topk: u32,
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

    let res: Result<Vec<ClassifyPrediction>, String> = CLASSIFIER_STATE.with(|cell| {
        let borrow = cell.borrow();
        let Some(loaded) = borrow.as_ref() else {
            return Err("Classifier not initialized".to_string());
        };
        match loaded {
            LoadedClassifier::Onnx { model, labels, input_size } => {
                let nchw = rgba_to_nchw_f32(
                    rgba,
                    w,
                    h,
                    *input_size,
                    *input_size,
                    [0.485, 0.456, 0.406],
                    [0.229, 0.224, 0.225],
                )
                .map_err(|e| e.to_string())?;
                let tensor = RtenTensor::from_data(&[1, 3, *input_size, *input_size], nchw);
                let val: Value = tensor.into();
                let out = model
                    .run_one(ValueOrView::Value(val), None)
                    .map_err(|e| format!("RTen inference failed: {e}"))?;
                let out_tensor: RtenTensor<f32> =
                    out.try_into().map_err(|e| format!("Unexpected output tensor: {e:?}"))?;
                let logits = out_tensor.to_vec();
                Ok(softmax_topk(&logits, labels, topk.max(1) as usize))
            }
            LoadedClassifier::Vit { model, labels, input_size } => {
                let nchw = rgba_to_nchw_f32(
                    rgba,
                    w,
                    h,
                    *input_size,
                    *input_size,
                    [0.5, 0.5, 0.5],
                    [0.5, 0.5, 0.5],
                )
                .map_err(|e| e.to_string())?;
                let xs = CandleTensor::from_vec(nchw, (1, 3, *input_size, *input_size), &Device::Cpu)
                    .map_err(|e| format!("Tensor build failed: {e}"))?;
                let out = model.forward(&xs).map_err(|e| format!("ViT forward failed: {e}"))?;
                let logits = out
                    .squeeze(0)
                    .and_then(|t| t.to_vec1::<f32>())
                    .map_err(|e| format!("Logits extract failed: {e}"))?;
                Ok(softmax_topk(&logits, labels, topk.max(1) as usize))
            }
        }
    });

    match res {
        Ok(preds) => match serde_json::to_vec(&preds) {
            Ok(json) => pack_status(0, &json, out_len_ptr),
            Err(e) => pack_status(1, format!("Serialize error: {e}").as_bytes(), out_len_ptr),
        },
        Err(msg) => pack_status(1, msg.as_bytes(), out_len_ptr),
    }
}

/// Drops cached classifier weights from WASM linear memory.
#[no_mangle]
pub extern "C" fn cz_ai_classify_unload() {
    CLASSIFIER_STATE.with(|cell| {
        *cell.borrow_mut() = None;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn softmax_and_preprocess_smoke() {
        assert_eq!(cz_ai_classify_abi_version(), 1);
        let preds = softmax_topk(&[0.1, 3.0, 1.0], &["a".into(), "b".into(), "c".into()], 2);
        assert_eq!(preds.len(), 2);
        assert_eq!(preds[0].label, "b");
        assert!(preds[0].score > preds[1].score);
    }
}
