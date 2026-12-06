use core::slice;

use crate::resample::round_clamp_byte;

const QOI_MAGIC: u32 = 0x716f_6966;
const QOI_OP_INDEX: u8 = 0x00;
const QOI_OP_DIFF: u8 = 0x40;
const QOI_OP_LUMA: u8 = 0x80;
const QOI_OP_RUN: u8 = 0xc0;
const QOI_OP_RGB: u8 = 0xfe;
const QOI_OP_RGBA: u8 = 0xff;
const QOI_MASK_2: u8 = 0xc0;
const QOI_PADDING: [u8; 8] = [0, 0, 0, 0, 0, 0, 0, 1];

/// Encode RGBA pixels into QOI format. Returns written byte count.
pub fn qoi_encode_slice(
    rgba: &[u8],
    w: usize,
    h: usize,
    channels: u8,
    out: &mut [u8],
) -> usize {
    let pixel_count = w * h;
    if pixel_count == 0
        || (channels != 3 && channels != 4)
        || rgba.len() < pixel_count * 4
        || out.len() < 14 + pixel_count * (channels as usize + 1) + 8
    {
        return 0;
    }

    out[0..4].copy_from_slice(&QOI_MAGIC.to_be_bytes());
    out[4..8].copy_from_slice(&(w as u32).to_be_bytes());
    out[8..12].copy_from_slice(&(h as u32).to_be_bytes());
    out[12] = channels;
    out[13] = 0;

    let mut index = [0_u8; 64 * 4];
    let mut p = 14_usize;
    let mut run = 0_u8;
    let (mut pr, mut pg, mut pb, mut pa) = (0_u8, 0_u8, 0_u8, 255_u8);

    for i in 0..pixel_count {
        let off = i * 4;
        let r = rgba[off];
        let g = rgba[off + 1];
        let b = rgba[off + 2];
        let a = if channels == 4 { rgba[off + 3] } else { 255 };

        if r == pr && g == pg && b == pb && a == pa {
            run += 1;
            if run == 62 || i == pixel_count - 1 {
                out[p] = QOI_OP_RUN | (run - 1);
                p += 1;
                run = 0;
            }
            continue;
        }

        if run > 0 {
            out[p] = QOI_OP_RUN | (run - 1);
            p += 1;
            run = 0;
        }

        let hash = (((r as usize * 3) + (g as usize * 5) + (b as usize * 7) + (a as usize * 11))
            & 63)
            * 4;
        if index[hash] == r && index[hash + 1] == g && index[hash + 2] == b && index[hash + 3] == a
        {
            out[p] = QOI_OP_INDEX | ((hash >> 2) as u8);
            p += 1;
        } else {
            index[hash] = r;
            index[hash + 1] = g;
            index[hash + 2] = b;
            index[hash + 3] = a;

            if a == pa {
                let vr = r.wrapping_sub(pr) as i8;
                let vg = g.wrapping_sub(pg) as i8;
                let vb = b.wrapping_sub(pb) as i8;
                let vg_r = vr.wrapping_sub(vg);
                let vg_b = vb.wrapping_sub(vg);

                if (-2..=1).contains(&vr) && (-2..=1).contains(&vg) && (-2..=1).contains(&vb) {
                    out[p] = QOI_OP_DIFF
                        | (((vr + 2) as u8) << 4)
                        | (((vg + 2) as u8) << 2)
                        | ((vb + 2) as u8);
                    p += 1;
                } else if (-8..=7).contains(&vg_r)
                    && (-32..=31).contains(&vg)
                    && (-8..=7).contains(&vg_b)
                {
                    out[p] = QOI_OP_LUMA | ((vg + 32) as u8);
                    out[p + 1] = (((vg_r + 8) as u8) << 4) | ((vg_b + 8) as u8);
                    p += 2;
                } else {
                    out[p] = QOI_OP_RGB;
                    out[p + 1] = r;
                    out[p + 2] = g;
                    out[p + 3] = b;
                    p += 4;
                }
            } else {
                out[p] = QOI_OP_RGBA;
                out[p + 1] = r;
                out[p + 2] = g;
                out[p + 3] = b;
                out[p + 4] = a;
                p += 5;
            }
        }

        pr = r;
        pg = g;
        pb = b;
        pa = a;
    }

    out[p..p + 8].copy_from_slice(&QOI_PADDING);
    p + 8
}

