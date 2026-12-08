use core::slice;

use crate::resample::{clamp_byte, round_clamp_byte};

/// Inward onion-peel + Jacobi harmonic Spot-Heal inpainting in place on `rgba`.
pub fn inpaint_harmonic_slice(rgba: &mut [u8], mask: &[u8], w: usize, h: usize, iterations: usize) {
    let total = w * h;
    if total == 0 || rgba.len() < total * 4 || mask.len() < total {
        return;
    }

    let mut filled = vec![0_u8; total];
    let mut targets = Vec::new();
    for p in 0..total {
        if mask[p] > 0 {
            targets.push(p);
        } else {
            filled[p] = 1;
        }
    }
    if targets.is_empty() {
        return;
    }

    let mut r = vec![0.0_f32; total];
    let mut g = vec![0.0_f32; total];
    let mut b = vec![0.0_f32; total];
    for p in 0..total {
        r[p] = rgba[p * 4] as f32;
        g[p] = rgba[p * 4 + 1] as f32;
        b[p] = rgba[p * 4 + 2] as f32;
    }

    let mut remaining = targets.clone();
    let mut guard = w.max(h) + 8;
    while !remaining.is_empty() && guard > 0 {
        guard -= 1;
        let mut next_remaining = Vec::new();
        let mut updates: Vec<(usize, f32, f32, f32)> = Vec::new();

        for &p in &remaining {
            let x = p % w;
            let y = p / w;
            let mut sr = 0.0_f32;
            let mut sg = 0.0_f32;
            let mut sb = 0.0_f32;
            let mut wsum = 0.0_f32;

            for dy in -1_isize..=1 {
                let ny = y as isize + dy;
                if ny < 0 || ny >= h as isize {
                    continue;
                }
                for dx in -1_isize..=1 {
                    if dx == 0 && dy == 0 {
                        continue;
                    }
                    let nx = x as isize + dx;
                    if nx < 0 || nx >= w as isize {
                        continue;
                    }
                    let np = (ny as usize) * w + (nx as usize);
                    if filled[np] == 0 {
                        continue;
                    }
                    let wt = if dx == 0 || dy == 0 { 1.0 } else { 0.707 };
                    sr += r[np] * wt;
                    sg += g[np] * wt;
                    sb += b[np] * wt;
                    wsum += wt;
                }
            }

            if wsum > 0.0 {
                updates.push((p, sr / wsum, sg / wsum, sb / wsum));
            } else {
                next_remaining.push(p);
            }
        }

        if updates.is_empty() {
            break;
        }
        for (p, nr, ng, nb) in updates {
            filled[p] = 1;
            r[p] = nr;
            g[p] = ng;
            b[p] = nb;
        }
        remaining = next_remaining;
    }

    let passes = iterations.clamp(1, 40);
    for _ in 0..passes {
        for &p in &targets {
            let x = p % w;
            let y = p / w;
            let mut sr = 0.0_f32;
            let mut sg = 0.0_f32;
            let mut sb = 0.0_f32;
            let mut cnt = 0_u32;
            if y > 0 {
                let np = p - w;
                sr += r[np];
                sg += g[np];
                sb += b[np];
                cnt += 1;
            }
            if y + 1 < h {
                let np = p + w;
                sr += r[np];
                sg += g[np];
                sb += b[np];
                cnt += 1;
            }
            if x > 0 {
                let np = p - 1;
                sr += r[np];
                sg += g[np];
                sb += b[np];
                cnt += 1;
            }
            if x + 1 < w {
                let np = p + 1;
                sr += r[np];
                sg += g[np];
                sb += b[np];
                cnt += 1;
            }
            if cnt > 0 {
                let inv = 1.0 / (cnt as f32);
                r[p] = sr * inv;
                g[p] = sg * inv;
                b[p] = sb * inv;
            }
        }
    }

    for &p in &targets {
        rgba[p * 4] = clamp_byte(r[p]);
        rgba[p * 4 + 1] = clamp_byte(g[p]);
        rgba[p * 4 + 2] = clamp_byte(b[p]);
    }
}

