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

type HomeToolTuple = readonly [
  id: string,
  category: ToolCategoryId,
  route: string,
  iconName: string,
  name: string,
  desc: string,
  tags: readonly string[],
  keywords: string,
  loadingLayout: ToolLoadingLayout,
  badge?: string,
];

type MenuItemTuple = readonly [
  id: string,
  route: string,
  name: string,
  desc: string,
  icon: string,
  badge?: string,
];

function parseHomeTools(json: string): readonly ToolRegistryEntry[] {
  const rows = JSON.parse(json) as HomeToolTuple[];
  return rows.map(
    ([id, category, route, iconName, name, desc, tags, keywords, loadingLayout, badge]) => ({
      id,
      category,
      route,
      iconName,
      name,
      desc,
      tags,
      keywords,
      ...(badge ? { badge } : {}),
      loadingLayout,
    }),
  );
}

function parseMenuItems(json: string): ToolMenuItem[] {
  const rows = JSON.parse(json) as MenuItemTuple[];
  return rows.map(([id, route, name, desc, icon, badge]) => ({
    id,
    route,
    name,
    desc,
    icon,
    ...(badge ? { badge } : {}),
  }));
}

function menuCategory(
  id: ToolCategoryId,
  title: string,
  icon: string,
  itemsJson: string,
  trailingItems: readonly ToolMenuItem[] = [],
  afterJson = "",
): ToolMenuCategory {
  const items = [
    ...parseMenuItems(itemsJson),
    ...trailingItems,
    ...(afterJson ? parseMenuItems(afterJson) : []),
  ];
  return { id, title, icon, items };
}

