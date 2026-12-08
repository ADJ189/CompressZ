use core::slice;

use crate::resample::round_clamp_byte;

#[inline]
fn clamp01(v: f32) -> f32 {
    v.clamp(0.0, 1.0)
}

/// Separable Gaussian or Box blur matching TS `separablyBlur`.
pub fn blur_rgba_slice(src: &[u8], dst: &mut [u8], w: usize, h: usize, radius: f32, gaussian: bool) {
    let total = w * h;
    if total == 0 || src.len() < total * 4 || dst.len() < total * 4 {
        return;
    }
    let r = (radius.round() as isize).clamp(1, 24) as usize;
    let k_size = r * 2 + 1;
    let mut kernel = vec![0.0_f32; k_size];
    let sigma = (r as f32 * 0.5).max(0.5);
    let mut k_sum = 0.0_f32;
    for (i, slot) in kernel.iter_mut().enumerate().take(k_size) {
        let d = i as isize - r as isize;
        let wt = if gaussian {
            (-(d * d) as f32 / (2.0 * sigma * sigma)).exp()
        } else {
            1.0
        };
        *slot = wt;
        k_sum += wt;
    }
    for k in &mut kernel {
        *k /= k_sum;
    }

    let mut tmp = vec![0.0_f32; total * 4];
    for y in 0..h {
        let row_off = y * w;
        for x in 0..w {
            let mut ar = 0.0_f32;
            let mut ag = 0.0_f32;
            let mut ab = 0.0_f32;
            let mut aa = 0.0_f32;
            for (ki, &wt) in kernel.iter().enumerate() {
                let k = ki as isize - r as isize;
                let sx = (x as isize + k).clamp(0, (w - 1) as isize) as usize;
                let idx = (row_off + sx) * 4;
                ar += src[idx] as f32 * wt;
                ag += src[idx + 1] as f32 * wt;
                ab += src[idx + 2] as f32 * wt;
                aa += src[idx + 3] as f32 * wt;
            }
            let o = (row_off + x) * 4;
            tmp[o] = ar;
            tmp[o + 1] = ag;
            tmp[o + 2] = ab;
            tmp[o + 3] = aa;
        }
    }

    for y in 0..h {
        for x in 0..w {
            let mut ar = 0.0_f32;
            let mut ag = 0.0_f32;
            let mut ab = 0.0_f32;
            let mut aa = 0.0_f32;
            for (ki, &wt) in kernel.iter().enumerate() {
                let k = ki as isize - r as isize;
                let sy = (y as isize + k).clamp(0, (h - 1) as isize) as usize;
                let idx = (sy * w + x) * 4;
                ar += tmp[idx] * wt;
                ag += tmp[idx + 1] * wt;
                ab += tmp[idx + 2] * wt;
                aa += tmp[idx + 3] * wt;
            }
            let o = (y * w + x) * 4;
            dst[o] = round_clamp_byte(ar);
            dst[o + 1] = round_clamp_byte(ag);
            dst[o + 2] = round_clamp_byte(ab);
            dst[o + 3] = round_clamp_byte(aa);
        }
    }
}

/// Kuwahara painterly filter (`oil_levels == 0`) or Oil Paint quantize (`oil_levels > 0`).
pub fn kuwahara_rgba_slice(src: &[u8], dst: &mut [u8], w: usize, h: usize, radius: usize, oil_levels: usize) {
    let total = w * h;
    if total == 0 || src.len() < total * 4 || dst.len() < total * 4 {
        return;
    }
    let r = radius.clamp(1, 5) as isize;
    let quads = [
        (-r, 0, -r, 0),
        (0, r, -r, 0),
        (-r, 0, 0, r),
        (0, r, 0, r),
    ];

    for y in 0..h {
        for x in 0..w {
            let base = (y * w + x) * 4;
            let mut best_var = f32::INFINITY;
            let mut best_r = src[base] as f32;
            let mut best_g = src[base + 1] as f32;
            let mut best_b = src[base + 2] as f32;

            for &(x0, x1, y0, y1) in &quads {
                let mut sr = 0.0_f32;
                let mut sg = 0.0_f32;
                let mut sb = 0.0_f32;
                let mut sl = 0.0_f32;
                let mut sl2 = 0.0_f32;
                let mut cnt = 0_u32;
                for dy in y0..=y1 {
                    let yy = (y as isize + dy).clamp(0, (h - 1) as isize) as usize;
                    for dx in x0..=x1 {
                        let xx = (x as isize + dx).clamp(0, (w - 1) as isize) as usize;
                        let idx = (yy * w + xx) * 4;
                        let rv = src[idx] as f32;
                        let gv = src[idx + 1] as f32;
                        let bv = src[idx + 2] as f32;
                        let lum = 0.299 * rv + 0.587 * gv + 0.114 * bv;
                        sr += rv;
                        sg += gv;
                        sb += bv;
                        sl += lum;
                        sl2 += lum * lum;
                        cnt += 1;
                    }
                }
                let fcnt = cnt as f32;
                let mean = sl / fcnt;
                let variance = sl2 / fcnt - mean * mean;
                if variance < best_var {
                    best_var = variance;
                    best_r = sr / fcnt;
                    best_g = sg / fcnt;
                    best_b = sb / fcnt;
                }
            }

            if oil_levels > 0 {
                let q = 255.0 / oil_levels as f32;
                dst[base] = round_clamp_byte((best_r / q).round() * q);
                dst[base + 1] = round_clamp_byte((best_g / q).round() * q);
                dst[base + 2] = round_clamp_byte((best_b / q).round() * q);
            } else {
                dst[base] = round_clamp_byte(best_r);
                dst[base + 1] = round_clamp_byte(best_g);
                dst[base + 2] = round_clamp_byte(best_b);
            }
            dst[base + 3] = src[base + 3];
        }
    }
}

