use core::slice;

/// Allocate `len` bytes in WASM linear memory for host writes and return pointer.
#[no_mangle]
pub extern "C" fn cz_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return core::ptr::null_mut();
    }
    let mut buf = Vec::<u8>::with_capacity(len);
    let ptr = buf.as_mut_ptr();
    core::mem::forget(buf);
    ptr
}

/// Free buffer previously allocated by `cz_alloc`.
///
/// # Safety
/// `ptr` must have been returned by `cz_alloc(len)` and not previously freed.
#[no_mangle]
pub unsafe extern "C" fn cz_free(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    drop(unsafe { Vec::from_raw_parts(ptr, 0, len) });
}

#[inline]
fn clamp_byte(v: f32) -> u8 {
    if v <= 0.0 {
        0
    } else if v >= 255.0 {
        255
    } else {
        (v + 0.5) as u8
    }
}

#[inline]
fn lanczos3_weight(x: f32) -> f32 {
    let ax = x.abs();
    if ax < 1e-6 {
        return 1.0;
    }
    if ax >= 3.0 {
        return 0.0;
    }
    let px = core::f32::consts::PI * ax;
    let px3 = px / 3.0;
    (px.sin() / px) * (px3.sin() / px3)
}

/// Pure-Rust separable Lanczos-3 RGBA resampler operating on tightly packed RGBA slices.
pub fn resample_lanczos3_slice(
    src: &[u8],
    src_w: usize,
    src_h: usize,
    dst: &mut [u8],
    dst_w: usize,
    dst_h: usize,
) {
    if src_w == 0 || src_h == 0 || dst_w == 0 || dst_h == 0 {
        return;
    }
    if src.len() < src_w * src_h * 4 || dst.len() < dst_w * dst_h * 4 {
        return;
    }

    let tmp_len = dst_w * src_h * 4;
    let mut tmp = vec![0.0_f32; tmp_len];

    let scale_x = src_w as f32 / dst_w as f32;
    let support_x = 3.0 * scale_x.max(1.0);
    let inv_scale_x = if scale_x > 1.0 { 1.0 / scale_x } else { 1.0 };

    for dx in 0..dst_w {
        let center = (dx as f32 + 0.5) * scale_x - 0.5;
        let x0 = (center - support_x).ceil().max(0.0) as isize;
        let x1 = (center + support_x).floor().min((src_w - 1) as f32) as isize;
        let count = (x1 - x0 + 1).max(0) as usize;
        let mut weights = Vec::with_capacity(count);
        let mut w_sum = 0.0_f32;
        for sx in x0..=x1 {
            let wt = lanczos3_weight((sx as f32 - center) * inv_scale_x);
            weights.push(wt);
            w_sum += wt;
        }
        if w_sum == 0.0 {
            w_sum = 1.0;
        }

        for y in 0..src_h {
            let mut ar = 0.0_f32;
            let mut ag = 0.0_f32;
            let mut ab = 0.0_f32;
            let mut aa = 0.0_f32;
            let row_off = y * src_w;
            for (k, &wt) in weights.iter().enumerate() {
                let sx = (x0 as usize) + k;
                let si = (row_off + sx) * 4;
                ar += src[si] as f32 * wt;
                ag += src[si + 1] as f32 * wt;
                ab += src[si + 2] as f32 * wt;
                aa += src[si + 3] as f32 * wt;
            }
            let di = (y * dst_w + dx) * 4;
            tmp[di] = ar / w_sum;
            tmp[di + 1] = ag / w_sum;
            tmp[di + 2] = ab / w_sum;
            tmp[di + 3] = aa / w_sum;
        }
    }

    let scale_y = src_h as f32 / dst_h as f32;
    let support_y = 3.0 * scale_y.max(1.0);
    let inv_scale_y = if scale_y > 1.0 { 1.0 / scale_y } else { 1.0 };

    for dy in 0..dst_h {
        let center = (dy as f32 + 0.5) * scale_y - 0.5;
        let y0 = (center - support_y).ceil().max(0.0) as isize;
        let y1 = (center + support_y).floor().min((src_h - 1) as f32) as isize;
        let count = (y1 - y0 + 1).max(0) as usize;
        let mut weights = Vec::with_capacity(count);
        let mut w_sum = 0.0_f32;
        for sy in y0..=y1 {
            let wt = lanczos3_weight((sy as f32 - center) * inv_scale_y);
            weights.push(wt);
            w_sum += wt;
        }
        if w_sum == 0.0 {
            w_sum = 1.0;
        }

        for dx in 0..dst_w {
            let mut ar = 0.0_f32;
            let mut ag = 0.0_f32;
            let mut ab = 0.0_f32;
            let mut aa = 0.0_f32;
            for (k, &wt) in weights.iter().enumerate() {
                let sy = (y0 as usize) + k;
                let si = (sy * dst_w + dx) * 4;
                ar += tmp[si] * wt;
                ag += tmp[si + 1] * wt;
                ab += tmp[si + 2] * wt;
                aa += tmp[si + 3] * wt;
            }
            let di = (dy * dst_w + dx) * 4;
            dst[di] = clamp_byte(ar / w_sum);
            dst[di + 1] = clamp_byte(ag / w_sum);
            dst[di + 2] = clamp_byte(ab / w_sum);
            dst[di + 3] = clamp_byte(aa / w_sum);
        }
    }
}

