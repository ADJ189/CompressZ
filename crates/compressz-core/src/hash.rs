use core::slice;

// ── Slice-by-8 IEEE 802.3 CRC-32 ────────────────────────────────────────────

const fn build_crc32_tables() -> [[u32; 256]; 8] {
    let mut tables = [[0_u32; 256]; 8];
    let mut i = 0_usize;
    while i < 256 {
        let mut c = i as u32;
        let mut k = 0;
        while k < 8 {
            c = if (c & 1) != 0 {
                0xedb8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
            k += 1;
        }
        tables[0][i] = c;
        i += 1;
    }
    let mut t = 1_usize;
    while t < 8 {
        let mut i = 0_usize;
        while i < 256 {
            let prev = tables[t - 1][i];
            tables[t][i] = (prev >> 8) ^ tables[0][(prev & 0xff) as usize];
            i += 1;
        }
        t += 1;
    }
    tables
}

const CRC_TABLES: [[u32; 256]; 8] = build_crc32_tables();

/// Update a running IEEE 802.3 CRC-32 state (initialized with `0xffffffff`).
#[inline]
pub fn crc32_step_slice(mut crc: u32, data: &[u8]) -> u32 {
    let mut i = 0_usize;
    let len = data.len();
    while i + 8 <= len {
        let lo = u32::from_le_bytes([data[i], data[i + 1], data[i + 2], data[i + 3]]) ^ crc;
        let hi = u32::from_le_bytes([data[i + 4], data[i + 5], data[i + 6], data[i + 7]]);
        crc = CRC_TABLES[7][(lo & 0xff) as usize]
            ^ CRC_TABLES[6][((lo >> 8) & 0xff) as usize]
            ^ CRC_TABLES[5][((lo >> 16) & 0xff) as usize]
            ^ CRC_TABLES[4][((lo >> 24) & 0xff) as usize]
            ^ CRC_TABLES[3][(hi & 0xff) as usize]
            ^ CRC_TABLES[2][((hi >> 8) & 0xff) as usize]
            ^ CRC_TABLES[1][((hi >> 16) & 0xff) as usize]
            ^ CRC_TABLES[0][((hi >> 24) & 0xff) as usize];
        i += 8;
    }
    while i < len {
        crc = CRC_TABLES[0][((crc ^ data[i] as u32) & 0xff) as usize] ^ (crc >> 8);
        i += 1;
    }
    crc
}

#[inline]
pub fn crc32_slice(data: &[u8]) -> u32 {
    !crc32_step_slice(0xffff_ffff, data)
}

// ── Cleanroom RFC 1321 MD5 (PAR2 packet/slice spec requirement only) ────────

const MD5_SHIFTS: [u32; 64] = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9,
    14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15,
    21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K: [u32; 64] = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
];

#[inline]
fn md5_block(state: &mut [u32; 4], block: &[u8; 64]) {
    let mut m = [0_u32; 16];
    for (j, slot) in m.iter_mut().enumerate() {
        let o = j * 4;
        *slot = u32::from_le_bytes([block[o], block[o + 1], block[o + 2], block[o + 3]]);
    }

    let mut a = state[0];
    let mut b = state[1];
    let mut c = state[2];
    let mut d = state[3];

    for i in 0..64 {
        let (f, g) = if i < 16 {
            ((b & c) | (!b & d), i)
        } else if i < 32 {
            ((d & b) | (!d & c), (5 * i + 1) & 15)
        } else if i < 48 {
            (b ^ c ^ d, (3 * i + 5) & 15)
        } else {
            (c ^ (b | !d), (7 * i) & 15)
        };
        let temp = d;
        d = c;
        c = b;
        let sum = a.wrapping_add(f).wrapping_add(MD5_K[i]).wrapping_add(m[g]);
        b = b.wrapping_add(sum.rotate_left(MD5_SHIFTS[i]));
        a = temp;
    }

    state[0] = state[0].wrapping_add(a);
    state[1] = state[1].wrapping_add(b);
    state[2] = state[2].wrapping_add(c);
    state[3] = state[3].wrapping_add(d);
}

pub fn md5_slice(input: &[u8]) -> [u8; 16] {
    let mut state = [0x6745_2301_u32, 0xefcd_ab89, 0x98ba_dcfe, 0x1032_5476];
    let full_blocks = input.len() / 64;
    for b in 0..full_blocks {
        let off = b * 64;
        let blk: &[u8; 64] = input[off..off + 64].try_into().unwrap();
        md5_block(&mut state, blk);
    }

    let rem = input.len() - full_blocks * 64;
    let mut tail = [0_u8; 128];
    tail[..rem].copy_from_slice(&input[full_blocks * 64..]);
    tail[rem] = 0x80;
    let pad_blocks = if rem < 56 { 1 } else { 2 };
    let bit_len = (input.len() as u64).wrapping_mul(8);
    tail[pad_blocks * 64 - 8..pad_blocks * 64].copy_from_slice(&bit_len.to_le_bytes());

    let blk1: &[u8; 64] = tail[0..64].try_into().unwrap();
    md5_block(&mut state, blk1);
    if pad_blocks == 2 {
        let blk2: &[u8; 64] = tail[64..128].try_into().unwrap();
        md5_block(&mut state, blk2);
    }

    let mut out = [0_u8; 16];
    for (i, &w) in state.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&w.to_le_bytes());
    }
    out
}

/// # Safety
/// `ptr` must cover `len` bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_crc32_step(state: u32, ptr: *const u8, len: usize) -> u32 {
    if ptr.is_null() || len == 0 {
        return state;
    }
    let data = unsafe { slice::from_raw_parts(ptr, len) };
    crc32_step_slice(state, data)
}

/// # Safety
/// `ptr` must cover `len` bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_crc32(ptr: *const u8, len: usize) -> u32 {
    if ptr.is_null() || len == 0 {
        return 0;
    }
    let data = unsafe { slice::from_raw_parts(ptr, len) };
    crc32_slice(data)
}

/// # Safety
/// `ptr` covers `len` bytes; `out16_ptr` covers 16 bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_md5(ptr: *const u8, len: usize, out16_ptr: *mut u8) {
    if out16_ptr.is_null() {
        return;
    }
    let data = if ptr.is_null() || len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(ptr, len) }
    };
    let digest = md5_slice(data);
    let out = unsafe { slice::from_raw_parts_mut(out16_ptr, 16) };
    out.copy_from_slice(&digest);
}
