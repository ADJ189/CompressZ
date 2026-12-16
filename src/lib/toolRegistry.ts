/**
 * toolRegistry.ts — Single pure-TypeScript catalog of CompressZ tools.
 *
 * Shared by Home, ToolsDialog, ToolsMegaMenu, and ToolLoadingView so tool
 * descriptions, distinct icons, menu categories, and loading skeletons never drift.
 */

export type ToolCategoryId =
  | "compress"
  | "pdf"
  | "convert"
  | "studio"
  | "archives"
  | "ai"
  | "resources";

export type ToolLoadingLayout = "hub-grid" | "studio-split" | "workbench";

export interface ToolRegistryEntry {
  id: string;
  category: ToolCategoryId;
  route: string;
  iconName: string;
  name: string;
  desc: string;
  tags: readonly string[];
  keywords: string;
  badge?: string;
  loadingLayout: ToolLoadingLayout;
}

export interface ToolMenuItem {
  id: string;
  route: string;
  name: string;
  desc: string;
  icon: string;
  badge?: string;
}

export interface ToolMenuCategory {
  id: ToolCategoryId;
  title: string;
  icon: string;
  items: readonly ToolMenuItem[];
}

export const HOME_TOOL_ENTRIES: readonly ToolRegistryEntry[] = [
  {
    id: "images",
    category: "compress",
    route: "compress/images",
    iconName: "image",
    name: "Compress Images",
    desc: "WebGL2-assisted encoding via OffscreenCanvas. Binary search for target KB sizes with SSIM quality guard.",
    tags: ["WebP · AVIF · JPEG", "SSIM Guard"],
    keywords: "image photo jpg jpeg png webp avif heic compress quality reduce shrink ssim target size",
    loadingLayout: "workbench",
  },
  {
    id: "svg-opt",
    category: "compress",
    route: "compress/images?mode=svg",
    iconName: "svg",
    name: "Optimize SVG",
    desc: "Clean and minify SVG vectors in pure TypeScript — strips scripts, editor metadata, and compacts paths.",
    tags: ["Vector Minify", "Script Strip"],
    keywords: "svg vector optimize minify path xml sanitize graphic compress",
    badge: "Vector",
    loadingLayout: "workbench",
  },
  {
    id: "pdf",
    category: "compress",
    route: "compress/pdf",
    iconName: "pdf",
    name: "Compress PDF",
    desc: "Structural image resampling — text and vectors untouched. Compress to exact MB or KB target.",
    tags: ["Structural", "Target Size"],
    keywords: "pdf document shrink compress clean fonts downscale dpi structural pdf-lib target size",
    loadingLayout: "workbench",
  },
  {
    id: "video",
    category: "compress",
    route: "compress/video",
    iconName: "video",
    name: "Compress Video",
    desc: "WebCodecs + Mediabunny fast path and FFmpeg.wasm MT for H.264, H.265, VP9, and AV1.",
    tags: ["WebCodecs", "FFmpeg MT"],
    keywords: "video mp4 webm h264 h265 av1 aomedia vp9 webcodecs mediabunny ffmpeg target bitrate",
    loadingLayout: "workbench",
  },
  {
    id: "audio",
    category: "compress",
    route: "compress/audio",
    iconName: "audio",
    name: "Compress Audio",
    desc: "FFmpeg.wasm encodes MP3, AAC, OGG, Opus, FLAC, and WAV with sample-rate & bitrate controls.",
    tags: ["FFmpeg", "6 Formats"],
    keywords: "audio mp3 aac opus flac ogg wav normalize bitrate sample rate transcode ffmpeg",
    loadingLayout: "workbench",
  },
  {
    id: "gif",
    category: "compress",
    route: "compress/gif",
    iconName: "gif",
    name: "Compress GIF",
    desc: "Two-pass palettegen + paletteuse Bayer dithering or high-efficiency GIF to WebM VP9 conversion.",
    tags: ["Two-Pass Bayer", "WebM Export"],
    keywords: "gif webm vp9 palettegen animation motion ffmpeg bayer",
    loadingLayout: "workbench",
  },
  {
    id: "pdf-suite",
    category: "pdf",
    route: "pdf",
    iconName: "annotate",
    name: "PDF Suite & Studio",
    desc: "Annotate, ink-draw, fill forms, sign documents, watermark, and crop PDF pages locally.",
    tags: ["Edit & Annotate", "Fill & Sign"],
    keywords: "pdf suite studio edit annotate watermark crop forms sign draw",
    badge: "Studio",
    loadingLayout: "hub-grid",
  },
  {
    id: "pdf-split",
    category: "pdf",
    route: "pdf/split",
    iconName: "split",
    name: "Split & Organize PDF",
    desc: "Extract page ranges, burst to ZIP, remove pages, reorder visuals, add page numbers, or N-Up print.",
    tags: ["Split & N-Up", "Organize"],
    keywords: "split remove pages organize rotate reorder nup multi-page bates page numbers",
    badge: "Studio",
    loadingLayout: "hub-grid",
  },
  {
    id: "merge",
    category: "pdf",
    route: "compress/merge-pdf",
    iconName: "merge",
    name: "Merge PDF",
    desc: "Combine multiple PDFs into one in any order — pages copied directly, nothing rasterised.",
    tags: ["Vector Native", "Reorderable"],
    keywords: "merge pdf combine join concatenate append reorder pages vector pdf-lib preview",
    loadingLayout: "workbench",
  },
  {
    id: "pdf-protect",
    category: "pdf",
    route: "pdf/protect",
    iconName: "security",
    name: "Protect & Redact PDF",
    desc: "AES-256 QPDF encryption/decryption, permanent visual redaction, and metadata sanitization.",
    tags: ["AES-256 QPDF", "Redact"],
    keywords: "protect password encrypt decrypt redact metadata privacy qpdf security",
    badge: "Security",
    loadingLayout: "hub-grid",
  },
  {
    id: "repair",
    category: "pdf",
    route: "pdf/repair",
    iconName: "repair",
    name: "Repair File (PDF & MP4)",
    desc: "Rebuild broken PDF xref tables via QPDF salvage and inspect damaged MP4 MOOV headers.",
    tags: ["XREF Salvage", "MP4 Atoms"],
    keywords: "repair corrupt broken pdf xref mp4 moov atom header fix salvage",
    loadingLayout: "hub-grid",
  },
  {
    id: "convert",
    category: "convert",
    route: "convert",
    iconName: "convert",
    name: "Universal Media Converter",
    desc: "Convert MP4/WebM/MKV/MOV video (H.264, H.265, VP9), audio formats, and WebP/AVIF/PNG/JPEG.",
    tags: ["WebCodecs · FFmpeg", "Video · Audio · Img"],
    keywords: "convert video audio images h264 h265 vp9 mp4 webm mkv mov transcode",
    loadingLayout: "hub-grid",
  },
  {
    id: "convert-pdf-office",
    category: "convert",
    route: "convert?type=pdf-word",
    iconName: "word",
    name: "PDF to Word, Excel, PPT & ODF",
    desc: "Export PDF text and tables into editable DOCX, XLSX, PPTX, LibreOffice ODT/ODS/ODP, RTF, or EPUB.",
    tags: ["DOCX · ODT", "XLSX · EPUB"],
    keywords: "pdf word docx excel xlsx powerpoint pptx odt ods odp rtf epub images export convert office",
    badge: "Office",
    loadingLayout: "hub-grid",
  },
  {
    id: "convert-office-pdf",
    category: "convert",
    route: "convert?type=office-pdf",
    iconName: "office",
    name: "Office, LibreOffice, RTF & EPUB",
    desc: "Convert DOCX, PPTX, XLSX, LibreOffice ODT/ODS/ODP, RTF, EPUB, and HTML locally (Rust/Typst WASM available for office-to-PDF conversion).",
    tags: ["DOCX · ODT/ODS", "RTF · EPUB"],
    keywords: "office docx pptx xlsx odt ods odp libreoffice rtf epub csv html web pdf convert spreadsheet table",
    badge: "Rust WASM",
    loadingLayout: "hub-grid",
  },
  {
    id: "images-to-pdf",
    category: "convert",
    route: "compress/images-to-pdf",
    iconName: "images-to-pdf",
    name: "Images to PDF",
    desc: "Compile photos or screenshots into one PDF with custom page size and optional local AI label sorting.",
    tags: ["Image Sequence", "AI Sort"],
    keywords: "images to pdf photo jpg png sequence pages sheet album pdf-lib reorderable ai",
    loadingLayout: "workbench",
  },
  {
    id: "pdf-markdown",
    category: "convert",
    route: "convert/pdf-markdown",
    iconName: "markdown",
    name: "PDF to Markdown",
    desc: "Column-aware reading order parser exporting pure Markdown, GFM pipe tables, LaTeX math, or ZIP.",
    tags: ["Markdown", "Tables & Math"],
    keywords: "pdf markdown convert export extract tables text layout math zip bundle",
    badge: "Advanced",
    loadingLayout: "workbench",
  },
  {
    id: "archives",
    category: "archives",
    route: "tools/archives",
    iconName: "archive",
    name: "Archives & 7-Zip",
    desc: "Create & extract ZIP (Zip64), 7-Zip (.7z AES-256), TAR, TAR.GZ & GZ with optional SHA-256 manifests and PAR2 recovery.",
    tags: ["ZIP · 7z · PAR2", "SHA-256 & Recovery"],
    keywords: "archive zip zip64 7z 7zip tar tgz targz gz gzip par2 parity recovery checksum sha256",
    badge: "New",
    loadingLayout: "workbench",
  },
  {
    id: "vault",
    category: "archives",
    route: "tools/vault",
    iconName: "vault",
    name: "Encrypted Vault (.cz26)",
    desc: "Zero-knowledge Argon2id + AES-256-GCM / XChaCha20-Poly1305 encryption with optional hidden filenames and Reed-Solomon FEC.",
    tags: ["Argon2id + 256-Bit", "Self-Healing FEC"],
    keywords: "vault encrypt decrypt aes256 xchacha20 argon2id password cz26 cz25 reed-solomon security privacy",
    badge: "256-bit",
    loadingLayout: "workbench",
  },
  {
    id: "ocr",
    category: "ai",
    route: "compress/ocr",
    iconName: "ocr",
    name: "Searchable PDF OCR",
    desc: "Turn scanned PDFs and images into searchable PDFs with Tesseract.js LSTM neural engine in WASM.",
    tags: ["Tesseract 5", "Searchable PDF"],
    keywords: "ocr pdf searchable tesseract scanned text document extract wasm",
    badge: "AI",
    loadingLayout: "workbench",
  },
  {
    id: "handwriting",
    category: "ai",
    route: "compress/ocr?profile=handwriting",
    iconName: "handwriting",
    name: "Handwriting Recognition",
    desc: "Dedicated English handwriting line segmentation & neural transcription running on-device.",
    tags: ["English Script", "Line Segments"],
    keywords: "handwriting cursive notes paper pen ink neural transcribe",
    badge: "TrOCR",
    loadingLayout: "workbench",
  },
  {
    id: "exif",
    category: "studio",
    route: "image/exif",
    iconName: "metadata",
    name: "EXIF & Metadata Lab",
    desc: "Inspect EXIF/GPS/XMP tags, edit JPEG metadata, or strip privacy identifiers losslessly without re-encoding pixels.",
    tags: ["Lossless Strip", "GPS Check"],
    keywords: "exif gps metadata iptc xmp strip privacy jpeg png webp lossless tag editor",
    badge: "Lossless",
    loadingLayout: "studio-split",
  },
  {
    id: "compare",
    category: "studio",
    route: "tools/compare",
    iconName: "compare",
    name: "Image & PDF Compare Pro",
    desc: "Compare images or PDF pages via split slider, toggle tap, onion-skin, pixel diff (SSIM/PSNR/MAE) & text line diff.",
    tags: ["SSIM · PSNR", "PDF Diff"],
    keywords: "compare diff ssim psnr mae rmse side by side slider overlay quality pdf text compare",
    badge: "Visual + Text",
    loadingLayout: "studio-split",
  },
  {
    id: "barcodes",
    category: "studio",
    route: "tools/barcodes",
    iconName: "qr",
    name: "QR & Barcode Studio",
    desc: "Generate vector SVG/PNG codes across 13 symbologies (QR, Aztec, DataMatrix, EAN, Code128) or scan dropped images offline.",
    tags: ["13 Formats", "SVG & PNG"],
    keywords: "qr barcode scanner generator wifi vcard ean13 code128 datamatrix aztec pdf417 svg",
    badge: "13 Codes",
    loadingLayout: "studio-split",
  },
  {
    id: "utilities",
    category: "studio",
    route: "tools/utilities",
    iconName: "utilities",
    name: "Data, Diff, Rename & Hash",
    desc: "JSON/CSV/YAML/XML formatter, side-by-side line diff, pattern batch rename, multi-algo checksums (BLAKE3, SHA-256) & Base64.",
    tags: ["JSON · CSV · Diff", "Rename · Hash"],
    keywords: "json csv yaml xml format diff line compare rename pattern checksum hash sha256 blake3 md5 crc32 base64 data uri",
    badge: "Suite",
    loadingLayout: "studio-split",
  },
  {
    id: "image-studio",
    category: "studio",
    route: "studio/image",
    iconName: "studio",
    name: "Image Studio Pro",
    desc: "Non-destructive 50 GPU filters, .cube 3D LUTs, R/G/B Tone Curves, custom GLSL shaders, 14 dithers, ASCII art, masks & steganography.",
    tags: ["WebGL2 · LUT", "Filters & Stego"],
    keywords: "filter lut cube tone curve rgb shader glsl dither ascii perspective crop watermark steganography",
    badge: "WebGL2",
    loadingLayout: "studio-split",
  },
  {
    id: "layout-lab",
    category: "studio",
    route: "studio/batch",
    iconName: "collage",
    name: "Collage, Stitch & Layout Lab",
    desc: "Create multi-photo collages, horizontal/vertical/grid stitches, code snippet social cards, 61 social presets & duplicate scans.",
    tags: ["61 Presets", "Collage & Dupes"],
    keywords: "collage stitch social preset instagram youtube code card snippet dhash duplicate finder",
    badge: "61 Presets",
    loadingLayout: "studio-split",
  },
  {
    id: "color-vector",
    category: "studio",
    route: "tools/color",
    iconName: "palette",
    name: "Color, Palettes & SVG Tracer",
    desc: "OKLCH/WCAG/APCA picker, 42 palette exports (.ase, .aco, .gpl, CSS, Swift, Kotlin), RGB scopes, fractals & SVG tracer.",
    tags: ["42 Palettes", "Raster → SVG"],
    keywords: "color oklch contrast wcag apca palette ase aco gpl tailwind histogram rgb scopes fractal raster svg trace vector",
    badge: "42 Formats",
    loadingLayout: "studio-split",
  },
  {
    id: "ai-vision",
    category: "ai",
    route: "ai/images",
    iconName: "ai-vision",
    name: "AI Vision, Doc Scan & Heal",
    desc: "Instant 0 MB document perspective flatten & spot-heal inpainting plus local Rust/WASM background removal, depth bokeh & 2x upscale.",
    tags: ["0 MB Scan/Heal", "WASM Vision"],
    keywords: "ai background remove rmbg depth bokeh upscale super resolution sam spot heal inpaint document scanner privacy redact",
    badge: "WebGPU",
    loadingLayout: "studio-split",
  },
];

