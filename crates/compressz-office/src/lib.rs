use core::{ptr, slice};
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::PathBuf;

use office2pdf::config::{ConvertOptions, Format, XlsxUiScript};
use office2pdf::convert_bytes;
use typst::diag::FileResult;
use typst::foundations::{Bytes, Datetime, Duration};
use typst::syntax::{FileId, RootedPath, Source, VirtualPath, VirtualRoot};
use typst::text::{Font, FontBook};
use typst::utils::LazyHash;
use typst::{Library, LibraryExt, World};
use typst_layout::PagedDocument;

mod epub;
mod odf;
mod rtf;

compressz_ffi::export_cz_allocator!();

thread_local! {
    static REGISTERED_FONTS: RefCell<Vec<Vec<u8>>> = const { RefCell::new(Vec::new()) };
}

enum OfficeDocFormat {
    Ooxml(Format),
    Odf(odf::OdfFormat),
    Rtf,
    Epub,
}

fn format_from_code(code: u32) -> Option<OfficeDocFormat> {
    match code {
        1 => Some(OfficeDocFormat::Ooxml(Format::Docx)),
        2 => Some(OfficeDocFormat::Ooxml(Format::Xlsx)),
        3 => Some(OfficeDocFormat::Ooxml(Format::Pptx)),
        4 => Some(OfficeDocFormat::Odf(odf::OdfFormat::Odt)),
        5 => Some(OfficeDocFormat::Odf(odf::OdfFormat::Ods)),
        6 => Some(OfficeDocFormat::Odf(odf::OdfFormat::Odp)),
        7 => Some(OfficeDocFormat::Rtf),
        8 => Some(OfficeDocFormat::Epub),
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

struct RegisteredFontWorld {
    library: LazyHash<Library>,
    book: LazyHash<FontBook>,
    fonts: Vec<Font>,
    source: Source,
    images: HashMap<String, Bytes>,
}

impl RegisteredFontWorld {
    fn new(typst_source: &str, font_bytes: &[Vec<u8>]) -> Self {
        let mut fonts = Vec::new();
        for data in font_bytes {
            fonts.extend(Font::iter(Bytes::new(data.clone())));
        }
        for embedded in typst_assets::fonts() {
            fonts.extend(Font::iter(Bytes::new(embedded.to_vec())));
        }
        let book = FontBook::from_fonts(&fonts);
        let path = VirtualPath::new("main.typ").expect("main.typ is a valid virtual path");
        let id = FileId::new(RootedPath::new(VirtualRoot::Project, path));
        let source = Source::new(id, typst_source.to_string());
        Self {
            library: LazyHash::new(Library::default()),
            book: LazyHash::new(book),
            fonts,
            source,
            images: HashMap::new(),
        }
    }
}

impl World for RegisteredFontWorld {
    fn library(&self) -> &LazyHash<Library> {
        &self.library
    }

    fn book(&self) -> &LazyHash<FontBook> {
        &self.book
    }

    fn main(&self) -> FileId {
        self.source.id()
    }

    fn source(&self, id: FileId) -> FileResult<Source> {
        if id == self.source.id() {
            Ok(self.source.clone())
        } else {
            Err(typst::diag::FileError::NotFound(PathBuf::from(
                id.vpath().get_without_slash(),
            )))
        }
    }

    fn file(&self, id: FileId) -> FileResult<Bytes> {
        if id == self.source.id() {
            Ok(Bytes::new(self.source.text().as_bytes().to_vec()))
        } else if let Some(data) = self.images.get(id.vpath().get_without_slash()) {
            Ok(data.clone())
        } else {
            Err(typst::diag::FileError::NotFound(PathBuf::from(
                id.vpath().get_without_slash(),
            )))
        }
    }

    fn font(&self, index: usize) -> Option<Font> {
        self.fonts.get(index).cloned()
    }

    fn today(&self, _offset: Option<Duration>) -> Option<Datetime> {
        None
    }
}

pub(crate) fn render_document_with_fonts(
    doc: &office2pdf::ir::Document,
    font_bytes: &[Vec<u8>],
) -> Result<Vec<u8>, String> {
    if font_bytes.is_empty() {
        return office2pdf::render_document(doc).map_err(|e| format!("Typst PDF render error: {e}"));
    }

    let output = office2pdf::internal::generate_typst(doc)
        .map_err(|e| format!("Typst generation error: {e}"))?;
    let mut world = RegisteredFontWorld::new(&output.source, font_bytes);
    for asset in output.images {
        world.images.insert(asset.path, Bytes::new(asset.data));
    }

    let warned = typst::compile::<PagedDocument>(&world);
    let document = warned.output.map_err(|errors| {
        let messages: Vec<String> = errors.iter().map(|e| e.message.to_string()).collect();
        format!("Typst compilation failed: {}", messages.join("; "))
    })?;
    typst_pdf::pdf(&document, &typst_pdf::PdfOptions::default()).map_err(|errors| {
        let messages: Vec<String> = errors.iter().map(|e| e.message.to_string()).collect();
        format!("PDF export failed: {}", messages.join("; "))
    })
}

/// Convert an in-memory document (`1=docx`, `2=xlsx`, `3=pptx`, `4=odt`, `5=ods`, `6=odp`, `7=rtf`, `8=epub`) to PDF.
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

    match format {
        OfficeDocFormat::Ooxml(ooxml_fmt) => {
            let options = ConvertOptions {
                xlsx_ui_script: XlsxUiScript::Latin,
                font_bytes,
                ..Default::default()
            };
            match convert_bytes(input, ooxml_fmt, &options) {
                Ok(res) => pack_success_buffer(&res.pdf, &res.warnings, out_len_ptr),
                Err(err) => pack_status_buffer(1, err.to_string().as_bytes(), out_len_ptr),
            }
        }
        OfficeDocFormat::Odf(odf_fmt) => {
            match odf::convert_odf_to_pdf_with_fonts(input, odf_fmt, &font_bytes) {
                Ok((pdf, warnings)) => pack_success_buffer(&pdf, &warnings, out_len_ptr),
                Err(msg) => pack_status_buffer(1, msg.as_bytes(), out_len_ptr),
            }
        }
        OfficeDocFormat::Rtf => match rtf::convert_rtf_to_pdf_with_fonts(input, &font_bytes) {
            Ok((pdf, warnings)) => pack_success_buffer(&pdf, &warnings, out_len_ptr),
            Err(msg) => pack_status_buffer(1, msg.as_bytes(), out_len_ptr),
        },
        OfficeDocFormat::Epub => match epub::convert_epub_to_pdf_with_fonts(input, &font_bytes) {
            Ok((pdf, warnings)) => pack_success_buffer(&pdf, &warnings, out_len_ptr),
            Err(msg) => pack_status_buffer(1, msg.as_bytes(), out_len_ptr),
        },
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

    #[test]
    fn test_odt_ods_odp_rtf_epub_to_pdf_smoke() {
        let odt_content = br#"<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0">
  <office:body><office:text>
    <text:h text:outline-level="1">ODT Heading</text:h>
    <text:p>Hello LibreOffice Writer</text:p>
    <text:list><text:list-item><text:p>Bullet One</text:p></text:list-item></text:list>
  </office:text></office:body>
</office:document-content>"#;
        let odt = build_store_zip(&[
            ("mimetype", b"application/vnd.oasis.opendocument.text"),
            ("content.xml", odt_content),
        ]);
        let mut out_len = 0_u32;
        let p_odt = unsafe { cz_office_to_pdf(4, odt.as_ptr(), odt.len(), &mut out_len) };
        let (pdf_odt, _) = unpack_success_frame(unsafe { slice::from_raw_parts(p_odt, out_len as usize) });
        assert!(pdf_odt.starts_with(b"%PDF-"));
        unsafe { cz_free(p_odt, out_len as usize) };

        let ods_content = br#"<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
  <office:body><office:spreadsheet>
    <table:table table:name="Budget">
      <table:table-row><table:table-cell><text:p>Item</text:p></table:table-cell><table:table-cell office:value="42"><text:p>42</text:p></table:table-cell></table:table-row>
    </table:table>
  </office:spreadsheet></office:body>
</office:document-content>"#;
        let ods = build_store_zip(&[
            ("mimetype", b"application/vnd.oasis.opendocument.spreadsheet"),
            ("content.xml", ods_content),
        ]);
        let p_ods = unsafe { cz_office_to_pdf(5, ods.as_ptr(), ods.len(), &mut out_len) };
        let (pdf_ods, _) = unpack_success_frame(unsafe { slice::from_raw_parts(p_ods, out_len as usize) });
        assert!(pdf_ods.starts_with(b"%PDF-"));
        unsafe { cz_free(p_ods, out_len as usize) };

        let odp_content = br#"<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
  <office:body><office:presentation>
    <draw:page draw:name="Slide1">
      <draw:frame svg:x="1cm" svg:y="1cm" svg:width="18cm" svg:height="3cm">
        <draw:text-box><text:p>ODP Slide Title</text:p></draw:text-box>
      </draw:frame>
    </draw:page>
  </office:presentation></office:body>
</office:document-content>"#;
        let odp = build_store_zip(&[
            ("mimetype", b"application/vnd.oasis.opendocument.presentation"),
            ("content.xml", odp_content),
        ]);
        let p_odp = unsafe { cz_office_to_pdf(6, odp.as_ptr(), odp.len(), &mut out_len) };
        let (pdf_odp, _) = unpack_success_frame(unsafe { slice::from_raw_parts(p_odp, out_len as usize) });
        assert!(pdf_odp.starts_with(b"%PDF-"));
        unsafe { cz_free(p_odp, out_len as usize) };

        let rtf_bytes = br#"{\rtf1\ansi{\colortbl;\red255\green0\blue0;}\b Bold\b0  RTF \cf1 Red\par Second line}"#;
        let p_rtf = unsafe { cz_office_to_pdf(7, rtf_bytes.as_ptr(), rtf_bytes.len(), &mut out_len) };
        let (pdf_rtf, _) = unpack_success_frame(unsafe { slice::from_raw_parts(p_rtf, out_len as usize) });
        assert!(pdf_rtf.starts_with(b"%PDF-"));
        unsafe { cz_free(p_rtf, out_len as usize) };

        let container_xml = br#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#;
        let opf_xml = br#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Book</dc:title></metadata><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>"#;
        let ch1 = br#"<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Chapter 1</h1><p>Hello EPUB</p></body></html>"#;
        let epub = build_store_zip(&[
            ("mimetype", b"application/epub+zip"),
            ("META-INF/container.xml", container_xml),
            ("OEBPS/content.opf", opf_xml),
            ("OEBPS/ch1.xhtml", ch1),
        ]);
        let p_epub = unsafe { cz_office_to_pdf(8, epub.as_ptr(), epub.len(), &mut out_len) };
        let (pdf_epub, _) = unpack_success_frame(unsafe { slice::from_raw_parts(p_epub, out_len as usize) });
        assert!(pdf_epub.starts_with(b"%PDF-"));
        unsafe { cz_free(p_epub, out_len as usize) };
    }

    #[test]
    fn test_odf_rtf_epub_regressions_and_registered_fonts() {
        // 1. ODT with fo:break-before, numbered list style, empty spacing paragraph, and covered table cells
        let odt_content = br#"<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
  <office:automatic-styles>
    <style:style style:name="PB" style:family="paragraph"><style:paragraph-properties fo:break-before="page"/></style:style>
    <text:list-style style:name="NumList"><text:list-level-style-number text:level="1" style:num-format="1"/></text:list-style>
  </office:automatic-styles>
  <office:body><office:text>
    <text:p>Before break</text:p>
    <text:p/>
    <text:p text:style-name="PB">After break</text:p>
    <text:list text:style-name="NumList"><text:list-item><text:p>Numbered step</text:p></text:list-item></text:list>
    <table:table><table:table-row>
      <table:table-cell table:number-columns-spanned="2"><text:p>Merged</text:p></table:table-cell>
      <table:covered-table-cell/>
    </table:table-row></table:table>
  </office:text></office:body>
</office:document-content>"#;
        let odt = build_store_zip(&[
            ("mimetype", b"application/vnd.oasis.opendocument.text"),
            ("content.xml", odt_content),
        ]);
        let (odt_pdf, odt_warn) = odf::convert_odf_to_pdf_with_fonts(&odt, odf::OdfFormat::Odt, &[]).unwrap();
        assert!(odt_pdf.starts_with(b"%PDF-"));
        assert!(odt_warn.is_empty());

        // Registered embedded font path succeeds without falling back exclusively to defaults.
        let bundled_font = typst_assets::fonts().next().expect("typst-assets font").to_vec();
        let (odt_font_pdf, _) =
            odf::convert_odf_to_pdf_with_fonts(&odt, odf::OdfFormat::Odt, std::slice::from_ref(&bundled_font)).unwrap();
        assert!(odt_font_pdf.starts_with(b"%PDF-"));

        // 1b. ODT embedded paragraph text-box (styled nested paragraph) + mixed multi-level list styles (level 1 ordered, level 2 bullet)
        let odt_mixed = br#"<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
  <office:automatic-styles>
    <style:style style:name="BoxStyle" style:family="paragraph">
      <style:text-properties fo:font-weight="bold" fo:font-style="italic" fo:font-size="14pt"/>
    </style:style>
    <text:list-style style:name="MixedList">
      <text:list-level-style-number text:level="1" style:num-format="1"/>
      <text:list-level-style-bullet text:level="2" text:bullet-char="&#x2022;"/>
    </text:list-style>
  </office:automatic-styles>
  <office:body><office:text>
    <text:p>Outer <draw:frame><draw:text-box><text:p text:style-name="BoxStyle">Boxed Note</text:p></draw:text-box></draw:frame> tail</text:p>
    <text:list text:style-name="MixedList">
      <text:list-item><text:p>Top ordered</text:p>
        <text:list><text:list-item><text:p>Nested bullet</text:p></text:list-item></text:list>
      </text:list-item>
    </text:list>
  </office:text></office:body>
</office:document-content>"#;
        let odt_mixed_zip = build_store_zip(&[("content.xml", odt_mixed)]);
        let (mixed_doc, mixed_parse_warn) =
            odf::parse_odf_document(&odt_mixed_zip, odf::OdfFormat::Odt).unwrap();
        assert!(mixed_parse_warn.is_empty());
        let mixed_blocks = match &mixed_doc.pages[0] {
            office2pdf::ir::Page::Flow(flow) => &flow.content,
            _ => panic!("Expected flow page for ODT mixed document"),
        };
        assert_eq!(mixed_blocks.len(), 2, "Expected paragraph and list blocks to survive parsing");
        match &mixed_blocks[0] {
            office2pdf::ir::Block::Paragraph(para) => {
                let full_text: String = para.runs.iter().map(|r| r.text.as_str()).collect();
                assert!(full_text.contains("Outer "));
                assert!(full_text.contains("Boxed Note"));
                assert!(full_text.contains(" tail"));
                let boxed_run = para
                    .runs
                    .iter()
                    .find(|r| r.text == "Boxed Note")
                    .expect("Expected nested text-box run");
                assert_eq!(boxed_run.style.bold, Some(true));
                assert_eq!(boxed_run.style.italic, Some(true));
                assert_eq!(boxed_run.style.font_size, Some(14.0));
                let outer_run = para
                    .runs
                    .iter()
                    .find(|r| r.text == "Outer ")
                    .expect("Expected outer paragraph run");
                assert_eq!(outer_run.style.bold, None);
            }
            other => panic!("Expected paragraph block, got {other:?}"),
        }
        match &mixed_blocks[1] {
            office2pdf::ir::Block::List(list) => {
                assert_eq!(list.kind, office2pdf::ir::ListKind::Ordered);
                assert_eq!(
                    list.level_styles.get(&0).map(|s| s.kind),
                    Some(office2pdf::ir::ListKind::Ordered)
                );
                assert_eq!(
                    list.level_styles.get(&1).map(|s| s.kind),
                    Some(office2pdf::ir::ListKind::Unordered)
                );
                assert_eq!(list.items.len(), 2);
                assert_eq!(list.items[0].level, 0);
                let top_text: String = list.items[0].content[0].runs.iter().map(|r| r.text.as_str()).collect();
                assert_eq!(top_text, "Top ordered");
                assert_eq!(list.items[1].level, 1);
                let nested_text: String = list.items[1].content[0].runs.iter().map(|r| r.text.as_str()).collect();
                assert_eq!(nested_text, "Nested bullet");
            }
            other => panic!("Expected list block, got {other:?}"),
        }
        let (mixed_pdf, mixed_warn) =
            odf::convert_odf_to_pdf_with_fonts(&odt_mixed_zip, odf::OdfFormat::Odt, std::slice::from_ref(&bundled_font)).unwrap();
        assert!(mixed_pdf.starts_with(b"%PDF-"));
        assert!(mixed_warn.is_empty());

        // 2. Sparse ODS with large repeated blank cols/rows before populated cell + excess row truncation warning
        let ods_sparse = br#"<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
  <office:body><office:spreadsheet>
    <table:table table:name="Sparse">
      <table:table-row table:number-rows-repeated="300"><table:table-cell/></table:table-row>
      <table:table-row>
        <table:table-cell table:number-columns-repeated="600"/>
        <table:table-cell office:value-type="string" office:string-value="FarRight"/>
      </table:table-row>
      <table:table-row table:number-rows-repeated="6000">
        <table:table-cell><text:p>RepeatOverflow</text:p></table:table-cell>
      </table:table-row>
    </table:table>
  </office:spreadsheet></office:body>
</office:document-content>"#;
        let ods = build_store_zip(&[("content.xml", ods_sparse)]);
        let (ods_pdf, ods_warn) = odf::convert_odf_to_pdf_with_fonts(&ods, odf::OdfFormat::Ods, std::slice::from_ref(&bundled_font)).unwrap();
        assert!(ods_pdf.starts_with(b"%PDF-"));
        assert!(!ods_warn.is_empty(), "Expected truncation warning when row repeat exceeds MAX_ODS_ROWS");

        // 3. RTF with CP1251, \pc/\pca/\mac, \binN containing '}', surrogate emoji, and final line without \par
        let rtf_raw = b"{\\rtf1\\ansi\\ansicpg1251 \\'cf\\'f0\\'e8\\'e2\\'e5\\'f2 {\\pict\\bin4 }}}} \\u55357?\\u56832? {\\pc \\'80\\'9b} {\\pca \\'9b} {\\mac \\'80} Tail}";
        let (rtf_pdf, rtf_warn) = rtf::convert_rtf_to_pdf_with_fonts(rtf_raw, std::slice::from_ref(&bundled_font)).unwrap();
        assert!(rtf_pdf.starts_with(b"%PDF-"));
        assert!(rtf_warn.is_empty());

        // 4. EPUB with bare DOCTYPE, percent-encoded chapter path, wide colspan flood, nested table, and unresolved second spine item
        let container_xml = br#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#;
        let opf_xml = br#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Book</dc:title></metadata><manifest><item id="c1" href="ch%201.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="missing.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>"#;
        let wide_cells = "<td colspan=\"64\">W</td>".repeat(16);
        let ch1 = format!(
            "<?xml version=\"1.0\"?><!DOCTYPE html><html xmlns=\"http://www.w3.org/1999/xhtml\"><body><div>   <span> </span>  Before <em>mid</em> after<table><tr>{wide_cells}</tr><tr><td colspan=\"2\">Outer<table><tr><td>Inner</td></tr></table></td></tr></table></div></body></html>"
        );
        let epub = build_store_zip(&[
            ("mimetype", b"application/epub+zip"),
            ("META-INF/container.xml", container_xml),
            ("OEBPS/content.opf", opf_xml),
            ("OEBPS/ch 1.xhtml", ch1.as_bytes()),
        ]);
        let (epub_pdf, epub_warn) = epub::convert_epub_to_pdf_with_fonts(&epub, &[bundled_font]).unwrap();
        assert!(epub_pdf.starts_with(b"%PDF-"));
        assert_eq!(epub_warn.len(), 1, "Expected partial spine ParseSkipped warning");
    }
}
