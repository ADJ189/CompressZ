use core::{ptr, slice};
use std::cell::RefCell;

use office2pdf::config::{ConvertOptions, Format, XlsxUiScript};
use office2pdf::convert_bytes;

compressz_ffi::export_cz_allocator!();

thread_local! {
    static REGISTERED_FONTS: RefCell<Vec<Vec<u8>>> = const { RefCell::new(Vec::new()) };
}

fn format_from_code(code: u32) -> Option<Format> {
    match code {
        1 => Some(Format::Docx),
        2 => Some(Format::Xlsx),
        3 => Some(Format::Pptx),
        _ => None,
    }
}

fn pack_status_buffer(status: u8, payload: &[u8], out_len_ptr: *mut u32) -> *mut u8 {
    let total = payload.len().saturating_add(1);
    let out_ptr = compressz_ffi::alloc_bytes(total);
    if out_ptr.is_null() {
        if !out_len_ptr.is_null() {
            unsafe { *out_len_ptr = 0 };
        }
        return ptr::null_mut();
    }
    unsafe {
        *out_ptr = status;
        if !payload.is_empty() {
            ptr::copy_nonoverlapping(payload.as_ptr(), out_ptr.add(1), payload.len());
        }
        if !out_len_ptr.is_null() {
            *out_len_ptr = u32::try_from(total).unwrap_or(0);
        }
    }
    out_ptr
}

fn pack_success_buffer(
    pdf: &[u8],
    warnings: &[office2pdf::error::ConvertWarning],
    out_len_ptr: *mut u32,
) -> *mut u8 {
    let Ok(pdf_len) = u32::try_from(pdf.len()) else {
        return pack_status_buffer(1, b"Generated PDF exceeds 4 GiB ABI limit", out_len_ptr);
    };
    let warning_strings: Vec<String> = warnings.iter().map(ToString::to_string).collect();
    let warnings_bytes: usize = warning_strings.iter().map(|s| 4 + s.len()).sum();
    let mut payload = Vec::with_capacity(8 + pdf.len() + warnings_bytes);
    payload.extend_from_slice(&pdf_len.to_le_bytes());
    payload.extend_from_slice(pdf);
    let warning_count = u32::try_from(warning_strings.len()).unwrap_or(u32::MAX);
    payload.extend_from_slice(&warning_count.to_le_bytes());
    for warning in warning_strings.iter().take(warning_count as usize) {
        let bytes = warning.as_bytes();
        let len = u32::try_from(bytes.len()).unwrap_or(0);
        payload.extend_from_slice(&len.to_le_bytes());
        payload.extend_from_slice(&bytes[..len as usize]);
    }
    pack_status_buffer(0, &payload, out_len_ptr)
}

/// Register an optional standalone TTF/OTF/TTC font buffer for subsequent conversions.
/// Returns `1` on success, `0` on invalid/empty input.
///
/// # Safety
/// - `font_ptr` must be valid for `font_len` readable bytes.
#[no_mangle]
pub unsafe extern "C" fn cz_office_register_font(font_ptr: *const u8, font_len: usize) -> u32 {
    if font_ptr.is_null() || font_len == 0 {
        return 0;
    }
    let bytes = unsafe { slice::from_raw_parts(font_ptr, font_len) };
    REGISTERED_FONTS.with(|fonts| {
        fonts.borrow_mut().push(bytes.to_vec());
    });
    1
}

/// Clear all caller-registered font buffers.
#[no_mangle]
pub extern "C" fn cz_office_clear_fonts() {
    REGISTERED_FONTS.with(|fonts| {
        fonts.borrow_mut().clear();
    });
}

