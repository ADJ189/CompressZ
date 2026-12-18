/**
 * fileRouter.ts — Fast, client-side format detection & universal action routing.
 *
 * Inspects binary magic numbers and MIME types to determine true file type
 * and exposes the full suite of possible actions for that document or media.
 * 100% offline, zero network requests, zero telemetry.
 */

import { detectMagicCategoryCoreWasmSync } from "./wasm/coreWasm";

export interface FileAction {
  id: string;
  name: string;
  icon: string;
  desc: string;
  route: string;
  hub: "pdf" | "convert" | "compress" | "ai" | "archive";
}

export interface ConversionTarget {
  id: string;
  name: string;
  format: string;
  desc?: string;
  badge?: string;
  route: string;
  hub: FileAction["hub"];
}

export interface ConversionGroup {
  category: string;
  targets: ConversionTarget[];
}

export type DetectedCategory =
  | "pdf"
  | "docx"
  | "pptx"
  | "xlsx"
  | "odt"
  | "ods"
  | "odp"
  | "rtf"
  | "epub"
  | "image"
  | "video"
  | "audio"
  | "svg"
  | "html"
  | "archive"
  | "vault"
  | "corrupt"
  | "unknown";

export interface DetectionResult {
  category: DetectedCategory;
  label: string;
  mime: string;
  actions: FileAction[];
  conversionGroups?: ConversionGroup[];
}

type ActionTuple = [
  id: string,
  name: string,
  icon: string,
  desc: string,
  route: string,
  hub: FileAction["hub"],
];

type TargetTuple = [
  id: string,
  name: string,
  format: string,
  route: string,
  hub: FileAction["hub"],
  badge?: string,
];

function buildActions(defs: ActionTuple[]): FileAction[] {
  return defs.map(([id, name, icon, desc, route, hub]) => ({
    id,
    name,
    icon,
    desc,
    route,
    hub,
  }));
}

function buildGroup(category: string, targets: TargetTuple[]): ConversionGroup {
  return {
    category,
    targets: targets.map(([id, name, format, route, hub, badge]) =>
      badge !== undefined ? { id, name, format, route, hub, badge } : { id, name, format, route, hub }
    ),
  };
}

function matchesMagic(bytes: Uint8Array, offset: number, sig: number[]): boolean {
  if (bytes.length < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (bytes[offset + i] !== sig[i]) return false;
  }
  return true;
}

const MAGIC_PREFIX_SIGNATURES: [sig: number[], category: DetectedCategory][] = [
  [[0x43, 0x5a, 0x32, 0x36], "vault"], // CZ26 Vault (Argon2id + AES-256-GCM / XChaCha20)
  [[0x43, 0x5a, 0x32, 0x35], "vault"], // CZ25 / CZ25S Legacy Vault
  [[0x50, 0x41, 0x52, 0x32, 0x00, 0x50, 0x4b, 0x54], "archive"], // PAR2 recovery file
  [[0x25, 0x50, 0x44, 0x46], "pdf"], // %PDF-
  [[0x7b, 0x5c, 0x72, 0x74, 0x66], "rtf"], // {\rtf
  [[0x89, 0x50, 0x4e, 0x47], "image"], // PNG
  [[0xff, 0xd8, 0xff], "image"], // JPEG
  [[0x47, 0x49, 0x46, 0x38], "image"], // GIF87a / GIF89a
  [[0x49, 0x44, 0x33], "audio"], // MP3 ID3
  [[0x66, 0x4c, 0x61, 0x43], "audio"], // FLAC
  [[0x4f, 0x67, 0x67, 0x53], "audio"], // OggS
  [[0x1a, 0x45, 0xdf, 0xa3], "video"], // Matroska / WebM EBML
  [[0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], "archive"], // 7z
  [[0x1f, 0x8b], "archive"], // GZIP / .tar.gz
  [[0x50, 0x4b, 0x03, 0x04], "docx"], // ZIP-based container (.zip / Office OOXML / ODF / EPUB)
];

function sniffZipMimeHeader(bytes: Uint8Array): DetectedCategory | null {
  if (!matchesMagic(bytes, 0, [0x50, 0x4b, 0x03, 0x04]) || bytes.length < 48) {
    return null;
  }
  const probe = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.length, 128)));
  if (probe.includes("mimetypeapplication/vnd.oasis.opendocument.text")) return "odt";
  if (probe.includes("mimetypeapplication/vnd.oasis.opendocument.spreadsheet")) return "ods";
  if (probe.includes("mimetypeapplication/vnd.oasis.opendocument.presentation")) return "odp";
  if (probe.includes("mimetypeapplication/epub+zip")) return "epub";
  return null;
}

/**
 * Inspect magic bytes from a header buffer to identify file signatures.
 */