export const HOME_TOOL_ENTRIES: readonly ToolRegistryEntry[] = parseHomeTools(`[
  ["images", "compress", "compress/images", "image", "Compress Images", "WebGL2-assisted encoding via OffscreenCanvas. Binary search for target KB sizes with SSIM quality guard.", ["WebP · AVIF · JPEG", "SSIM Guard"], "image photo jpg jpeg png webp avif heic compress quality reduce shrink ssim target size", "workbench"],
  ["svg-opt", "compress", "compress/images?mode=svg", "svg", "Optimize SVG", "Clean and minify SVG vectors in pure TypeScript — strips scripts, editor metadata, and compacts paths.", ["Vector Minify", "Script Strip"], "svg vector optimize minify path xml sanitize graphic compress", "workbench", "Vector"],
  ["pdf", "compress", "compress/pdf", "pdf", "Compress PDF", "Structural image resampling — text and vectors untouched. Compress to exact MB or KB target.", ["Structural", "Target Size"], "pdf document shrink compress clean fonts downscale dpi structural pdf-lib target size", "workbench"],
  ["video", "compress", "compress/video", "video", "Compress Video", "WebCodecs + Mediabunny fast path and FFmpeg.wasm MT for H.264, H.265, VP9, and AV1.", ["WebCodecs", "FFmpeg MT"], "video mp4 webm h264 h265 av1 aomedia vp9 webcodecs mediabunny ffmpeg target bitrate", "workbench"],
  ["audio", "compress", "compress/audio", "audio", "Compress Audio", "FFmpeg.wasm encodes MP3, AAC, OGG, Opus, FLAC, and WAV with sample-rate & bitrate controls.", ["FFmpeg", "6 Formats"], "audio mp3 aac opus flac ogg wav normalize bitrate sample rate transcode ffmpeg", "workbench"],
  ["gif", "compress", "compress/gif", "gif", "Compress GIF", "Two-pass palettegen + paletteuse Bayer dithering or high-efficiency GIF to WebM VP9 conversion.", ["Two-Pass Bayer", "WebM Export"], "gif webm vp9 palettegen animation motion ffmpeg bayer", "workbench"],
  ["pdf-suite", "pdf", "pdf", "annotate", "PDF Suite & Studio", "Annotate, ink-draw, fill forms, sign documents, watermark, and crop PDF pages locally.", ["Edit & Annotate", "Fill & Sign"], "pdf suite studio edit annotate watermark crop forms sign draw", "hub-grid", "Studio"],
  ["pdf-split", "pdf", "pdf/split", "split", "Split & Organize PDF", "Extract page ranges, burst to ZIP, remove pages, reorder visuals, add page numbers, or N-Up print.", ["Split & N-Up", "Organize"], "split remove pages organize rotate reorder nup multi-page bates page numbers", "hub-grid", "Studio"],
  ["merge", "pdf", "compress/merge-pdf", "merge", "Merge PDF", "Combine multiple PDFs into one in any order — pages copied directly, nothing rasterised.", ["Vector Native", "Reorderable"], "merge pdf combine join concatenate append reorder pages vector pdf-lib preview", "workbench"],
  ["pdf-protect", "pdf", "pdf/protect", "security", "Protect & Redact PDF", "AES-256 QPDF encryption/decryption, permanent visual redaction, and metadata sanitization.", ["AES-256 QPDF", "Redact"], "protect password encrypt decrypt redact metadata privacy qpdf security", "hub-grid", "Security"],
  ["repair", "pdf", "pdf/repair", "repair", "Repair File (PDF & MP4)", "Rebuild broken PDF xref tables via QPDF salvage and inspect damaged MP4 MOOV headers.", ["XREF Salvage", "MP4 Atoms"], "repair corrupt broken pdf xref mp4 moov atom header fix salvage", "hub-grid"],
  ["convert", "convert", "convert", "convert", "Universal Media Converter", "Convert MP4/WebM/MKV/MOV video (H.264, H.265, VP9), audio formats, and WebP/AVIF/PNG/JPEG.", ["WebCodecs · FFmpeg", "Video · Audio · Img"], "convert video audio images h264 h265 vp9 mp4 webm mkv mov transcode", "hub-grid"],
  ["convert-pdf-office", "convert", "convert?type=pdf-word", "word", "PDF to Word, Excel, PPT & ODF", "Export PDF text and tables into editable DOCX, XLSX, PPTX, LibreOffice ODT/ODS/ODP, RTF, or EPUB.", ["DOCX · ODT", "XLSX · EPUB"], "pdf word docx excel xlsx powerpoint pptx odt ods odp rtf epub images export convert office", "hub-grid", "Office"],
  ["convert-office-pdf", "convert", "convert?type=office-pdf", "office", "Office, LibreOffice, RTF & EPUB", "Convert DOCX, PPTX, XLSX, LibreOffice ODT/ODS/ODP, RTF, EPUB, and HTML locally (Rust/Typst WASM available for office-to-PDF conversion).", ["DOCX · ODT/ODS", "RTF · EPUB"], "office docx pptx xlsx odt ods odp libreoffice rtf epub csv html web pdf convert spreadsheet table", "hub-grid", "Rust WASM"],
  ["images-to-pdf", "convert", "compress/images-to-pdf", "images-to-pdf", "Images to PDF", "Compile photos or screenshots into one PDF with custom page size and optional local AI label sorting.", ["Image Sequence", "AI Sort"], "images to pdf photo jpg png sequence pages sheet album pdf-lib reorderable ai", "workbench"],
  ["pdf-markdown", "convert", "convert/pdf-markdown", "markdown", "PDF to Markdown", "Column-aware reading order parser exporting pure Markdown, GFM pipe tables, LaTeX math, or ZIP.", ["Markdown", "Tables & Math"], "pdf markdown convert export extract tables text layout math zip bundle", "workbench", "Advanced"],
  ["archives", "archives", "tools/archives", "archive", "Archives & 7-Zip", "Create & extract ZIP (Zip64), 7-Zip (.7z AES-256), TAR, TAR.GZ & GZ with optional SHA-256 manifests and PAR2 recovery.", ["ZIP · 7z · PAR2", "SHA-256 & Recovery"], "archive zip zip64 7z 7zip tar tgz targz gz gzip par2 parity recovery checksum sha256", "workbench", "New"],
  ["vault", "archives", "tools/vault", "vault", "Encrypted Vault (.cz26)", "Zero-knowledge Argon2id + AES-256-GCM / XChaCha20-Poly1305 encryption with optional hidden filenames and Reed-Solomon FEC.", ["Argon2id + 256-Bit", "Self-Healing FEC"], "vault encrypt decrypt aes256 xchacha20 argon2id password cz26 cz25 reed-solomon security privacy", "workbench", "256-bit"],
  ["ocr", "ai", "compress/ocr", "ocr", "Searchable PDF OCR", "Turn scanned PDFs and images into searchable PDFs with Tesseract.js LSTM neural engine in WASM.", ["Tesseract 5", "Searchable PDF"], "ocr pdf searchable tesseract scanned text document extract wasm", "workbench", "AI"],
  ["handwriting", "ai", "compress/ocr?profile=handwriting", "handwriting", "Handwriting Recognition", "Dedicated English handwriting line segmentation & neural transcription running on-device.", ["English Script", "Line Segments"], "handwriting cursive notes paper pen ink neural transcribe", "workbench", "TrOCR"],
  ["exif", "studio", "image/exif", "metadata", "EXIF & Metadata Lab", "Inspect EXIF/GPS/XMP tags, edit JPEG metadata, or strip privacy identifiers losslessly without re-encoding pixels.", ["Lossless Strip", "GPS Check"], "exif gps metadata iptc xmp strip privacy jpeg png webp lossless tag editor", "studio-split", "Lossless"],
  ["compare", "studio", "tools/compare", "compare", "Image & PDF Compare Pro", "Compare images or PDF pages via split slider, toggle tap, onion-skin, pixel diff (SSIM/PSNR/MAE) & text line diff.", ["SSIM · PSNR", "PDF Diff"], "compare diff ssim psnr mae rmse side by side slider overlay quality pdf text compare", "studio-split", "Visual + Text"],
  ["barcodes", "studio", "tools/barcodes", "qr", "QR & Barcode Studio", "Generate vector SVG/PNG codes across 13 symbologies (QR, Aztec, DataMatrix, EAN, Code128) or scan dropped images offline.", ["13 Formats", "SVG & PNG"], "qr barcode scanner generator wifi vcard ean13 code128 datamatrix aztec pdf417 svg", "studio-split", "13 Codes"],
  ["utilities", "studio", "tools/utilities", "utilities", "Data, Diff, Rename & Hash", "JSON/CSV/YAML/XML formatter, side-by-side line diff, pattern batch rename, multi-algo checksums (BLAKE3, SHA-256) & Base64.", ["JSON · CSV · Diff", "Rename · Hash"], "json csv yaml xml format diff line compare rename pattern checksum hash sha256 blake3 md5 crc32 base64 data uri", "studio-split", "Suite"],
  ["image-studio", "studio", "studio/image", "studio", "Image Studio Pro", "Non-destructive 50 GPU filters, .cube 3D LUTs, R/G/B Tone Curves, custom GLSL shaders, 14 dithers, ASCII art, masks & steganography.", ["WebGL2 · LUT", "Filters & Stego"], "filter lut cube tone curve rgb shader glsl dither ascii perspective crop watermark steganography", "studio-split", "WebGL2"],
  ["layout-lab", "studio", "studio/batch", "collage", "Collage, Stitch & Layout Lab", "Create multi-photo collages, horizontal/vertical/grid stitches, code snippet social cards, 61 social presets & duplicate scans.", ["61 Presets", "Collage & Dupes"], "collage stitch social preset instagram youtube code card snippet dhash duplicate finder", "studio-split", "61 Presets"],
  ["color-vector", "studio", "tools/color", "palette", "Color, Palettes & SVG Tracer", "OKLCH/WCAG/APCA picker, 42 palette exports (.ase, .aco, .gpl, CSS, Swift, Kotlin), RGB scopes, fractals & SVG tracer.", ["42 Palettes", "Raster → SVG"], "color oklch contrast wcag apca palette ase aco gpl tailwind histogram rgb scopes fractal raster svg trace vector", "studio-split", "42 Formats"],
  ["ai-vision", "ai", "ai/images", "ai-vision", "AI Vision, Doc Scan & Heal", "Instant 0 MB document perspective flatten & spot-heal inpainting plus local Rust/WASM background removal, depth bokeh & 2x upscale.", ["0 MB Scan/Heal", "WASM Vision"], "ai background remove rmbg depth bokeh upscale super resolution sam spot heal inpaint document scanner privacy redact", "studio-split", "WebGPU"]
]`);