/// Edge & Emboss convolution (`mode`: 0=Sobel, 1=Laplacian, 2=Emboss).
pub fn edge_emboss_rgba_slice(src: &[u8], dst: &mut [u8], w: usize, h: usize, mode: u32, intensity: f32) {
    let total = w * h;
    if total == 0 || src.len() < total * 4 || dst.len() < total * 4 {
        return;
    }
    let mut luma = vec![0.0_f32; total];
    for (i, slot) in luma.iter_mut().enumerate().take(total) {
        let j = i * 4;
        *slot = 0.299 * src[j] as f32 + 0.587 * src[j + 1] as f32 + 0.114 * src[j + 2] as f32;
    }
    let mix = if mode == 2 {
        clamp01(intensity * 0.5)
    } else {
        clamp01(intensity)
    };
    let get_l = |x: isize, y: isize| -> f32 {
        let cx = x.clamp(0, (w - 1) as isize) as usize;
        let cy = y.clamp(0, (h - 1) as isize) as usize;
        luma[cy * w + cx]
    };

    for y in 0..h {
        let yi = y as isize;
        for x in 0..w {
            let xi = x as isize;
            let i = (y * w + x) * 4;
            let edge = match mode {
                0 => {
                    let gx = -get_l(xi - 1, yi - 1)
                        - 2.0 * get_l(xi - 1, yi)
                        - get_l(xi - 1, yi + 1)
                        + get_l(xi + 1, yi - 1)
                        + 2.0 * get_l(xi + 1, yi)
                        + get_l(xi + 1, yi + 1);
                    let gy = -get_l(xi - 1, yi - 1)
                        - 2.0 * get_l(xi, yi - 1)
                        - get_l(xi + 1, yi - 1)
                        + get_l(xi - 1, yi + 1)
                        + 2.0 * get_l(xi, yi + 1)
                        + get_l(xi + 1, yi + 1);
                    (gx * gx + gy * gy).sqrt().min(255.0)
                }
                1 => {
                    let lap = 4.0 * get_l(xi, yi)
                        - get_l(xi - 1, yi)
                        - get_l(xi + 1, yi)
                        - get_l(xi, yi - 1)
                        - get_l(xi, yi + 1);
                    (lap.abs() * 2.2).min(255.0)
                }
                _ => {
                    let e = 128.0
                        + (-2.0 * get_l(xi - 1, yi - 1)
                            - get_l(xi, yi - 1)
                            - get_l(xi - 1, yi)
                            + get_l(xi + 1, yi)
                            + get_l(xi, yi + 1)
                            + 2.0 * get_l(xi + 1, yi + 1))
                            * intensity;
                    e.clamp(0.0, 255.0)
                }
            };

            dst[i] = round_clamp_byte(src[i] as f32 + (edge - src[i] as f32) * mix);
            dst[i + 1] = round_clamp_byte(src[i + 1] as f32 + (edge - src[i + 1] as f32) * mix);
            dst[i + 2] = round_clamp_byte(src[i + 2] as f32 + (edge - src[i + 2] as f32) * mix);
            dst[i + 3] = src[i + 3];
        }
    }
}