export function identifyHeader(bytes: Uint8Array): DetectedCategory {
  if (!bytes || bytes.length < 4) return "unknown";

  const wasmCat = detectMagicCategoryCoreWasmSync(bytes);
  if (wasmCat && wasmCat !== "unknown") return wasmCat;

  const odfOrEpub = sniffZipMimeHeader(bytes);
  if (odfOrEpub) return odfOrEpub;

  for (const [sig, category] of MAGIC_PREFIX_SIGNATURES) {
    if (matchesMagic(bytes, 0, sig)) return category;
  }

  // WebP or WAV: RIFF + sub-brand at bytes 8..11
  if (matchesMagic(bytes, 0, [0x52, 0x49, 0x46, 0x46]) && bytes.length >= 12) {
    const tag = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (tag === "WEBP") return "image";
    if (tag === "WAVE") return "audio";
  }

  // MP3 MPEG sync (exclude UTF-16LE BOM and enforce valid MPEG bits)
  if (
    bytes[0] === 0xff &&
    (bytes[1] & 0xe0) === 0xe0 &&
    bytes[1] !== 0xfe &&
    bytes[1] !== 0xff &&
    (bytes[1] & 0x18) !== 0x08 &&
    (bytes[1] & 0x06) !== 0 &&
    (bytes.length < 3 || (bytes[2] & 0xf0) !== 0xf0)
  ) {
    return "audio";
  }

  // MP4 / MOV / AVIF: ftyp box at offset 4..7
  if (matchesMagic(bytes, 4, [0x66, 0x74, 0x79, 0x70])) {
    if (bytes.length >= 12) {
      const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
      if (brand.startsWith("avif") || brand.startsWith("avis")) return "image";
    }
    return "video";
  }

  return "unknown";
}

const PDF_ACTION_DEFS: ActionTuple[] = [
  ["edit-sign", "Edit & Sign", "✏️", "Freehand ink, text callouts, stamps, and signatures", "pdf/edit", "pdf"],
  ["fill-forms", "Fill Forms", "📝", "Fill interactive AcroForm fields & optional flattening", "pdf/forms", "pdf"],
  ["compress-pdf", "Compress PDF", "📉", "Structural resampling & target size compression", "compress/pdf", "compress"],
  ["pdf-to-word", "PDF to Word (.docx)", "📄", "Export to editable Word document with headings & tables", "convert?from=pdf&to=docx", "convert"],
  ["pdf-to-excel", "PDF to Excel (.xlsx)", "📊", "Extract structured tables into Excel spreadsheet", "convert?from=pdf&to=xlsx", "convert"],
  ["pdf-to-ppt", "PDF to PowerPoint", "📑", "Convert pages into PowerPoint presentation slides", "convert?from=pdf&to=pptx", "convert"],
  ["pdf-to-images", "Extract Images", "🖼️", "Extract all pages as high-res PNG/JPEG ZIP", "convert?from=pdf&to=images", "convert"],
  ["split-pdf", "Split PDF", "✂️", "Extract page ranges, chunk by N pages, or burst to ZIP", "pdf/split", "pdf"],
  ["remove-pages", "Remove Pages", "🗑️", "Delete specific pages, ranges, or even/odd pages", "pdf/remove-pages", "pdf"],
  ["page-numbers", "Page Numbers & Bates", "🔢", "Add page numbers, header/footers, or Bates stamping", "pdf/page-numbers", "pdf"],
  ["nup-pdf", "Multi-Page (N-Up)", "📑", "Combine 2, 4, or 9 pages per sheet for printing", "pdf/nup", "pdf"],
  ["metadata-pdf", "Edit & Strip Metadata", "🏷️", "Inspect, update, or erase PDF metadata & dates for privacy", "pdf/metadata", "pdf"],
  ["organize-pdf", "Organize & Rotate", "🗂️", "Visual drag-and-drop grid, reorder, rotate & delete pages", "pdf/organize", "pdf"],
  ["watermark-pdf", "Add Watermark", "🏷️", "Add diagonal or repeating text & image watermark", "pdf/watermark", "pdf"],
  ["crop-pdf", "Crop PDF", "📐", "Trim margins and adjust visual CropBox boundary", "pdf/crop", "pdf"],
  ["redact-pdf", "Redact Content", "⬛", "Permanently purge sensitive text & image regions", "pdf/redact", "pdf"],
  ["protect-pdf", "Protect with Password", "🛡️", "AES-256 encryption with user and owner passwords", "pdf/protect", "pdf"],
  ["ocr-pdf", "PDF OCR", "🔍", "Add a searchable text layer to scanned PDFs and images with Tesseract.js", "compress/ocr", "ai"],
  ["pdf-markdown", "PDF to Markdown", "📝", "Structured layout parser to Markdown and assets ZIP", "convert/pdf-markdown", "ai"],
  ["repair-pdf", "Repair Corrupt PDF", "🩹", "Rebuild broken XREF tables and trailer dictionaries", "pdf/repair", "pdf"],
];

type OfficeCategory = "docx" | "pptx" | "xlsx" | "odt" | "ods" | "odp" | "rtf" | "epub";

interface OfficeCategoryConfig {
  label: string;
  mime: string;
  actions: ActionTuple[];
  conversionGroups: ConversionGroup[];
}

const TARGET_FORMAT_NAMES: Record<string, string> = {
  pdf: "PDF Document",
  docx: "Word Document",
  xlsx: "Excel Workbook",
  pptx: "PowerPoint Slides",
  odt: "OpenDocument Text",
  ods: "OpenDocument Sheet",
  odp: "OpenDocument Slides",
  rtf: "Rich Text Format",
  epub: "EPUB E-Book",
  md: "Markdown",
  html: "HTML",
  txt: "Plain Text",
  csv: "Comma-Separated Values",
};

