use core::slice;

use crate::resample::round_clamp_byte;

const SSIM_C1: f64 = (0.01 * 255.0) * (0.01 * 255.0);
const SSIM_C2: f64 = (0.03 * 255.0) * (0.03 * 255.0);

fn sample_luma_grid(rgba: &[u8], w: usize, h: usize, max_side: usize) -> Vec<f32> {
    let scale = (max_side as f64 / w.max(h) as f64).min(1.0);
    let sw = ((w as f64 * scale).round() as usize).max(1);
    let sh = ((h as f64 * scale).round() as usize).max(1);
    let mut out = vec![0.0_f32; sw * sh];
    for y in 0..sh {
        let sy = ((((y as f64 + 0.5) * h as f64) / sh as f64).floor() as usize).min(h - 1);
        for x in 0..sw {
            let sx = ((((x as f64 + 0.5) * w as f64) / sw as f64).floor() as usize).min(w - 1);
            let i = (sy * w + sx) * 4;
            out[y * sw + x] =
                0.2126 * rgba[i] as f32 + 0.7152 * rgba[i + 1] as f32 + 0.0722 * rgba[i + 2] as f32;
        }
    }
    out
}

pub fn compute_ssim_luma(a: &[f32], b: &[f32]) -> f64 {
    if a.is_empty() || a.len() != b.len() {
        return 0.0;
    }
    let n = a.len() as f64;
    let mut sum_a = 0.0_f64;
    let mut sum_b = 0.0_f64;
    for i in 0..a.len() {
        sum_a += a[i] as f64;
        sum_b += b[i] as f64;
    }
    let mean_a = sum_a / n;
    let mean_b = sum_b / n;

    let mut var_a = 0.0_f64;
    let mut var_b = 0.0_f64;
    let mut cov = 0.0_f64;
    for i in 0..a.len() {
        let da = a[i] as f64 - mean_a;
        let db = b[i] as f64 - mean_b;
        var_a += da * da;
        var_b += db * db;
        cov += da * db;
    }
    var_a /= n;
    var_b /= n;
    cov /= n;

    let num = (2.0 * mean_a * mean_b + SSIM_C1) * (2.0 * cov + SSIM_C2);
    let den = (mean_a * mean_a + mean_b * mean_b + SSIM_C1) * (var_a + var_b + SSIM_C2);
    if !den.is_finite() || den <= f64::EPSILON {
        return 1.0;
    }
    (num / den).clamp(-1.0, 1.0)
}

/// Computes `[ssim, psnr, mae, rmse, ae_percent]` across two RGBA buffers.
pub fn compare_metrics_slice(a: &[u8], b: &[u8], w: usize, h: usize) -> [f64; 5] {
    let pixel_count = w * h;
    let needed = pixel_count * 4;
    if pixel_count == 0 || a.len() < needed || b.len() < needed {
        return [0.0; 5];
    }

    let mut sum_abs = 0_u64;
    let mut sum_sq = 0_u64;
    let mut changed = 0_u64;

    let (pa, _) = a[..needed].as_chunks::<4>();
    let (pb, _) = b[..needed].as_chunks::<4>();
    for (ca, cb) in pa.iter().zip(pb.iter()) {
        let dr = (ca[0] as i32 - cb[0] as i32).unsigned_abs() as u64;
        let dg = (ca[1] as i32 - cb[1] as i32).unsigned_abs() as u64;
        let db = (ca[2] as i32 - cb[2] as i32).unsigned_abs() as u64;
        sum_abs += dr + dg + db;
        sum_sq += dr * dr + dg * dg + db * db;
        if (dr | dg | db) != 0 {
            changed += 1;
        }
    }

    let channel_count = (pixel_count * 3) as f64;
    let mae = sum_abs as f64 / channel_count;
    let mse = sum_sq as f64 / channel_count;
    let rmse = mse.sqrt();
    let psnr = if mse == 0.0 {
        f64::INFINITY
    } else {
        20.0 * (255.0 / rmse).log10()
    };
    let ae_percent = (changed as f64 / pixel_count as f64) * 100.0;

    let luma_a = sample_luma_grid(a, w, h, 96);
    let luma_b = sample_luma_grid(b, w, h, 96);
    let ssim = compute_ssim_luma(&luma_a, &luma_b);

    [ssim, psnr, mae, rmse, ae_percent]
}

pub fn render_pixel_diff_slice(
    a: &[u8],
    b: &[u8],
    out: &mut [u8],
    w: usize,
    h: usize,
    amplification: f32,
) {
    let needed = w * h * 4;
    if needed == 0 || a.len() < needed || b.len() < needed || out.len() < needed {
        return;
    }
    let gain = if amplification.is_finite() && amplification > 0.0 {
        amplification
    } else {
        4.0
    };

    for i in (0..needed).step_by(4) {
        let dr = (a[i] as i32 - b[i] as i32).abs() as f32;
        let dg = (a[i + 1] as i32 - b[i + 1] as i32).abs() as f32;
        let db = (a[i + 2] as i32 - b[i + 2] as i32).abs() as f32;
        let mag = (((dr + dg + db) / 3.0) * gain).round().min(255.0) as u32;

        if mag == 0 {
            out[i] = 12;
            out[i + 1] = 16;
            out[i + 2] = 22;
        } else if mag < 128 {
            let t = mag as f32 / 128.0;
            out[i] = round_clamp_byte(t * 245.0);
            out[i + 1] = round_clamp_byte(110.0 + t * 120.0);
            out[i + 2] = round_clamp_byte((1.0 - t) * 200.0);
        } else {
            let t = (mag - 128) as f32 / 127.0;
            out[i] = 255;
            out[i + 1] = round_clamp_byte((1.0 - t) * 210.0);
            out[i + 2] = round_clamp_byte(t * 90.0);
        }
        out[i + 3] = 255;
    }
}

/// # Safety
/// `a_ptr` and `b_ptr` must cover `w*h*4` bytes; `out_f64_ptr` must cover 5 `f64` elements.
#[no_mangle]
pub unsafe extern "C" fn cz_compare_metrics(
    a_ptr: *const u8,
    b_ptr: *const u8,
    w: usize,
    h: usize,
    out_f64_ptr: *mut f64,
) {
    if a_ptr.is_null() || b_ptr.is_null() || out_f64_ptr.is_null() {
        return;
    }
    let len = w * h * 4;
    let a = unsafe { slice::from_raw_parts(a_ptr, len) };
    let b = unsafe { slice::from_raw_parts(b_ptr, len) };
    let out = unsafe { slice::from_raw_parts_mut(out_f64_ptr, 5) };
    out.copy_from_slice(&compare_metrics_slice(a, b, w, h));
}

/// # Safety
/// `a_ptr`, `b_ptr`, and `out_ptr` must cover `w*h*4` bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_render_pixel_diff(
    a_ptr: *const u8,
    b_ptr: *const u8,
    out_ptr: *mut u8,
    w: usize,
    h: usize,
    amplification: f32,
) {
    if a_ptr.is_null() || b_ptr.is_null() || out_ptr.is_null() {
        return;
    }
    let len = w * h * 4;
    let a = unsafe { slice::from_raw_parts(a_ptr, len) };
    let b = unsafe { slice::from_raw_parts(b_ptr, len) };
    let out = unsafe { slice::from_raw_parts_mut(out_ptr, len) };
    render_pixel_diff_slice(a, b, out, w, h, amplification);
}
