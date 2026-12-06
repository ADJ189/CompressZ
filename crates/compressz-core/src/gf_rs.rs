use core::slice;
use std::sync::OnceLock;

// ── GF(2^8) with primitive polynomial 0x11D ─────────────────────────────────

const fn build_gf8_tables() -> ([u8; 512], [u8; 256]) {
    let mut exp = [0_u8; 512];
    let mut log = [0_u8; 256];
    let mut x = 1_u16;
    let mut i = 0_usize;
    while i < 255 {
        exp[i] = x as u8;
        exp[i + 255] = x as u8;
        log[x as usize] = i as u8;
        x <<= 1;
        if (x & 0x100) != 0 {
            x ^= 0x11d;
        }
        i += 1;
    }
    (exp, log)
}

const GF8_TABLES: ([u8; 512], [u8; 256]) = build_gf8_tables();
const GF8_EXP: &[u8; 512] = &GF8_TABLES.0;
const GF8_LOG: &[u8; 256] = &GF8_TABLES.1;

#[inline]
pub fn gf8_mul_add_slice(dst: &mut [u8], src: &[u8], factor: u8) {
    let len = dst.len().min(src.len());
    if factor == 0 || len == 0 {
        return;
    }
    if factor == 1 {
        // Process 8 bytes at a time via chunks
        let chunks = len / 8;
        for c in 0..chunks {
            let off = c * 8;
            let d = u64::from_le_bytes(dst[off..off + 8].try_into().unwrap());
            let s = u64::from_le_bytes(src[off..off + 8].try_into().unwrap());
            dst[off..off + 8].copy_from_slice(&(d ^ s).to_le_bytes());
        }
        for i in (chunks * 8)..len {
            dst[i] ^= src[i];
        }
        return;
    }

    // Build a 256-entry multiplication LUT for `factor` so inner loop is a single L1 lookup!
    let log_f = GF8_LOG[factor as usize] as usize;
    let mut mul_lut = [0_u8; 256];
    for v in 1..=255_usize {
        mul_lut[v] = GF8_EXP[GF8_LOG[v] as usize + log_f];
    }

    for i in 0..len {
        dst[i] ^= mul_lut[src[i] as usize];
    }
}

// ── GF(2^16) with PAR2 primitive polynomial 0x1100B ─────────────────────────

const GF16_ORDER: usize = 65535;

fn gf16_tables() -> &'static (Vec<u16>, Vec<u16>) {
    static TABLES: OnceLock<(Vec<u16>, Vec<u16>)> = OnceLock::new();
    TABLES.get_or_init(|| {
        let mut exp = vec![0_u16; 65536];
        let mut log = vec![0_u16; 65536];
        let mut x = 1_u32;
        for (i, slot) in exp.iter_mut().enumerate().take(GF16_ORDER) {
            *slot = x as u16;
            log[x as usize] = i as u16;
            x <<= 1;
            if (x & 0x10000) != 0 {
                x ^= 0x1100b;
            }
        }
        exp[GF16_ORDER] = 1;
        (exp, log)
    })
}

/// Accumulate `dst ^= src * factor` over 16-bit little-endian words in GF(2^16).
#[inline]
pub fn gf16_mul_add_slice(dst: &mut [u8], src: &[u8], factor: u16) {
    let len = dst.len().min(src.len()) & !1;
    if factor == 0 || len == 0 {
        return;
    }
    if factor == 1 {
        let chunks = len / 8;
        for c in 0..chunks {
            let off = c * 8;
            let d = u64::from_le_bytes(dst[off..off + 8].try_into().unwrap());
            let s = u64::from_le_bytes(src[off..off + 8].try_into().unwrap());
            dst[off..off + 8].copy_from_slice(&(d ^ s).to_le_bytes());
        }
        for i in (chunks * 8)..len {
            dst[i] ^= src[i];
        }
        return;
    }

    let (gf16_exp, gf16_log) = gf16_tables();
    let log_f = gf16_log[factor as usize] as usize;
    let mut i = 0_usize;
    while i + 8 <= len {
        for k in (0..8).step_by(2) {
            let off = i + k;
            let w = (src[off] as usize) | ((src[off + 1] as usize) << 8);
            if w != 0 {
                let mut idx = gf16_log[w] as usize + log_f;
                if idx >= GF16_ORDER {
                    idx -= GF16_ORDER;
                }
                let prod = gf16_exp[idx];
                dst[off] ^= (prod & 0xff) as u8;
                dst[off + 1] ^= (prod >> 8) as u8;
            }
        }
        i += 8;
    }
    while i < len {
        let w = (src[i] as usize) | ((src[i + 1] as usize) << 8);
        if w != 0 {
            let mut idx = gf16_log[w] as usize + log_f;
            if idx >= GF16_ORDER {
                idx -= GF16_ORDER;
            }
            let prod = gf16_exp[idx];
            dst[i] ^= (prod & 0xff) as u8;
            dst[i + 1] ^= (prod >> 8) as u8;
        }
        i += 2;
    }
}

/// # Safety
/// `dst_ptr` and `src_ptr` must cover `len` bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_gf8_mul_add_slice(
    dst_ptr: *mut u8,
    src_ptr: *const u8,
    len: usize,
    factor: u8,
) {
    if dst_ptr.is_null() || src_ptr.is_null() {
        return;
    }
    let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, len) };
    let src = unsafe { slice::from_raw_parts(src_ptr, len) };
    gf8_mul_add_slice(dst, src, factor);
}

/// # Safety
/// `dst_ptr` and `src_ptr` must cover `len` bytes (`len` even).
#[no_mangle]
pub unsafe extern "C" fn cz_gf16_mul_add_slice(
    dst_ptr: *mut u8,
    src_ptr: *const u8,
    len: usize,
    factor: u16,
) {
    if dst_ptr.is_null() || src_ptr.is_null() {
        return;
    }
    let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, len) };
    let src = unsafe { slice::from_raw_parts(src_ptr, len) };
    gf16_mul_add_slice(dst, src, factor);
}

/// Batch-accumulate one `src` slice into `out_count` packed `dst_all` slices (`out_count * len` bytes)
/// using `factors_ptr` (`out_count` `u16`s). Eliminates per-slice WASM boundary crossings during PAR2 create!
///
/// # Safety
/// `dst_all_ptr` covers `out_count * len`, `src_ptr` covers `len`, `factors_ptr` covers `out_count` `u16`s.
#[no_mangle]
pub unsafe extern "C" fn cz_gf16_mul_add_multi(
    dst_all_ptr: *mut u8,
    out_count: usize,
    src_ptr: *const u8,
    len: usize,
    factors_ptr: *const u16,
) {
    if dst_all_ptr.is_null() || src_ptr.is_null() || factors_ptr.is_null() || out_count == 0 {
        return;
    }
    let dst_all = unsafe { slice::from_raw_parts_mut(dst_all_ptr, out_count * len) };
    let src = unsafe { slice::from_raw_parts(src_ptr, len) };
    let factors = unsafe { slice::from_raw_parts(factors_ptr, out_count) };
    for (idx, &factor) in factors.iter().enumerate() {
        let start = idx * len;
        gf16_mul_add_slice(&mut dst_all[start..start + len], src, factor);
    }
}
