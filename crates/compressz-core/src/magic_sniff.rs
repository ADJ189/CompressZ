use core::slice;

pub const MAGIC_UNKNOWN: u32 = 0;
pub const MAGIC_PDF: u32 = 1;
pub const MAGIC_DOCX: u32 = 2;
pub const MAGIC_ODT: u32 = 3;
pub const MAGIC_ODS: u32 = 4;
pub const MAGIC_ODP: u32 = 5;
pub const MAGIC_RTF: u32 = 6;
pub const MAGIC_EPUB: u32 = 7;
pub const MAGIC_IMAGE: u32 = 8;
pub const MAGIC_VIDEO: u32 = 9;
pub const MAGIC_AUDIO: u32 = 10;
pub const MAGIC_ARCHIVE: u32 = 11;
pub const MAGIC_VAULT: u32 = 12;

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || haystack.len() < needle.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
}

pub fn detect_magic_category_code(bytes: &[u8]) -> u32 {
    if bytes.len() < 4 {
        return MAGIC_UNKNOWN;
    }

    // Check ZIP-embedded ODF / EPUB mimetype headers before falling back to generic OOXML/ZIP.
    if bytes.starts_with(&[0x50, 0x4b, 0x03, 0x04]) && bytes.len() >= 48 {
        let probe = &bytes[..bytes.len().min(128)];
        if contains_subslice(probe, b"mimetypeapplication/vnd.oasis.opendocument.text") {
            return MAGIC_ODT;
        }
        if contains_subslice(probe, b"mimetypeapplication/vnd.oasis.opendocument.spreadsheet") {
            return MAGIC_ODS;
        }
        if contains_subslice(probe, b"mimetypeapplication/vnd.oasis.opendocument.presentation") {
            return MAGIC_ODP;
        }
        if contains_subslice(probe, b"mimetypeapplication/epub+zip") {
            return MAGIC_EPUB;
        }
    }

    if bytes.starts_with(b"CZ26") || bytes.starts_with(b"CZ25") {
        return MAGIC_VAULT;
    }
    if bytes.starts_with(b"PAR2\0PKT") {
        return MAGIC_ARCHIVE;
    }
    if bytes.starts_with(b"%PDF") {
        return MAGIC_PDF;
    }
    if bytes.starts_with(b"{\\rtf") {
        return MAGIC_RTF;
    }
    if bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47])
        || bytes.starts_with(&[0xff, 0xd8, 0xff])
        || bytes.starts_with(b"GIF8")
    {
        return MAGIC_IMAGE;
    }
    if bytes.starts_with(b"ID3") || bytes.starts_with(b"fLaC") || bytes.starts_with(b"OggS") {
        return MAGIC_AUDIO;
    }
    if bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        return MAGIC_VIDEO;
    }
    if bytes.starts_with(&[0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])
        || bytes.starts_with(&[0x1f, 0x8b])
    {
        return MAGIC_ARCHIVE;
    }
    if bytes.starts_with(&[0x50, 0x4b, 0x03, 0x04]) {
        return MAGIC_DOCX;
    }

    // RIFF container: WEBP / WAVE
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" {
        if &bytes[8..12] == b"WEBP" {
            return MAGIC_IMAGE;
        }
        if &bytes[8..12] == b"WAVE" {
            return MAGIC_AUDIO;
        }
    }

    // MP3 MPEG frame sync (excluding UTF-16LE BOM and invalid header bits)
    if bytes[0] == 0xff
        && (bytes[1] & 0xe0) == 0xe0
        && bytes[1] != 0xfe
        && bytes[1] != 0xff
        && (bytes[1] & 0x18) != 0x08
        && (bytes[1] & 0x06) != 0
        && (bytes[2] & 0xf0) != 0xf0
    {
        return MAGIC_AUDIO;
    }

    // ISO Base Media File Format (`ftyp` box at bytes 4..8)
    if bytes.len() >= 8 && &bytes[4..8] == b"ftyp" {
        if bytes.len() >= 12 && (&bytes[8..12] == b"avif" || &bytes[8..12] == b"avis") {
            return MAGIC_IMAGE;
        }
        return MAGIC_VIDEO;
    }

    MAGIC_UNKNOWN
}

/// Fast binary magic-header classifier for fileRouter.ts.
///
/// # Safety
/// `bytes_ptr` must cover `len` readable bytes when `len > 0`.
#[no_mangle]
pub unsafe extern "C" fn cz_detect_magic_category(bytes_ptr: *const u8, len: usize) -> u32 {
    if bytes_ptr.is_null() || len < 4 || len > isize::MAX as usize {
        return MAGIC_UNKNOWN;
    }
    let slice_bytes = unsafe { slice::from_raw_parts(bytes_ptr, len) };
    detect_magic_category_code(slice_bytes)
}