/// # Safety
/// Pointers must point to valid RGBA buffers of `src_w*src_h*4` and `dst_w*dst_h*4` bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_resample_lanczos3(
    src_ptr: *const u8,
    src_w: usize,
    src_h: usize,
    dst_ptr: *mut u8,
    dst_w: usize,
    dst_h: usize,
) {
    if src_ptr.is_null() || dst_ptr.is_null() {
        return;
    }
    let src = unsafe { slice::from_raw_parts(src_ptr, src_w * src_h * 4) };
    let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, dst_w * dst_h * 4) };
    resample_lanczos3_slice(src, src_w, src_h, dst, dst_w, dst_h);
}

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

/// Serpentine Floyd-Steinberg error-diffusion dithering in place.
pub fn dither_floyd_steinberg_slice(rgba: &mut [u8], w: usize, h: usize, levels: usize, grayscale: bool) {
    let total = w * h;
    if total == 0 || rgba.len() < total * 4 {
        return;
    }
    let lv = levels.clamp(2, 16) as f32;
    let step = 255.0 / (lv - 1.0);
    let channels = if grayscale { 1 } else { 3 };
    let mut work = vec![0.0_f32; total * 3];

    for p in 0..total {
        let i = p * 4;
        if grayscale {
            let l = 0.299 * rgba[i] as f32 + 0.587 * rgba[i + 1] as f32 + 0.114 * rgba[i + 2] as f32;
            work[p * 3] = l;
            work[p * 3 + 1] = l;
            work[p * 3 + 2] = l;
        } else {
            work[p * 3] = rgba[i] as f32;
            work[p * 3 + 1] = rgba[i + 1] as f32;
            work[p * 3 + 2] = rgba[i + 2] as f32;
        }
    }

    for y in 0..h {
        let rev = y % 2 == 1;
        let dir: isize = if rev { -1 } else { 1 };
        for xi in 0..w {
            let x = if rev { w - 1 - xi } else { xi };
            let i3 = (y * w + x) * 3;
            for ch in 0..channels {
                let old_val = work[i3 + ch].clamp(0.0, 255.0);
                let new_val = ((old_val / step).round() * step).clamp(0.0, 255.0);
                let err = old_val - new_val;
                work[i3 + ch] = new_val;

                let taps: [(isize, isize, f32); 4] = [
                    (1, 0, 7.0 / 16.0),
                    (-1, 1, 3.0 / 16.0),
                    (0, 1, 5.0 / 16.0),
                    (1, 1, 1.0 / 16.0),
                ];
                for (tdx, tdy, wt) in taps {
                    let nx = x as isize + tdx * dir;
                    let ny = y as isize + tdy;
                    if nx >= 0 && nx < w as isize && ny >= 0 && ny < h as isize {
                        work[(ny as usize * w + nx as usize) * 3 + ch] += err * wt;
                    }
                }
            }

            let i4 = (y * w + x) * 4;
            if grayscale {
                let v = clamp_byte(work[i3]);
                rgba[i4] = v;
                rgba[i4 + 1] = v;
                rgba[i4 + 2] = v;
            } else {
                rgba[i4] = clamp_byte(work[i3]);
                rgba[i4 + 1] = clamp_byte(work[i3 + 1]);
                rgba[i4 + 2] = clamp_byte(work[i3 + 2]);
            }
        }
    }
}

/// # Safety
/// `rgba_ptr` must cover `w*h*4` bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_dither_floyd_steinberg(
    rgba_ptr: *mut u8,
    w: usize,
    h: usize,
    levels: usize,
    grayscale: u32,
) {
    if rgba_ptr.is_null() {
        return;
    }
    let rgba = unsafe { slice::from_raw_parts_mut(rgba_ptr, w * h * 4) };
    dither_floyd_steinberg_slice(rgba, w, h, levels, grayscale != 0);
}

/// Computes 256-bin R, G, B, and BT.601 Luma histograms in a single pass.
/// Output buffer length must be 1024 `u32` elements (`[R(256), G(256), B(256), Luma(256)]`).
pub fn histogram_rgba_slice(rgba: &[u8], out_bins: &mut [u32]) {
    if out_bins.len() < 1024 {
        return;
    }
    out_bins[..1024].fill(0);
    let (pixels, _) = rgba.as_chunks::<4>();
    for px in pixels {
        let r = px[0] as usize;
        let g = px[1] as usize;
        let b = px[2] as usize;
        let l = (0.299 * px[0] as f32 + 0.587 * px[1] as f32 + 0.114 * px[2] as f32)
            .round()
            .clamp(0.0, 255.0) as usize;
        out_bins[r] += 1;
        out_bins[256 + g] += 1;
        out_bins[512 + b] += 1;
        out_bins[768 + l] += 1;
    }
}

