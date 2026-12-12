use core::{ptr, slice};

/// Allocate `len` zeroed bytes in WASM linear memory for host writes.
#[inline]
pub fn alloc_bytes(len: usize) -> *mut u8 {
    if len == 0 {
        return ptr::null_mut();
    }
    let boxed = vec![0_u8; len].into_boxed_slice();
    Box::into_raw(boxed) as *mut u8
}

/// Free a buffer previously allocated by [`alloc_bytes`] with exact `len`.
///
/// # Safety
/// `ptr` must have been returned by `alloc_bytes(len)` (or an equivalent boxed slice of `len`
/// bytes) and must not have been freed previously.
#[inline]
pub unsafe fn free_bytes(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let slice_ptr = ptr::slice_from_raw_parts_mut(ptr, len);
    drop(unsafe { Box::from_raw(slice_ptr) });
}

/// Export `cz_alloc` and `cz_free` directly from the invoking `cdylib` crate.
#[macro_export]
macro_rules! export_cz_allocator {
    () => {
        /// Allocate `len` bytes in WASM linear memory for host writes and return pointer.
        #[no_mangle]
        pub extern "C" fn cz_alloc(len: usize) -> *mut u8 {
            $crate::alloc_bytes(len)
        }

        /// Free buffer previously allocated by `cz_alloc` or returned by a `cz_*` allocator.
        ///
        /// # Safety
        /// `ptr` must have been returned by `cz_alloc(len)` with exact `len` and not freed before.
        #[no_mangle]
        pub unsafe extern "C" fn cz_free(ptr: *mut u8, len: usize) {
            unsafe { $crate::free_bytes(ptr, len) };
        }
    };
}

/// Pack a `[status][payload...]` buffer in WASM linear memory and write total length to `out_len_ptr`.
///
/// # Safety
/// If `out_len_ptr` is non-null, it must be valid for a single `u32` write.
pub unsafe fn pack_status(status: u8, payload: &[u8], out_len_ptr: *mut u32) -> *mut u8 {
    let total = payload.len().saturating_add(1);
    let ptr = alloc_bytes(total);
    if ptr.is_null() {
        if !out_len_ptr.is_null() {
            unsafe { *out_len_ptr = 0 };
        }
        return ptr::null_mut();
    }
    unsafe {
        *ptr = status;
        if !payload.is_empty() {
            ptr::copy_nonoverlapping(payload.as_ptr(), ptr.add(1), payload.len());
        }
        if !out_len_ptr.is_null() {
            *out_len_ptr = u32::try_from(total).unwrap_or(0);
        }
    }
    ptr
}

/// Pack `Result<Vec<u8>, String>` as status `0` (success) or `1` (error message).
///
/// # Safety
/// If `out_len_ptr` is non-null, it must be valid for a single `u32` write.
pub unsafe fn finish_status(res: Result<Vec<u8>, String>, out_len_ptr: *mut u32) -> *mut u8 {
    match res {
        Ok(payload) => unsafe { pack_status(0, &payload, out_len_ptr) },
        Err(msg) => unsafe { pack_status(1, msg.as_bytes(), out_len_ptr) },
    }
}

/// Validate a non-null, non-empty raw byte buffer and return it as a slice.
///
/// # Safety
/// When non-null and `len > 0`, `ptr` must be valid for reading `len` bytes.
pub unsafe fn nonempty_slice<'a>(
    ptr: *const u8,
    len: usize,
    empty_msg: &'static str,
) -> Result<&'a [u8], &'static str> {
    if ptr.is_null() || len == 0 {
        return Err(empty_msg);
    }
    Ok(unsafe { slice::from_raw_parts(ptr, len) })
}

/// Validate an RGBA8 buffer pointer and dimensions `(src_w, src_h)`, checking for overflow.
///
/// # Safety
/// When `rgba_ptr` is non-null and dimensions are non-zero, it must be valid for `src_w * src_h * 4` bytes.
pub unsafe fn rgba_slice<'a>(
    rgba_ptr: *const u8,
    src_w: u32,
    src_h: u32,
) -> Result<(&'a [u8], usize, usize), &'static str> {
    let w = src_w as usize;
    let h = src_h as usize;
    let Some(byte_len) = w.checked_mul(h).and_then(|p| p.checked_mul(4)) else {
        return Err("Image dimension overflow");
    };
    if rgba_ptr.is_null() || byte_len == 0 {
        return Err("Empty image buffer");
    }
    Ok((unsafe { slice::from_raw_parts(rgba_ptr, byte_len) }, w, h))
}

/// Validate an RGBA8 input buffer, invoke `f(rgba, w, h)`, and pack the returned payload or error.
///
/// # Safety
/// `rgba_ptr` must be valid for `src_w * src_h * 4` bytes when non-null; `out_len_ptr` must be valid for a `u32` write when non-null.
pub unsafe fn run_rgba_status<F>(
    rgba_ptr: *const u8,
    src_w: u32,
    src_h: u32,
    out_len_ptr: *mut u32,
    f: F,
) -> *mut u8
where
    F: FnOnce(&[u8], usize, usize) -> Result<Vec<u8>, String>,
{
    let res = match unsafe { rgba_slice(rgba_ptr, src_w, src_h) } {
        Ok((rgba, w, h)) => f(rgba, w, h),
        Err(msg) => Err(msg.to_string()),
    };
    unsafe { finish_status(res, out_len_ptr) }
}