/// Bilinear inverse homography warp matching TS `warpPerspectiveRgba`.
pub fn warp_perspective_slice(
    src: &[u8],
    src_w: usize,
    src_h: usize,
    dst: &mut [u8],
    dst_w: usize,
    dst_h: usize,
    h_mat: &[f64; 9],
) {
    if src_w == 0 || src_h == 0 || dst_w == 0 || dst_h == 0 {
        return;
    }
    if src.len() < src_w * src_h * 4 || dst.len() < dst_w * dst_h * 4 {
        return;
    }
    dst[..dst_w * dst_h * 4].fill(0);

    let max_sx = (src_w - 1) as f64;
    let max_sy = (src_h - 1) as f64;

    for y in 0..dst_h {
        let fy_coord = y as f64;
        for x in 0..dst_w {
            let fx_coord = x as f64;
            let denom = h_mat[6] * fx_coord + h_mat[7] * fy_coord + h_mat[8];
            if denom.abs() < 1e-9 {
                continue;
            }
            let sx = (h_mat[0] * fx_coord + h_mat[1] * fy_coord + h_mat[2]) / denom;
            let sy = (h_mat[3] * fx_coord + h_mat[4] * fy_coord + h_mat[5]) / denom;
            if sx < 0.0 || sy < 0.0 || sx > max_sx || sy > max_sy {
                continue;
            }

            let x0 = sx.floor() as usize;
            let y0 = sy.floor() as usize;
            let x1 = (x0 + 1).min(src_w - 1);
            let y1 = (y0 + 1).min(src_h - 1);
            let fx = sx - x0 as f64;
            let fy = sy - y0 as f64;

            let i00 = (y0 * src_w + x0) * 4;
            let i10 = (y0 * src_w + x1) * 4;
            let i01 = (y1 * src_w + x0) * 4;
            let i11 = (y1 * src_w + x1) * 4;
            let di = (y * dst_w + x) * 4;

            for c in 0..4 {
                let top = src[i00 + c] as f64 + (src[i10 + c] as f64 - src[i00 + c] as f64) * fx;
                let bot = src[i01 + c] as f64 + (src[i11 + c] as f64 - src[i01 + c] as f64) * fx;
                dst[di + c] = round_clamp_byte((top + (bot - top) * fy) as f32);
            }
        }
    }
}

/// Depth-guided Circle-of-Confusion portrait lens blur matching TS `applyDepthBokehRgba`.
pub fn depth_bokeh_slice(
    src: &[u8],
    depth_gray: &[u8],
    dst: &mut [u8],
    w: usize,
    h: usize,
    focal_depth: i32,
    blur_strength: i32,
) {
    let total = w * h;
    if total == 0 || src.len() < total * 4 || dst.len() < total * 4 {
        return;
    }
    let max_r = blur_strength.clamp(1, 12);

    for y in 0..h {
        for x in 0..w {
            let p = y * w + x;
            let d = if p < depth_gray.len() {
                depth_gray[p] as i32
            } else {
                128
            };
            let coc = (((d - focal_depth).abs() as f32 - 24.0) / 140.0).clamp(0.0, 1.0);
            let r = (coc * max_r as f32).round() as isize;
            let o = p * 4;
            if r <= 0 {
                dst[o..o + 4].copy_from_slice(&src[o..o + 4]);
                continue;
            }

            let mut sr = 0_u32;
            let mut sg = 0_u32;
            let mut sb = 0_u32;
            let mut cnt = 0_u32;
            let step = (r / 3).max(1);
            let mut dy = -r;
            while dy <= r {
                let ny = (y as isize + dy).clamp(0, (h - 1) as isize) as usize;
                let mut dx = -r;
                while dx <= r {
                    if dx * dx + dy * dy <= r * r {
                        let nx = (x as isize + dx).clamp(0, (w - 1) as isize) as usize;
                        let si = (ny * w + nx) * 4;
                        sr += src[si] as u32;
                        sg += src[si + 1] as u32;
                        sb += src[si + 2] as u32;
                        cnt += 1;
                    }
                    dx += step;
                }
                dy += step;
            }
            if cnt > 0 {
                dst[o] = round_clamp_byte(sr as f32 / cnt as f32);
                dst[o + 1] = round_clamp_byte(sg as f32 / cnt as f32);
                dst[o + 2] = round_clamp_byte(sb as f32 / cnt as f32);
            }
            dst[o + 3] = src[o + 3];
        }
    }
}