type OfficeActionSpec = [to: string, name: string, icon: string, desc: string];
type OfficeTargetSpec = string | [to: string, badge?: string, name?: string];

function defineOfficeConfig(
  from: OfficeCategory,
  label: string,
  mime: string,
  groupTitle: string,
  actionSpecs: OfficeActionSpec[],
  targetSpecs: OfficeTargetSpec[],
): OfficeCategoryConfig {
  return {
    label,
    mime,
    actions: actionSpecs.map(([to, name, icon, desc]) => [
      `${from}-to-${to}`,
      name,
      icon,
      desc,
      `convert?from=${from}&to=${to}`,
      "convert",
    ]),
    conversionGroups: [
      buildGroup(
        groupTitle,
        targetSpecs.map((spec) => {
          const [to, badge, customName] = typeof spec === "string" ? [spec] : spec;
          return [
            `${from}-to-${to}`,
            customName ?? TARGET_FORMAT_NAMES[to] ?? to.toUpperCase(),
            to.toUpperCase(),
            `convert?from=${from}&to=${to}`,
            "convert",
            badge,
          ];
        }),
      ),
    ],
  };
}

const OFFICE_CONFIGS: Record<OfficeCategory, OfficeCategoryConfig> = {
  docx: defineOfficeConfig(
    "docx",
    "Microsoft Word Document",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "Convert Document",
    [
      ["pdf", "Word to PDF", "📄", "Convert DOCX to high-fidelity PDF with styles & tables"],
      ["odt", "Word to ODT", "📝", "Convert DOCX to LibreOffice OpenDocument Text (.odt)"],
      ["rtf", "Word to RTF", "📃", "Convert DOCX to Rich Text Format (.rtf)"],
      ["epub", "Word to EPUB", "📚", "Convert DOCX to EPUB e-book"],
      ["html", "Word to HTML", "🌐", "Export Word document as clean HTML"],
      ["txt", "Extract Text", "📝", "Extract raw document text without formatting"],
    ],
    [["pdf", "Recommended"], ["odt", "LibreOffice"], "rtf", "epub", "html", "txt"],
  ),
  pptx: defineOfficeConfig(
    "pptx",
    "PowerPoint Presentation",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "Convert Presentation",
    [
      ["pdf", "PowerPoint to PDF", "📊", "Convert slides into multi-page landscape PDF"],
      ["odp", "PowerPoint to ODP", "📊", "Convert PPTX to LibreOffice Impress (.odp)"],
      ["txt", "Extract Slide Text", "📝", "Extract text content from every slide in order"],
    ],
    [["pdf", "Recommended", "PDF Slides"], ["odp", "LibreOffice"], ["txt", undefined, "Slide Text"]],
  ),
  xlsx: defineOfficeConfig(
    "xlsx",
    "Excel Spreadsheet",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "Convert Spreadsheet",
    [
      ["pdf", "Excel to PDF", "📈", "Convert spreadsheet sheets into formatted PDF tables"],
      ["ods", "Excel to ODS", "📈", "Convert XLSX to LibreOffice Calc (.ods)"],
      ["csv", "Convert to CSV", "📑", "Export active sheet to comma-separated values"],
    ],
    ["pdf", ["ods", "LibreOffice"], ["csv", "Standard"]],
  ),
  odt: defineOfficeConfig(
    "odt",
    "OpenDocument Text (LibreOffice Writer)",
    "application/vnd.oasis.opendocument.text",
    "Convert OpenDocument Text",
    [
      ["pdf", "ODT to PDF", "📄", "Convert LibreOffice ODT to PDF via Typst WASM or Vector engine"],
      ["docx", "ODT to Word (.docx)", "📄", "Convert ODT to Microsoft Word (.docx)"],
      ["rtf", "ODT to RTF", "📃", "Convert ODT to Rich Text Format (.rtf)"],
      ["epub", "ODT to EPUB", "📚", "Package ODT into an EPUB e-book"],
      ["html", "ODT to HTML", "🌐", "Export OpenDocument text as clean HTML"],
    ],
    [["pdf", "Recommended"], "docx", "rtf", "epub", "md", "html", "txt"],
  ),
  ods: defineOfficeConfig(
    "ods",
    "OpenDocument Spreadsheet (LibreOffice Calc)",
    "application/vnd.oasis.opendocument.spreadsheet",
    "Convert OpenDocument Sheet",
    [
      ["pdf", "ODS to PDF", "📈", "Convert LibreOffice ODS workbook to PDF tables"],
      ["xlsx", "ODS to Excel (.xlsx)", "📈", "Convert ODS to Microsoft Excel (.xlsx)"],
      ["csv", "ODS to CSV", "📑", "Export ODS cells to safe CSV with formula neutralization"],
    ],
    [["pdf", "Recommended"], "xlsx", "csv"],
  ),
  odp: defineOfficeConfig(
    "odp",
    "OpenDocument Presentation (LibreOffice Impress)",
    "application/vnd.oasis.opendocument.presentation",
    "Convert OpenDocument Slides",
    [
      ["pdf", "ODP to PDF", "📊", "Convert LibreOffice Impress slides to landscape PDF"],
      ["pptx", "ODP to PowerPoint (.pptx)", "📊", "Convert ODP slides to PowerPoint (.pptx)"],
      ["txt", "Extract Slide Text", "📝", "Extract slide headings and body text"],
    ],
    [["pdf", "Recommended", "PDF Slides"], "pptx", ["txt", undefined, "Slide Text"]],
  ),
  rtf: defineOfficeConfig(
    "rtf",
    "Rich Text Format (RTF)",
    "application/rtf",
    "Convert Rich Text",
    [
      ["pdf", "RTF to PDF", "📄", "Convert Rich Text Format (.rtf) to PDF"],
      ["docx", "RTF to Word (.docx)", "📄", "Convert RTF to Microsoft Word (.docx)"],
      ["odt", "RTF to ODT", "📝", "Convert RTF to LibreOffice OpenDocument Text (.odt)"],
      ["html", "RTF to HTML", "🌐", "Convert Rich Text Format (.rtf) to clean HTML"],
    ],
    [["pdf", "Recommended"], "docx", "odt", "html", "txt"],
  ),
  epub: defineOfficeConfig(
    "epub",
    "EPUB E-Book",
    "application/epub+zip",
    "Convert E-Book",
    [
      ["pdf", "EPUB to PDF", "📚", "Convert EPUB chapters to readable vector PDF"],
      ["md", "EPUB to Markdown", "📝", "Export EPUB chapters cleanly as Markdown"],
      ["txt", "EPUB to Plain Text", "📃", "Extract EPUB text in spine reading order"],
    ],
    [["pdf", "Recommended"], "md", "txt"],
  ),
};

