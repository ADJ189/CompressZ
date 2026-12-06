use core::slice;

#[inline]
pub fn clamp_byte(v: f32) -> u8 {
    if v <= 0.0 {
        0
    } else if v >= 255.0 {
        255
    } else {
        (v + 0.5) as u8
    }
}

#[inline]
pub fn round_clamp_byte(v: f32) -> u8 {
    if v <= 0.0 {
        0
    } else if v >= 255.0 {
        255
    } else {
        v.round() as u8
    }
}

#[inline]
fn lanczos_weight(x: f32, radius: f32) -> f32 {
    let ax = x.abs();
    if ax < 1e-6 {
        return 1.0;
    }
    if ax >= radius {
        return 0.0;
    }
    let px = core::f32::consts::PI * ax;
    let pxr = px / radius;
    (px.sin() / px) * (pxr.sin() / pxr)
}

#[inline]
fn cubic_mitchell(x: f32, b: f32, c: f32) -> f32 {
    let ax = x.abs();
    if ax < 1.0 {
        ((12.0 - 9.0 * b - 6.0 * c) * ax * ax * ax
            + (-18.0 + 12.0 * b + 6.0 * c) * ax * ax
            + (6.0 - 2.0 * b))
            / 6.0
    } else if ax < 2.0 {
        ((-b - 6.0 * c) * ax * ax * ax
            + (6.0 * b + 30.0 * c) * ax * ax
            + (-12.0 * b - 48.0 * c) * ax
            + (8.0 * b + 24.0 * c))
            / 6.0
    } else {
        0.0
    }
}

#[derive(Copy, Clone, Eq, PartialEq)]
pub enum ResampleKernel {
    Nearest = 0,
    Bilinear = 1,
    CatmullRom = 2,
    Mitchell = 3,
    Lanczos2 = 4,
    Lanczos3 = 5,
}

impl ResampleKernel {
    pub fn from_u32(v: u32) -> Self {
        match v {
            0 => Self::Nearest,
            1 => Self::Bilinear,
            2 => Self::CatmullRom,
            3 => Self::Mitchell,
            4 => Self::Lanczos2,
            _ => Self::Lanczos3,
        }
    }

    #[inline]
    fn radius(self) -> f32 {
        match self {
            Self::Nearest => 0.5,
            Self::Bilinear => 1.0,
            Self::CatmullRom | Self::Mitchell | Self::Lanczos2 => 2.0,
            Self::Lanczos3 => 3.0,
        }
    }

    #[inline]
    fn weight(self, x: f32) -> f32 {
        match self {
            Self::Nearest => {
                if x.abs() <= 0.5 {
                    1.0
                } else {
                    0.0
                }
            }
            Self::Bilinear => {
                let ax = x.abs();
                if ax < 1.0 {
                    1.0 - ax
                } else {
                    0.0
                }
            }
            Self::CatmullRom => cubic_mitchell(x, 0.0, 0.5),
            Self::Mitchell => cubic_mitchell(x, 1.0 / 3.0, 1.0 / 3.0),
            Self::Lanczos2 => lanczos_weight(x, 2.0),
            Self::Lanczos3 => lanczos_weight(x, 3.0),
        }
    }
}

fn build_srgb_to_linear_lut() -> [f32; 256] {
    let mut lut = [0.0_f32; 256];
    for (i, slot) in lut.iter_mut().enumerate() {
        let c = i as f32 / 255.0;
        *slot = if c <= 0.04045 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        };
    }
    lut
}

const LINEAR_LUT_SIZE: usize = 4096;

fn build_linear_to_srgb_lut() -> [u8; LINEAR_LUT_SIZE + 1] {
    let mut lut = [0_u8; LINEAR_LUT_SIZE + 1];
    for (i, slot) in lut.iter_mut().enumerate() {
        let l = i as f32 / LINEAR_LUT_SIZE as f32;
        let s = if l <= 0.0031308 {
            12.92 * l
        } else {
            1.055 * l.powf(1.0 / 2.4) - 0.055
        };
        *slot = round_clamp_byte(s * 255.0);
    }
    lut
}

struct AxisPlan {
    starts: Vec<usize>,
    counts: Vec<usize>,
    weights: Vec<f32>,
    max_taps: usize,
}