export const TOOL_MENU_CATEGORIES: readonly ToolMenuCategory[] = [
  {
    id: "pdf",
    title: "PDF Suite & Studio",
    icon: "pdf",
    items: [
      { id: "pdf-split", route: "pdf/split", name: "Split PDF", desc: "Extract page ranges, chunk into N-parts, or burst to ZIP", icon: "split", badge: "Studio" },
      { id: "pdf-remove", route: "pdf/remove-pages", name: "Remove Pages", desc: "Delete unwanted pages or ranges with instant preview", icon: "remove-pages", badge: "Fast" },
      { id: "pdf-numbers", route: "pdf/page-numbers", name: "Page Numbers & Bates", desc: "Add page numbers, header/footer, or Bates legal numbering", icon: "page-numbers", badge: "Bates" },
      { id: "pdf-nup", route: "pdf/nup", name: "Multi-Page (N-Up)", desc: "Combine 2, 4, or 9 pages per sheet for compact printing", icon: "nup", badge: "Layout" },
      { id: "pdf-metadata", route: "pdf/metadata", name: "Edit & Strip Metadata", desc: "Inspect, update, or erase document metadata and dates for privacy", icon: "metadata", badge: "Privacy" },
      { id: "pdf-organize", route: "pdf/organize", name: "Organize Pages", desc: "Drag-drop visual reorder, rotate, duplicate, and delete pages", icon: "organize", badge: "Studio" },
      { id: "pdf-merge", route: "compress/merge-pdf", name: "Merge PDFs", desc: "Combine multiple PDF documents without rasterisation", icon: "merge" },
      { id: "pdf-studio", route: "pdf/edit", name: "Edit & Annotate", desc: "FreeText annotations, ink drawing, highlighting, and stamps", icon: "annotate", badge: "New" },
      { id: "pdf-sign", route: "pdf/sign", name: "Fill & Sign", desc: "Vector signature pad, cursive typography, and stamp placement", icon: "sign", badge: "New" },
      { id: "pdf-watermark", route: "pdf/watermark", name: "Add Watermark", desc: "Apply dynamic text, angle, opacity, or image stamp overlay", icon: "watermark" },
      { id: "pdf-crop", route: "pdf/crop", name: "Crop Pages", desc: "Per-page visual cropper with auto whitespace trim & page reattachment", icon: "crop" },
      { id: "pdf-forms", route: "pdf/forms", name: "Fill Forms", desc: "Fill AcroForm fields and flatten to immutable vectors", icon: "forms" },
      { id: "pdf-redact", route: "pdf/redact", name: "Redact Content", desc: "Purge text streams and burn-in permanent redaction blocks", icon: "redact", badge: "Security" },
      { id: "pdf-security", route: "pdf/protect", name: "Password Protect", desc: "PDF 2.0 AES-256 encryption with user/owner permissions & legacy decrypt", icon: "security" },
      { id: "pdf-repair", route: "pdf/repair", name: "Repair File", desc: "Rebuild corrupted PDF xref tables and inspect/salvage MP4 headers", icon: "repair" },
      { id: "pdf-compare", route: "tools/compare?kind=pdf", name: "Compare PDFs", desc: "Visual page-by-page diff heatmap and line-by-line text comparison", icon: "compare", badge: "Diff" },
      { id: "pdf-markdown", route: "convert/pdf-markdown", name: "Extract to Markdown", desc: "Extract structured text, tables, and math equations", icon: "markdown", badge: "Advanced" },
    ],
  },
  {
    id: "compress",
    title: "Media Compression",
    icon: "compress",
    items: [
      { id: "cmp-images", route: "compress/images", name: "Compress Images", desc: "Compress WebP, JPEG, PNG, AVIF with SSIM quality guard", icon: "image" },
      { id: "cmp-svg", route: "compress/images?mode=svg", name: "Optimize SVG", desc: "Minify inline SVG vectors, strip scripts, and compact paths", icon: "svg", badge: "Vector" },
      { id: "cmp-pdf", route: "compress/pdf", name: "Compress PDF", desc: "Reduce document size via downsampling and deduplication", icon: "pdf" },
      { id: "cmp-video", route: "compress/video", name: "Compress & Trim Video", desc: "WebCodecs + Mediabunny fast path, clip trim, mute, AV1/HEVC/H.264/VP9 & FFmpeg", icon: "video" },
      { id: "cmp-audio", route: "compress/audio", name: "Compress Audio", desc: "Optimize MP3, AAC, OGG, Opus, FLAC, and WAV", icon: "audio" },
      { id: "cmp-gif", route: "compress/gif", name: "Compress GIF", desc: "FFmpeg two-pass palettegen optimization and GIF-to-WebM export", icon: "gif" },
    ],
  },
  {
    id: "convert",
    title: "Format Conversions",
    icon: "convert",
    items: [
      { id: "conv-hub", route: "convert", name: "Universal Converter", desc: "Video (H.264, H.265, VP9), audio, images, office, and PDF cross-format", icon: "convert" },
      { id: "conv-md", route: "convert/pdf-markdown", name: "Extract to Markdown", desc: "High-fidelity text, table, and LaTeX math preservation", icon: "markdown", badge: "Advanced" },
      { id: "conv-word", route: "convert?type=pdf-word", name: "PDF to Word (DOCX)", desc: "Export PDF layout directly into formatted Word document", icon: "word", badge: "Office" },
      { id: "conv-excel", route: "convert?type=pdf-excel", name: "PDF to Excel (XLSX)", desc: "Extract tabular coordinates into editable spreadsheet sheets", icon: "excel", badge: "Office" },
      { id: "conv-ppt", route: "convert?type=pdf-ppt", name: "PDF to PowerPoint (PPTX)", desc: "Render slide decks with vector text and visual assets", icon: "ppt", badge: "Office" },
      { id: "conv-office-pdf", route: "convert?type=office-pdf", name: "Office, ODF, RTF & EPUB", desc: "Convert DOCX, PPTX, XLSX, LibreOffice ODT/ODS/ODP, RTF, and EPUB locally", icon: "office", badge: "Rust WASM" },
      { id: "conv-html-pdf", route: "convert?cat=html", name: "HTML to PDF", desc: "Render clean web markup and styled HTML documents to PDF pages", icon: "html", badge: "Web" },
      { id: "conv-img-pdf", route: "compress/images-to-pdf", name: "Images to PDF", desc: "Compile image sequence into clean multi-page PDF", icon: "images-to-pdf" },
    ],
  },
  {
    id: "studio",
    title: "Studio & Labs",
    icon: "studio",
    items: [
      { id: "util-studio", route: "studio/image", name: "Image Studio Pro", desc: "Interactive Crop & aspect ratios, 50 GPU filters, .cube LUTs, RGB Tone Curves, shaders, dithers & LSB stego", icon: "studio", badge: "WebGL2" },
      { id: "util-layout", route: "studio/batch", name: "Collage, Stitch & Layout Lab", desc: "Collages, H/V/Grid stitch, 61 social presets, code cards & perceptual duplicate finder", icon: "collage", badge: "61 Presets" },
      { id: "util-color", route: "tools/color", name: "Color, Palettes & SVG Tracer", desc: "OKLCH/WCAG/APCA picker, 42 palette exports (.ase/.aco/CSS/Swift/Kotlin), RGB scopes & fractals", icon: "palette", badge: "42 Formats" },
      { id: "util-vector", route: "tools/vector", name: "Raster to SVG Tracer", desc: "Trace raster logos and artwork into clean quantized SVG vector paths", icon: "vector-trace", badge: "Vector" },
      { id: "util-exif", route: "image/exif", name: "EXIF & Metadata Lab", desc: "Losslessly inspect, edit JPEG EXIF, or strip GPS metadata", icon: "metadata", badge: "Lossless" },
      { id: "util-compare", route: "tools/compare", name: "Image & PDF Compare Pro", desc: "Compare images or PDF pages side-by-side with SSIM/PSNR visual heatmap & text diff", icon: "compare", badge: "Visual + Text" },
      { id: "util-barcodes", route: "tools/barcodes", name: "QR & Barcode Studio", desc: "Scan image barcodes or generate 13 formats as SVG/PNG", icon: "qr", badge: "13 Codes" },
      { id: "util-batch", route: "tools/utilities", name: "Data, Diff, Rename & Hash", desc: "JSON/CSV/YAML/XML formatter, side-by-side line diff, batch rename, BLAKE3/SHA-256 & Base64", icon: "utilities", badge: "Suite" },
    ],
  },
  {
    id: "archives",
    title: "Archives & Vault",
    icon: "archive",
    items: [
      { id: "arch-pack", route: "tools/archives", name: "Archives & 7-Zip", desc: "Pack, SHA-256 verify & PAR2 repair for ZIP (Zip64), .7z (AES-256), TAR, TAR.GZ & GZ", icon: "archive", badge: "New" },
      { id: "arch-par2", route: "tools/archives?mode=recover", name: "PAR2 Verify & Repair", desc: "Verify Reed-Solomon parity slices and reconstruct damaged archive files", icon: "repair", badge: "PAR2" },
      { id: "arch-vault", route: "tools/vault", name: "Encrypted Vault", desc: "Zero-knowledge Argon2id + AES-256-GCM / XChaCha20-Poly1305 CZ26 vault with optional Reed-Solomon recovery", icon: "vault", badge: "AES-256 / XChaCha20" },
    ],
  },
  {
    id: "ai",
    title: "AI & Neural OCR",
    icon: "ocr",
    items: [
      { id: "ai-vision-lab", route: "ai/images", name: "AI Vision, Doc Scan & Heal", desc: "0 MB Document flatten & spot-heal inpainting + on-device RMBG, Depth Bokeh, 2x SR & MobileSAM", icon: "ai-vision", badge: "WebGPU" },
      { id: "ocr-printed", route: "compress/ocr", name: "Searchable PDF OCR", desc: "Generate searchable PDFs or plain text via Tesseract.js", icon: "ocr", badge: "AI" },
      { id: "ocr-handwriting", route: "compress/ocr?profile=handwriting", name: "Handwriting Recognition", desc: "TrOCR English neural line recognition for handwriting", icon: "handwriting", badge: "TrOCR" },
    ],
  },
  {
    id: "resources",
    title: "Resources & System",
    icon: "docs",
    items: [
      { id: "res-docs", route: "docs", name: "Documentation", desc: "Engine specifications, limits, and technical guides", icon: "docs" },
      { id: "res-privacy", route: "privacy", name: "Privacy Guarantee", desc: "Local-only document processing & privacy guarantee", icon: "security" },
      { id: "res-about", route: "about", name: "About CompressZ", desc: "Architecture, mission, and offline privacy model", icon: "home" },
    ],
  },
];