const IMAGE_ACTIONS: ActionTuple[] = [
  ["compress-image", "Compress Image", "🖼️", "Reduce file size with SSIM quality guard", "compress/images", "compress"],
  ["studio-image", "Edit in Image Studio Pro", "🎛️", "Apply filters, .cube LUTs, shaders, dithers, masks & watermarks", "studio/image", "compress"],
  ["layout-lab", "Collage, Stitch & Social Size", "🧩", "Build collages, stitches, social presets or scan duplicates", "studio/batch", "compress"],
  ["color-trace", "Extract Palette / Trace SVG", "🎨", "Extract 42-format palettes, check histogram or trace to SVG", "tools/color", "compress"],
  ["ai-vision", "AI BG Remove / Doc Scan / Heal", "🤖", "Remove background, scan document quad or spot-heal locally", "ai/images", "ai"],
  ["exif-image", "Inspect / Strip EXIF", "🏷️", "Losslessly inspect GPS/camera tags or strip metadata", "image/exif", "compress"],
  ["images-to-pdf", "Images to PDF", "🧩", "Compile one or more images into a multi-page PDF", "compress/images-to-pdf", "compress"],
  ["convert-image", "Convert Format", "🔁", "Convert between WebP, AVIF, JXL, QOI, TIFF, BMP, ICO, PNG, JPEG", "convert?cat=image", "convert"],
  ["ocr-image", "Extract Text (OCR)", "🔍", "Extract printed text or handwriting to searchable text", "compress/ocr", "ai"],
  ["scan-barcode", "Scan QR / Barcode", "📱", "Decode QR codes or 1D/2D barcodes from this image", "tools/barcodes", "archive"],
];

const VIDEO_ACTIONS: ActionTuple[] = [
  ["compress-video", "Compress Video", "🎬", "WebCodecs + Mediabunny fast path and FFmpeg transcoding", "compress/video", "compress"],
  ["convert-video", "Convert Video Format", "🔁", "Transcode to MP4, WebM, MOV, MKV with custom codec", "convert?cat=video", "convert"],
  ["video-to-gif", "Convert to Animated GIF", "🎞️", "Two-pass palettegen Bayer dithering GIF conversion", "compress/gif", "compress"],
  ["repair-video", "Repair MP4 Header (MOOV)", "🩹", "Inspect MP4 container atoms and salvage playable headers", "pdf/repair", "pdf"],
];

const AUDIO_ACTIONS: ActionTuple[] = [
  ["compress-audio", "Compress Audio", "🎵", "Optimize bitrate, sample rate, and volume normalization", "compress/audio", "compress"],
  ["convert-audio", "Convert Audio Format", "🔁", "Transcode between MP3, AAC, OGG, Opus, FLAC, and WAV", "convert?cat=audio", "convert"],
];

const SVG_ACTIONS: ActionTuple[] = [
  ["optimize-svg", "Optimize SVG", "✨", "Strip scripts, comments, editor bloat & compact vector paths", "compress/images?mode=svg", "compress"],
  ["convert-svg-raster", "Rasterize to PNG/WebP", "🔁", "Render vector graphic cleanly to WebP, AVIF, PNG, or JPEG", "convert?cat=image", "convert"],
];

const HTML_ACTIONS: ActionTuple[] = [
  ["convert-html-pdf", "Convert HTML to PDF", "📄", "Render HTML document to PDF pages", "convert?cat=html", "convert"],
];

const ARCHIVE_ACTIONS: ActionTuple[] = [
  ["extract-archive", "Extract Archive", "📦", "Unpack ZIP, 7z, TAR, or TAR.GZ with Zip-slip protection", "tools/archives", "archive"],
  ["verify-par2", "Verify & Repair (.par2)", "🩹", "Check slice hashes and reconstruct damaged files with PAR2", "tools/archives?mode=recover", "archive"],
  ["encrypt-vault", "Encrypt in Vault", "🔒", "Lock archive with Argon2id + AES-256-GCM / XChaCha20", "tools/vault?mode=encrypt", "archive"],
];

