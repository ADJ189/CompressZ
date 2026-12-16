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

type HubToolTuple = readonly [id: string, name: string, icon: string, desc: string];

function buildHubTools(rows: readonly HubToolTuple[]): readonly CanonicalHubTool[] {
  return rows.map(([id, name, icon, desc]) => ({ id, name, icon, desc }));
}

export const STUDIO_LABS_HUB_TOOLS: readonly CanonicalHubTool[] = buildHubTools([
  ["studio/image", "Image Studio Pro", "studio", "50 Filters, Curves, .cube LUT, Shaders & Stego"],
  ["studio/batch", "Collage & Layout Lab", "collage", "Collages, Stitch, Code Cards & Dupes"],
  ["tools/color", "Color & Vector Lab", "palette", "42 Palettes, Scopes, Fractals & SVG Tracer"],
  ["ai/images", "AI Vision Lab", "ai-vision", "BG Remove, Depth, Doc Scan & Spot-Heal"],
  ["image/exif", "EXIF & Metadata", "metadata", "Lossless EXIF/GPS Inspect, Edit & Strip"],
  ["tools/compare", "Compare Pro", "compare", "Image SSIM/PSNR & PDF Visual/Text Diff"],
  ["tools/barcodes", "QR & Barcodes", "qr", "Scan & Generate 13 Barcode Formats"],
  ["tools/utilities", "Data, Diff & Hashes", "utilities", "JSON/CSV/YAML/XML, Line Diff, Rename & BLAKE3"],
  ["compress/images", "Compress Images", "image", "WebP, AVIF, JXL, MozJPEG & SSIM Guard"],
]);

export const AI_OCR_HUB_TOOLS: readonly CanonicalHubTool[] = buildHubTools([
  ["compress/ocr", "Searchable PDF OCR", "ocr", "Tesseract 5 & PaddleOCR Searchable PDF / TXT"],
  ["compress/ocr?profile=handwriting", "Handwriting OCR", "handwriting", "TrOCR English Neural Line Recognition"],
  ["ai/images", "AI Vision Lab", "ai-vision", "BG Remove, Depth Bokeh, 2x SR, Doc Scan & Heal"],
  ["convert/pdf-markdown", "PDF to Markdown", "markdown", "Column-Aware Text, GFM Tables & LaTeX Math"],
]);

export const ARCHIVE_HUB_TOOLS: readonly CanonicalHubTool[] = buildHubTools([
  ["tools/archives", "Archives & 7-Zip", "archive", "ZIP (Zip64), .7z AES-256, TAR & SHA-256"],
  ["tools/archives?mode=recover", "PAR2 Verify & Repair", "repair", "Verify Parity Slices & Repair Damaged Files"],
  ["tools/vault", "Encrypted Vault", "vault", "Argon2id + AES-256-GCM / XChaCha20 CZ26"],
  ["tools/utilities?tab=hash", "Checksums & Hash", "utilities", "SHA-256, BLAKE3, MD5 & CRC-32 Verifier"],
]);