/// Decode QOI bytes into RGBA. Returns `Some((w, h, channels))` on success.
pub fn qoi_decode_slice(bytes: &[u8], out_rgba: &mut [u8]) -> Option<(usize, usize, u8)> {
    if bytes.len() < 22 || &bytes[0..4] != b"qoif" {
        return None;
    }
    let w = u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    let h = u32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
    let channels = bytes[12];
    if w == 0 || h == 0 || (channels != 3 && channels != 4) {
        return None;
    }
    let pixel_count = w.checked_mul(h)?;
    if pixel_count > 64_000_000 || out_rgba.len() < pixel_count * 4 {
        return None;
    }

    let mut index = [0_u8; 64 * 4];
    let (mut r, mut g, mut b, mut a) = (0_u8, 0_u8, 0_u8, 255_u8);
    let mut run = 0_u8;
    let mut p = 14_usize;
    let data_end = bytes.len() - 8;

    for i in 0..pixel_count {
        if run > 0 {
            run -= 1;
        } else if p < data_end {
            let b1 = bytes[p];
            p += 1;
            if b1 == QOI_OP_RGB {
                if p + 3 > data_end {
                    return None;
                }
                r = bytes[p];
                g = bytes[p + 1];
                b = bytes[p + 2];
                p += 3;
            } else if b1 == QOI_OP_RGBA {
                if p + 4 > data_end {
                    return None;
                }
                r = bytes[p];
                g = bytes[p + 1];
                b = bytes[p + 2];
                a = bytes[p + 3];
                p += 4;
            } else if (b1 & QOI_MASK_2) == QOI_OP_INDEX {
                let hash = ((b1 & 0x3f) as usize) * 4;
                r = index[hash];
                g = index[hash + 1];
                b = index[hash + 2];
                a = index[hash + 3];
            } else if (b1 & QOI_MASK_2) == QOI_OP_DIFF {
                r = r.wrapping_add((b1 >> 4) & 0x03).wrapping_sub(2);
                g = g.wrapping_add((b1 >> 2) & 0x03).wrapping_sub(2);
                b = b.wrapping_add(b1 & 0x03).wrapping_sub(2);
            } else if (b1 & QOI_MASK_2) == QOI_OP_LUMA {
                if p >= data_end {
                    return None;
                }
                let b2 = bytes[p];
                p += 1;
                let vg = ((b1 & 0x3f) as i16) - 32;
                let dr = vg - 8 + ((b2 >> 4) & 0x0f) as i16;
                let db = vg - 8 + (b2 & 0x0f) as i16;
                r = (r as i16 + dr) as u8;
                g = (g as i16 + vg) as u8;
                b = (b as i16 + db) as u8;
            } else if (b1 & QOI_MASK_2) == QOI_OP_RUN {
                run = b1 & 0x3f;
            }

            let hash =
                (((r as usize * 3) + (g as usize * 5) + (b as usize * 7) + (a as usize * 11))
                    & 63)
                    * 4;
            index[hash] = r;
            index[hash + 1] = g;
            index[hash + 2] = b;
            index[hash + 3] = a;
        } else {
            return None;
        }

        let off = i * 4;
        out_rgba[off] = r;
        out_rgba[off + 1] = g;
        out_rgba[off + 2] = b;
        out_rgba[off + 3] = a;
    }

    Some((w, h, channels))
}

/// Embed packet bits into RGB LSBs in place.
pub fn stego_embed_slice(rgba: &mut [u8], packet: &[u8]) {
    let total_bits = packet.len() * 8;
    let mut bit_idx = 0_usize;
    let (pixels, _) = rgba.as_chunks_mut::<4>();
    for px in pixels {
        for ch_slot in px.iter_mut().take(3) {
            if bit_idx >= total_bits {
                return;
            }
            let byte_pos = bit_idx >> 3;
            let bit_pos = 7 - (bit_idx & 7);
            let bit = (packet[byte_pos] >> bit_pos) & 1;
            *ch_slot = (*ch_slot & 0xfe) | bit;
            bit_idx += 1;
        }
    }
}

