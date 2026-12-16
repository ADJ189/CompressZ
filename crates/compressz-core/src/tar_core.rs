use core::slice;

pub const TAR_OK: u32 = 0;
pub const TAR_ERR_CHECKSUM: u32 = 1;
pub const TAR_ERR_OCTAL_SIZE: u32 = 2;
pub const TAR_ERR_BOUNDS: u32 = 3;
pub const TAR_ERR_MAX_ENTRIES: u32 = 4;
pub const TAR_ERR_MAX_TOTAL_BYTES: u32 = 5;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TarScannedRecord {
    pub name_off: u32,
    pub name_len: u32,
    pub prefix_off: u32,
    pub prefix_len: u32,
    pub data_off: u32,
    pub data_len: u32,
    pub use_long_name: bool,
    pub pax_mode: bool,
}

fn trim_nul_space(slice_bytes: &[u8]) -> &[u8] {
    let mut end = 0usize;
    while end < slice_bytes.len() && slice_bytes[end] != 0 && slice_bytes[end] != b' ' {
        end += 1;
    }
    let mut start = 0usize;
    while start < end && slice_bytes[start] == b' ' {
        start += 1;
    }
    &slice_bytes[start..end]
}

fn trim_nul_only(slice_bytes: &[u8]) -> (usize, usize) {
    let mut end = 0usize;
    while end < slice_bytes.len() && slice_bytes[end] != 0 {
        end += 1;
    }
    (0, end)
}

fn parse_octal_field(field: &[u8]) -> Option<u64> {
    let trimmed = trim_nul_space(field);
    if trimmed.is_empty() {
        return Some(0);
    }
    let mut acc = 0u64;
    for &b in trimmed {
        if !(b'0'..=b'7').contains(&b) {
            return None;
        }
        acc = acc.checked_mul(8)?.checked_add(u64::from(b - b'0'))?;
    }
    Some(acc)
}

fn verify_header_checksum(block: &[u8]) -> Result<(), u32> {
    let chk_slice = trim_nul_space(&block[148..156]);
    if chk_slice.is_empty() {
        return Ok(());
    }
    let stored = parse_octal_field(chk_slice).ok_or(TAR_ERR_CHECKSUM)?;
    let mut unsigned_sum = 0i64;
    let mut signed_sum = 0i64;
    for (idx, &raw) in block[..512].iter().enumerate() {
        let b = if (148..156).contains(&idx) { b' ' } else { raw };
        unsigned_sum += i64::from(b);
        signed_sum += i64::from(b as i8);
    }
    let stored_i64 = i64::try_from(stored).map_err(|_| TAR_ERR_CHECKSUM)?;
    if stored_i64 != unsigned_sum && stored_i64 != signed_sum {
        return Err(TAR_ERR_CHECKSUM);
    }
    Ok(())
}