const VAULT_ACTIONS: ActionTuple[] = [
  ["decrypt-vault", "Decrypt Vault File", "🔓", "Unlock CZ26 / CZ25 encrypted file locally", "tools/vault", "archive"],
];

const GENERIC_ACTIONS: ActionTuple[] = [
  ["pack-archive", "Pack into Archive", "📦", "Bundle into ZIP (Zip64), 7-Zip, TAR, or TAR.GZ", "tools/archives", "archive"],
  ["encrypt-vault", "Encrypt in Vault", "🔒", "Zero-knowledge Argon2id + 256-bit encryption", "tools/vault?mode=encrypt", "archive"],
  ["repair-general", "Attempt File Repair", "🩹", "Scan for salvageable streams and reconstructed headers", "pdf/repair", "pdf"],
  ["convert-general", "Convert Format", "🔁", "Convert media or document container", "convert", "convert"],
];

const PDF_CONVERSION_GROUPS: ConversionGroup[] = [
  buildGroup("Convert to Document & Office", [
    ["pdf-to-word", "Word Document", "DOCX", "convert?from=pdf&to=docx", "convert", "Editable"],
    ["pdf-to-excel", "Excel Spreadsheet", "XLSX", "convert?from=pdf&to=xlsx", "convert", "Tables"],
    ["pdf-to-ppt", "PowerPoint Slides", "PPTX", "convert?from=pdf&to=pptx", "convert"],
    ["pdf-to-odt", "LibreOffice Writer", "ODT", "convert?from=pdf&to=odt", "convert", "OpenDocument"],
    ["pdf-to-ods", "LibreOffice Calc", "ODS", "convert?from=pdf&to=ods", "convert"],
    ["pdf-to-odp", "LibreOffice Impress", "ODP", "convert?from=pdf&to=odp", "convert"],
    ["pdf-to-rtf", "Rich Text Format", "RTF", "convert?from=pdf&to=rtf", "convert"],
    ["pdf-to-epub", "EPUB E-Book", "EPUB", "convert?from=pdf&to=epub", "convert"],
    ["pdf-markdown", "Structured Markdown", "MD", "convert/pdf-markdown", "ai", "Tables & Math"],
  ]),
  buildGroup("Convert to Images", [
    ["pdf-to-images-png", "Lossless PNG Pages", "PNG", "convert?cat=pdf2img&to=png", "convert"],
    ["pdf-to-images-jpeg", "Compact JPEG Pages", "JPEG", "convert?cat=pdf2img&to=jpeg", "convert"],
  ]),
  buildGroup("Essential PDF Workstation", [
    ["compress-pdf", "Compress PDF", "PDF", "compress/pdf", "compress", "Structural"],
    ["edit-sign", "Edit & Sign", "PDF", "pdf/edit", "pdf"],
    ["ocr-pdf", "Searchable OCR", "PDF", "compress/ocr", "ai", "Tesseract 5"],
    ["split-pdf", "Split Pages", "PDF", "pdf/split", "pdf"],
    ["remove-pages", "Remove Pages", "PDF", "pdf/remove-pages", "pdf"],
    ["page-numbers", "Page Numbers", "PDF", "pdf/page-numbers", "pdf"],
    ["nup-pdf", "Multi-Page (N-Up)", "PDF", "pdf/nup", "pdf"],
    ["metadata-pdf", "PDF Metadata", "PDF", "pdf/metadata", "pdf"],
    ["organize-pdf", "Organize & Rotate", "PDF", "pdf/organize", "pdf"],
    ["fill-forms", "Fill Forms", "PDF", "pdf/forms", "pdf"],
    ["protect-pdf", "Protect (AES-256)", "PDF", "pdf/protect", "pdf"],
    ["repair-pdf", "Repair Corrupt PDF", "PDF", "pdf/repair", "pdf"],
  ]),
];

const VIDEO_CONVERSION_GROUPS: ConversionGroup[] = [
  buildGroup("Convert Video Format", [
    ["video-to-mp4", "MP4 Video", "MP4", "convert?cat=video&to=mp4", "convert", "WebCodecs"],
    ["video-to-webm", "WebM Video", "WebM", "convert?cat=video&to=webm", "convert"],
    ["video-to-mkv", "Matroska Video", "MKV", "convert?cat=video&to=mkv", "convert"],
  ]),
  buildGroup("Animation & Audio Extraction", [
    ["video-to-gif", "Animated GIF", "GIF", "compress/gif", "compress", "Two-Pass"],
    ["video-to-mp3", "Extract MP3", "MP3", "convert?cat=audio&to=mp3", "convert"],
    ["video-to-aac", "Extract AAC", "AAC", "convert?cat=audio&to=aac", "convert"],
    ["video-to-opus", "Extract Opus", "Opus", "convert?cat=audio&to=opus", "convert"],
    ["video-to-wav", "Extract WAV", "WAV", "convert?cat=audio&to=wav", "convert"],
  ]),
  buildGroup("Video Utilities", [
    ["compress-video", "Compress Video", "Video", "compress/video", "compress", "Fast Path"],
  ]),
];

