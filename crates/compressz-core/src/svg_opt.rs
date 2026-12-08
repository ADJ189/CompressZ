use core::slice;

fn is_cmd_byte(b: u8) -> bool {
    b.is_ascii_alphabetic()
}

fn is_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r')
}

/// Linear-time O(N) SVG path `d` compactor matching TS `compactPathData`.
pub fn compact_path_data_bytes(input: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len());
    let mut pending_space = false;
    for &b in input {
        if is_ws(b) {
            pending_space = true;
            continue;
        }
        if b == b',' {
            out.push(b',');
            pending_space = false;
            continue;
        }
        if is_cmd_byte(b) {
            out.push(b);
            pending_space = false;
            continue;
        }
        if pending_space {
            if let Some(&last) = out.last() {
                if last != b',' && !is_cmd_byte(last) {
                    out.push(b' ');
                }
            }
            pending_space = false;
        }
        out.push(b);
    }
    out
}

/// Format an f64 rounded to 2 decimal places without trailing `.00` or trailing zeros.
fn push_rounded_two_decimals(out: &mut Vec<u8>, val: f64) {
    let scaled = (val * 100.0).round() as i64;
    if scaled == 0 {
        out.push(b'0');
        return;
    }
    let neg = scaled < 0;
    let abs = scaled.unsigned_abs();
    let int_part = abs / 100;
    let frac = abs % 100;
    if neg {
        out.push(b'-');
    }
    out.extend_from_slice(int_part.to_string().as_bytes());
    if frac == 0 {
        return;
    }
    out.push(b'.');
    let tens = (frac / 10) as u8 + b'0';
    let ones = (frac % 10) as u8 + b'0';
    out.push(tens);
    if ones != b'0' {
        out.push(ones);
    }
}

/// Round decimals with >=3 fractional digits to <=2 digits (linear time).
pub fn round_long_decimals_str(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0_usize;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let num_start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if i < bytes.len() && bytes[i] == b'.' {
                i += 1;
                let frac_start = i;
                while i < bytes.len() && bytes[i].is_ascii_digit() {
                    i += 1;
                }
                let frac_len = i - frac_start;
                if frac_len >= 3 {
                    if let Ok(parsed) = input[num_start..i].parse::<f64>() {
                        push_rounded_two_decimals(&mut out, parsed);
                        continue;
                    }
                }
                out.extend_from_slice(&bytes[num_start..i]);
                continue;
            }
            out.extend_from_slice(&bytes[num_start..i]);
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

fn round_preserving_url_refs(val: &str) -> String {
    let lower = val.to_ascii_lowercase();
    if !lower.contains("url") {
        return round_long_decimals_str(val);
    }
    let mut out = String::with_capacity(val.len());
    let mut pos = 0_usize;
    let bytes = lower.as_bytes();
    while pos < bytes.len() {
        if let Some(rel) = lower[pos..].find("url") {
            let start = pos + rel;
            let mut k = start + 3;
            while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                k += 1;
            }
            if k < bytes.len() && bytes[k] == b'(' {
                if let Some(close_rel) = val[k..].find(')') {
                    if start > pos {
                        out.push_str(&round_long_decimals_str(&val[pos..start]));
                    }
                    let end = k + close_rel + 1;
                    out.push_str(&val[start..end]);
                    pos = end;
                    continue;
                }
            }
            out.push_str(&round_long_decimals_str(&val[pos..start + 3]));
            pos = start + 3;
        } else {
            out.push_str(&round_long_decimals_str(&val[pos..]));
            break;
        }
    }
    out
}

fn is_protected_attr(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "id" | "href" | "xlink:href" | "class" | "xmlns" | "viewbox"
    ) || lower.starts_with("data-")
        || lower.starts_with("aria-")
        || lower.starts_with("xmlns:")
}

fn is_editor_attr(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with("inkscape:")
        || lower.starts_with("sodipodi:")
        || lower.starts_with("sketch:")
        || lower.starts_with("illustrator:")
        || lower.starts_with("xmlns:inkscape")
        || lower.starts_with("xmlns:sodipodi")
        || lower.starts_with("xmlns:sketch")
}

