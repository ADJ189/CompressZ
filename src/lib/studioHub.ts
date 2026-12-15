/**
 * studioHub.ts — Canonical cross-tool navigation registries for CompressZ hubs.
 *
 * Pure TypeScript (zero Svelte imports) so every Lab, OCR, Compress, and
 * Archive route shares the exact same reachable tools without hidden gaps.
 */

export interface CanonicalHubTool {
  id: string;
  name: string;
  icon: string;
  desc: string;
}

export const STUDIO_LABS_HUB_TOOLS: readonly CanonicalHubTool[] = [
  {
    id: "studio/image",
    name: "Image Studio Pro",
    icon: "studio",
    desc: "50 Filters, Curves, .cube LUT, Shaders & Stego",
  },
  {
    id: "studio/batch",
    name: "Collage & Layout Lab",
    icon: "tools",
    desc: "Collages, Stitch, Code Cards & Dupes",
  },
  {
    id: "tools/color",
    name: "Color & Vector Lab",
    icon: "svg",
    desc: "42 Palettes, Scopes, Fractals & SVG Tracer",
  },
  {
    id: "ai/images",
    name: "AI Vision Lab",
    icon: "ocr",
    desc: "BG Remove, Depth, Doc Scan & Spot-Heal",
  },
  {
    id: "image/exif",
    name: "EXIF & Metadata",
    icon: "metadata",
    desc: "Lossless EXIF/GPS Inspect, Edit & Strip",
  },
  {
    id: "tools/compare",
    name: "Compare Pro",
    icon: "compare",
    desc: "Image SSIM/PSNR & PDF Visual/Text Diff",
  },
  {
    id: "tools/barcodes",
    name: "QR & Barcodes",
    icon: "qr",
    desc: "Scan & Generate 13 Barcode Formats",
  },
  {
    id: "tools/utilities",
    name: "Data, Diff & Hashes",
    icon: "tools",
    desc: "JSON/CSV/YAML/XML, Line Diff, Rename & BLAKE3",
  },
  {
    id: "compress/images",
    name: "Compress Images",
    icon: "image",
    desc: "WebP, AVIF, JXL, MozJPEG & SSIM Guard",
  },
];

export const AI_OCR_HUB_TOOLS: readonly CanonicalHubTool[] = [
  {
    id: "compress/ocr",
    name: "Searchable PDF OCR",
    icon: "ocr",
    desc: "Tesseract 5 & PaddleOCR Searchable PDF / TXT",
  },
  {
    id: "compress/ocr?profile=handwriting",
    name: "Handwriting OCR",
    icon: "studio",
    desc: "TrOCR English Neural Line Recognition",
  },
  {
    id: "ai/images",
    name: "AI Vision Lab",
    icon: "sparkles",
    desc: "BG Remove, Depth Bokeh, 2x SR, Doc Scan & Heal",
  },
  {
    id: "convert/pdf-markdown",
    name: "PDF to Markdown",
    icon: "markdown",
    desc: "Column-Aware Text, GFM Tables & LaTeX Math",
  },
];

export const ARCHIVE_HUB_TOOLS: readonly CanonicalHubTool[] = [
  {
    id: "tools/archives",
    name: "Archives & 7-Zip",
    icon: "archive",
    desc: "ZIP (Zip64), .7z AES-256, TAR & SHA-256",
  },
  {
    id: "tools/archives?mode=recover",
    name: "PAR2 Verify & Repair",
    icon: "repair",
    desc: "Verify Parity Slices & Repair Damaged Files",
  },
  {
    id: "tools/vault",
    name: "Encrypted Vault",
    icon: "security",
    desc: "Argon2id + AES-256-GCM / XChaCha20 CZ26",
  },
  {
    id: "tools/utilities?tab=hash",
    name: "Checksums & Hash",
    icon: "tools",
    desc: "SHA-256, BLAKE3, MD5 & CRC-32 Verifier",
  },
];