/// Apply 3D `.cube` LUT via trilinear interpolation in place.
pub fn apply_cube_lut_slice(
    rgba: &mut [u8],
    lut: &[f32],
    size: usize,
    dom_min: [f32; 3],
    dom_max: [f32; 3],
    strength: f32,
) {
    if size < 2 || lut.len() < size * size * size * 3 {
        return;
    }
    let max_idx = (size - 1) as f32;
    let mix = clamp01(strength);
    let span_r = if (dom_max[0] - dom_min[0]).abs() > 1e-9 {
        dom_max[0] - dom_min[0]
    } else {
        1.0
    };
    let span_g = if (dom_max[1] - dom_min[1]).abs() > 1e-9 {
        dom_max[1] - dom_min[1]
    } else {
        1.0
    };
    let span_b = if (dom_max[2] - dom_min[2]).abs() > 1e-9 {
        dom_max[2] - dom_min[2]
    } else {
        1.0
    };

    let sample = |ri: usize, gi: usize, bi: usize, ch: usize| -> f32 {
        lut[((bi * size + gi) * size + ri) * 3 + ch]
    };

    let max_i = size - 1;
    let (pixels, _) = rgba.as_chunks_mut::<4>();
    for px in pixels {
        let sr = px[0] as f32 / 255.0;
        let sg = px[1] as f32 / 255.0;
        let sb = px[2] as f32 / 255.0;
        let fr = clamp01((sr - dom_min[0]) / span_r) * max_idx;
        let fg = clamp01((sg - dom_min[1]) / span_g) * max_idx;
        let fb = clamp01((sb - dom_min[2]) / span_b) * max_idx;

        let r0 = fr.floor() as usize;
        let g0 = fg.floor() as usize;
        let b0 = fb.floor() as usize;
        let r1 = (r0 + 1).min(max_i);
        let g1 = (g0 + 1).min(max_i);
        let b1 = (b0 + 1).min(max_i);
        let dr = fr - r0 as f32;
        let dg = fg - g0 as f32;
        let db = fb - b0 as f32;

        let orig = [sr, sg, sb];
        for ch in 0..3 {
            let c000 = sample(r0, g0, b0, ch);
            let c100 = sample(r1, g0, b0, ch);
            let c010 = sample(r0, g1, b0, ch);
            let c110 = sample(r1, g1, b0, ch);
            let c001 = sample(r0, g0, b1, ch);
            let c101 = sample(r1, g0, b1, ch);
            let c011 = sample(r0, g1, b1, ch);
            let c111 = sample(r1, g1, b1, ch);

            let c00 = c000 + (c100 - c000) * dr;
            let c10 = c010 + (c110 - c010) * dr;
            let c01 = c001 + (c101 - c001) * dr;
            let c11 = c011 + (c111 - c011) * dr;
            let c0 = c00 + (c10 - c00) * dg;
            let c1 = c01 + (c11 - c01) * dg;
            let mapped = c0 + (c1 - c0) * db;
            px[ch] = round_clamp_byte((orig[ch] + (mapped - orig[ch]) * mix) * 255.0);
        }
    }
}

/// # Safety
/// Pointers must cover `w*h*4` bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_blur_rgba(
    src_ptr: *const u8,
    dst_ptr: *mut u8,
    w: usize,
    h: usize,
    radius: f32,
    gaussian: u32,
) {
    if src_ptr.is_null() || dst_ptr.is_null() {
        return;
    }
    let len = w * h * 4;
    let src = unsafe { slice::from_raw_parts(src_ptr, len) };
    let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, len) };
    blur_rgba_slice(src, dst, w, h, radius, gaussian != 0);
}

/// # Safety
/// Pointers must cover `w*h*4` bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_kuwahara_rgba(
    src_ptr: *const u8,
    dst_ptr: *mut u8,
    w: usize,
    h: usize,
    radius: usize,
    oil_levels: usize,
) {
    if src_ptr.is_null() || dst_ptr.is_null() {
        return;
    }
    let len = w * h * 4;
    let src = unsafe { slice::from_raw_parts(src_ptr, len) };
    let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, len) };
    kuwahara_rgba_slice(src, dst, w, h, radius, oil_levels);
}

/// # Safety
/// Pointers must cover `w*h*4` bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_edge_emboss_rgba(
    src_ptr: *const u8,
    dst_ptr: *mut u8,
    w: usize,
    h: usize,
    mode: u32,
    intensity: f32,
) {
    if src_ptr.is_null() || dst_ptr.is_null() {
        return;
    }
    let len = w * h * 4;
    let src = unsafe { slice::from_raw_parts(src_ptr, len) };
    let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, len) };
    edge_emboss_rgba_slice(src, dst, w, h, mode, intensity);
}