/// Convert an in-memory OOXML document (`1 = docx`, `2 = xlsx`, `3 = pptx`) to PDF.
///
/// Returns a `cz_alloc`-owned buffer whose first byte is:
/// - `0`: success; payload is `[u32_le pdf_len][pdf_bytes][u32_le warning_count]([u32_le len][utf8_warning])*`.
/// - `1`: error; remaining bytes are a UTF-8 diagnostic message.
///
/// # Safety
/// - `in_ptr` must be valid for `in_len` bytes.
/// - `out_len_ptr` must be a valid writable pointer to a `u32`.
#[no_mangle]
pub unsafe extern "C" fn cz_office_to_pdf(
    format_code: u32,
    in_ptr: *const u8,
    in_len: usize,
    out_len_ptr: *mut u32,
) -> *mut u8 {
    let Some(format) = format_from_code(format_code) else {
        return pack_status_buffer(1, b"Unsupported office format code", out_len_ptr);
    };
    if in_ptr.is_null() || in_len == 0 {
        return pack_status_buffer(1, b"Input document buffer is empty", out_len_ptr);
    }

    let input = unsafe { slice::from_raw_parts(in_ptr, in_len) };
    let font_bytes = REGISTERED_FONTS.with(|fonts| fonts.borrow().clone());

    let options = ConvertOptions {
        xlsx_ui_script: XlsxUiScript::Latin,
        font_bytes,
        ..Default::default()
    };

    match convert_bytes(input, format, &options) {
        Ok(res) => pack_success_buffer(&res.pdf, &res.warnings, out_len_ptr),
        Err(err) => pack_status_buffer(1, err.to_string().as_bytes(), out_len_ptr),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_store_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut central = Vec::new();
        for (name, data) in entries {
            let name_bytes = name.as_bytes();
            let offset = out.len() as u32;
            let len = data.len() as u32;
            let crc = crc32_ieee(data);
            // Local file header
            out.extend_from_slice(&0x0403_4b50_u32.to_le_bytes());
            out.extend_from_slice(&20_u16.to_le_bytes());
            out.extend_from_slice(&0_u16.to_le_bytes());
            out.extend_from_slice(&0_u16.to_le_bytes());
            out.extend_from_slice(&0_u16.to_le_bytes());
            out.extend_from_slice(&0_u16.to_le_bytes());
            out.extend_from_slice(&crc.to_le_bytes());
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            out.extend_from_slice(&0_u16.to_le_bytes());
            out.extend_from_slice(name_bytes);
            out.extend_from_slice(data);

            // Central directory header
            central.extend_from_slice(&0x0201_4b50_u32.to_le_bytes());
            central.extend_from_slice(&20_u16.to_le_bytes());
            central.extend_from_slice(&20_u16.to_le_bytes());
            central.extend_from_slice(&0_u16.to_le_bytes());
            central.extend_from_slice(&0_u16.to_le_bytes());
            central.extend_from_slice(&0_u16.to_le_bytes());
            central.extend_from_slice(&0_u16.to_le_bytes());
            central.extend_from_slice(&crc.to_le_bytes());
            central.extend_from_slice(&len.to_le_bytes());
            central.extend_from_slice(&len.to_le_bytes());
            central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            central.extend_from_slice(&0_u16.to_le_bytes());
            central.extend_from_slice(&0_u16.to_le_bytes());
            central.extend_from_slice(&0_u16.to_le_bytes());
            central.extend_from_slice(&0_u16.to_le_bytes());
            central.extend_from_slice(&0_u32.to_le_bytes());
            central.extend_from_slice(&offset.to_le_bytes());
            central.extend_from_slice(name_bytes);
        }
        let cd_offset = out.len() as u32;
        let cd_size = central.len() as u32;
        out.extend_from_slice(&central);
        // EOCD
        out.extend_from_slice(&0x0605_4b50_u32.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&cd_size.to_le_bytes());
        out.extend_from_slice(&cd_offset.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        out
    }

    fn crc32_ieee(data: &[u8]) -> u32 {
        let mut crc = 0xffff_ffff_u32;
        for &b in data {
            crc ^= u32::from(b);
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xedb8_8320 & mask);
            }
        }
        !crc
    }

    fn unpack_success_frame(slice: &[u8]) -> (&[u8], Vec<String>) {
        assert_eq!(
            slice[0],
            0,
            "expected PDF success, got error: {}",
            String::from_utf8_lossy(&slice[1..])
        );
        assert!(slice.len() >= 9);
        let pdf_len = u32::from_le_bytes(slice[1..5].try_into().unwrap()) as usize;
        let pdf_end = 5 + pdf_len;
        assert!(slice.len() >= pdf_end + 4);
        let pdf = &slice[5..pdf_end];
        let warning_count =
            u32::from_le_bytes(slice[pdf_end..pdf_end + 4].try_into().unwrap()) as usize;
        let mut warnings = Vec::with_capacity(warning_count);
        let mut pos = pdf_end + 4;
        for _ in 0..warning_count {
            assert!(slice.len() >= pos + 4);
            let wlen = u32::from_le_bytes(slice[pos..pos + 4].try_into().unwrap()) as usize;
            pos += 4;
            assert!(slice.len() >= pos + wlen);
            warnings.push(String::from_utf8_lossy(&slice[pos..pos + wlen]).into_owned());
            pos += wlen;
        }
        assert_eq!(pos, slice.len());
        (pdf, warnings)
    }

    #[test]
    fn test_docx_to_pdf_smoke() {
        let ct = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>"#;
        let rels = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"#;
        let doc = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Hello CompressZ Office WASM</w:t></w:r></w:p>
    <w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr>
  </w:body>
</w:document>"#;

        let docx = build_store_zip(&[
            ("[Content_Types].xml", ct),
            ("_rels/.rels", rels),
            ("word/document.xml", doc),
        ]);

        let mut out_len: u32 = 0;
        let out_ptr = unsafe { cz_office_to_pdf(1, docx.as_ptr(), docx.len(), &mut out_len) };
        assert!(!out_ptr.is_null());
        assert!(out_len > 5);
        let slice = unsafe { slice::from_raw_parts(out_ptr, out_len as usize) };
        let (pdf, _warnings) = unpack_success_frame(slice);
        assert!(pdf.starts_with(b"%PDF-"));
        unsafe { cz_free(out_ptr, out_len as usize) };
    }

    #[test]
    fn test_docx_preserves_conversion_warnings_with_status_zero() {
        let ct = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>"#;
        let rels = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"#;
        let doc = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Section alignment warning test</w:t></w:r></w:p>
    <w:sectPr><w:vAlign w:val="both"/><w:pgSz w:w="12240" w:h="15840"/></w:sectPr>
  </w:body>
</w:document>"#;

        let docx = build_store_zip(&[
            ("[Content_Types].xml", ct),
            ("_rels/.rels", rels),
            ("word/document.xml", doc),
        ]);

        let mut out_len: u32 = 0;
        let out_ptr = unsafe { cz_office_to_pdf(1, docx.as_ptr(), docx.len(), &mut out_len) };
        assert!(!out_ptr.is_null());
        let slice = unsafe { slice::from_raw_parts(out_ptr, out_len as usize) };
        let (pdf, warnings) = unpack_success_frame(slice);
        assert!(pdf.starts_with(b"%PDF-"));
        assert!(!warnings.is_empty(), "expected conversion warning to be preserved across ABI");
        assert!(warnings.iter().any(|w| w.contains("vertical justification")));
        unsafe { cz_free(out_ptr, out_len as usize) };
    }

    #[test]
    fn test_xlsx_to_pdf_smoke() {
        let ct = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"#;
        let rels = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#;
        let wb_rels = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>"#;
        let wb = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>
</workbook>"#;
        let sheet = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c><c r="B1"><v>42</v></c></row></sheetData>
</worksheet>"#;

        let xlsx = build_store_zip(&[
            ("[Content_Types].xml", ct),
            ("_rels/.rels", rels),
            ("xl/_rels/workbook.xml.rels", wb_rels),
            ("xl/workbook.xml", wb),
            ("xl/worksheets/sheet1.xml", sheet),
        ]);

        let mut out_len: u32 = 0;
        let out_ptr = unsafe { cz_office_to_pdf(2, xlsx.as_ptr(), xlsx.len(), &mut out_len) };
        assert!(!out_ptr.is_null());
        let slice = unsafe { slice::from_raw_parts(out_ptr, out_len as usize) };
        let (pdf, _warnings) = unpack_success_frame(slice);
        assert!(pdf.starts_with(b"%PDF-"));
        unsafe { cz_free(out_ptr, out_len as usize) };
    }

    #[test]
    fn test_pptx_to_pdf_smoke() {
        let ct = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>"#;
        let rels = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>"#;
        let pres_rels = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>"#;
        let pres = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
  <p:sldSz cx="9144000" cy="5143500" type="screen16x9"/>
</p:presentation>"#;
        let slide = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="457200" y="274320"/><a:ext cx="8229600" cy="1143000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Hello Slide</t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:sld>"#;

        let pptx = build_store_zip(&[
            ("[Content_Types].xml", ct),
            ("_rels/.rels", rels),
            ("ppt/_rels/presentation.xml.rels", pres_rels),
            ("ppt/presentation.xml", pres),
            ("ppt/slides/slide1.xml", slide),
        ]);

        let mut out_len: u32 = 0;
        let out_ptr = unsafe { cz_office_to_pdf(3, pptx.as_ptr(), pptx.len(), &mut out_len) };
        assert!(!out_ptr.is_null());
        let slice = unsafe { slice::from_raw_parts(out_ptr, out_len as usize) };
        let (pdf, _warnings) = unpack_success_frame(slice);
        assert!(pdf.starts_with(b"%PDF-"));
        unsafe { cz_free(out_ptr, out_len as usize) };
    }

    #[test]
    fn test_invalid_format_returns_error_status() {
        let mut out_len: u32 = 0;
        let dummy = [1_u8, 2, 3];
        let out_ptr = unsafe { cz_office_to_pdf(99, dummy.as_ptr(), dummy.len(), &mut out_len) };
        assert!(!out_ptr.is_null());
        let slice = unsafe { slice::from_raw_parts(out_ptr, out_len as usize) };
        assert_eq!(slice[0], 1);
        unsafe { cz_free(out_ptr, out_len as usize) };
    }
}