/// Extract `out.len()` bytes from RGB LSBs.
pub fn stego_extract_slice(rgba: &[u8], out: &mut [u8]) {
    out.fill(0);
    let total_bits = out.len() * 8;
    let mut bit_idx = 0_usize;
    let (pixels, _) = rgba.as_chunks::<4>();
    for px in pixels {
        for &ch_val in &px[..3] {
            if bit_idx >= total_bits {
                return;
            }
            if (ch_val & 1) != 0 {
                let byte_pos = bit_idx >> 3;
                let bit_pos = 7 - (bit_idx & 7);
                out[byte_pos] |= 1 << bit_pos;
            }
            bit_idx += 1;
        }
    }
}

/// Render procedural fractal/noise texture matching TS `renderProceduralRgba`.
/// `kind_id`: 0=mandelbrot, 1=julia, 2=burning-ship, 3=perlin-fbm, 4=voronoi, 5=plasma.
pub fn render_procedural_slice(
    kind_id: u32,
    w: usize,
    h: usize,
    scale: f64,
    iterations: usize,
    seed: f64,
    out: &mut [u8],
) {
    if w < 4 || h < 4 || out.len() < w * h * 4 {
        return;
    }
    let max_iter = iterations.clamp(8, 128);
    let hash2 = |x: f64, y: f64| -> f64 {
        let s = (x * 127.1 + y * 311.7 + seed * 19.19).sin() * 43758.5453;
        s - s.floor()
    };
    let smooth_noise = |x: f64, y: f64| -> f64 {
        let ix = x.floor();
        let iy = y.floor();
        let fx = x - ix;
        let fy = y - iy;
        let ux = fx * fx * (3.0 - 2.0 * fx);
        let uy = fy * fy * (3.0 - 2.0 * fy);
        let a = hash2(ix, iy);
        let b = hash2(ix + 1.0, iy);
        let c = hash2(ix, iy + 1.0);
        let d = hash2(ix + 1.0, iy + 1.0);
        a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy
    };

    let sites: Vec<(f64, f64)> = if kind_id == 4 {
        (0..18)
            .map(|idx| (hash2(idx as f64, 1.0) * w as f64, hash2(idx as f64, 2.0) * h as f64))
            .collect()
    } else {
        Vec::new()
    };

    for y in 0..h {
        let fy = y as f64;
        for x in 0..w {
            let fx = x as f64;
            let t: f64 = match kind_id {
                0..=2 => {
                    let mut zx = if kind_id == 1 {
                        ((fx / w as f64) - 0.5) * (3.2 / scale)
                    } else {
                        0.0
                    };
                    let mut zy = if kind_id == 1 {
                        ((fy / h as f64) - 0.5) * (3.2 / scale)
                    } else {
                        0.0
                    };
                    let cx = if kind_id == 1 {
                        -0.7
                    } else {
                        ((fx / w as f64) - 0.65) * (3.0 / scale)
                    };
                    let cy = if kind_id == 1 {
                        0.27015
                    } else {
                        ((fy / h as f64) - 0.5) * (2.6 / scale)
                    };
                    let mut iter = 0_usize;
                    while zx * zx + zy * zy < 4.0 && iter < max_iter {
                        let ax = if kind_id == 2 { zx.abs() } else { zx };
                        let ay = if kind_id == 2 { zy.abs() } else { zy };
                        let nx = ax * ax - ay * ay + cx;
                        zy = 2.0 * ax * ay + cy;
                        zx = nx;
                        iter += 1;
                    }
                    if iter == max_iter {
                        0.0
                    } else {
                        iter as f64 / max_iter as f64
                    }
                }
                3 => {
                    let mut amp = 0.5_f64;
                    let mut freq = 4.0 * scale;
                    let mut sum = 0.0_f64;
                    let mut norm = 0.0_f64;
                    for _ in 0..4 {
                        sum += smooth_noise((fx / w as f64) * freq, (fy / h as f64) * freq) * amp;
                        norm += amp;
                        amp *= 0.5;
                        freq *= 2.0;
                    }
                    sum / norm
                }
                4 => {
                    let mut min_d = f64::INFINITY;
                    for &(sx, sy) in &sites {
                        let d = (fx - sx).hypot(fy - sy);
                        if d < min_d {
                            min_d = d;
                        }
                    }
                    (min_d / (w.max(h) as f64 * 0.35)).min(1.0)
                }
                _ => {
                    let u = (fx / w as f64) * 6.0 * scale;
                    let v = (fy / h as f64) * 6.0 * scale;
                    ((u + seed).sin() + v.sin() + (u + v).sin() + 3.0) / 6.0
                }
            };

            let i = (y * w + x) * 4;
            let tau = core::f64::consts::TAU;
            out[i] = round_clamp_byte(((0.5 + 0.5 * (tau * (t + 0.0)).cos()) * 255.0) as f32);
            out[i + 1] =
                round_clamp_byte(((0.5 + 0.5 * (tau * (t + 0.33)).cos()) * 255.0) as f32);
            out[i + 2] =
                round_clamp_byte(((0.5 + 0.5 * (tau * (t + 0.67)).cos()) * 255.0) as f32);
            out[i + 3] = 255;
        }
    }
}