fn compact_tag_markup(tag: &str) -> String {
    let bytes = tag.as_bytes();
    let len = bytes.len();
    let mut i = 0_usize;
    let mut out = String::with_capacity(len);
    let name_start = i;
    while i < len && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
        i += 1;
    }
    out.push_str(&tag[name_start..i]);
    while i < len {
        if bytes[i].is_ascii_whitespace() {
            while i < len && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < len && bytes[i] != b'>' && bytes[i] != b'/' {
                out.push(' ');
            }
            continue;
        }
        if bytes[i] == b'/' || bytes[i] == b'>' {
            out.push(bytes[i] as char);
            i += 1;
            continue;
        }
        let name_start = i;
        while i < len && !matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r' | b'=' | b'/' | b'>') {
            i += 1;
        }
        let attr_name = &tag[name_start..i];
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < len && bytes[i] == b'=' {
            i += 1;
            while i < len && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            let (raw_val, quote_char) = if i < len && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let q = bytes[i] as char;
                i += 1;
                let vs = i;
                while i < len && bytes[i] != q as u8 {
                    i += 1;
                }
                let v = &tag[vs..i];
                if i < len && bytes[i] == q as u8 {
                    i += 1;
                }
                (v, Some(q))
            } else {
                let vs = i;
                while i < len && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                    i += 1;
                }
                (&tag[vs..i], None)
            };

            if is_editor_attr(attr_name) {
                continue;
            }

            let mut val_out = if is_protected_attr(attr_name) {
                raw_val.to_string()
            } else {
                round_preserving_url_refs(raw_val)
            };
            if attr_name.eq_ignore_ascii_case("d") {
                if let Ok(compacted) = String::from_utf8(compact_path_data_bytes(val_out.as_bytes()))
                {
                    val_out = compacted;
                }
            }
            out.push_str(attr_name);
            out.push('=');
            if let Some(q) = quote_char {
                out.push(q);
                out.push_str(&val_out);
                out.push(q);
            } else {
                out.push_str(&val_out);
            }
        } else if !is_editor_attr(attr_name) {
            out.push_str(attr_name);
        }
    }
    out
}

fn remove_empty_g_segment(segment: &str) -> String {
    let bytes = segment.as_bytes();
    let mut out = String::with_capacity(segment.len());
    let mut i = 0_usize;
    while i < bytes.len() {
        if i + 2 < bytes.len()
            && bytes[i] == b'<'
            && (bytes[i + 1] == b'g' || bytes[i + 1] == b'G')
            && (bytes[i + 2] == b'>' || bytes[i + 2].is_ascii_whitespace())
        {
            let mut j = i + 2;
            let mut quote: Option<u8> = None;
            let mut open_end = None;
            while j < bytes.len() {
                let ch = bytes[j];
                if let Some(q) = quote {
                    if ch == q {
                        quote = None;
                    }
                } else if ch == b'"' || ch == b'\'' {
                    quote = Some(ch);
                } else if ch == b'>' {
                    open_end = Some(j);
                    break;
                }
                j += 1;
            }
            let Some(end) = open_end else {
                out.push_str(&segment[i..]);
                break;
            };
            let mut last = end - 1;
            while last > i + 1 && bytes[last].is_ascii_whitespace() {
                last -= 1;
            }
            let self_closing = bytes[last] == b'/';
            if !self_closing {
                let mut k = end + 1;
                while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                    k += 1;
                }
                if k + 3 < bytes.len()
                    && bytes[k] == b'<'
                    && bytes[k + 1] == b'/'
                    && (bytes[k + 2] == b'g' || bytes[k + 2] == b'G')
                    && bytes[k + 3] == b'>'
                {
                    i = k + 4;
                    continue;
                }
            }
        }
        let ch = segment[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn is_text_preserving_tag(raw_tag: &str) -> Option<(bool, bool)> {
    let is_close = raw_tag.starts_with("</");
    let start = if is_close { 2 } else { 1 };
    let rest = raw_tag.get(start..)?;
    let end = rest
        .find(|c: char| c.is_ascii_whitespace() || c == '>' || c == '/')
        .unwrap_or(rest.len());
    let name = &rest[..end];
    let matches = name.eq_ignore_ascii_case("text")
        || name.eq_ignore_ascii_case("tspan")
        || name.eq_ignore_ascii_case("textpath")
        || name.eq_ignore_ascii_case("title")
        || name.eq_ignore_ascii_case("desc")
        || name.eq_ignore_ascii_case("style");
    if !matches {
        return None;
    }
    let self_closing = !is_close && raw_tag.trim_end_matches('>').trim_end().ends_with('/');
    if self_closing {
        return None;
    }
    Some((!is_close, is_close))
}

fn compact_non_cdata_segment(segment: &str, text_depth: &mut usize) -> String {
    let bytes = segment.as_bytes();
    let mut out = String::with_capacity(segment.len());
    let mut i = 0_usize;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            // Strip HTML/XML comments outside CDATA.
            if segment[i..].starts_with("<!--") {
                if let Some(end_rel) = segment[i + 4..].find("-->") {
                    i = i + 4 + end_rel + 3;
                    continue;
                }
            }
            // Leave declarations / closing tags as-is; compact element start tags.
            let mut j = i + 1;
            let mut quote: Option<u8> = None;
            let mut tag_end = None;
            while j < bytes.len() {
                let ch = bytes[j];
                if let Some(q) = quote {
                    if ch == q {
                        quote = None;
                    }
                } else if ch == b'"' || ch == b'\'' {
                    quote = Some(ch);
                } else if ch == b'>' {
                    tag_end = Some(j);
                    break;
                }
                j += 1;
            }
            let Some(end) = tag_end else {
                out.push_str(&segment[i..]);
                break;
            };
            let raw_tag = &segment[i..=end];
            if let Some((is_open, _is_close)) = is_text_preserving_tag(raw_tag) {
                if is_open {
                    *text_depth += 1;
                } else {
                    *text_depth = text_depth.saturating_sub(1);
                }
            }
            if raw_tag.starts_with("</") || raw_tag.starts_with("<!") || raw_tag.starts_with("<?") {
                out.push_str(raw_tag);
            } else {
                out.push_str(&compact_tag_markup(raw_tag));
            }
            i = end + 1;
            continue;
        }
        // Preserve text slices verbatim inside text-bearing elements; collapse inter-tag whitespace elsewhere.
        let text_start = i;
        while i < bytes.len() && bytes[i] != b'<' {
            i += 1;
        }
        let slice_str = &segment[text_start..i];
        if *text_depth > 0 || !slice_str.chars().all(|c| c.is_whitespace()) {
            out.push_str(slice_str);
        }
    }
    remove_empty_g_segment(&out)
}

