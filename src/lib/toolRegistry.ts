/**
 * toolRegistry.ts — Single pure-TypeScript catalog of CompressZ tools.
 *
 * Shared by Home, ToolsDialog, ToolsMegaMenu, and ToolLoadingView so tool
 * metadata, distinct icons, and loading skeleton layouts never drift.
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

export interface RouteLoadingMeta {
  name: string;
  iconName: string;
  layout: ToolLoadingLayout;
}

export function getRouteLoadingMeta(route: string): RouteLoadingMeta {
  const clean = route.replace(/^\/+/, "").split("?")[0];
  if (clean === "pdf" || clean.startsWith("pdf/") || clean.startsWith("pdf-suite")) {
    return { name: "PDF Suite & Studio", iconName: "pdf", layout: "hub-grid" };
  }
  if (clean === "convert") {
    return { name: "Universal Converter", iconName: "convert", layout: "hub-grid" };
  }
  if (clean === "convert/pdf-markdown") {
    return { name: "PDF to Markdown", iconName: "markdown", layout: "workbench" };
  }
  if (clean === "studio/image") {
    return { name: "Image Studio Pro", iconName: "studio", layout: "studio-split" };
  }
  if (clean === "studio/batch") {
    return { name: "Collage & Layout Lab", iconName: "collage", layout: "studio-split" };
  }
  if (clean === "tools/color") {
    return { name: "Color & Palettes Lab", iconName: "palette", layout: "studio-split" };
  }
  if (clean === "tools/vector") {
    return { name: "Raster to SVG Tracer", iconName: "vector-trace", layout: "studio-split" };
  }
  if (clean === "ai/images") {
    return { name: "AI Vision Lab", iconName: "ai-vision", layout: "studio-split" };
  }
  if (clean === "image/exif") {
    return { name: "EXIF & Metadata Lab", iconName: "metadata", layout: "studio-split" };
  }
  if (clean === "tools/compare") {
    return { name: "Compare Pro", iconName: "compare", layout: "studio-split" };
  }
  if (clean === "tools/barcodes") {
    return { name: "QR & Barcode Studio", iconName: "qr", layout: "studio-split" };
  }
  if (clean === "tools/utilities") {
    return { name: "Data, Diff, Rename & Hash", iconName: "utilities", layout: "studio-split" };
  }
  if (clean === "tools/archives" || clean === "archives") {
    return { name: "Archives & 7-Zip", iconName: "archive", layout: "workbench" };
  }
  if (clean === "tools/vault" || clean === "vault") {
    return { name: "Encrypted Vault", iconName: "vault", layout: "workbench" };
  }
  if (clean === "compress/images") {
    return { name: "Compress Images", iconName: "image", layout: "workbench" };
  }
  if (clean === "compress/pdf") {
    return { name: "Compress PDF", iconName: "pdf", layout: "workbench" };
  }
  if (clean === "compress/video") {
    return { name: "Compress Video", iconName: "video", layout: "workbench" };
  }
  if (clean === "compress/audio") {
    return { name: "Compress Audio", iconName: "audio", layout: "workbench" };
  }
  if (clean === "compress/gif") {
    return { name: "Compress GIF", iconName: "gif", layout: "workbench" };
  }
  if (clean === "compress/ocr") {
    return { name: "AI & Neural OCR", iconName: "ocr", layout: "workbench" };
  }
  if (clean === "compress/merge-pdf") {
    return { name: "Merge PDF", iconName: "merge", layout: "workbench" };
  }
  if (clean === "compress/images-to-pdf") {
    return { name: "Images to PDF", iconName: "images-to-pdf", layout: "workbench" };
  }
  if (clean === "docs") return { name: "Documentation", iconName: "docs", layout: "workbench" };
  if (clean === "privacy") return { name: "Privacy Policy", iconName: "security", layout: "workbench" };
  if (clean === "about") return { name: "About CompressZ", iconName: "home", layout: "workbench" };

  const match = HOME_TOOL_ENTRIES.find((t) => t.route.split("?")[0] === clean);
  if (match) {
    return { name: match.name, iconName: match.iconName, layout: match.loadingLayout };
  }
  return { name: "Tool", iconName: "tools", layout: "workbench" };
}