/// Computes 256-bin R, G, B, and BT.601 Luma histograms in a single pass.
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

/// Computes a 64-bit perceptual difference hash (`dHash`) matching TS `computeDHash64()`.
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
/// `rgba_ptr` must cover `w*h*4` bytes and `out_ptr` must cover `14 + w*h*(channels+1) + 8` bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_qoi_encode(
    rgba_ptr: *const u8,
    w: usize,
    h: usize,
    channels: u8,
    out_ptr: *mut u8,
    out_cap: usize,
) -> usize {
    if rgba_ptr.is_null() || out_ptr.is_null() {
        return 0;
    }
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, w * h * 4) };
    let out = unsafe { slice::from_raw_parts_mut(out_ptr, out_cap) };
    qoi_encode_slice(rgba, w, h, channels, out)
}

/// # Safety
/// `qoi_ptr` covers `len` bytes; `out_rgba_ptr` covers `out_cap` bytes; `out_meta_ptr` covers 3 `u32`s.
#[no_mangle]
pub unsafe extern "C" fn cz_qoi_decode(
    qoi_ptr: *const u8,
    len: usize,
    out_rgba_ptr: *mut u8,
    out_cap: usize,
    out_meta_ptr: *mut u32,
) -> i32 {
    if qoi_ptr.is_null() || out_rgba_ptr.is_null() || out_meta_ptr.is_null() {
        return -1;
    }
    let bytes = unsafe { slice::from_raw_parts(qoi_ptr, len) };
    let out = unsafe { slice::from_raw_parts_mut(out_rgba_ptr, out_cap) };
    let meta = unsafe { slice::from_raw_parts_mut(out_meta_ptr, 3) };
    match qoi_decode_slice(bytes, out) {
        Some((w, h, ch)) => {
            meta[0] = w as u32;
            meta[1] = h as u32;
            meta[2] = ch as u32;
            0
        }
        None => -1,
    }
}

/// # Safety
/// `rgba_ptr` covers `rgba_len` bytes and `packet_ptr` covers `packet_len` bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_stego_embed(
    rgba_ptr: *mut u8,
    rgba_len: usize,
    packet_ptr: *const u8,
    packet_len: usize,
) {
    if rgba_ptr.is_null() || packet_ptr.is_null() {
        return;
    }
    let rgba = unsafe { slice::from_raw_parts_mut(rgba_ptr, rgba_len) };
    let packet = unsafe { slice::from_raw_parts(packet_ptr, packet_len) };
    stego_embed_slice(rgba, packet);
}

/// # Safety
/// `rgba_ptr` covers `rgba_len` bytes and `out_ptr` covers `out_len` bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_stego_extract(
    rgba_ptr: *const u8,
    rgba_len: usize,
    out_ptr: *mut u8,
    out_len: usize,
) {
    if rgba_ptr.is_null() || out_ptr.is_null() {
        return;
    }
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, rgba_len) };
    let out = unsafe { slice::from_raw_parts_mut(out_ptr, out_len) };
    stego_extract_slice(rgba, out);
}

/// # Safety
/// `out_ptr` covers `w*h*4` bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_render_procedural(
    kind_id: u32,
    w: usize,
    h: usize,
    scale: f64,
    iterations: usize,
    seed: f64,
    out_ptr: *mut u8,
) {
    if out_ptr.is_null() {
        return;
    }
    let out = unsafe { slice::from_raw_parts_mut(out_ptr, w * h * 4) };
    render_procedural_slice(kind_id, w, h, scale, iterations, seed, out);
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
