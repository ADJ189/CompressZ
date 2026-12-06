use core::slice;

use crate::resample::{clamp_byte, round_clamp_byte};

#[derive(Copy, Clone, Eq, PartialEq)]
pub enum DitherAlgo {
    Bayer2 = 0,
    Bayer4 = 1,
    Bayer8 = 2,
    Bayer16 = 3,
    ClusteredDot4 = 4,
    Ign = 5,
    FloydSteinberg = 6,
    Atkinson = 7,
    JarvisJudiceNinke = 8,
    Stucki = 9,
    Burkes = 10,
    Sierra = 11,
    SierraLite = 12,
    Ostromoukhov = 13,
}

impl DitherAlgo {
    pub fn from_u32(v: u32) -> Self {
        match v {
            0 => Self::Bayer2,
            1 => Self::Bayer4,
            2 => Self::Bayer8,
            3 => Self::Bayer16,
            4 => Self::ClusteredDot4,
            5 => Self::Ign,
            6 => Self::FloydSteinberg,
            7 => Self::Atkinson,
            8 => Self::JarvisJudiceNinke,
            9 => Self::Stucki,
            10 => Self::Burkes,
            11 => Self::Sierra,
            12 => Self::SierraLite,
            13 => Self::Ostromoukhov,
            _ => Self::FloydSteinberg,
        }
    }
}

const CLUSTERED_DOT_4: [u16; 16] = [12, 5, 6, 13, 4, 0, 1, 7, 11, 3, 2, 8, 15, 10, 9, 14];

fn bayer_value(n: usize, x: usize, y: usize) -> u16 {
    let mut res = 0_u16;
    let mut s = n >> 1;
    let mut rx = x % n;
    let mut ry = y % n;
    while s >= 1 {
        let qx = usize::from(rx >= s);
        let qy = usize::from(ry >= s);
        let q = match (qx, qy) {
            (0, 0) => 0_u16,
            (1, 0) => 2,
            (0, 1) => 3,
            _ => 1,
        };
        res = (res << 2) | q;
        rx %= s;
        ry %= s;
        s >>= 1;
    }
    res
}

#[inline(always)]
fn write_dither_pixel(rgba: &mut [u8], i4: usize, r: u8, g: u8, b: u8, grayscale: bool) {
    if grayscale {
        rgba[i4] = r;
        rgba[i4 + 1] = r;
        rgba[i4 + 2] = r;
    } else {
        rgba[i4] = r;
        rgba[i4 + 1] = g;
        rgba[i4 + 2] = b;
    }
}

#[inline]
fn quantize_channel(val: f32, levels: usize) -> f32 {
    let step = 255.0 / (levels.saturating_sub(1).max(1)) as f32;
    ((val / step).round() * step).clamp(0.0, 255.0)
}

struct Tap {
    dx: isize,
    dy: isize,
    w: f32,
}

const fn tap(dx: isize, dy: isize, w: f32) -> Tap {
    Tap { dx, dy, w }
}

const fn grid_5x3_taps(w: [f32; 12]) -> [Tap; 12] {
    [
        tap(1, 0, w[0]),
        tap(2, 0, w[1]),
        tap(-2, 1, w[2]),
        tap(-1, 1, w[3]),
        tap(0, 1, w[4]),
        tap(1, 1, w[5]),
        tap(2, 1, w[6]),
        tap(-2, 2, w[7]),
        tap(-1, 2, w[8]),
        tap(0, 2, w[9]),
        tap(1, 2, w[10]),
        tap(2, 2, w[11]),
    ]
}

const JJN_TAPS: [Tap; 12] = grid_5x3_taps([7.0, 5.0, 3.0, 5.0, 7.0, 5.0, 3.0, 1.0, 3.0, 5.0, 3.0, 1.0]);
const STUCKI_TAPS: [Tap; 12] = grid_5x3_taps([8.0, 4.0, 2.0, 4.0, 8.0, 4.0, 2.0, 1.0, 2.0, 4.0, 2.0, 1.0]);
const ATKINSON_TAPS: [Tap; 6] = [
    tap(1, 0, 1.0),
    tap(2, 0, 1.0),
    tap(-1, 1, 1.0),
    tap(0, 1, 1.0),
    tap(1, 1, 1.0),
    tap(0, 2, 1.0),
];
const SIERRA_TAPS: [Tap; 10] = [
    tap(1, 0, 5.0),
    tap(2, 0, 3.0),
    tap(-2, 1, 2.0),
    tap(-1, 1, 4.0),
    tap(0, 1, 5.0),
    tap(1, 1, 4.0),
    tap(2, 1, 2.0),
    tap(-1, 2, 2.0),
    tap(0, 2, 3.0),
    tap(1, 2, 2.0),
];
const SIERRA_LITE_TAPS: [Tap; 3] = [tap(1, 0, 2.0), tap(-1, 1, 1.0), tap(0, 1, 1.0)];
const FLOYD_STEINBERG_TAPS: [Tap; 4] = [
    tap(1, 0, 7.0),
    tap(-1, 1, 3.0),
    tap(0, 1, 5.0),
    tap(1, 1, 1.0),
];

fn diffusion_taps(algo: DitherAlgo) -> (f32, &'static [Tap]) {
    match algo {
        DitherAlgo::Atkinson => (8.0, &ATKINSON_TAPS),
        DitherAlgo::JarvisJudiceNinke => (48.0, &JJN_TAPS),
        DitherAlgo::Stucki => (42.0, &STUCKI_TAPS),
        DitherAlgo::Burkes => (32.0, &STUCKI_TAPS[..7]),
        DitherAlgo::Sierra => (32.0, &SIERRA_TAPS),
        DitherAlgo::SierraLite => (4.0, &SIERRA_LITE_TAPS),
        _ => (16.0, &FLOYD_STEINBERG_TAPS),
    }
}

