pub mod gf_rs;
pub mod hash;
pub mod pdf_salvage;

#[no_mangle]
pub extern "C" fn cz_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return core::ptr::null_mut();
    }
    let boxed = vec![0_u8; len].into_boxed_slice();
    Box::into_raw(boxed) as *mut u8
}

/// # Safety
/// `ptr` must have been allocated by `cz_alloc(len)` or a `cz_*` allocator with exact `len`.
#[no_mangle]
pub unsafe extern "C" fn cz_free(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let slice_ptr = core::ptr::slice_from_raw_parts_mut(ptr, len);
    drop(unsafe { Box::from_raw(slice_ptr) });
}

#[cfg(test)]
mod tests {
    use crate::gf_rs::{gf16_mul_add_slice, gf8_mul_add_slice};
    use crate::hash::{crc32_slice, md5_slice};
    use crate::pdf_salvage::salvage_pdf_objects_slice;

    #[test]
    fn test_crc32_and_md5_vectors() {
        assert_eq!(crc32_slice(b"123456789"), 0xcbf4_3926);
        assert_eq!(
            md5_slice(b"abc"),
            [
                0x90, 0x01, 0x50, 0x98, 0x3c, 0xd2, 0x4f, 0xb0, 0xd6, 0x96, 0x3f, 0x7d, 0x28, 0xe1,
                0x7f, 0x72
            ]
        );
    }

    #[test]
    fn test_gf8_and_gf16_identity_xor() {
        let src = [0x12_u8, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde, 0xf0, 0xaa, 0x55];
        let mut d8 = vec![0_u8; src.len()];
        gf8_mul_add_slice(&mut d8, &src, 1);
        assert_eq!(d8, src);
        gf8_mul_add_slice(&mut d8, &src, 7);
        gf8_mul_add_slice(&mut d8, &src, 7);
        assert_eq!(d8, src);

        let mut d16 = vec![0_u8; src.len()];
        gf16_mul_add_slice(&mut d16, &src, 1);
        assert_eq!(d16, src);
        gf16_mul_add_slice(&mut d16, &src, 0x0123);
        gf16_mul_add_slice(&mut d16, &src, 0x0123);
        assert_eq!(d16, src);
    }

    #[test]
    fn test_pdf_salvage_skips_streams() {
        let pdf = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n3 0 obj\n<< /Length 22 >>\nstream\n99 0 obj\nfake\nendobj\nendstream\nendobj\n%%EOF";
        let res = salvage_pdf_objects_slice(pdf, 200_000);
        assert!(res.has_header);
        assert!(res.has_eof);
        assert_eq!(res.root_object, Some(1));
        assert_eq!(res.objects.len(), 2);
        assert_eq!(res.objects[0].0, 1);
        assert_eq!(res.objects[1].0, 3);
    }
}