/// Compact sanitized SVG markup (preserving `<![CDATA[...]]>` verbatim, stripping comments,
/// stripping editor attributes, compacting `<path d="...">` and numeric coordinates, and removing empty `<g></g>`).
pub fn compact_sanitized_svg(svg: &str) -> String {
    let mut out = String::with_capacity(svg.len());
    let mut pos = 0_usize;
    let mut text_depth = 0_usize;
    while pos < svg.len() {
        if let Some(rel) = svg[pos..].find("<![CDATA[") {
            let cdata_start = pos + rel;
            if cdata_start > pos {
                out.push_str(&compact_non_cdata_segment(
                    &svg[pos..cdata_start],
                    &mut text_depth,
                ));
            }
            if let Some(end_rel) = svg[cdata_start + 9..].find("]]>") {
                let end = cdata_start + 9 + end_rel + 3;
                out.push_str(&svg[cdata_start..end]);
                pos = end;
            } else {
                out.push_str(&svg[cdata_start..]);
                break;
            }
        } else {
            out.push_str(&compact_non_cdata_segment(&svg[pos..], &mut text_depth));
            break;
        }
    }
    out.trim().to_string()
}

/// Compact sanitized UTF-8 SVG bytes using `compressz_ffi` allocator (`cz_free` on TS side).
///
/// # Safety
/// `svg_ptr` covers `svg_len` UTF-8 bytes; `out_len_ptr` is non-null.
#[no_mangle]
pub unsafe extern "C" fn cz_optimize_svg(
    svg_ptr: *const u8,
    svg_len: usize,
    out_len_ptr: *mut u32,
) -> *mut u8 {
    if out_len_ptr.is_null() {
        return core::ptr::null_mut();
    }
    if svg_ptr.is_null() || svg_len == 0 {
        unsafe { *out_len_ptr = 0 };
        return core::ptr::null_mut();
    }
    let raw = unsafe { slice::from_raw_parts(svg_ptr, svg_len) };
    let Ok(svg_str) = core::str::from_utf8(raw) else {
        unsafe { *out_len_ptr = 0 };
        return core::ptr::null_mut();
    };
    let compacted = compact_sanitized_svg(svg_str);
    let bytes = compacted.as_bytes();
    let ptr = compressz_ffi::alloc_bytes(bytes.len());
    if ptr.is_null() {
        unsafe { *out_len_ptr = 0 };
        return core::ptr::null_mut();
    }
    unsafe {
        core::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
        *out_len_ptr = u32::try_from(bytes.len()).unwrap_or(0);
    }
    ptr
}