const AUDIO_CONVERSION_GROUPS: ConversionGroup[] = [
  buildGroup("Convert Audio Format", [
    ["audio-to-mp3", "MP3 Audio", "MP3", "convert?cat=audio&to=mp3", "convert", "Universal"],
    ["audio-to-aac", "AAC Audio", "AAC", "convert?cat=audio&to=aac", "convert"],
    ["audio-to-opus", "Opus Voice/Music", "Opus", "convert?cat=audio&to=opus", "convert", "High Efficiency"],
    ["audio-to-flac", "FLAC Audio", "FLAC", "convert?cat=audio&to=flac", "convert", "Lossless"],
    ["audio-to-wav", "WAV Audio", "WAV", "convert?cat=audio&to=wav", "convert"],
    ["audio-to-ogg", "Ogg Vorbis", "OGG", "convert?cat=audio&to=ogg", "convert"],
  ]),
  buildGroup("Audio Processing", [
    ["compress-audio", "Compress Audio", "Audio", "compress/audio", "compress", "Bitrate & Normalization"],
  ]),
];

const IMAGE_CONVERSION_GROUPS: ConversionGroup[] = [
  buildGroup("Convert Image Format", [
    ["image-to-webp", "WebP Image", "WebP", "convert?cat=image&to=webp", "convert", "Recommended"],
    ["image-to-avif", "AVIF Image", "AVIF", "convert?cat=image&to=avif", "convert", "Next-Gen"],
    ["image-to-png", "PNG Image", "PNG", "convert?cat=image&to=png", "convert", "Lossless"],
    ["image-to-jpeg", "JPEG Image", "JPEG", "convert?cat=image&to=jpeg", "convert"],
  ]),
  buildGroup("Document & Text Utilities", [
    ["images-to-pdf", "Compile to PDF", "PDF", "compress/images-to-pdf", "compress", "Multi-Page"],
    ["ocr-image", "Extract Text (OCR)", "TXT", "compress/ocr", "ai", "Neural OCR"],
    ["compress-image", "Compress Image", "Image", "compress/images", "compress", "SSIM Guard"],
  ]),
];

const HTML_CONVERSION_GROUPS: ConversionGroup[] = [
  buildGroup("Convert Web Document", [
    ["convert-html-pdf", "PDF Document", "PDF", "convert?cat=html&to=pdf", "convert", "PDF Export"],
  ]),
];

const SVG_CONVERSION_GROUPS: ConversionGroup[] = [
  buildGroup("Vector & Rasterize", [
    ["optimize-svg", "Clean Optimized SVG", "SVG", "compress/images?mode=svg", "compress", "Zero Deps"],
    ["image-to-png", "Raster PNG", "PNG", "convert?cat=image&to=png", "convert"],
    ["image-to-webp", "Raster WebP", "WebP", "convert?cat=image&to=webp", "convert"],
  ]),
];

const ARCHIVE_CONVERSION_GROUPS: ConversionGroup[] = [
  buildGroup("Archive Workbench", [
    ["extract-archive", "Extract Files", "Unpack", "tools/archives", "archive", "Local"],
    ["verify-par2", "Verify & Repair", "PAR2", "tools/archives?mode=recover", "archive"],
    ["pack-archive", "Repack Archive", "ZIP / 7z", "tools/archives", "archive"],
    ["encrypt-vault", "Encrypt in Vault", "256-bit", "tools/vault?mode=encrypt", "archive"],
  ]),
];

const VAULT_CONVERSION_GROUPS: ConversionGroup[] = [
  buildGroup("Zero-Knowledge Vault", [
    ["decrypt-vault", "Decrypt Vault File", "Unlock", "tools/vault", "archive", "CZ26 / CZ25"],
  ]),
];

const GENERIC_CONVERSION_GROUPS: ConversionGroup[] = [
  buildGroup("Archive, Vault & Repair", [
    ["pack-archive", "Create Archive", "ZIP / 7z", "tools/archives", "archive"],
    ["encrypt-vault", "Encrypt Vault", "CZ26", "tools/vault?mode=encrypt", "archive", "Argon2id"],
    ["convert-general", "Convert Format", "Convert", "convert", "convert"],
    ["repair-general", "Attempt File Repair", "Repair", "pdf/repair", "pdf"],
  ]),
];

interface MediaConfig {
  category: "image" | "video" | "audio";
  label: string;
  defaultMime: string;
  extensions: string[];
  actions: ActionTuple[];
  conversionGroups: ConversionGroup[];
}

const MEDIA_CONFIGS: MediaConfig[] = [
  {
    category: "image",
    label: "Image File",
    defaultMime: "image/jpeg",
    extensions: ["jpg", "jpeg", "png", "webp", "avif", "heic", "heif", "bmp"],
    actions: IMAGE_ACTIONS,
    conversionGroups: IMAGE_CONVERSION_GROUPS,
  },
  {
    category: "video",
    label: "Video File",
    defaultMime: "video/mp4",
    extensions: ["mp4", "webm", "mov", "mkv", "avi"],
    actions: VIDEO_ACTIONS,
    conversionGroups: VIDEO_CONVERSION_GROUPS,
  },
  {
    category: "audio",
    label: "Audio File",
    defaultMime: "audio/mpeg",
    extensions: ["mp3", "m4a", "aac", "ogg", "opus", "flac", "wav"],
    actions: AUDIO_ACTIONS,
    conversionGroups: AUDIO_CONVERSION_GROUPS,
  },
];