pub fn dither_rgba_slice(
    rgba: &mut [u8],
    w: usize,
    h: usize,
    algo: DitherAlgo,
    levels: usize,
    grayscale: bool,
    serpentine: bool,
) {
    let total = w * h;
    if total == 0 || rgba.len() < total * 4 {
        return;
    }
    let lv = levels.clamp(2, 16);
    let step = 255.0 / (lv - 1) as f32;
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

    match algo {
        DitherAlgo::Bayer2
        | DitherAlgo::Bayer4
        | DitherAlgo::Bayer8
        | DitherAlgo::Bayer16
        | DitherAlgo::ClusteredDot4
        | DitherAlgo::Ign => {
            let n = match algo {
                DitherAlgo::Bayer2 => 2,
                DitherAlgo::Bayer4 | DitherAlgo::ClusteredDot4 => 4,
                DitherAlgo::Bayer8 => 8,
                DitherAlgo::Bayer16 => 16,
                DitherAlgo::Ign => 1,
                _ => 4,
            };
            let denom = (n * n) as f32;
            for y in 0..h {
                for x in 0..w {
                    let threshold = if algo == DitherAlgo::Ign {
                        let inner = (0.06711056 * x as f64 + 0.00583715 * y as f64).fract();
                        ((52.9829189 * inner).fract() as f32) - 0.5
                    } else if algo == DitherAlgo::ClusteredDot4 {
                        let v = CLUSTERED_DOT_4[(y & 3) * 4 + (x & 3)];
                        (v as f32 + 0.5) / 16.0 - 0.5
                    } else {
                        let v = bayer_value(n, x, y);
                        (v as f32 + 0.5) / denom - 0.5
                    };
                    let i3 = (y * w + x) * 3;
                    let i4 = (y * w + x) * 4;
                    let r = round_clamp_byte(quantize_channel(work[i3] + threshold * step, lv));
                    let g = if grayscale {
                        r
                    } else {
                        round_clamp_byte(quantize_channel(work[i3 + 1] + threshold * step, lv))
                    };
                    let b = if grayscale {
                        r
                    } else {
                        round_clamp_byte(quantize_channel(work[i3 + 2] + threshold * step, lv))
                    };
                    write_dither_pixel(rgba, i4, r, g, b, grayscale);
                }
            }
            return;
        }
        _ => {}
    }

    let (div, taps) = diffusion_taps(algo);

    for y in 0..h {
        let rev = serpentine && (y % 2 == 1);
        let dir: isize = if rev { -1 } else { 1 };
        for xi in 0..w {
            let x = if rev { w - 1 - xi } else { xi };
            let i3 = (y * w + x) * 3;
            for ch in 0..channels {
                let old_val = work[i3 + ch].clamp(0.0, 255.0);
                let new_val = quantize_channel(old_val, lv);
                let err = old_val - new_val;
                work[i3 + ch] = new_val;

                if algo == DitherAlgo::Ostromoukhov {
                    let tone = old_val.round();
                    let p = if tone < 128.0 {
                        tone / 128.0
                    } else {
                        (255.0 - tone) / 127.0
                    };
                    let w_r = 0.45 + 0.25 * (1.0 - p);
                    let w_dl = 0.22 - 0.1 * p;
                    let w_d = 1.0 - w_r - w_dl;
                    let otaps = [(1_isize, 0_isize, w_r), (-1, 1, w_dl), (0, 1, w_d)];
                    for (tdx, tdy, wt) in otaps {
                        let nx = x as isize + tdx * dir;
                        let ny = y as isize + tdy;
                        if nx >= 0 && nx < w as isize && ny >= 0 && ny < h as isize {
                            work[(ny as usize * w + nx as usize) * 3 + ch] += err * wt;
                        }
                    }
                } else {
                    for tap in taps {
                        let nx = x as isize + tap.dx * dir;
                        let ny = y as isize + tap.dy;
                        if nx >= 0 && nx < w as isize && ny >= 0 && ny < h as isize {
                            work[(ny as usize * w + nx as usize) * 3 + ch] += (err * tap.w) / div;
                        }
                    }
                }
            }

            let i4 = (y * w + x) * 4;
            write_dither_pixel(
                rgba,
                i4,
                clamp_byte(work[i3]),
                clamp_byte(work[i3 + 1]),
                clamp_byte(work[i3 + 2]),
                grayscale,
            );
        }
    }
}

/// Serpentine Floyd-Steinberg error-diffusion dithering in place.
pub fn dither_floyd_steinberg_slice(
    rgba: &mut [u8],
    w: usize,
    h: usize,
    levels: usize,
    grayscale: bool,
) {
    dither_rgba_slice(rgba, w, h, DitherAlgo::FloydSteinberg, levels, grayscale, true);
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

/// # Safety
/// `rgba_ptr` must cover `w*h*4` bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_dither_rgba(
    rgba_ptr: *mut u8,
    w: usize,
    h: usize,
    algo_id: u32,
    levels: usize,
    grayscale: u32,
    serpentine: u32,
) {
    if rgba_ptr.is_null() {
        return;
    }
    let rgba = unsafe { slice::from_raw_parts_mut(rgba_ptr, w * h * 4) };
    dither_rgba_slice(
        rgba,
        w,
        h,
        DitherAlgo::from_u32(algo_id),
        levels,
        grayscale != 0,
        serpentine != 0,
    );
}
