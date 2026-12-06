use core::slice;

#[inline]
fn find_subslice(haystack: &[u8], needle: &[u8], start: usize) -> Option<usize> {
    if needle.is_empty() || start + needle.len() > haystack.len() {
        return None;
    }
    haystack[start..]
        .windows(needle.len())
        .position(|w| w == needle)
        .map(|p| start + p)
}

#[inline]
fn is_word_boundary(b: u8) -> bool {
    !(b.is_ascii_alphanumeric() || b == b'_')
}

#[inline]
fn is_stream_eol(bytes: &[u8], pos: usize) -> usize {
    if pos >= bytes.len() {
        return 0;
    }
    if bytes[pos] == b'\r' {
        if pos + 1 < bytes.len() && bytes[pos + 1] == b'\n' {
            2
        } else {
            1
        }
    } else if bytes[pos] == b'\n' {
        1
    } else {
        0
    }
}

fn contains_type_catalog(dict: &[u8]) -> bool {
    let mut i = 0_usize;
    while let Some(pos) = find_subslice(dict, b"/Type", i) {
        let mut p = pos + 5;
        while p < dict.len() && dict[p].is_ascii_whitespace() {
            p += 1;
        }
        if dict.len() >= p + 8
            && &dict[p..p + 8] == b"/Catalog"
            && (p + 8 == dict.len() || is_word_boundary(dict[p + 8]))
        {
            return true;
        }
        i = pos + 5;
    }
    false
}

pub struct SalvageResult {
    pub has_header: bool,
    pub has_eof: bool,
    pub root_object: Option<u32>,
    pub objects: Vec<(u32, u32)>,
    pub overflow_obj: Option<u32>,
}

/// Zero-string-copy raw byte scanner matching TS `salvagePdfObjects`.
pub fn salvage_pdf_objects_slice(bytes: &[u8], max_objects: u32) -> SalvageResult {
    let header_window = &bytes[..bytes.len().min(1024 + 5)];
    let has_header = find_subslice(header_window, b"%PDF-", 0)
        .map(|p| p < 1024)
        .unwrap_or(false);
    let has_eof = find_subslice(bytes, b"%%EOF", 0).is_some();

    // Build stream exclusion ranges: [start_of_stream, end_of_endstream]
    let mut stream_ranges: Vec<(usize, usize)> = Vec::new();
    let mut scan = 0_usize;
    while let Some(pos) = find_subslice(bytes, b"stream", scan) {
        let boundary_ok = pos == 0 || is_word_boundary(bytes[pos - 1]);
        let eol_len = is_stream_eol(bytes, pos + 6);
        if boundary_ok && eol_len > 0 {
            let content_start = pos + 6 + eol_len;
            if let Some(end_idx) = find_subslice(bytes, b"endstream", content_start) {
                stream_ranges.push((pos, end_idx + 9));
                scan = end_idx + 9;
                continue;
            }
        }
        scan = pos + 6;
    }

    let mut objects: Vec<(u32, u32)> = Vec::new();
    let mut root_object: Option<u32> = None;
    let mut range_idx = 0_usize;
    let mut i = 0_usize;

    while let Some(obj_pos) = find_subslice(bytes, b"obj", i) {
        while range_idx < stream_ranges.len() && stream_ranges[range_idx].1 <= obj_pos {
            range_idx += 1;
        }
        if range_idx < stream_ranges.len() && obj_pos >= stream_ranges[range_idx].0 {
            i = stream_ranges[range_idx].1;
            continue;
        }

        let after_ok = obj_pos + 3 == bytes.len() || is_word_boundary(bytes[obj_pos + 3]);
        if !after_ok || obj_pos == 0 || !bytes[obj_pos - 1].is_ascii_whitespace() {
            i = obj_pos + 3;
            continue;
        }

        // Walk backwards: <objNum> <ws+> <genNum (1..5 digits)> <ws+> obj
        let mut p = obj_pos;
        while p > 0 && bytes[p - 1].is_ascii_whitespace() {
            p -= 1;
        }
        let gen_end = p;
        while p > 0 && bytes[p - 1].is_ascii_digit() {
            p -= 1;
        }
        let gen_len = gen_end - p;
        if gen_len == 0 || gen_len > 5 || p == 0 || !bytes[p - 1].is_ascii_whitespace() {
            i = obj_pos + 3;
            continue;
        }
        while p > 0 && bytes[p - 1].is_ascii_whitespace() {
            p -= 1;
        }
        let num_end = p;
        while p > 0 && bytes[p - 1].is_ascii_digit() {
            p -= 1;
        }
        let num_len = num_end - p;
        if num_len == 0 || num_len > 10 || (p > 0 && !is_word_boundary(bytes[p - 1])) {
            i = obj_pos + 3;
            continue;
        }

        let obj_num_val = bytes[p..num_end]
            .iter()
            .fold(0_u64, |acc, &d| acc * 10 + (d - b'0') as u64);
        if obj_num_val > max_objects as u64 {
            return SalvageResult {
                has_header,
                has_eof,
                root_object,
                objects,
                overflow_obj: Some(obj_num_val.min(u32::MAX as u64) as u32),
            };
        }
        let obj_num = obj_num_val as u32;
        objects.push((obj_num, p as u32));

        let body_end = find_subslice(bytes, b"endobj", p)
            .unwrap_or_else(|| bytes.len().min(p + 4096));
        let raw_body = &bytes[p..body_end];
        // Truncate at first stream marker
        let mut dict_end = raw_body.len();
        let mut s_scan = 0_usize;
        while let Some(sp) = find_subslice(raw_body, b"stream", s_scan) {
            if (sp == 0 || is_word_boundary(raw_body[sp - 1]))
                && is_stream_eol(raw_body, sp + 6) > 0
            {
                dict_end = sp;
                break;
            }
            s_scan = sp + 6;
        }
        if contains_type_catalog(&raw_body[..dict_end]) {
            root_object = Some(obj_num);
        }

        i = obj_pos + 3;
    }

    SalvageResult {
        has_header,
        has_eof,
        root_object,
        objects,
        overflow_obj: None,
    }
}