function buildDetection(
  category: DetectedCategory,
  label: string,
  mime: string,
  actionDefs: ActionTuple[],
  conversionGroups: ConversionGroup[],
): DetectionResult {
  return {
    category,
    label,
    mime,
    actions: buildActions(actionDefs),
    conversionGroups,
  };
}

/**
 * Universal detector: takes a File and optional pre-read header bytes,
 * returns identified category and all context-specific actions.
 */
export function detectFileTypeAndActions(
  file: File,
  headerBytes?: Uint8Array,
): DetectionResult {
  const name = file.name.toLowerCase();
  const ext = name.split(".").pop() ?? "";
  const headerCategory = headerBytes ? identifyHeader(headerBytes) : "unknown";

  if (headerCategory === "vault" || ext === "cz26" || ext === "cz25") {
    return buildDetection(
      "vault",
      "CompressZ Encrypted Vault",
      "application/octet-stream",
      VAULT_ACTIONS,
      VAULT_CONVERSION_GROUPS,
    );
  }

  if (ext === "par2") {
    return buildDetection(
      "archive",
      "PAR2 Data Recovery Archive",
      "application/octet-stream",
      ARCHIVE_ACTIONS,
      ARCHIVE_CONVERSION_GROUPS,
    );
  }

  if (headerCategory === "pdf" || file.type === "application/pdf" || name.endsWith(".pdf")) {
    return buildDetection("pdf", "PDF Document", "application/pdf", PDF_ACTION_DEFS, PDF_CONVERSION_GROUPS);
  }

  if (ext === "svg" || file.type === "image/svg+xml" || name.endsWith(".svg")) {
    return buildDetection("svg", "SVG Vector Graphic", "image/svg+xml", SVG_ACTIONS, SVG_CONVERSION_GROUPS);
  }

  if (ext === "html" || ext === "htm" || file.type === "text/html" || name.endsWith(".html") || name.endsWith(".htm")) {
    return buildDetection("html", "HTML Document", "text/html", HTML_ACTIONS, HTML_CONVERSION_GROUPS);
  }

  const normalizedMime = file.type.toLowerCase().split(";")[0].trim();
  const mimeOfficeKey =
    (Object.entries(OFFICE_CONFIGS) as [OfficeCategory, OfficeCategoryConfig][]).find(
      ([key, cfg]) => cfg.mime === normalizedMime || (key === "rtf" && normalizedMime === "text/rtf"),
    )?.[0] ?? null;

  const officeKey = Object.prototype.hasOwnProperty.call(OFFICE_CONFIGS, ext)
    ? (ext as OfficeCategory)
    : Object.prototype.hasOwnProperty.call(OFFICE_CONFIGS, headerCategory) && headerCategory !== "docx"
      ? (headerCategory as OfficeCategory)
      : mimeOfficeKey;
  if (officeKey) {
    const cfg = OFFICE_CONFIGS[officeKey];
    return buildDetection(officeKey, cfg.label, cfg.mime, cfg.actions, cfg.conversionGroups);
  }

  if (
    headerCategory === "archive" ||
    headerCategory === "docx" ||
    ext === "zip" ||
    ext === "tar" ||
    ext === "tgz" ||
    ext === "gz" ||
    ext === "7z" ||
    name.endsWith(".tar.gz")
  ) {
    return buildDetection(
      "archive",
      "Compressed Archive",
      file.type || "application/zip",
      ARCHIVE_ACTIONS,
      ARCHIVE_CONVERSION_GROUPS,
    );
  }

  for (const cfg of MEDIA_CONFIGS) {
    if (
      headerCategory === cfg.category ||
      file.type.startsWith(`${cfg.category}/`) ||
      cfg.extensions.includes(ext)
    ) {
      return buildDetection(
        cfg.category,
        cfg.label,
        file.type || cfg.defaultMime,
        cfg.actions,
        cfg.conversionGroups,
      );
    }
  }

  return buildDetection(
    "unknown",
    "Generic File",
    file.type || "application/octet-stream",
    GENERIC_ACTIONS,
    GENERIC_CONVERSION_GROUPS,
  );
}

/**
 * Read the first 128 bytes of a file asynchronously for magic byte analysis.
 */
export async function readFileHeaderBytes(file: File): Promise<Uint8Array> {
  const slice = file.slice(0, 128);
  const buf = await slice.arrayBuffer();
  return new Uint8Array(buf);
}

export interface BatchRouteFilterResult {
  accepted: File[];
  rejected: File[];
  truncatedSingleFile: boolean;
  reason?: string;
}

const SINGLE_FILE_ROUTES = new Set([
  "pdf",
  "pdf-suite",
  "tools/vault",
  "vault",
  "studio/image",
  "tools/color",
  "tools/vector",
  "ai/images",
]);