fn build_axis_plan(src_len: usize, dst_len: usize, kernel: ResampleKernel) -> AxisPlan {
    let ratio = src_len as f32 / dst_len as f32;
    let scale = if ratio > 1.0 { ratio } else { 1.0 };
    let support = kernel.radius() * scale;
    let max_taps = ((support * 2.0).ceil() as usize + 2).max(1);

    let mut starts = vec![0_usize; dst_len];
    let mut counts = vec![0_usize; dst_len];
    let mut weights = vec![0.0_f32; dst_len * max_taps];

    for i in 0..dst_len {
        let center = (i as f32 + 0.5) * ratio - 0.5;
        let left = (center - support).floor().max(0.0) as isize;
        let right = (center + support).ceil().min((src_len - 1) as f32) as isize;
        let left_u = left as usize;
        starts[i] = left_u;
        let count = (right - left + 1).max(1) as usize;
        counts[i] = count.min(max_taps);

        let mut sum = 0.0_f32;
        let base = i * max_taps;
        for j in 0..counts[i] {
            let w = kernel.weight(((left_u + j) as f32 - center) / scale);
            weights[base + j] = w;
            sum += w;
        }
        if sum != 0.0 {
            let inv = 1.0 / sum;
            for j in 0..counts[i] {
                weights[base + j] *= inv;
            }
        } else {
            weights[base] = 1.0;
            counts[i] = 1;
        }
    }

    AxisPlan {
        starts,
        counts,
        weights,
        max_taps,
    }
}