export const TOOL_MENU_CATEGORIES: readonly ToolMenuCategory[] = [
  menuCategory(
    "pdf",
    "PDF Suite & Studio",
    "pdf",
    `[
      ["pdf-split", "pdf/split", "Split PDF", "Extract page ranges, chunk into N-parts, or burst to ZIP", "split", "Studio"],
      ["pdf-remove", "pdf/remove-pages", "Remove Pages", "Delete unwanted pages or ranges with instant preview", "remove-pages", "Fast"],
      ["pdf-numbers", "pdf/page-numbers", "Page Numbers & Bates", "Add page numbers, header/footer, or Bates legal numbering", "page-numbers", "Bates"],
      ["pdf-nup", "pdf/nup", "Multi-Page (N-Up)", "Combine 2, 4, or 9 pages per sheet for compact printing", "nup", "Layout"],
      ["pdf-metadata", "pdf/metadata", "Edit & Strip Metadata", "Inspect, update, or erase document metadata and dates for privacy", "metadata", "Privacy"],
      ["pdf-organize", "pdf/organize", "Organize Pages", "Drag-drop visual reorder, rotate, duplicate, and delete pages", "organize", "Studio"],
      ["pdf-merge", "compress/merge-pdf", "Merge PDFs", "Combine multiple PDF documents without rasterisation", "merge"],
      ["pdf-studio", "pdf/edit", "Edit & Annotate", "FreeText annotations, ink drawing, highlighting, and stamps", "annotate", "New"],
      ["pdf-sign", "pdf/sign", "Fill & Sign", "Vector signature pad, cursive typography, and stamp placement", "sign", "New"],
      ["pdf-watermark", "pdf/watermark", "Add Watermark", "Apply dynamic text, angle, opacity, or image stamp overlay", "watermark"],
      ["pdf-crop", "pdf/crop", "Crop Pages", "Per-page visual cropper with auto whitespace trim & page reattachment", "crop"],
      ["pdf-forms", "pdf/forms", "Fill Forms", "Fill AcroForm fields and flatten to immutable vectors", "forms"],
      ["pdf-redact", "pdf/redact", "Redact Content", "Purge text streams and burn-in permanent redaction blocks", "redact", "Security"],
      ["pdf-security", "pdf/protect", "Password Protect", "PDF 2.0 AES-256 encryption with user/owner permissions & legacy decrypt", "security"],
      ["pdf-repair", "pdf/repair", "Repair File", "Rebuild corrupted PDF xref tables and inspect/salvage MP4 headers", "repair"]
    ]`,
    [
      {
        id: "pdf-compare",
        route: "tools/compare?kind=pdf",
        name: "Compare PDFs",
        desc: "Visual page-by-page diff heatmap and line-by-line text comparison",
        icon: "compare",
        badge: "Diff",
      },
    ],
    `[["pdf-markdown", "convert/pdf-markdown", "Extract to Markdown", "Extract structured text, tables, and math equations", "markdown", "Advanced"]]`,
  ),
  menuCategory(
    "compress",
    "Media Compression",
    "compress",
    `[
      ["cmp-images", "compress/images", "Compress Images", "Compress WebP, JPEG, PNG, AVIF with SSIM quality guard", "image"],
      ["cmp-svg", "compress/images?mode=svg", "Optimize SVG", "Minify inline SVG vectors, strip scripts, and compact paths", "svg", "Vector"],
      ["cmp-pdf", "compress/pdf", "Compress PDF", "Reduce document size via downsampling and deduplication", "pdf"],
      ["cmp-video", "compress/video", "Compress & Trim Video", "WebCodecs + Mediabunny fast path, clip trim, mute, AV1/HEVC/H.264/VP9 & FFmpeg", "video"],
      ["cmp-audio", "compress/audio", "Compress Audio", "Optimize MP3, AAC, OGG, Opus, FLAC, and WAV", "audio"],
      ["cmp-gif", "compress/gif", "Compress GIF", "FFmpeg two-pass palettegen optimization and GIF-to-WebM export", "gif"]
    ]`,
  ),
  menuCategory(
    "convert",
    "Format Conversions",
    "convert",
    `[
      ["conv-hub", "convert", "Universal Converter", "Video (H.264, H.265, VP9), audio, images, office, and PDF cross-format", "convert"],
      ["conv-md", "convert/pdf-markdown", "Extract to Markdown", "High-fidelity text, table, and LaTeX math preservation", "markdown", "Advanced"],
      ["conv-word", "convert?type=pdf-word", "PDF to Word (DOCX)", "Export PDF layout directly into formatted Word document", "word", "Office"],
      ["conv-excel", "convert?type=pdf-excel", "PDF to Excel (XLSX)", "Extract tabular coordinates into editable spreadsheet sheets", "excel", "Office"],
      ["conv-ppt", "convert?type=pdf-ppt", "PDF to PowerPoint (PPTX)", "Render slide decks with vector text and visual assets", "ppt", "Office"],
      ["conv-office-pdf", "convert?type=office-pdf", "Office, ODF, RTF & EPUB", "Convert DOCX, PPTX, XLSX, LibreOffice ODT/ODS/ODP, RTF, and EPUB locally", "office", "Rust WASM"],
      ["conv-html-pdf", "convert?cat=html", "HTML to PDF", "Render clean web markup and styled HTML documents to PDF pages", "html", "Web"],
      ["conv-img-pdf", "compress/images-to-pdf", "Images to PDF", "Compile image sequence into clean multi-page PDF", "images-to-pdf"]
    ]`,
  ),
  {
    id: "studio",
    title: "Studio & Labs",
    icon: "studio",
    items: parseMenuItems(`[
      ["util-studio", "studio/image", "Image Studio Pro", "Interactive Crop & aspect ratios, 50 GPU filters, .cube LUTs, RGB Tone Curves, shaders, dithers & LSB stego", "studio", "WebGL2"],
      ["util-layout", "studio/batch", "Collage, Stitch & Layout Lab", "Collages, H/V/Grid stitch, 61 social presets, code cards & perceptual duplicate finder", "collage", "61 Presets"],
      ["util-color", "tools/color", "Color, Palettes & SVG Tracer", "OKLCH/WCAG/APCA picker, 42 palette exports (.ase/.aco/CSS/Swift/Kotlin), RGB scopes & fractals", "palette", "42 Formats"],
      ["util-vector", "tools/vector", "Raster to SVG Tracer", "Trace raster logos and artwork into clean quantized SVG vector paths", "vector-trace", "Vector"],
      ["util-exif", "image/exif", "EXIF & Metadata Lab", "Losslessly inspect, edit JPEG EXIF, or strip GPS metadata", "metadata", "Lossless"],
      ["util-compare", "tools/compare", "Image & PDF Compare Pro", "Compare images or PDF pages side-by-side with SSIM/PSNR visual heatmap & text diff", "compare", "Visual + Text"],
      ["util-barcodes", "tools/barcodes", "QR & Barcode Studio", "Scan image barcodes or generate 13 formats as SVG/PNG", "qr", "13 Codes"],
      ["util-batch", "tools/utilities", "Data, Diff, Rename & Hash", "JSON/CSV/YAML/XML formatter, side-by-side line diff, batch rename, BLAKE3/SHA-256 & Base64", "utilities", "Suite"]
    ]`),
  },
  menuCategory(
    "archives",
    "Archives & Vault",
    "archive",
    `[["arch-pack", "tools/archives", "Archives & 7-Zip", "Pack, SHA-256 verify & PAR2 repair for ZIP (Zip64), .7z (AES-256), TAR, TAR.GZ & GZ", "archive", "New"]]`,
    [
      {
        id: "arch-par2",
        route: "tools/archives?mode=recover",
        name: "PAR2 Verify & Repair",
        desc: "Verify Reed-Solomon parity slices and reconstruct damaged archive files",
        icon: "repair",
        badge: "PAR2",
      },
    ],
    `[["arch-vault", "tools/vault", "Encrypted Vault", "Zero-knowledge Argon2id + AES-256-GCM / XChaCha20-Poly1305 CZ26 vault with optional Reed-Solomon recovery", "vault", "AES-256 / XChaCha20"]]`,
  ),
  menuCategory(
    "ai",
    "AI & Neural OCR",
    "ocr",
    `[
      ["ai-vision-lab", "ai/images", "AI Vision, Doc Scan & Heal", "0 MB Document flatten & spot-heal inpainting + on-device RMBG, Depth Bokeh, 2x SR & MobileSAM", "ai-vision", "WebGPU"],
      ["ocr-printed", "compress/ocr", "Searchable PDF OCR", "Generate searchable PDFs or plain text via Tesseract.js", "ocr", "AI"]
    ]`,
    [
      {
        id: "ocr-handwriting",
        route: "compress/ocr?profile=handwriting",
        name: "Handwriting Recognition",
        desc: "TrOCR English neural line recognition for handwriting",
        icon: "handwriting",
        badge: "TrOCR",
      },
    ],
  ),
  menuCategory(
    "resources",
    "Resources & System",
    "docs",
    `[
      ["res-docs", "docs", "Documentation", "Engine specifications, limits, and technical guides", "docs"],
      ["res-privacy", "privacy", "Privacy Guarantee", "Local-only document processing & privacy guarantee", "security"],
      ["res-about", "about", "About CompressZ", "Architecture, mission, and offline privacy model", "home"]
    ]`,
  ),
];

export interface RouteLoadingMeta {
  name: string;
  iconName: string;
  layout: ToolLoadingLayout;
}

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

const RESOURCE_MENU = TOOL_MENU_CATEGORIES.find((c) => c.id === "resources")?.items ?? [];
for (const item of RESOURCE_MENU) {
  ROUTE_META_BY_PATH.set(item.route, {
    name: item.name,
    iconName: item.icon,
    layout: "workbench",
  });
}

const ROUTE_ALIASES: Record<string, string> = {
  archives: "tools/archives",
  vault: "tools/vault",
};

const EXACT_ROUTE_META: Record<string, RouteLoadingMeta> = {
  "tools/vector": { name: "Raster to SVG Tracer", iconName: "vector-trace", layout: "studio-split" },
};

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
  const aliased = Object.prototype.hasOwnProperty.call(ROUTE_ALIASES, clean) ? ROUTE_ALIASES[clean] : clean;
  return ROUTE_META_BY_PATH.get(aliased) ?? { name: "Tool", iconName: "tools", layout: "workbench" };
}