pub fn scan_tar_entries_slice(
    bytes: &[u8],
    max_entries: usize,
    max_total_bytes: usize,
) -> Result<Vec<TarScannedRecord>, u32> {
    let mut records = Vec::new();
    let mut offset = 0usize;
    let mut header_count = 0usize;
    let mut total_bytes = 0usize;

    // Pending overrides from GNU 'L' or PAX 'x' headers: (off, len, is_pax)
    let mut pending_override: Option<(usize, usize, bool)> = None;

    while offset + 512 <= bytes.len() {
        let block = &bytes[offset..offset + 512];
        if block.iter().all(|&b| b == 0) {
            break;
        }

        header_count += 1;
        if header_count > max_entries.saturating_mul(2) {
            return Err(TAR_ERR_MAX_ENTRIES);
        }

        verify_header_checksum(block)?;

        let size_u64 = parse_octal_field(&block[124..136]).ok_or(TAR_ERR_OCTAL_SIZE)?;
        let size = usize::try_from(size_u64).map_err(|_| TAR_ERR_BOUNDS)?;
        if size_u64 > 0x001f_ffff_ffff_ffff {
            return Err(TAR_ERR_OCTAL_SIZE);
        }

        let data_offset = offset.checked_add(512).ok_or(TAR_ERR_BOUNDS)?;
        let rem = size % 512;
        let padding = if rem == 0 { 0 } else { 512 - rem };
        let next_offset = data_offset
            .checked_add(size)
            .and_then(|v| v.checked_add(padding))
            .ok_or(TAR_ERR_BOUNDS)?;

        if next_offset <= offset || next_offset > bytes.len() {
            return Err(TAR_ERR_BOUNDS);
        }

        let typeflag = block[156];
        if typeflag == b'L' {
            total_bytes = total_bytes.checked_add(size).ok_or(TAR_ERR_MAX_TOTAL_BYTES)?;
            if total_bytes > max_total_bytes {
                return Err(TAR_ERR_MAX_TOTAL_BYTES);
            }
            pending_override = Some((data_offset, size, false));
            offset = next_offset;
            continue;
        }
        if typeflag == b'x' {
            total_bytes = total_bytes.checked_add(size).ok_or(TAR_ERR_MAX_TOTAL_BYTES)?;
            if total_bytes > max_total_bytes {
                return Err(TAR_ERR_MAX_TOTAL_BYTES);
            }
            pending_override = Some((data_offset, size, true));
            offset = next_offset;
            continue;
        }
        if typeflag == b'g' {
            total_bytes = total_bytes.checked_add(size).ok_or(TAR_ERR_MAX_TOTAL_BYTES)?;
            if total_bytes > max_total_bytes {
                return Err(TAR_ERR_MAX_TOTAL_BYTES);
            }
            offset = next_offset;
            continue;
        }
        if typeflag == b'5' {
            pending_override = None;
            offset = next_offset;
            continue;
        }

        if typeflag == b'0' || typeflag == 0 {
            let valid_override = match pending_override.take() {
                Some((ov_off, ov_len, is_pax)) => {
                    if is_pax {
                        Some((ov_off, ov_len, true))
                    } else {
                        let raw_long = &bytes[ov_off..ov_off + ov_len];
                        let (_, trimmed_nul_len) = trim_nul_only(raw_long);
                        let trimmed_ws = trim_nul_space(&raw_long[..trimmed_nul_len]);
                        if trimmed_ws.is_empty() {
                            None
                        } else {
                            Some((ov_off, ov_len, false))
                        }
                    }
                }
                None => None,
            };

            if let Some((ov_off, ov_len, is_pax)) = valid_override {
                if records.len() >= max_entries {
                    return Err(TAR_ERR_MAX_ENTRIES);
                }
                total_bytes = total_bytes.checked_add(size).ok_or(TAR_ERR_MAX_TOTAL_BYTES)?;
                if total_bytes > max_total_bytes {
                    return Err(TAR_ERR_MAX_TOTAL_BYTES);
                }
                records.push(TarScannedRecord {
                    name_off: u32::try_from(ov_off).map_err(|_| TAR_ERR_BOUNDS)?,
                    name_len: u32::try_from(ov_len).map_err(|_| TAR_ERR_BOUNDS)?,
                    prefix_off: 0,
                    prefix_len: 0,
                    data_off: u32::try_from(data_offset).map_err(|_| TAR_ERR_BOUNDS)?,
                    data_len: u32::try_from(size).map_err(|_| TAR_ERR_BOUNDS)?,
                    use_long_name: true,
                    pax_mode: is_pax,
                });
            } else {
                let (_, name_len) = trim_nul_only(&block[0..100]);
                let magic = trim_nul_space(&block[257..262]);
                let (prefix_off, prefix_len) = if magic == b"ustar" {
                    let (_, plen) = trim_nul_only(&block[345..500]);
                    if plen > 0 {
                        (offset + 345, plen)
                    } else {
                        (0, 0)
                    }
                } else {
                    (0, 0)
                };

                if name_len > 0 {
                    if records.len() >= max_entries {
                        return Err(TAR_ERR_MAX_ENTRIES);
                    }
                    total_bytes = total_bytes.checked_add(size).ok_or(TAR_ERR_MAX_TOTAL_BYTES)?;
                    if total_bytes > max_total_bytes {
                        return Err(TAR_ERR_MAX_TOTAL_BYTES);
                    }
                    records.push(TarScannedRecord {
                        name_off: u32::try_from(offset).map_err(|_| TAR_ERR_BOUNDS)?,
                        name_len: u32::try_from(name_len).map_err(|_| TAR_ERR_BOUNDS)?,
                        prefix_off: u32::try_from(prefix_off).map_err(|_| TAR_ERR_BOUNDS)?,
                        prefix_len: u32::try_from(prefix_len).map_err(|_| TAR_ERR_BOUNDS)?,
                        data_off: u32::try_from(data_offset).map_err(|_| TAR_ERR_BOUNDS)?,
                        data_len: u32::try_from(size).map_err(|_| TAR_ERR_BOUNDS)?,
                        use_long_name: false,
                        pax_mode: false,
                    });
                }
            }
        } else {
            // Non-regular entry (symlink, FIFO, etc.): clear any pending override so it
            // cannot bleed onto a later regular file.
            pending_override = None;
        }

        offset = next_offset;
    }

    Ok(records)
}

