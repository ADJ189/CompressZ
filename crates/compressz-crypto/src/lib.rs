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
    use super::argon2id_derive_slice;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn test_argon2id_rfc9106_smoke() {
        let mut out = [0_u8; 32];
        let mut salt = [0_u8; 16];
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
            .to_le_bytes();
        salt.copy_from_slice(&nanos);
        argon2id_derive_slice(b"password", &salt, 2, 1024, 1, &mut out).unwrap();
        assert_ne!(out, [0_u8; 32]);
    }
}