/// Zero-model Sobel document quad corner detector matching TS `detectDocumentQuad`.
/// Returns `[tlx, tly, trx, try, brx, bry, blx, bly, confidence_milli]`.
pub fn detect_doc_quad_slice(src: &[u8], w: usize, h: usize) -> [i32; 9] {
    let inset_x = ((w as f32 * 0.04).round() as i32).max(2);
    let inset_y = ((h as f32 * 0.04).round() as i32).max(2);
    let max_x = (w as i32 - inset_x - 1).max(inset_x + 1);
    let max_y = (h as i32 - inset_y - 1).max(inset_y + 1);
    let fallback = |conf: i32| -> [i32; 9] {
        [inset_x, inset_y, max_x, inset_y, max_x, max_y, inset_x, max_y, conf]
    };

    if w < 12 || h < 12 || src.len() < w * h * 4 {
        return fallback(0);
    }

    let scale = (96.0 / w.max(h) as f32).min(1.0);
    let sw = ((w as f32 * scale).round() as usize).max(12);
    let sh = ((h as f32 * scale).round() as usize).max(12);
    let mut luma = vec![0.0_f32; sw * sh];

    for y in 0..sh {
        let sy = (((y as f32 / sh as f32) * h as f32).floor() as usize).min(h - 1);
        for x in 0..sw {
            let sx = (((x as f32 / sw as f32) * w as f32).floor() as usize).min(w - 1);
            let i = (sy * w + sx) * 4;
            luma[y * sw + x] =
                0.299 * src[i] as f32 + 0.587 * src[i + 1] as f32 + 0.114 * src[i + 2] as f32;
        }
    }

    let mut grad = vec![0.0_f32; sw * sh];
    let mut max_grad = 0.0_f32;
    for y in 1..(sh - 1) {
        for x in 1..(sw - 1) {
            let gx = -luma[(y - 1) * sw + x - 1]
                - 2.0 * luma[y * sw + x - 1]
                - luma[(y + 1) * sw + x - 1]
                + luma[(y - 1) * sw + x + 1]
                + 2.0 * luma[y * sw + x + 1]
                + luma[(y + 1) * sw + x + 1];
            let gy = -luma[(y - 1) * sw + x - 1]
                - 2.0 * luma[(y - 1) * sw + x]
                - luma[(y - 1) * sw + x + 1]
                + luma[(y + 1) * sw + x - 1]
                + 2.0 * luma[(y + 1) * sw + x]
                + luma[(y + 1) * sw + x + 1];
            let mag = (gx * gx + gy * gy).sqrt();
            grad[y * sw + x] = mag;
            if mag > max_grad {
                max_grad = mag;
            }
        }
    }

    if max_grad < 45.0 {
        return fallback(150);
    }

    let thresh = max_grad * 0.35;
    let mut min_sum = isize::MAX;
    let mut max_sum = isize::MIN;
    let mut min_diff = isize::MAX;
    let mut max_diff = isize::MIN;
    let (mut tl, mut tr, mut br, mut bl) = (
        (1_isize, 1_isize),
        (sw as isize - 2, 1_isize),
        (sw as isize - 2, sh as isize - 2),
        (1_isize, sh as isize - 2),
    );
    let mut edge_hits = 0_usize;

    for y in 1..(sh - 1) {
        for x in 1..(sw - 1) {
            if grad[y * sw + x] < thresh {
                continue;
            }
            edge_hits += 1;
            let xi = x as isize;
            let yi = y as isize;
            let sum = xi + yi;
            let diff = xi - yi;
            if sum < min_sum {
                min_sum = sum;
                tl = (xi, yi);
            }
            if sum > max_sum {
                max_sum = sum;
                br = (xi, yi);
            }
            if diff > max_diff {
                max_diff = diff;
                tr = (xi, yi);
            }
            if diff < min_diff {
                min_diff = diff;
                bl = (xi, yi);
            }
        }
    }

    if edge_hits < 8 {
        return fallback(200);
    }

    let inv_x = w as f32 / sw as f32;
    let inv_y = h as f32 / sh as f32;
    let sx = |px: isize| ((px as f32 * inv_x).round() as i32).clamp(0, w as i32 - 1);
    let sy = |py: isize| ((py as f32 * inv_y).round() as i32).clamp(0, h as i32 - 1);

    let (tlx, tly) = (sx(tl.0), sy(tl.1));
    let (trx, try_) = (sx(tr.0), sy(tr.1));
    let (brx, bry) = (sx(br.0), sy(br.1));
    let (blx, bly) = (sx(bl.0), sy(bl.1));

    let w_span = (trx - tlx).min(brx - blx) as f32;
    let h_span = (bly - tly).min(bry - try_) as f32;
    if w_span < w as f32 * 0.2 || h_span < h as f32 * 0.2 {
        return fallback(250);
    }

    [tlx, tly, trx, try_, brx, bry, blx, bly, 850]
}

/// # Safety
/// `rgba_ptr` must cover `w*h*4` bytes and `mask_ptr` must cover `w*h` bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_inpaint_harmonic(
    rgba_ptr: *mut u8,
    mask_ptr: *const u8,
    w: usize,
    h: usize,
    iterations: usize,
) {
    if rgba_ptr.is_null() || mask_ptr.is_null() {
        return;
    }
    let rgba = unsafe { slice::from_raw_parts_mut(rgba_ptr, w * h * 4) };
    let mask = unsafe { slice::from_raw_parts(mask_ptr, w * h) };
    inpaint_harmonic_slice(rgba, mask, w, h, iterations);
}

