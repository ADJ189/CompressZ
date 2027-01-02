use core::slice;

const PNG_SIG: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MAX_EXIF_CHUNK_BYTES: usize = 200 * 1024 * 1024;

pub const SEG_APP1_EXIF: u32 = 1 << 0;
pub const SEG_APP1_XMP: u32 = 1 << 1;
pub const SEG_APP13_IPTC: u32 = 1 << 2;
pub const SEG_COM: u32 = 1 << 3;
pub const SEG_APP12: u32 = 1 << 4;
pub const SEG_APP2_ICC: u32 = 1 << 5;
pub const SEG_PNG_EXIF: u32 = 1 << 6;
pub const SEG_PNG_TEXT: u32 = 1 << 7;
pub const SEG_PNG_ITXT: u32 = 1 << 8;
pub const SEG_PNG_ZTXT: u32 = 1 << 9;
pub const SEG_PNG_TIME: u32 = 1 << 10;
pub const SEG_PNG_ICCP: u32 = 1 << 11;
pub const SEG_WEBP_EXIF: u32 = 1 << 12;
pub const SEG_WEBP_XMP: u32 = 1 << 13;
pub const SEG_WEBP_ICCP: u32 = 1 << 14;
pub const SEG_APP2_MPF: u32 = 1 << 15;
pub const SEG_JPEG_TRAILING: u32 = 1 << 16;

pub const STRIP_FLAG_ICC: u32 = 1 << 0;
pub const STRIP_FLAG_DROP_ORIENTATION: u32 = 1 << 1;

pub struct StripResult {
    pub bytes: Vec<u8>,
    pub stripped_mask: u32,
}

fn is_icc_app2(payload: &[u8]) -> bool {
    payload.starts_with(b"ICC_PROFILE\0")
}

fn is_mpf_app2(payload: &[u8]) -> bool {
    payload.starts_with(b"MPF\0")
}

fn is_exif_app1(payload: &[u8]) -> bool {
    payload.starts_with(b"Exif\0\0")
}

fn is_xmp_app1(payload: &[u8]) -> bool {
    payload.starts_with(b"http://ns.adobe.com/xap/1.0/\0")
        || payload.starts_with(b"http://ns.adobe.com/xmp/extension/\0")
}

fn read_tiff_orientation(tiff: &[u8]) -> Option<u16> {
    if tiff.len() < 8 {
        return None;
    }
    let le = if tiff[0] == 0x49 && tiff[1] == 0x49 {
        true
    } else if tiff[0] == 0x4d && tiff[1] == 0x4d {
        false
    } else {
        return None;
    };
    let read_u16 = |off: usize| -> Option<u16> {
        let s = tiff.get(off..off.checked_add(2)?)?;
        Some(if le {
            u16::from_le_bytes([s[0], s[1]])
        } else {
            u16::from_be_bytes([s[0], s[1]])
        })
    };
    let read_u32 = |off: usize| -> Option<u32> {
        let s = tiff.get(off..off.checked_add(4)?)?;
        Some(if le {
            u32::from_le_bytes([s[0], s[1], s[2], s[3]])
        } else {
            u32::from_be_bytes([s[0], s[1], s[2], s[3]])
        })
    };
    if read_u16(2)? != 42 {
        return None;
    }
    let ifd_off = read_u32(4)? as usize;
    if ifd_off < 8 {
        return None;
    }
    let count = read_u16(ifd_off)? as usize;
    if count > 512 || ifd_off.checked_add(2)?.checked_add(count.checked_mul(12)?)? > tiff.len() {
        return None;
    }
    for i in 0..count {
        let off = ifd_off + 2 + i * 12;
        let tag = read_u16(off)?;
        let ftype = read_u16(off + 2)?;
        let vcount = read_u32(off + 4)?;
        if tag == 0x0112 && ftype == 3 && vcount == 1 {
            let val = read_u16(off + 8)?;
            return if (2..=8).contains(&val) { Some(val) } else { None };
        }
    }
    None
}