/// # Safety
/// `rgba_ptr` must cover `byte_len` bytes, `lut_ptr` must cover `lut_size^3 * 3` floats,
/// and `dom_bounds_ptr` must cover 6 floats (`[minR, minG, minB, maxR, maxG, maxB]`).
#[no_mangle]
pub unsafe extern "C" fn cz_apply_cube_lut(
    rgba_ptr: *mut u8,
    byte_len: usize,
    lut_ptr: *const f32,
    lut_size: usize,
    dom_bounds_ptr: *const f32,
    strength: f32,
) {
    if rgba_ptr.is_null() || lut_ptr.is_null() || dom_bounds_ptr.is_null() || lut_size < 2 {
        return;
    }
    let rgba = unsafe { slice::from_raw_parts_mut(rgba_ptr, byte_len) };
    let lut = unsafe { slice::from_raw_parts(lut_ptr, lut_size * lut_size * lut_size * 3) };
    let bounds = unsafe { slice::from_raw_parts(dom_bounds_ptr, 6) };
    apply_cube_lut_slice(
        rgba,
        lut,
        lut_size,
        [bounds[0], bounds[1], bounds[2]],
        [bounds[3], bounds[4], bounds[5]],
        strength,
    );
}

/// Fast visual complexity analyzer over a bounded `<=96x96` sample grid:
/// returns `[edge_density, alpha_ratio, color_diversity, flat_ui_score]`.
pub fn analyze_content_complexity_slice(src: &[u8], w: usize, h: usize) -> [f32; 4] {
    if w == 0 || h == 0 || src.len() < w * h * 4 {
        return [0.0; 4];
    }
    let scale = (96.0 / w.max(h) as f32).min(1.0);
    let sw = ((w as f32 * scale).round() as usize).max(4);
    let sh = ((h as f32 * scale).round() as usize).max(4);
    let total = sw * sh;
    let mut luma = vec![0.0_f32; total];
    let mut seen = [0_u64; 64]; // 4096-bit 4-bit-per-channel color occupancy bitmap
    let mut alpha_hits = 0_usize;

    for y in 0..sh {
        let sy = (((y as f32 + 0.5) * h as f32 / sh as f32).floor() as usize).min(h - 1);
        for x in 0..sw {
            let sx = (((x as f32 + 0.5) * w as f32 / sw as f32).floor() as usize).min(w - 1);
            let i = (sy * w + sx) * 4;
            let r = src[i];
            let g = src[i + 1];
            let b = src[i + 2];
            let a = src[i + 3];
            if a < 250 {
                alpha_hits += 1;
            }
            luma[y * sw + x] = 0.299 * r as f32 + 0.587 * g as f32 + 0.114 * b as f32;
            let q = (((r as usize >> 4) << 8) | ((g as usize >> 4) << 4) | (b as usize >> 4)) & 4095;
            seen[q >> 6] |= 1_u64 << (q & 63);
        }
    }

    let unique_buckets: u32 = seen.iter().map(|w| w.count_ones()).sum();
    let color_diversity = (unique_buckets as f32 / total.min(512) as f32).clamp(0.0, 1.0);
    let alpha_ratio = alpha_hits as f32 / total as f32;

    let mut edge_hits = 0_usize;
    let mut inner_count = 0_usize;
    for y in 1..(sh - 1) {
        for x in 1..(sw - 1) {
            let gx = (luma[y * sw + x + 1] - luma[y * sw + x - 1]).abs();
            let gy = (luma[(y + 1) * sw + x] - luma[(y - 1) * sw + x]).abs();
            if gx + gy > 42.0 {
                edge_hits += 1;
            }
            inner_count += 1;
        }
    }
    let edge_density = if inner_count > 0 {
        edge_hits as f32 / inner_count as f32
    } else {
        0.0
    };

    // Flat UI screenshots / graphics: low color diversity (or transparency) relative to photos.
    let flat_score = ((1.0 - color_diversity) * 0.72 + (alpha_ratio > 0.02) as u8 as f32 * 0.28)
        .clamp(0.0, 1.0);
    [edge_density, alpha_ratio, color_diversity, flat_score]
}

/// # Safety
/// `src_ptr` covers `w*h*4` bytes; `out_f32_ptr` covers 4 `f32`s.
#[no_mangle]
pub unsafe extern "C" fn cz_analyze_content_complexity(
    src_ptr: *const u8,
    w: usize,
    h: usize,
    out_f32_ptr: *mut f32,
) -> i32 {
    if src_ptr.is_null() || out_f32_ptr.is_null() || w == 0 || h == 0 {
        return 0;
    }
    let src = unsafe { slice::from_raw_parts(src_ptr, w * h * 4) };
    let out = unsafe { slice::from_raw_parts_mut(out_f32_ptr, 4) };
    out.copy_from_slice(&analyze_content_complexity_slice(src, w, h));
    1
}
