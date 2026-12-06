use core::ptr;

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