/// Pure-Rust separable multi-kernel RGBA resampler matching TS `resampleRgba()`.
#[allow(clippy::too_many_arguments)]
pub fn resample_rgba_slice(
    src: &[u8],
    src_w: usize,
    src_h: usize,
    dst: &mut [u8],
    dst_w: usize,
    dst_h: usize,
    kernel: ResampleKernel,
    linear_scaling: bool,
) {
    if src_w == 0 || src_h == 0 || dst_w == 0 || dst_h == 0 {
        return;
    }
    let src_len = src_w * src_h * 4;
    let dst_len = dst_w * dst_h * 4;
    if src.len() < src_len || dst.len() < dst_len {
        return;
    }

    if src_w == dst_w && src_h == dst_h {
        dst[..dst_len].copy_from_slice(&src[..dst_len]);
        return;
    }

    if kernel == ResampleKernel::Nearest {
        for y in 0..dst_h {
            let sy = ((((y as f32 + 0.5) * src_h as f32) / dst_h as f32).floor() as usize)
                .min(src_h - 1);
            for x in 0..dst_w {
                let sx = ((((x as f32 + 0.5) * src_w as f32) / dst_w as f32).floor() as usize)
                    .min(src_w - 1);
                let s_off = (sy * src_w + sx) * 4;
                let d_off = (y * dst_w + x) * 4;
                dst[d_off..d_off + 4].copy_from_slice(&src[s_off..s_off + 4]);
            }
        }
        return;
    }

    let srgb_to_lin = if linear_scaling {
        Some(build_srgb_to_linear_lut())
    } else {
        None
    };
    let lin_to_srgb = if linear_scaling {
        Some(build_linear_to_srgb_lut())
    } else {
        None
    };

    let x_plan = build_axis_plan(src_w, dst_w, kernel);
    let y_plan = build_axis_plan(src_h, dst_h, kernel);

    let mut tmp = vec![0.0_f32; dst_w * src_h * 4];
    for y in 0..src_h {
        let src_row = y * src_w * 4;
        let dst_row = y * dst_w * 4;
        for x in 0..dst_w {
            let start = x_plan.starts[x];
            let count = x_plan.counts[x];
            let w_base = x * x_plan.max_taps;
            let mut r = 0.0_f32;
            let mut g = 0.0_f32;
            let mut b = 0.0_f32;
            let mut a = 0.0_f32;

            if let Some(ref lut) = srgb_to_lin {
                for j in 0..count {
                    let w = x_plan.weights[w_base + j];
                    let s_off = src_row + (start + j) * 4;
                    let alpha = (src[s_off + 3] as f32 / 255.0) * w;
                    r += lut[src[s_off] as usize] * alpha;
                    g += lut[src[s_off + 1] as usize] * alpha;
                    b += lut[src[s_off + 2] as usize] * alpha;
                    a += alpha;
                }
            } else {
                for j in 0..count {
                    let w = x_plan.weights[w_base + j];
                    let s_off = src_row + (start + j) * 4;
                    let alpha = (src[s_off + 3] as f32 / 255.0) * w;
                    r += (src[s_off] as f32 / 255.0) * alpha;
                    g += (src[s_off + 1] as f32 / 255.0) * alpha;
                    b += (src[s_off + 2] as f32 / 255.0) * alpha;
                    a += alpha;
                }
            }

            let d_off = dst_row + x * 4;
            tmp[d_off] = r;
            tmp[d_off + 1] = g;
            tmp[d_off + 2] = b;
            tmp[d_off + 3] = a;
        }
    }

    for y in 0..dst_h {
        let start = y_plan.starts[y];
        let count = y_plan.counts[y];
        let w_base = y * y_plan.max_taps;
        let out_row = y * dst_w * 4;

        for x in 0..dst_w {
            let mut r = 0.0_f32;
            let mut g = 0.0_f32;
            let mut b = 0.0_f32;
            let mut a = 0.0_f32;

            for j in 0..count {
                let w = y_plan.weights[w_base + j];
                let t_off = ((start + j) * dst_w + x) * 4;
                r += tmp[t_off] * w;
                g += tmp[t_off + 1] * w;
                b += tmp[t_off + 2] * w;
                a += tmp[t_off + 3] * w;
            }

            let d_off = out_row + x * 4;
            let clamped_a = a.clamp(0.0, 1.0);
            if clamped_a > 1e-5 {
                let inv_a = 1.0 / clamped_a;
                if let Some(ref lut) = lin_to_srgb {
                    let lr = (r * inv_a).clamp(0.0, 1.0);
                    let lg = (g * inv_a).clamp(0.0, 1.0);
                    let lb = (b * inv_a).clamp(0.0, 1.0);
                    dst[d_off] = lut[(lr * LINEAR_LUT_SIZE as f32).round() as usize];
                    dst[d_off + 1] = lut[(lg * LINEAR_LUT_SIZE as f32).round() as usize];
                    dst[d_off + 2] = lut[(lb * LINEAR_LUT_SIZE as f32).round() as usize];
                } else {
                    dst[d_off] = round_clamp_byte(r * inv_a * 255.0);
                    dst[d_off + 1] = round_clamp_byte(g * inv_a * 255.0);
                    dst[d_off + 2] = round_clamp_byte(b * inv_a * 255.0);
                }
                dst[d_off + 3] = round_clamp_byte(clamped_a * 255.0);
            } else {
                dst[d_off] = 0;
                dst[d_off + 1] = 0;
                dst[d_off + 2] = 0;
                dst[d_off + 3] = 0;
            }
        }
    }
}

/// Legacy Lanczos-3 fast path (non-linear sRGB) retained for ABI compatibility.
pub fn resample_lanczos3_slice(
    src: &[u8],
    src_w: usize,
    src_h: usize,
    dst: &mut [u8],
    dst_w: usize,
    dst_h: usize,
) {
    resample_rgba_slice(src, src_w, src_h, dst, dst_w, dst_h, ResampleKernel::Lanczos3, false);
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

/// # Safety
/// Pointers must point to valid RGBA buffers of `src_w*src_h*4` and `dst_w*dst_h*4` bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_resample_rgba(
    src_ptr: *const u8,
    src_w: usize,
    src_h: usize,
    dst_ptr: *mut u8,
    dst_w: usize,
    dst_h: usize,
    kernel_id: u32,
    linear_scaling: u32,
) {
    if src_ptr.is_null() || dst_ptr.is_null() {
        return;
    }
    let src = unsafe { slice::from_raw_parts(src_ptr, src_w * src_h * 4) };
    let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, dst_w * dst_h * 4) };
    resample_rgba_slice(
        src,
        src_w,
        src_h,
        dst,
        dst_w,
        dst_h,
        ResampleKernel::from_u32(kernel_id),
        linear_scaling != 0,
    );
}