/// Allocates and returns packed binary salvage report:
/// `[status(u8: 0=ok, 1=overflow), has_header(u8), has_eof(u8), pad(u8), root_obj(i32 LE), count_or_overflow(u32 LE), (obj_num(u32 LE), offset(u32 LE)) * count]`
/// Caller frees with `cz_free(ptr, *out_len_ptr)`.
///
/// # Safety
/// `bytes_ptr` covers `len` bytes; `out_len_ptr` is valid for 1 `usize`.
#[no_mangle]
pub unsafe extern "C" fn cz_salvage_pdf_objects(
    bytes_ptr: *const u8,
    len: usize,
    max_objects: u32,
    out_len_ptr: *mut usize,
) -> *mut u8 {
    if bytes_ptr.is_null() || out_len_ptr.is_null() {
        return core::ptr::null_mut();
    }
    let bytes = unsafe { slice::from_raw_parts(bytes_ptr, len) };
    let res = salvage_pdf_objects_slice(bytes, max_objects);

    if let Some(ov) = res.overflow_obj {
        let mut buf = Vec::<u8>::with_capacity(12);
        buf.extend_from_slice(&[1, u8::from(res.has_header), u8::from(res.has_eof), 0]);
        buf.extend_from_slice(&(-1_i32).to_le_bytes());
        buf.extend_from_slice(&ov.to_le_bytes());
        let boxed = buf.into_boxed_slice();
        unsafe { *out_len_ptr = boxed.len() };
        return Box::into_raw(boxed) as *mut u8;
    }

    let total_len = 12 + res.objects.len() * 8;
    let mut buf = Vec::<u8>::with_capacity(total_len);
    buf.extend_from_slice(&[0, u8::from(res.has_header), u8::from(res.has_eof), 0]);
    let root_i32 = res.root_object.map(|v| v as i32).unwrap_or(-1);
    buf.extend_from_slice(&root_i32.to_le_bytes());
    buf.extend_from_slice(&(res.objects.len() as u32).to_le_bytes());
    for (num, off) in res.objects {
        buf.extend_from_slice(&num.to_le_bytes());
        buf.extend_from_slice(&off.to_le_bytes());
    }

    let boxed = buf.into_boxed_slice();
    unsafe { *out_len_ptr = boxed.len() };
    Box::into_raw(boxed) as *mut u8
}
