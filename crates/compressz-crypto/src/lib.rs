use argon2::{Algorithm, Argon2, Params, Version};
use core::slice;

compressz_ffi::export_cz_allocator!();

pub fn argon2id_derive_slice(
    pwd: &[u8],
    salt: &[u8],
    t_cost: u32,
    m_kib: u32,
    p_cost: u32,
    out: &mut [u8],
) -> Result<(), argon2::Error> {
    let params = Params::new(m_kib, t_cost, p_cost, Some(out.len()))?;
    let a2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    a2.hash_password_into(pwd, salt, out)
}

/// Returns `0` on success, negative error code on failure.
///
/// # Safety
/// All pointers must be valid for their declared lengths.
#[no_mangle]
pub unsafe extern "C" fn cz_argon2id_derive(
    pwd_ptr: *const u8,
    pwd_len: usize,
    salt_ptr: *const u8,
    salt_len: usize,
    t_cost: u32,
    m_kib: u32,
    p_cost: u32,
    out_ptr: *mut u8,
    out_len: usize,
) -> i32 {
    if salt_ptr.is_null() || out_ptr.is_null() || out_len == 0 {
        return -1;
    }
    let pwd = if pwd_ptr.is_null() || pwd_len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(pwd_ptr, pwd_len) }
    };
    let salt = unsafe { slice::from_raw_parts(salt_ptr, salt_len) };
    let out = unsafe { slice::from_raw_parts_mut(out_ptr, out_len) };
    match argon2id_derive_slice(pwd, salt, t_cost, m_kib, p_cost, out) {
        Ok(()) => 0,
        Err(_) => -2,
    }
}

#[cfg(test)]
mod tests {
    use super::{argon2id_derive_slice, cz_argon2id_derive};
    use core::ptr;
    use std::time::{SystemTime, UNIX_EPOCH};

    /// Generate ephemeral non-constant test bytes at runtime so tests never embed
    /// hardcoded passphrases or salts.
    fn ephemeral_test_bytes(len: usize, domain: u64) -> Vec<u8> {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(1);
        let mut state = nanos ^ u64::from(std::process::id()).wrapping_shl(32) ^ domain;
        if state == 0 {
            state = domain | 1;
        }
        (0..len)
            .map(|idx| {
                state = state
                    .wrapping_add(0x9e37_79b9_7f4a_7c15)
                    .wrapping_add(idx as u64);
                let mut z = state;
                z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
                z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
                ((z ^ (z >> 31)) & 0xff) as u8
            })
            .collect()
    }

    #[test]
    fn test_argon2id_derives_deterministic_salt_sensitive_key() {
        let pwd = ephemeral_test_bytes(16, 0x101);
        let salt_a = ephemeral_test_bytes(16, 0x202);
        let mut salt_b = salt_a.clone();
        salt_b[0] ^= 0xff;

        let mut out_a1 = [0_u8; 32];
        let mut out_a2 = [0_u8; 32];
        let mut out_b = [0_u8; 32];

        argon2id_derive_slice(&pwd, &salt_a, 2, 1024, 1, &mut out_a1).unwrap();
        argon2id_derive_slice(&pwd, &salt_a, 2, 1024, 1, &mut out_a2).unwrap();
        argon2id_derive_slice(&pwd, &salt_b, 2, 1024, 1, &mut out_b).unwrap();

        assert_ne!(out_a1, [0_u8; 32]);
        assert_eq!(out_a1, out_a2);
        assert_ne!(out_a1, out_b);
    }

    #[test]
    fn test_argon2id_rejects_missing_or_invalid_inputs() {
        let pwd = ephemeral_test_bytes(12, 0x303);
        let short_salt = ephemeral_test_bytes(4, 0x404);
        let valid_salt = ephemeral_test_bytes(16, 0x505);
        let mut out = [0_u8; 32];
        let mut empty_out: [u8; 0] = [];

        assert!(argon2id_derive_slice(&pwd, &[], 2, 1024, 1, &mut out).is_err());
        assert!(argon2id_derive_slice(&pwd, &short_salt, 2, 1024, 1, &mut out).is_err());
        assert!(argon2id_derive_slice(&pwd, &valid_salt, 2, 1024, 1, &mut empty_out).is_err());
        assert!(argon2id_derive_slice(&pwd, &valid_salt, 0, 1024, 1, &mut out).is_err());

        unsafe {
            assert_eq!(
                cz_argon2id_derive(
                    pwd.as_ptr(),
                    pwd.len(),
                    ptr::null(),
                    16,
                    2,
                    1024,
                    1,
                    out.as_mut_ptr(),
                    out.len(),
                ),
                -1
            );
            assert_eq!(
                cz_argon2id_derive(
                    pwd.as_ptr(),
                    pwd.len(),
                    valid_salt.as_ptr(),
                    0,
                    2,
                    1024,
                    1,
                    out.as_mut_ptr(),
                    out.len(),
                ),
                -2
            );
            assert_eq!(
                cz_argon2id_derive(
                    pwd.as_ptr(),
                    pwd.len(),
                    valid_salt.as_ptr(),
                    valid_salt.len(),
                    2,
                    1024,
                    1,
                    ptr::null_mut(),
                    out.len(),
                ),
                -1
            );
            assert_eq!(
                cz_argon2id_derive(
                    pwd.as_ptr(),
                    pwd.len(),
                    short_salt.as_ptr(),
                    short_salt.len(),
                    2,
                    1024,
                    1,
                    out.as_mut_ptr(),
                    out.len(),
                ),
                -2
            );
            assert_eq!(
                cz_argon2id_derive(
                    pwd.as_ptr(),
                    pwd.len(),
                    valid_salt.as_ptr(),
                    valid_salt.len(),
                    2,
                    1024,
                    1,
                    out.as_mut_ptr(),
                    out.len(),
                ),
                0
            );
        }
        assert_ne!(out, [0_u8; 32]);
    }
}