function expectedCategoryForConvert(route: string, actionId?: string): DetectedCategory | null {
  const qIdx = route.indexOf("?");
  if (qIdx >= 0) {
    const params = new URLSearchParams(route.slice(qIdx + 1));
    const qCat = params.get("cat") || params.get("from");
    if (qCat === "pdf2img" || qCat === "pdf2office" || qCat === "pdf") return "pdf";
    if (
      qCat === "docx" ||
      qCat === "xlsx" ||
      qCat === "pptx" ||
      qCat === "odt" ||
      qCat === "ods" ||
      qCat === "odp" ||
      qCat === "rtf" ||
      qCat === "epub" ||
      qCat === "html" ||
      qCat === "image" ||
      qCat === "video" ||
      qCat === "audio" ||
      qCat === "svg"
    ) {
      return qCat;
    }
  }
  if (!actionId) return null;
  if (actionId.startsWith("pdf-to-")) return "pdf";
  if (actionId.startsWith("docx-")) return "docx";
  if (actionId.startsWith("xlsx-")) return "xlsx";
  if (actionId.startsWith("pptx-")) return "pptx";
  if (actionId.startsWith("odt-")) return "odt";
  if (actionId.startsWith("ods-")) return "ods";
  if (actionId.startsWith("odp-")) return "odp";
  if (actionId.startsWith("rtf-")) return "rtf";
  if (actionId.startsWith("epub-")) return "epub";
  if (actionId.startsWith("html-")) return "html";
  if (actionId.startsWith("svg-")) return "svg";
  if (actionId.startsWith("image-") || actionId === "convert-image") return "image";
  if (actionId.startsWith("video-")) return "video";
  if (actionId.startsWith("audio-")) return "audio";
  return null;
}

function cleanRoutePath(route: string): string {
  const path = route.split("?")[0];
  let start = 0;
  let end = path.length;
  while (start < end && path.charCodeAt(start) === 47) start++;
  while (end > start && path.charCodeAt(end - 1) === 47) end--;
  return path.slice(start, end);
}

/**
 * Filter a multi-file Universal Drop selection to entries compatible with the
 * chosen route/action, capping single-file destinations to one file.
 */
export function filterFilesForRouteAction(
  files: readonly File[],
  route: string,
  actionId?: string,
): BatchRouteFilterResult {
  if (files.length === 0) {
    return { accepted: [], rejected: [], truncatedSingleFile: false };
  }

  const clean = cleanRoutePath(route);
  const isPdfSuite =
    clean === "pdf" ||
    clean.startsWith("pdf/") ||
    clean === "pdf-suite" ||
    clean.startsWith("pdf-suite/");

  const primaryCat = detectFileTypeAndActions(files[0]).category;

  const isCompatible = (file: File): boolean => {
    const lower = file.name.toLowerCase();
    const cat = detectFileTypeAndActions(file).category;

    if (isPdfSuite || clean === "compress/pdf" || clean === "compress/merge-pdf" || clean === "convert/pdf-markdown") {
      return cat === "pdf";
    }
    if (clean === "compress/images" || clean === "compress/images-to-pdf" || clean === "image/exif") {
      return cat === "image" || (clean === "compress/images" && cat === "svg");
    }
    if (clean === "compress/ocr") {
      return cat === "pdf" || cat === "image";
    }
    if (clean === "compress/video") {
      return cat === "video" || lower.endsWith(".gif");
    }
    if (clean === "compress/audio") {
      return cat === "audio";
    }
    if (clean === "compress/gif") {
      return lower.endsWith(".gif") || cat === "video";
    }
    if (clean === "studio/image" || clean === "ai/images") {
      return cat === "image";
    }
    if (clean === "tools/color" || clean === "tools/vector") {
      return cat === "image" || cat === "svg";
    }
    if (clean === "tools/compare") {
      return primaryCat === "pdf" ? cat === "pdf" : cat === "image";
    }
    if (clean === "tools/archives" || clean === "archives") {
      if (actionId === "extract-archive") return cat === "archive";
      if (actionId === "verify-par2") return lower.endsWith(".par2");
      return true;
    }
    if (clean === "convert") {
      const expected = expectedCategoryForConvert(route, actionId) ?? primaryCat;
      if (expected === "unknown" || expected === "corrupt") return false;
      return cat === expected;
    }
    return true;
  };

  const accepted: File[] = [];
  const rejected: File[] = [];
  for (const file of files) {
    if (isCompatible(file)) accepted.push(file);
    else rejected.push(file);
  }

  let truncatedSingleFile = false;
  const maxAllowed =
    SINGLE_FILE_ROUTES.has(clean) ||
    isPdfSuite ||
    ((clean === "tools/archives" || clean === "archives") && actionId === "extract-archive")
      ? 1
      : clean === "tools/compare"
        ? 2
        : Infinity;

  if (accepted.length > maxAllowed) {
    const extra = accepted.splice(maxAllowed);
    rejected.push(...extra);
    truncatedSingleFile = true;
  }

  let reason: string | undefined;
  if (rejected.length > 0 && accepted.length > 0) {
    reason = truncatedSingleFile && maxAllowed === 1
      ? `Opened ${accepted[0].name} (this tool processes one file at a time; skipped ${rejected.length} extra).`
      : `Skipped ${rejected.length} incompatible ${rejected.length === 1 ? "file" : "files"} for this tool.`;
  } else if (accepted.length === 0) {
    reason = "None of the selected files are compatible with this tool.";
  }

  return { accepted, rejected, truncatedSingleFile, reason };
}