/// # Safety
/// `rgba_ptr` must cover `byte_len` bytes and `out_bins_ptr` must cover 1024 `u32` words.
#[no_mangle]
pub unsafe extern "C" fn cz_histogram_rgba(
    rgba_ptr: *const u8,
    byte_len: usize,
    out_bins_ptr: *mut u32,
) {
    if rgba_ptr.is_null() || out_bins_ptr.is_null() {
        return;
    }
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, byte_len) };
    let out_bins = unsafe { slice::from_raw_parts_mut(out_bins_ptr, 1024) };
    histogram_rgba_slice(rgba, out_bins);
}

/// Computes a 64-bit perceptual difference hash (`dHash`) matching TS `computeDHash64()` bit-for-bit.
pub fn dhash64_slice(rgba: &[u8], w: usize, h: usize) -> u64 {
    if w == 0 || h == 0 || rgba.len() < w * h * 4 {
        return 0;
    }
    const GW: usize = 9;
    const GH: usize = 8;
    let mut grid = [0.0_f64; GW * GH];

    for y in 0..GH {
        let sy = ((((y as f64 + 0.5) / GH as f64) * h as f64).floor() as usize).min(h - 1);
        for x in 0..GW {
            let sx = ((((x as f64 + 0.5) / GW as f64) * w as f64).floor() as usize).min(w - 1);
            let idx = (sy * w + sx) * 4;
            grid[y * GW + x] =
                0.299 * rgba[idx] as f64 + 0.587 * rgba[idx + 1] as f64 + 0.114 * rgba[idx + 2] as f64;
        }
    }

    let mut hash = 0_u64;
    let mut bit = 0_u32;
    for y in 0..GH {
        for x in 0..8 {
            if grid[y * GW + x] > grid[y * GW + x + 1] {
                hash |= 1_u64 << bit;
            }
            bit += 1;
        }
    }
    hash
}

/// # Safety
/// `rgba_ptr` must cover `w*h*4` bytes and `out_words` must point to 2 `u32` words `[lo, hi]`.
#[no_mangle]
pub unsafe extern "C" fn cz_dhash64(rgba_ptr: *const u8, w: usize, h: usize, out_words: *mut u32) {
    if rgba_ptr.is_null() || out_words.is_null() {
        return;
    }
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, w * h * 4) };
    let h64 = dhash64_slice(rgba, w, h);
    let words = unsafe { slice::from_raw_parts_mut(out_words, 2) };
    words[0] = (h64 & 0xffff_ffff) as u32;
    words[1] = (h64 >> 32) as u32;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_lanczos3_preserves_solid_color() {
        let src = [42_u8, 128, 210, 255].repeat(8 * 8);
        let mut dst = vec![0_u8; 4 * 4 * 4];
        resample_lanczos3_slice(&src, 8, 8, &mut dst, 4, 4);
        for px in dst.chunks_exact(4) {
            assert_eq!(px, [42, 128, 210, 255]);
        }
    }

    #[test]
    fn test_inpaint_fills_hole() {
        let mut rgba = [60_u8, 140, 220, 255].repeat(16 * 16);
        let mut mask = vec![0_u8; 16 * 16];
        for y in 6..=9 {
            for x in 6..=9 {
                let p = y * 16 + x;
                rgba[p * 4] = 255;
                rgba[p * 4 + 1] = 0;
                rgba[p * 4 + 2] = 255;
                mask[p] = 1;
            }
        }
        inpaint_harmonic_slice(&mut rgba, &mask, 16, 16, 20);
        let center = (7 * 16 + 7) * 4;
        assert!((rgba[center] as i32 - 60).abs() <= 2);
        assert!((rgba[center + 1] as i32 - 140).abs() <= 2);
        assert!((rgba[center + 2] as i32 - 220).abs() <= 2);
    }

    #[test]
    fn test_dither_binary_and_histogram_sum() {
        let mut rgba = Vec::with_capacity(16 * 16 * 4);
        for i in 0..(16 * 16) {
            let v = (i % 256) as u8;
            rgba.extend_from_slice(&[v, v, v, 255]);
        }
        let mut bins = vec![0_u32; 1024];
        histogram_rgba_slice(&rgba, &mut bins);
        let sum_r: u32 = bins[0..256].iter().sum();
        assert_eq!(sum_r, 256);

        dither_floyd_steinberg_slice(&mut rgba, 16, 16, 2, true);
        let (pixels, _) = rgba.as_chunks::<4>();
    for px in pixels {
            assert!(px[0] == 0 || px[0] == 255);
        }
    }

    #[test]
    fn test_dhash64_gradient() {
        let mut rgba = Vec::with_capacity(18 * 16 * 4);
        for _y in 0..16 {
            for x in 0..18 {
                let g = (x * 14) as u8;
                rgba.extend_from_slice(&[g, g, g, 255]);
            }
        }
        // Strictly increasing left->right means left > right is always false -> 0
        assert_eq!(dhash64_slice(&rgba, 18, 16), 0);
    }
}