/// # Safety
/// `src_ptr` covers `src_w*src_h*4`, `dst_ptr` covers `dst_w*dst_h*4`, `h_ptr` covers 9 `f64`s.
#[no_mangle]
pub unsafe extern "C" fn cz_warp_perspective(
    src_ptr: *const u8,
    src_w: usize,
    src_h: usize,
    dst_ptr: *mut u8,
    dst_w: usize,
    dst_h: usize,
    h_ptr: *const f64,
) {
    if src_ptr.is_null() || dst_ptr.is_null() || h_ptr.is_null() {
        return;
    }
    let src = unsafe { slice::from_raw_parts(src_ptr, src_w * src_h * 4) };
    let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, dst_w * dst_h * 4) };
    let h_slice = unsafe { slice::from_raw_parts(h_ptr, 9) };
    let h_arr: [f64; 9] = [
        h_slice[0], h_slice[1], h_slice[2], h_slice[3], h_slice[4], h_slice[5], h_slice[6],
        h_slice[7], h_slice[8],
    ];
    warp_perspective_slice(src, src_w, src_h, dst, dst_w, dst_h, &h_arr);
}

/// # Safety
/// `src_ptr` & `dst_ptr` cover `w*h*4` bytes; `depth_ptr` covers `w*h` bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_depth_bokeh(
    src_ptr: *const u8,
    depth_ptr: *const u8,
    dst_ptr: *mut u8,
    w: usize,
    h: usize,
    focal_depth: i32,
    blur_strength: i32,
) {
    if src_ptr.is_null() || depth_ptr.is_null() || dst_ptr.is_null() {
        return;
    }
    let src = unsafe { slice::from_raw_parts(src_ptr, w * h * 4) };
    let depth = unsafe { slice::from_raw_parts(depth_ptr, w * h) };
    let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, w * h * 4) };
    depth_bokeh_slice(src, depth, dst, w, h, focal_depth, blur_strength);
}

/// # Safety
/// `src_ptr` covers `w*h*4` bytes; `out_i32_ptr` covers 9 `i32`s.
#[no_mangle]
pub unsafe extern "C" fn cz_detect_doc_quad(
    src_ptr: *const u8,
    w: usize,
    h: usize,
    out_i32_ptr: *mut i32,
) {
    if src_ptr.is_null() || out_i32_ptr.is_null() {
        return;
    }
    let src = unsafe { slice::from_raw_parts(src_ptr, w * h * 4) };
    let out = unsafe { slice::from_raw_parts_mut(out_i32_ptr, 9) };
    out.copy_from_slice(&detect_doc_quad_slice(src, w, h));
}

/// Detect tight `[x, y, cw, ch]` content bounds against corner/border background color or alpha.
pub fn detect_content_bounds_slice(
    src: &[u8],
    w: usize,
    h: usize,
    threshold: u8,
) -> Option<[u32; 4]> {
    if w == 0 || h == 0 || src.len() < w * h * 4 {
        return None;
    }
    let samples = [
        0,
        (w - 1) * 4,
        ((h - 1) * w) * 4,
        ((h - 1) * w + (w - 1)) * 4,
        (w / 2) * 4,
        (((h - 1) * w) + w / 2) * 4,
    ];
    let mut transp_corners = 0_usize;
    let mut sum_r = 0_u32;
    let mut sum_g = 0_u32;
    let mut sum_b = 0_u32;
    for &idx in &samples {
        if src[idx + 3] < 16 {
            transp_corners += 1;
        }
        sum_r += src[idx] as u32;
        sum_g += src[idx + 1] as u32;
        sum_b += src[idx + 2] as u32;
    }
    let transparent_bg = transp_corners >= 3;
    let bg_r = (sum_r / 6) as i32;
    let bg_g = (sum_g / 6) as i32;
    let bg_b = (sum_b / 6) as i32;
    let thresh = threshold.max(1) as i32;

    let mut min_x = w;
    let mut min_y = h;
    let mut max_x = 0_usize;
    let mut max_y = 0_usize;
    let mut found = false;

    for y in 0..h {
        let row = &src[y * w * 4..(y + 1) * w * 4];
        for x in 0..w {
            let p = &row[x * 4..x * 4 + 4];
            let active = if transparent_bg {
                p[3] >= 16
            } else if p[3] >= 16 {
                let dr = (p[0] as i32 - bg_r).abs();
                let dg = (p[1] as i32 - bg_g).abs();
                let db = (p[2] as i32 - bg_b).abs();
                dr.max(dg).max(db) > thresh
            } else {
                false
            };
            if active {
                found = true;
                if x < min_x {
                    min_x = x;
                }
                if x > max_x {
                    max_x = x;
                }
                if y < min_y {
                    min_y = y;
                }
                if y > max_y {
                    max_y = y;
                }
            }
        }
    }

    if !found || max_x < min_x || max_y < min_y {
        return None;
    }
    Some([
        min_x as u32,
        min_y as u32,
        (max_x - min_x + 1) as u32,
        (max_y - min_y + 1) as u32,
    ])
}