/// Fast POSIX UStar TAR scanner + bounds/checksum validator.
/// Writes `[status: u32, byte_len: u32]` to `out_meta_ptr`.
/// Record layout when status == 0: `[count: u32]`, followed by `count` records of 7 `u32`s:
/// `[name_off, name_len, prefix_off, prefix_len, data_off, data_len, flags]`
/// where `flags` bit 0 = `use_long_name`, bit 1 = `pax_mode`.
///
/// # Safety
/// `bytes_ptr` covers `len` readable bytes; `out_meta_ptr` points to 2 writable `u32` slots.
#[no_mangle]
pub unsafe extern "C" fn cz_scan_tar_entries(
    bytes_ptr: *const u8,
    len: usize,
    max_entries: u32,
    max_total_bytes: u32,
    out_meta_ptr: *mut u32,
) -> *mut u8 {
    if out_meta_ptr.is_null() {
        return core::ptr::null_mut();
    }
    unsafe {
        *out_meta_ptr = TAR_ERR_BOUNDS;
        *out_meta_ptr.add(1) = 0;
    }
    if bytes_ptr.is_null() || len > isize::MAX as usize {
        return core::ptr::null_mut();
    }
    let raw = unsafe { slice::from_raw_parts(bytes_ptr, len) };
    let records = match scan_tar_entries_slice(raw, max_entries as usize, max_total_bytes as usize)
    {
        Ok(r) => r,
        Err(code) => {
            unsafe {
                *out_meta_ptr = code;
                *out_meta_ptr.add(1) = 0;
            }
            return core::ptr::null_mut();
        }
    };

    let out_words = 1 + records.len() * 7;
    let out_bytes = out_words * 4;
    let ptr = compressz_ffi::alloc_bytes(out_bytes);
    if ptr.is_null() {
        return core::ptr::null_mut();
    }

    let mut buf = Vec::with_capacity(out_bytes);
    buf.extend_from_slice(&(records.len() as u32).to_le_bytes());
    for rec in records {
        let flags = (u32::from(rec.use_long_name)) | (u32::from(rec.pax_mode) << 1);
        buf.extend_from_slice(&rec.name_off.to_le_bytes());
        buf.extend_from_slice(&rec.name_len.to_le_bytes());
        buf.extend_from_slice(&rec.prefix_off.to_le_bytes());
        buf.extend_from_slice(&rec.prefix_len.to_le_bytes());
        buf.extend_from_slice(&rec.data_off.to_le_bytes());
        buf.extend_from_slice(&rec.data_len.to_le_bytes());
        buf.extend_from_slice(&flags.to_le_bytes());
    }

    unsafe {
        core::ptr::copy_nonoverlapping(buf.as_ptr(), ptr, out_bytes);
        *out_meta_ptr = TAR_OK;
        *out_meta_ptr.add(1) = u32::try_from(out_bytes).unwrap_or(0);
    }
    ptr
}