export interface RouteLoadingMeta {
  name: string;
  iconName: string;
  layout: ToolLoadingLayout;
}

const EXACT_ROUTE_META: Record<string, RouteLoadingMeta> = {
  "tools/vector": { name: "Raster to SVG Tracer", iconName: "vector-trace", layout: "studio-split" },
  "ai/images": { name: "AI Vision, Doc Scan & Heal", iconName: "ai-vision", layout: "studio-split" },
  archives: { name: "Archives & 7-Zip", iconName: "archive", layout: "workbench" },
  vault: { name: "Encrypted Vault (.cz26)", iconName: "vault", layout: "workbench" },
  "compress/ocr": { name: "Searchable PDF OCR", iconName: "ocr", layout: "workbench" },
  docs: { name: "Documentation", iconName: "docs", layout: "workbench" },
  privacy: { name: "Privacy Guarantee", iconName: "security", layout: "workbench" },
  about: { name: "About CompressZ", iconName: "home", layout: "workbench" },
};

const ROUTE_META_BY_PATH = new Map<string, RouteLoadingMeta>();
for (const entry of HOME_TOOL_ENTRIES) {
  const path = entry.route.split("?")[0];
  if (!ROUTE_META_BY_PATH.has(path)) {
    ROUTE_META_BY_PATH.set(path, {
      name: entry.name,
      iconName: entry.iconName,
      layout: entry.loadingLayout,
    });
  }
}

export function getRouteLoadingMeta(route: string): RouteLoadingMeta {
  const raw = route.replace(/^\/+/, "");
  const clean = raw.split("?")[0].replace(/\/$/, "");
  if (raw) {
    const exactHome = HOME_TOOL_ENTRIES.find((t) => t.route === raw);
    if (exactHome) {
      return { name: exactHome.name, iconName: exactHome.iconName, layout: exactHome.loadingLayout };
    }
  }
  const explicit = EXACT_ROUTE_META[clean];
  if (explicit) return explicit;
  if (clean === "pdf" || clean.startsWith("pdf/") || clean.startsWith("pdf-suite")) {
    return { name: "PDF Suite & Studio", iconName: "pdf", layout: "hub-grid" };
  }
  return ROUTE_META_BY_PATH.get(clean) ?? { name: "Tool", iconName: "tools", layout: "workbench" };
}