/// # Safety
/// `src_ptr` covers `w*h*4` bytes; `out_rect_ptr` covers 4 `u32`s `[x, y, cw, ch]`.
#[no_mangle]
pub unsafe extern "C" fn cz_detect_content_bounds(
    src_ptr: *const u8,
    w: usize,
    h: usize,
    threshold: u8,
    out_rect_ptr: *mut u32,
) -> i32 {
    if src_ptr.is_null() || out_rect_ptr.is_null() || w == 0 || h == 0 {
        return 0;
    }
    let src = unsafe { slice::from_raw_parts(src_ptr, w * h * 4) };
    let out = unsafe { slice::from_raw_parts_mut(out_rect_ptr, 4) };
    match detect_content_bounds_slice(src, w, h, threshold) {
        Some(rect) => {
            out.copy_from_slice(&rect);
            1
        }
        None => 0,
    }
}

/// O(W*H) integral-image Sauvola adaptive document binarization in place.
pub fn sauvola_binarize_slice(
    rgba: &mut [u8],
    w: usize,
    h: usize,
    radius: usize,
    k_milli: i32,
) {
    let total = w * h;
    if total == 0 || rgba.len() < total * 4 {
        return;
    }
    let rad = radius.clamp(2, 32);
    let k = (k_milli as f64) / 1000.0;
    let stride = w + 1;
    let mut integ = vec![0.0_f64; (w + 1) * (h + 1)];
    let mut integ_sq = vec![0.0_f64; (w + 1) * (h + 1)];

    for y in 0..h {
        let mut row_s = 0.0_f64;
        let mut row_sq = 0.0_f64;
        for x in 0..w {
            let i = (y * w + x) * 4;
            let lum =
                0.299 * rgba[i] as f64 + 0.587 * rgba[i + 1] as f64 + 0.114 * rgba[i + 2] as f64;
            row_s += lum;
            row_sq += lum * lum;
            let cur = (y + 1) * stride + (x + 1);
            let up = y * stride + (x + 1);
            integ[cur] = integ[up] + row_s;
            integ_sq[cur] = integ_sq[up] + row_sq;
        }
    }

    for y in 0..h {
        let y0 = y.saturating_sub(rad);
        let y1 = (y + rad).min(h - 1);
        for x in 0..w {
            let x0 = x.saturating_sub(rad);
            let x1 = (x + rad).min(w - 1);
            let area = ((x1 - x0 + 1) * (y1 - y0 + 1)) as f64;
            let a = y0 * stride + x0;
            let b = y0 * stride + (x1 + 1);
            let c = (y1 + 1) * stride + x0;
            let d = (y1 + 1) * stride + (x1 + 1);
            let sum = integ[d] - integ[b] - integ[c] + integ[a];
            let sum_sq = integ_sq[d] - integ_sq[b] - integ_sq[c] + integ_sq[a];
            let mean = sum / area;
            let var = ((sum_sq / area) - mean * mean).max(0.0);
            let stddev = var.sqrt();
            let thresh = mean * (1.0 + k * (stddev / 128.0 - 1.0));

            let i = (y * w + x) * 4;
            let lum =
                0.299 * rgba[i] as f64 + 0.587 * rgba[i + 1] as f64 + 0.114 * rgba[i + 2] as f64;
            let val = if lum <= thresh { 0_u8 } else { 255_u8 };
            rgba[i] = val;
            rgba[i + 1] = val;
            rgba[i + 2] = val;
        }
    }
}

/// # Safety
/// `rgba_ptr` covers `w*h*4` bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_sauvola_binarize(
    rgba_ptr: *mut u8,
    w: usize,
    h: usize,
    radius: usize,
    k_milli: i32,
) {
    if rgba_ptr.is_null() || w == 0 || h == 0 {
        return;
    }
    let rgba = unsafe { slice::from_raw_parts_mut(rgba_ptr, w * h * 4) };
    sauvola_binarize_slice(rgba, w, h, radius, k_milli);
}
