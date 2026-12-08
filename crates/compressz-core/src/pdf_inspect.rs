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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PdfSummary {
    pub major: u32,
    pub minor: u32,
    pub encrypted: u32,
    pub est_pages: u32,
    pub image_xobjects: u32,
    pub stream_pct: u32,
    pub has_fonts: u32,
}

fn count_token(bytes: &[u8], token: &[u8]) -> u32 {
    let mut count = 0_u32;
    let mut idx = 0_usize;
    while let Some(pos) = find_subslice(bytes, token, idx) {
        count = count.saturating_add(1);
        idx = pos + token.len();
    }
    count
}

/// Fast single-pass heuristic inspector for PDF structural organization hints.
pub fn inspect_pdf_summary_slice(bytes: &[u8]) -> PdfSummary {
    let mut major = 1_u32;
    let mut minor = 4_u32;
    let hdr_window = &bytes[..bytes.len().min(1024)];
    if let Some(pos) = find_subslice(hdr_window, b"%PDF-", 0) {
        if pos + 8 <= hdr_window.len() && hdr_window[pos + 6] == b'.' {
            major = u32::from(hdr_window[pos + 5].saturating_sub(b'0')).clamp(1, 2);
            minor = u32::from(hdr_window[pos + 7].saturating_sub(b'0')).min(9);
        }
    }

    let encrypted = u32::from(find_subslice(bytes, b"/Encrypt", 0).is_some());
    // Approximate page leaves cleanly from `/Type /Page` (excluding `/Pages`)
    let mut est_pages = 0_u32;
    let mut i = 0_usize;
    while let Some(pos) = find_subslice(bytes, b"/Type", i) {
        let mut p = pos + 5;
        while p < bytes.len() && bytes[p].is_ascii_whitespace() {
            p += 1;
        }
        if bytes.len() >= p + 5 && &bytes[p..p + 5] == b"/Page" {
            let next = bytes.get(p + 5).copied().unwrap_or(b' ');
            if next != b's' && !next.is_ascii_alphanumeric() {
                est_pages = est_pages.saturating_add(1);
            }
        }
        i = pos + 5;
    }

    let image_xobjects = count_token(bytes, b"/Image");
    let has_fonts = u32::from(
        find_subslice(bytes, b"/Font", 0).is_some()
            || find_subslice(bytes, b"/BaseFont", 0).is_some(),
    );

    let mut stream_bytes = 0_usize;
    let mut s = 0_usize;
    while let Some(pos) = find_subslice(bytes, b"stream", s) {
        if let Some(end) = find_subslice(bytes, b"endstream", pos + 6) {
            stream_bytes = stream_bytes.saturating_add(end.saturating_sub(pos + 6));
            s = end + 9;
        } else {
            break;
        }
    }
    let stream_pct = if bytes.is_empty() {
        0
    } else {
        ((stream_bytes * 100) / bytes.len()).min(100) as u32
    };

    PdfSummary {
        major,
        minor,
        encrypted,
        est_pages,
        image_xobjects,
        stream_pct,
        has_fonts,
    }
}

/// Writes `[major, minor, encrypted, est_pages, image_xobjects, stream_pct, has_fonts]` (`7 * u32`).
///
/// # Safety
/// `pdf_ptr` covers `len` bytes; `out_u32_ptr` covers 7 `u32`s.
#[no_mangle]
pub unsafe extern "C" fn cz_inspect_pdf_summary(
    pdf_ptr: *const u8,
    len: usize,
    out_u32_ptr: *mut u32,
) -> i32 {
    if pdf_ptr.is_null() || out_u32_ptr.is_null() || len < 8 {
        return 0;
    }
    let bytes = unsafe { slice::from_raw_parts(pdf_ptr, len) };
    let sum = inspect_pdf_summary_slice(bytes);
    let out = unsafe { slice::from_raw_parts_mut(out_u32_ptr, 7) };
    out[0] = sum.major;
    out[1] = sum.minor;
    out[2] = sum.encrypted;
    out[3] = sum.est_pages;
    out[4] = sum.image_xobjects;
    out[5] = sum.stream_pct;
    out[6] = sum.has_fonts;
    1
}