fn build_orientation_app1(orientation: u16) -> [u8; 36] {
    let mut seg = [0u8; 36];
    seg[0] = 0xff;
    seg[1] = 0xe1;
    seg[2..4].copy_from_slice(&34u16.to_be_bytes());
    seg[4..10].copy_from_slice(b"Exif\0\0");
    // Little-endian TIFF header
    seg[10] = 0x49;
    seg[11] = 0x49;
    seg[12..14].copy_from_slice(&42u16.to_le_bytes());
    seg[14..18].copy_from_slice(&8u32.to_le_bytes());
    // IFD0: 1 entry (Orientation 0x0112, SHORT=3, count=1, value=orientation)
    seg[18..20].copy_from_slice(&1u16.to_le_bytes());
    seg[20..22].copy_from_slice(&0x0112u16.to_le_bytes());
    seg[22..24].copy_from_slice(&3u16.to_le_bytes());
    seg[24..28].copy_from_slice(&1u32.to_le_bytes());
    seg[28..30].copy_from_slice(&orientation.to_le_bytes());
    seg
}

fn find_jpeg_primary_end(bytes: &[u8], tail_start: usize) -> usize {
    let mut pos = tail_start;
    while pos < bytes.len() {
        if bytes[pos] != 0xff {
            pos += 1;
            continue;
        }
        let marker_start = pos;
        while pos < bytes.len() && bytes[pos] == 0xff {
            pos += 1;
        }
        if pos >= bytes.len() {
            return marker_start;
        }
        let marker = bytes[pos];
        pos += 1;
        if marker == 0x00 || marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
            continue;
        }
        if marker == 0xd9 {
            return pos;
        }
        if marker == 0xd8 {
            // Appended secondary JPEG SOI without a preceding primary EOI — drop tail.
            return marker_start;
        }
        if pos + 2 > bytes.len() {
            return marker_start;
        }
        let seg_len = u16::from_be_bytes([bytes[pos], bytes[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > bytes.len() {
            return marker_start;
        }
        pos += seg_len;
    }
    bytes.len()
}

fn strip_jpeg(bytes: &[u8], strip_icc: bool, preserve_orientation: bool) -> Option<StripResult> {
    if bytes.len() < 4 || bytes[0] != 0xff || bytes[1] != 0xd8 {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(&[0xff, 0xd8]);
    let mut pos = 2usize;
    let mut mask = 0u32;
    let mut saved_orientation: Option<u16> = None;
    let mut saw_app0 = false;
    let mut insert_orient_at = 2usize;

    while pos < bytes.len() {
        if bytes[pos] != 0xff {
            return None;
        }
        let seg_start = pos;
        while pos < bytes.len() && bytes[pos] == 0xff {
            pos += 1;
        }
        if pos >= bytes.len() {
            break;
        }
        let marker = bytes[pos];
        pos += 1;

        if marker == 0x00 {
            continue;
        }
        if marker == 0xd9 || marker == 0xda {
            if preserve_orientation {
                if let Some(orient) = saved_orientation {
                    let app1 = build_orientation_app1(orient);
                    let at = insert_orient_at.min(out.len());
                    out.splice(at..at, app1);
                }
            }
            let primary_end = find_jpeg_primary_end(bytes, seg_start);
            if primary_end < bytes.len() {
                mask |= SEG_JPEG_TRAILING;
            }
            out.extend_from_slice(&bytes[seg_start..primary_end]);
            return Some(StripResult {
                bytes: out,
                stripped_mask: mask,
            });
        }
        if marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
            out.extend_from_slice(&bytes[seg_start..pos]);
            continue;
        }
        if pos + 2 > bytes.len() {
            return None;
        }
        let seg_len = u16::from_be_bytes([bytes[pos], bytes[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > bytes.len() {
            return None;
        }
        let payload = &bytes[pos + 2..pos + seg_len];
        let seg_end = pos + seg_len;

        let drop_bit = if marker == 0xe1 && is_exif_app1(payload) {
            if preserve_orientation && saved_orientation.is_none() && payload.len() >= 6 {
                saved_orientation = read_tiff_orientation(&payload[6..]);
            }
            SEG_APP1_EXIF
        } else if marker == 0xe1 && is_xmp_app1(payload) {
            SEG_APP1_XMP
        } else if marker == 0xed {
            SEG_APP13_IPTC
        } else if marker == 0xfe {
            SEG_COM
        } else if marker == 0xec {
            SEG_APP12
        } else if marker == 0xe2 && is_mpf_app2(payload) {
            SEG_APP2_MPF
        } else if marker == 0xe2 && is_icc_app2(payload) && strip_icc {
            SEG_APP2_ICC
        } else {
            0
        };

        if drop_bit != 0 {
            mask |= drop_bit;
        } else {
            out.extend_from_slice(&bytes[seg_start..seg_end]);
            if marker == 0xe0 && !saw_app0 {
                saw_app0 = true;
                insert_orient_at = out.len();
            }
        }
        pos = seg_end;
    }

    if preserve_orientation {
        if let Some(orient) = saved_orientation {
            let app1 = build_orientation_app1(orient);
            let at = insert_orient_at.min(out.len());
            out.splice(at..at, app1);
        }
    }
    Some(StripResult {
        bytes: out,
        stripped_mask: mask,
    })
}

fn strip_png(bytes: &[u8], strip_icc: bool) -> Option<StripResult> {
    if bytes.len() < 8 || bytes[..8] != PNG_SIG {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(&PNG_SIG);
    let mut pos = 8usize;
    let mut mask = 0u32;

    while pos + 12 <= bytes.len() {
        let len = u32::from_be_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]])
            as usize;
        if len > MAX_EXIF_CHUNK_BYTES {
            return None;
        }
        let total = len.checked_add(12)?;
        let end = pos.checked_add(total)?;
        if end > bytes.len() {
            return None;
        }
        let ctype = &bytes[pos + 4..pos + 8];
        let drop_bit = match ctype {
            b"eXIf" => SEG_PNG_EXIF,
            b"tEXt" => SEG_PNG_TEXT,
            b"iTXt" => SEG_PNG_ITXT,
            b"zTXt" => SEG_PNG_ZTXT,
            b"tIME" => SEG_PNG_TIME,
            b"iCCP" if strip_icc => SEG_PNG_ICCP,
            _ => 0,
        };
        if drop_bit != 0 {
            mask |= drop_bit;
        } else {
            out.extend_from_slice(&bytes[pos..end]);
        }
        pos = end;
        if ctype == b"IEND" {
            break;
        }
    }

    Some(StripResult {
        bytes: out,
        stripped_mask: mask,
    })
}

fn strip_webp(bytes: &[u8], strip_icc: bool) -> Option<StripResult> {
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return None;
    }
    let mut kept_body: Vec<u8> = Vec::with_capacity(bytes.len().saturating_sub(12));
    let mut pos = 12usize;
    let mut mask = 0u32;

    while pos + 8 <= bytes.len() {
        let fourcc = &bytes[pos..pos + 4];
        let size =
            u32::from_le_bytes([bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]])
                as usize;
        if size > MAX_EXIF_CHUNK_BYTES {
            return None;
        }
        let data_start = pos + 8;
        let data_end = data_start.checked_add(size)?;
        if data_end > bytes.len() {
            return None;
        }
        let pad = size & 1;

        let drop_bit = match fourcc {
            b"EXIF" => SEG_WEBP_EXIF,
            b"XMP " => SEG_WEBP_XMP,
            b"ICCP" if strip_icc => SEG_WEBP_ICCP,
            _ => 0,
        };

        if drop_bit != 0 {
            mask |= drop_bit;
        } else {
            kept_body.extend_from_slice(fourcc);
            kept_body.extend_from_slice(&(size as u32).to_le_bytes());
            if fourcc == b"VP8X" && size >= 1 {
                let mut first = bytes[data_start];
                first &= !(0x08 | 0x04 | if strip_icc { 0x20 } else { 0 });
                kept_body.push(first);
                kept_body.extend_from_slice(&bytes[data_start + 1..data_end]);
            } else {
                kept_body.extend_from_slice(&bytes[data_start..data_end]);
            }
            if pad == 1 {
                kept_body.push(0);
            }
        }

        pos = data_end.checked_add(pad)?;
    }

    let body_len = u32::try_from(4 + kept_body.len()).ok()?;
    let mut out = Vec::with_capacity(8 + body_len as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&body_len.to_le_bytes());
    out.extend_from_slice(b"WEBP");
    out.extend_from_slice(&kept_body);

    Some(StripResult {
        bytes: out,
        stripped_mask: mask,
    })
}

pub fn strip_container_metadata_slice(bytes: &[u8], strip_icc: bool) -> Option<StripResult> {
    strip_container_metadata_slice_opts(bytes, strip_icc, true)
}

pub fn strip_container_metadata_slice_opts(
    bytes: &[u8],
    strip_icc: bool,
    preserve_orientation: bool,
) -> Option<StripResult> {
    if bytes.len() >= 2 && bytes[0] == 0xff && bytes[1] == 0xd8 {
        return strip_jpeg(bytes, strip_icc, preserve_orientation);
    }
    if bytes.len() >= 8 && bytes[..8] == PNG_SIG {
        return strip_png(bytes, strip_icc);
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return strip_webp(bytes, strip_icc);
    }
    None
}

/// Losslessly strip container metadata (JPEG, PNG, WebP) in Rust WASM memory.
/// `strip_icc` is treated as a flag bitfield:
/// - bit 0 (`STRIP_FLAG_ICC`): also strip ICC color profile
/// - bit 1 (`STRIP_FLAG_DROP_ORIENTATION`): also drop JPEG EXIF Orientation tag
///
/// Writes `[out_len: u32, stripped_mask: u32]` to `out_meta_ptr` (8 bytes).
///
/// # Safety
/// `bytes_ptr` covers `len` readable bytes; `out_meta_ptr` points to 2 writable `u32` slots.
#[no_mangle]
pub unsafe extern "C" fn cz_strip_container_metadata(
    bytes_ptr: *const u8,
    len: usize,
    flags: u32,
    out_meta_ptr: *mut u32,
) -> *mut u8 {
    if out_meta_ptr.is_null() {
        return core::ptr::null_mut();
    }
    unsafe {
        *out_meta_ptr = 0;
        *out_meta_ptr.add(1) = 0;
    }
    if bytes_ptr.is_null() || !(4..=MAX_EXIF_CHUNK_BYTES).contains(&len) || len > isize::MAX as usize {
        return core::ptr::null_mut();
    }
    let raw = unsafe { slice::from_raw_parts(bytes_ptr, len) };
    let strip_icc = (flags & STRIP_FLAG_ICC) != 0;
    let preserve_orientation = (flags & STRIP_FLAG_DROP_ORIENTATION) == 0;
    let Some(res) = strip_container_metadata_slice_opts(raw, strip_icc, preserve_orientation) else {
        return core::ptr::null_mut();
    };
    let out_len = res.bytes.len();
    let ptr = compressz_ffi::alloc_bytes(out_len);
    if ptr.is_null() {
        return core::ptr::null_mut();
    }
    unsafe {
        core::ptr::copy_nonoverlapping(res.bytes.as_ptr(), ptr, out_len);
        *out_meta_ptr = u32::try_from(out_len).unwrap_or(0);
        *out_meta_ptr.add(1) = res.stripped_mask;
    }
    ptr
}
