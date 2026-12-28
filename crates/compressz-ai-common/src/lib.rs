#![forbid(unsafe_code)]

// Force Cargo to link getrandom 0.3 with `wasm_js` enabled on wasm32-unknown-unknown
// so transitive deps (candle-core, office2pdf, rav1e, tokenizers 0.23) keep working,
// and silence `cargo::unused_dependencies`.
#[cfg(target_arch = "wasm32")]
use getrandom as _;

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, VecDeque};

/// Default maximum Safetensors JSON metadata header size (16 MiB) to prevent OOM on crafted inputs.
pub const MAX_SAFETENSORS_HEADER_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum AiWasmErrorCode {
    InvalidHeader,
    HeaderTooLarge,
    ShapeOverflow,
    OutOfBounds,
    UnsupportedDtype,
    InvalidInput,
    InferenceFailed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AiWasmError {
    pub code: AiWasmErrorCode,
    pub message: String,
}

impl AiWasmError {
    pub fn new(code: AiWasmErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for AiWasmError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}: {}", self.code, self.message)
    }
}

impl std::error::Error for AiWasmError {}

#[derive(Debug, Deserialize)]
struct RawTensorMeta {
    dtype: String,
    shape: Vec<usize>,
    data_offsets: [usize; 2],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SafetensorsHeaderSummary {
    pub header_len: usize,
    pub payload_offset: usize,
    pub tensor_count: usize,
}

fn dtype_byte_size(dtype: &str) -> Result<usize, AiWasmError> {
    match dtype {
        "BOOL" | "U8" | "I8" | "F8_E5M2" | "F8_E4M3" => Ok(1),
        "F16" | "BF16" | "I16" | "U16" => Ok(2),
        "F32" | "I32" | "U32" => Ok(4),
        "F64" | "I64" | "U64" => Ok(8),
        other => Err(AiWasmError::new(
            AiWasmErrorCode::UnsupportedDtype,
            format!("Unsupported safetensors dtype: {other}"),
        )),
    }
}

/// Strictly validates a Safetensors file buffer BEFORE passing bytes to any tensor loader.
/// Rejects oversized headers (>16 MiB), integer shape overflows, and out-of-bounds or inverted tensor offsets.
pub fn validate_safetensors_bytes(
    buf: &[u8],
    max_header_bytes: usize,
) -> Result<SafetensorsHeaderSummary, AiWasmError> {
    if buf.len() < 8 {
        return Err(AiWasmError::new(
            AiWasmErrorCode::InvalidHeader,
            "Safetensors buffer smaller than 8-byte header prefix",
        ));
    }

    let raw_len = u64::from_le_bytes(buf[..8].try_into().map_err(|_| {
        AiWasmError::new(AiWasmErrorCode::InvalidHeader, "Missing header length")
    })?);
    let header_len = usize::try_from(raw_len).map_err(|_| {
        AiWasmError::new(
            AiWasmErrorCode::HeaderTooLarge,
            "Safetensors header length exceeds addressable memory",
        )
    })?;
    if header_len == 0 || header_len > max_header_bytes {
        return Err(AiWasmError::new(
            AiWasmErrorCode::HeaderTooLarge,
            format!("Safetensors header length {header_len} outside 1..={max_header_bytes}"),
        ));
    }
    let payload_offset = 8usize.checked_add(header_len).ok_or_else(|| {
        AiWasmError::new(AiWasmErrorCode::ShapeOverflow, "Header offset overflow")
    })?;
    if payload_offset > buf.len() {
        return Err(AiWasmError::new(
            AiWasmErrorCode::OutOfBounds,
            "Safetensors header extends past buffer end",
        ));
    }

    let header_str = std::str::from_utf8(&buf[8..payload_offset]).map_err(|_| {
        AiWasmError::new(AiWasmErrorCode::InvalidHeader, "Header JSON is not valid UTF-8")
    })?;
    let parsed: BTreeMap<String, serde_json::Value> =
        serde_json::from_str(header_str).map_err(|e| {
            AiWasmError::new(
                AiWasmErrorCode::InvalidHeader,
                format!("Malformed safetensors JSON header: {e}"),
            )
        })?;

    let payload_len = buf.len() - payload_offset;
    let mut tensor_count = 0usize;

    for (name, val) in parsed {
        if name == "__metadata__" {
            continue;
        }
        let meta: RawTensorMeta = serde_json::from_value(val).map_err(|e| {
            AiWasmError::new(
                AiWasmErrorCode::InvalidHeader,
                format!("Malformed tensor metadata for '{name}': {e}"),
            )
        })?;
        let elem_bytes = dtype_byte_size(&meta.dtype)?;
        let num_elems = meta
            .shape
            .iter()
            .try_fold(1usize, |acc, &d| acc.checked_mul(d))
            .ok_or_else(|| {
                AiWasmError::new(
                    AiWasmErrorCode::ShapeOverflow,
                    format!("Shape overflow for tensor '{name}'"),
                )
            })?;
        let expected_bytes = num_elems.checked_mul(elem_bytes).ok_or_else(|| {
            AiWasmError::new(
                AiWasmErrorCode::ShapeOverflow,
                format!("Byte size overflow for tensor '{name}'"),
            )
        })?;
        let [start, end] = meta.data_offsets;
        if end < start || end > payload_len || (end - start) != expected_bytes {
            return Err(AiWasmError::new(
                AiWasmErrorCode::OutOfBounds,
                format!(
                    "Tensor '{name}' offsets [{start}, {end}) invalid for payload {payload_len} / expected {expected_bytes}"
                ),
            ));
        }
        tensor_count += 1;
    }

    Ok(SafetensorsHeaderSummary {
        header_len,
        payload_offset,
        tensor_count,
    })
}

/// Bilinearly resizes RGBA8 image data to `(dst_w, dst_h)` and converts to normalized NCHW `f32` (`3 * dst_h * dst_w`).
pub fn rgba_to_nchw_f32(
    rgba: &[u8],
    src_w: usize,
    src_h: usize,
    dst_w: usize,
    dst_h: usize,
    mean: [f32; 3],
    std: [f32; 3],
) -> Result<Vec<f32>, AiWasmError> {
    if src_w == 0 || src_h == 0 || dst_w == 0 || dst_h == 0 {
        return Err(AiWasmError::new(
            AiWasmErrorCode::InvalidInput,
            "Image dimensions must be non-zero",
        ));
    }
    let expected_rgba = src_w
        .checked_mul(src_h)
        .and_then(|p| p.checked_mul(4))
        .ok_or_else(|| AiWasmError::new(AiWasmErrorCode::ShapeOverflow, "RGBA size overflow"))?;
    if rgba.len() < expected_rgba {
        return Err(AiWasmError::new(
            AiWasmErrorCode::OutOfBounds,
            "RGBA input shorter than declared dimensions",
        ));
    }
    if std.iter().any(|&s| !s.is_finite() || s.abs() < 1e-6) {
        return Err(AiWasmError::new(
            AiWasmErrorCode::InvalidInput,
            "Normalization std must be finite and non-zero",
        ));
    }

    let plane = dst_w
        .checked_mul(dst_h)
        .ok_or_else(|| AiWasmError::new(AiWasmErrorCode::ShapeOverflow, "Plane overflow"))?;
    let total = plane
        .checked_mul(3)
        .ok_or_else(|| AiWasmError::new(AiWasmErrorCode::ShapeOverflow, "Tensor overflow"))?;
    let mut out = vec![0.0_f32; total];

    let scale_x = src_w as f32 / dst_w as f32;
    let scale_y = src_h as f32 / dst_h as f32;

    for dy in 0..dst_h {
        let sy_f = ((dy as f32 + 0.5) * scale_y - 0.5).clamp(0.0, (src_h - 1) as f32);
        let y0 = sy_f.floor() as usize;
        let y1 = (y0 + 1).min(src_h - 1);
        let fy = sy_f - y0 as f32;

        for dx in 0..dst_w {
            let sx_f = ((dx as f32 + 0.5) * scale_x - 0.5).clamp(0.0, (src_w - 1) as f32);
            let x0 = sx_f.floor() as usize;
            let x1 = (x0 + 1).min(src_w - 1);
            let fx = sx_f - x0 as f32;

            let i00 = (y0 * src_w + x0) * 4;
            let i10 = (y0 * src_w + x1) * 4;
            let i01 = (y1 * src_w + x0) * 4;
            let i11 = (y1 * src_w + x1) * 4;

            let w00 = (1.0 - fx) * (1.0 - fy);
            let w10 = fx * (1.0 - fy);
            let w01 = (1.0 - fx) * fy;
            let w11 = fx * fy;

            let idx = dy * dst_w + dx;
            for c in 0..3 {
                let v = (rgba[i00 + c] as f32 * w00
                    + rgba[i10 + c] as f32 * w10
                    + rgba[i01 + c] as f32 * w01
                    + rgba[i11 + c] as f32 * w11)
                    / 255.0;
                out[c * plane + idx] = (v - mean[c]) / std[c];
            }
        }
    }

    Ok(out)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextLineBand {
    pub y: usize,
    pub h: usize,
}

/// Pure-Rust horizontal projection profile line detector (matches `ocrHandwriting.ts` contract).
pub fn detect_text_lines_rgba(rgba: &[u8], width: usize, height: usize) -> Vec<TextLineBand> {
    if width == 0 || height == 0 || rgba.len() < width.saturating_mul(height).saturating_mul(4) {
        return vec![TextLineBand { y: 0, h: height.max(1) }];
    }

    let mut lines = Vec::new();
    let threshold = 0.02_f32;
    let mut in_line = false;
    let mut start_y = 0usize;

    for y in 0..height {
        let mut dark = 0usize;
        let row_off = y * width * 4;
        for x in 0..width {
            let i = row_off + x * 4;
            let luma = 0.299 * rgba[i] as f32 + 0.587 * rgba[i + 1] as f32 + 0.114 * rgba[i + 2] as f32;
            if luma < 200.0 && rgba[i + 3] > 64 {
                dark += 1;
            }
        }
        let density = dark as f32 / width as f32;
        if density >= threshold {
            if !in_line {
                in_line = true;
                start_y = y;
            }
        } else if in_line {
            in_line = false;
            let line_h = y - start_y;
            if line_h >= 12 {
                let top = start_y.saturating_sub(3);
                lines.push(TextLineBand {
                    y: top,
                    h: (line_h + 6).min(height - top),
                });
            }
        }
    }

    if in_line && height - start_y >= 12 {
        lines.push(TextLineBand {
            y: start_y,
            h: height - start_y,
        });
    }

    if lines.is_empty() {
        vec![TextLineBand { y: 0, h: height }]
    } else {
        lines
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct OcrBox {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub score: f32,
}

/// Pure-Rust DBNet probability map -> unclipped axis-aligned text boxes (for PaddleOCR without OpenCV).
pub fn dbnet_extract_boxes(
    prob_map: &[f32],
    w: usize,
    h: usize,
    bin_thresh: f32,
    box_thresh: f32,
    unclip_ratio: f32,
) -> Vec<OcrBox> {
    if w == 0 || h == 0 || prob_map.len() < w.saturating_mul(h) {
        return Vec::new();
    }
    let total = w * h;
    let mut visited = vec![false; total];
    let mut boxes = Vec::new();
    let mut queue = VecDeque::new();

    for sy in 0..h {
        for sx in 0..w {
            let start = sy * w + sx;
            if visited[start] || prob_map[start] < bin_thresh {
                continue;
            }
            visited[start] = true;
            queue.push_back((sx, sy));

            let mut min_x = sx;
            let mut max_x = sx;
            let mut min_y = sy;
            let mut max_y = sy;
            let mut score_sum = 0.0_f32;
            let mut area = 0usize;

            while let Some((cx, cy)) = queue.pop_front() {
                let p = prob_map[cy * w + cx];
                score_sum += p;
                area += 1;
                min_x = min_x.min(cx);
                max_x = max_x.max(cx);
                min_y = min_y.min(cy);
                max_y = max_y.max(cy);

                let nbrs = [
                    (cx.wrapping_sub(1), cy, cx > 0),
                    (cx + 1, cy, cx + 1 < w),
                    (cx, cy.wrapping_sub(1), cy > 0),
                    (cx, cy + 1, cy + 1 < h),
                ];
                for (nx, ny, ok) in nbrs {
                    if !ok {
                        continue;
                    }
                    let ni = ny * w + nx;
                    if !visited[ni] && prob_map[ni] >= bin_thresh {
                        visited[ni] = true;
                        queue.push_back((nx, ny));
                    }
                }
            }

            if area < 4 {
                continue;
            }
            let mean_score = score_sum / area as f32;
            if mean_score < box_thresh {
                continue;
            }

            let bw = (max_x - min_x + 1) as f32;
            let bh = (max_y - min_y + 1) as f32;
            let perim = 2.0 * (bw + bh);
            let expand = if perim > 0.0 {
                (bw * bh * unclip_ratio) / perim
            } else {
                0.0
            };

            let x0 = (min_x as f32 - expand).max(0.0);
            let y0 = (min_y as f32 - expand).max(0.0);
            let x1 = (max_x as f32 + 1.0 + expand).min(w as f32);
            let y1 = (max_y as f32 + 1.0 + expand).min(h as f32);
            if x1 - x0 >= 3.0 && y1 - y0 >= 3.0 {
                boxes.push(OcrBox {
                    x: x0,
                    y: y0,
                    w: x1 - x0,
                    h: y1 - y0,
                    score: mean_score.clamp(0.0, 1.0),
                });
            }
        }
    }

    // Sort top-to-bottom, left-to-right reading order using consistent row grouping
    // so the comparator is strictly transitive.
    boxes.sort_by(|a, b| a.y.total_cmp(&b.y).then_with(|| a.x.total_cmp(&b.x)));
    let mut row_start = 0usize;
    while row_start < boxes.len() {
        let anchor_y = boxes[row_start].y;
        let anchor_h = boxes[row_start].h;
        let mut row_end = row_start + 1;
        while row_end < boxes.len() {
            let row_thresh = anchor_h.min(boxes[row_end].h) * 0.5;
            if (boxes[row_end].y - anchor_y).abs() < row_thresh {
                row_end += 1;
            } else {
                break;
            }
        }
        boxes[row_start..row_end].sort_by(|a, b| {
            a.x.total_cmp(&b.x).then_with(|| a.y.total_cmp(&b.y))
        });
        row_start = row_end;
    }
    boxes
}

/// CTC greedy decoder for PaddleOCR SVTR/CRNN outputs (`[seq_len, vocab_size]`).
/// Index 0 is the CTC blank token. Supports both Softmax probability outputs and raw logits.
pub fn ctc_greedy_decode(
    logits: &[f32],
    seq_len: usize,
    vocab_size: usize,
    dict: &[&str],
) -> (String, f32) {
    if seq_len == 0 || vocab_size == 0 || logits.len() < seq_len.saturating_mul(vocab_size) {
        return (String::new(), 0.0);
    }

    let mut text = String::new();
    let mut prev_idx = 0usize;
    let mut conf_sum = 0.0_f32;
    let mut conf_count = 0usize;

    for t in 0..seq_len {
        let row = &logits[t * vocab_size..(t + 1) * vocab_size];
        let mut best_idx = 0usize;
        let mut best_val = f32::NEG_INFINITY;
        let mut row_sum = 0.0_f32;
        let mut in_unit_interval = true;
        for (i, &v) in row.iter().enumerate() {
            if !v.is_finite() || !(-1e-4..=1.0001).contains(&v) {
                in_unit_interval = false;
            }
            row_sum += v;
            if v > best_val {
                best_val = v;
                best_idx = i;
            }
        }
        if best_idx != 0 && best_idx != prev_idx {
            let is_softmax_probs = in_unit_interval && (row_sum - 1.0).abs() <= 1e-2;
            let prob = if is_softmax_probs {
                best_val.clamp(0.0, 1.0)
            } else {
                // Compute softmax probability of best_idx for raw logit outputs
                let mut sum_exp = 0.0_f32;
                for &v in row {
                    sum_exp += (v - best_val).exp();
                }
                if sum_exp > 0.0 { 1.0 / sum_exp } else { 0.0 }
            };
            if let Some(ch) = dict.get(best_idx - 1) {
                text.push_str(ch);
                conf_sum += prob;
                conf_count += 1;
            }
        }
        prev_idx = best_idx;
    }

    let mean_conf = if conf_count > 0 {
        (conf_sum / conf_count as f32).clamp(0.0, 1.0)
    } else {
        0.0
    };
    (text, mean_conf)
}

/// Computes numerically stable softmax probabilities for a logit slice.
pub fn softmax_probs(logits: &[f32]) -> Vec<f32> {
    if logits.is_empty() {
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
    exps
}

/// Serializes a fallible result value to UTF-8 JSON bytes for FFI status packing.
pub fn finish_json_bytes<T: Serialize>(res: Result<T, String>) -> Result<Vec<u8>, String> {
    let val = res?;
    serde_json::to_vec(&val).map_err(|e| format!("Serialize error: {e}"))
}

/// Allocates a payload buffer prefixed with little-endian `(w, h)` `u32` dimensions.
pub fn pack_dim_header(w: usize, h: usize, extra_cap: usize) -> Vec<u8> {
    let mut payload = Vec::with_capacity(8 + extra_cap);
    payload.extend_from_slice(&(w as u32).to_le_bytes());
    payload.extend_from_slice(&(h as u32).to_le_bytes());
    payload
}

/// Normalizes a floating-point scalar map to `[u32 w][u32 h][w*h u8]` with optional nearest-neighbor resampling from `src_dims`.
pub fn normalize_map_u8_payload(
    data: &[f32],
    w: usize,
    h: usize,
    src_dims: Option<(usize, usize)>,
) -> Vec<u8> {
    let min_v = data.iter().copied().fold(f32::INFINITY, f32::min);
    let max_v = data.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let span = (max_v - min_v).max(1e-6);
    let quantize = |v: f32| (((v - min_v) / span) * 255.0).round().clamp(0.0, 255.0) as u8;

    let mut payload = pack_dim_header(w, h, w.saturating_mul(h));
    match src_dims {
        Some((sw, sh)) if sw > 0 && sh > 0 => {
            for y in 0..h {
                let sy = (y * sh / h.max(1)).min(sh - 1);
                for x in 0..w {
                    let sx = (x * sw / w.max(1)).min(sw - 1);
                    payload.push(quantize(data[sy * sw + sx]));
                }
            }
        }
        _ => {
            payload.extend(data.iter().copied().map(quantize));
        }
    }
    payload
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_oversized_or_corrupt_safetensors_headers() {
        let mut huge_hdr = Vec::from((MAX_SAFETENSORS_HEADER_BYTES as u64 + 1).to_le_bytes());
        huge_hdr.extend_from_slice(b"{}");
        let err = validate_safetensors_bytes(&huge_hdr, MAX_SAFETENSORS_HEADER_BYTES).unwrap_err();
        assert_eq!(err.code, AiWasmErrorCode::HeaderTooLarge);

        // Shape overflow check
        let json = br#"{"w":{"dtype":"F32","shape":[18446744073709551615,2],"data_offsets":[0,8]}}"#;
        let mut ovf = Vec::from((json.len() as u64).to_le_bytes());
        ovf.extend_from_slice(json);
        ovf.extend_from_slice(&[0u8; 8]);
        let err = validate_safetensors_bytes(&ovf, MAX_SAFETENSORS_HEADER_BYTES).unwrap_err();
        assert_eq!(err.code, AiWasmErrorCode::ShapeOverflow);

        // Valid tiny safetensors buffer
        let ok_json = br#"{"w":{"dtype":"F32","shape":[2,2],"data_offsets":[0,16]}}"#;
        let mut ok = Vec::from((ok_json.len() as u64).to_le_bytes());
        ok.extend_from_slice(ok_json);
        ok.extend_from_slice(&[0u8; 16]);
        let sum = validate_safetensors_bytes(&ok, MAX_SAFETENSORS_HEADER_BYTES).unwrap();
        assert_eq!(sum.tensor_count, 1);
    }

    #[test]
    fn dbnet_extracts_boxes_and_ctc_decodes_cleanly() {
        let mut map = vec![0.0_f32; 16 * 16];
        for y in 4..8 {
            for x in 3..11 {
                map[y * 16 + x] = 0.9;
            }
        }
        let boxes = dbnet_extract_boxes(&map, 16, 16, 0.3, 0.5, 1.5);
        assert_eq!(boxes.len(), 1);
        assert!(boxes[0].w >= 8.0 && boxes[0].h >= 4.0);

        let dict = ["a", "b", "c"];
        // seq: [a, a, blank, a, b, c] -> "aab" -> "aabc"
        let mut logits = vec![-10.0_f32; 6 * 4];
        let seq = [1usize, 1, 0, 1, 2, 3];
        for (t, &idx) in seq.iter().enumerate() {
            logits[t * 4 + idx] = 5.0;
        }
        let (decoded, conf) = ctc_greedy_decode(&logits, 6, 4, &dict);
        assert_eq!(decoded, "aabc");
        assert!(conf > 0.95);

        // Softmax-terminated probability rows should be averaged directly without re-applying softmax
        let probs = [
            0.01_f32, 0.96, 0.02, 0.01,
            0.97, 0.01, 0.01, 0.01,
            0.01, 0.01, 0.96, 0.02,
        ];
        let (prob_decoded, prob_conf) = ctc_greedy_decode(&probs, 3, 4, &dict);
        assert_eq!(prob_decoded, "ab");
        assert!(prob_conf > 0.95, "expected direct probability >0.95, got {prob_conf}");

        // Reading-order sorting must remain transitive even when consecutive y values overlap partially
        let mut prob_map = vec![0.0_f32; 40 * 40];
        for (ry, rx) in [(4usize, 24usize), (8, 4), (12, 14), (28, 6)] {
            for y in ry..ry + 4 {
                for x in rx..rx + 4 {
                    prob_map[y * 40 + x] = 0.9;
                }
            }
        }
        let sorted = dbnet_extract_boxes(&prob_map, 40, 40, 0.3, 0.5, 1.0);
        assert_eq!(sorted.len(), 4);
        assert!(sorted.last().unwrap().y > 20.0);
    }
}
