/**
 * watermarkPdf.ts — Text and Image watermarking for PDF documents and images.
 *
 * Supports centered and tiled repeating grid overlays, custom rotations,
 * adjustable opacity, custom colors, and page range filtering.
 */

import { getPdfLib } from "../pdfLibs";

export interface WatermarkOptions {
  type: "text" | "image";
  text?: string;
  imageBytes?: Uint8Array;
  imageMime?: "image/png" | "image/jpeg";
  opacity?: number; // 0.0 to 1.0 (default 0.3)
  rotationDeg?: number; // default -45 degrees
  fontSize?: number; // default 42
  colorHex?: string; // default #666666
  tiled?: boolean; // repeating grid vs centered
  tileSpacing?: number; // default 220
  pages?: "all" | "first" | number[]; // 0-based page indices or "all" / "first"
}

/**
 * Convert #RRGGBB or #RGB hex string to normalized RGB values in [0, 1].
 */
export function hexToRgb01(hex: string): { r: number; g: number; b: number } {
  let clean = hex.replace(/^#/, "").trim();
  if (clean.length === 3) {
    clean = clean.split("").map((c) => c + c).join("");
  }
  if (clean.length !== 6) {
    return { r: 0.4, g: 0.4, b: 0.4 }; // fallback slate
  }
  const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
  const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
  const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
  return {
    r: Number.isNaN(r) ? 0.4 : r,
    g: Number.isNaN(g) ? 0.4 : g,
    b: Number.isNaN(b) ? 0.4 : b,
  };
}

/**
 * Calculate watermark coordinates across a page.
 * If tiled: creates an even grid covering the full page width and height.
 * If centered: returns a single coordinate at the center.
 */
export function calculateWatermarkPositions(
  pageWidth: number,
  pageHeight: number,
  tiled: boolean,
  spacing: number = 220,
  originX: number = 0,
  originY: number = 0,
): { x: number; y: number }[] {
  if (!tiled) {
    return [{ x: originX + pageWidth / 2, y: originY + pageHeight / 2 }];
  }

  const step = Math.max(80, spacing);
  const positions: { x: number; y: number }[] = [];

  // Start with offset to cover edges gracefully
  for (let y = originY + step / 2; y < originY + pageHeight + step / 2; y += step) {
    for (let x = originX + step / 2; x < originX + pageWidth + step / 2; x += step) {
      positions.push({ x, y });
    }
  }

  return positions;
}

/**
 * Determine which page indices receive watermark based on option.
 */
export function resolveTargetPages(
  totalPages: number,
  pagesOption: WatermarkOptions["pages"],
): number[] {
  if (!pagesOption || pagesOption === "all") {
    return Array.from({ length: totalPages }, (_, i) => i);
  }
  if (pagesOption === "first") {
    return totalPages > 0 ? [0] : [];
  }
  return Array.from(new Set(pagesOption.filter((p) => p >= 0 && p < totalPages)));
}

/**
 * Sanitize input text so all characters can be safely encoded by StandardFonts (WinAnsi).
 * Characters outside Windows-1252 (e.g. Cyrillic, CJK, Arabic, Emoji) are safely replaced with '?'
 * to prevent pdf-lib encoding exceptions.
 */
export function sanitizeWinAnsi(str: string): string {
  let res = "";
  for (const ch of str) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && code <= 0x7e) {
      res += ch;
    } else if (code >= 0xa0 && code <= 0xff) {
      res += ch;
    } else if (
      [
        0x20ac, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6,
        0x2030, 0x0160, 0x2039, 0x0152, 0x017d, 0x2018, 0x2019, 0x201c,
        0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a,
        0x0153, 0x017e, 0x0178,
      ].includes(code)
    ) {
      res += ch;
    } else {
      res += "?";
    }
  }
  return res.trim() || "WATERMARK";
}

/**
 * Apply watermark to a PDF document buffer.
 */
export async function applyPdfWatermark(
  pdfBytes: Uint8Array,
  options: WatermarkOptions,
  onProgress?: (pct: number) => void,
): Promise<Uint8Array> {
  onProgress?.(10);

  const { PDFDocument, rgb, degrees, StandardFonts } = await getPdfLib();
  const pdfDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  if (pdfDoc.isEncrypted) {
    throw new Error("The PDF is encrypted with a password. Please unlock or decrypt it in PDF Protect / Unlock before adding a watermark.");
  }
  const totalPages = pdfDoc.getPageCount();

  if (totalPages === 0) {
    throw new Error("PDF document has 0 pages.");
  }

  const targetIndices = resolveTargetPages(totalPages, options.pages);
  const opacity = Math.max(0.01, Math.min(1.0, options.opacity ?? 0.3));
  const rotation = options.rotationDeg ?? -45;
  const isTiled = !!options.tiled;
  const spacing = options.tileSpacing ?? 220;

  let embeddedFont: any = null;
  let embeddedImage: any = null;

  if (options.type === "image" && options.imageBytes) {
    const b = options.imageBytes;
    const isPngMagic =
      b.length >= 8 &&
      b[0] === 0x89 &&
      b[1] === 0x50 &&
      b[2] === 0x4e &&
      b[3] === 0x47 &&
      b[4] === 0x0d &&
      b[5] === 0x0a &&
      b[6] === 0x1a &&
      b[7] === 0x0a;
    const isJpegMagic = b.length >= 2 && b[0] === 0xff && b[1] === 0xd8;
    if (options.imageMime === "image/png" || (!options.imageMime && isPngMagic)) {
      embeddedImage = await pdfDoc.embedPng(b);
    } else if (options.imageMime === "image/jpeg" || (!options.imageMime && isJpegMagic)) {
      embeddedImage = await pdfDoc.embedJpg(b);
    } else {
      throw new Error("Unsupported watermark image format. Provide a PNG or JPEG image.");
    }
  } else {
    // Default to Helvetica StandardFont
    embeddedFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  }

  const rawText = options.text?.trim() || "CONFIDENTIAL";
  const safeText = sanitizeWinAnsi(rawText);
  const fontSize = options.fontSize ?? 42;
  const color = hexToRgb01(options.colorHex || "#666666");

  for (let i = 0; i < targetIndices.length; i++) {
    const pageIndex = targetIndices[i];
    const page = pdfDoc.getPage(pageIndex);
    const box = page.getCropBox();
    // Respect page /Rotate so watermarks stay upright relative to displayed orientation
    const pageRotAngle = ((page.getRotation?.().angle ?? 0) % 360 + 360) % 360;
    const effectiveRotation = rotation + pageRotAngle;
    const rad = (effectiveRotation * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);

    const positions = calculateWatermarkPositions(
      box.width,
      box.height,
      isTiled,
      spacing,
      box.x,
      box.y,
    );

    for (const pos of positions) {
      if (embeddedImage) {
        const imgDims = embeddedImage.scale(0.5);
        // Rotate around image visual center
        const uc = imgDims.width / 2;
        const vc = imgDims.height / 2;
        const x0 = pos.x - (uc * cos - vc * sin);
        const y0 = pos.y - (uc * sin + vc * cos);

        page.drawImage(embeddedImage, {
          x: x0,
          y: y0,
          width: imgDims.width,
          height: imgDims.height,
          opacity,
          rotate: degrees(effectiveRotation),
        });
      } else {
        const textWidth = embeddedFont.widthOfTextAtSize(safeText, fontSize);
        const textHeight = embeddedFont.heightAtSize(fontSize);
        // Rotate around text visual center
        const uc = textWidth / 2;
        const vc = textHeight / 3;
        const x0 = pos.x - (uc * cos - vc * sin);
        const y0 = pos.y - (uc * sin + vc * cos);

        page.drawText(safeText, {
          x: x0,
          y: y0,
          size: fontSize,
          font: embeddedFont,
          color: rgb(color.r, color.g, color.b),
          opacity,
          rotate: degrees(effectiveRotation),
        });
      }
    }

    const pct = Math.round(15 + ((i + 1) / targetIndices.length) * 75);
    onProgress?.(pct);
  }

  const resultBytes = await pdfDoc.save();
  onProgress?.(100);
  return resultBytes;
}

/**
 * Apply canvas-based watermark overlay to raster image buffers.
 */
export function applyCanvasImageWatermark(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  options: WatermarkOptions,
): void {
  const opacity = Math.max(0.01, Math.min(1.0, options.opacity ?? 0.3));
  const rotation = ((options.rotationDeg ?? -45) * Math.PI) / 180;
  const fontSize = options.fontSize ?? Math.round(width * 0.05);
  const text = options.text?.trim() || "CONFIDENTIAL";
  const color = options.colorHex || "#666666";
  const isTiled = !!options.tiled;
  const positions = calculateWatermarkPositions(
    width,
    height,
    isTiled,
    options.tileSpacing ?? Math.max(150, width * 0.25),
  );

  ctx.save();
  ctx.globalAlpha = opacity;
  ctx.font = `bold ${fontSize}px sans-serif`;
  ctx.fillStyle = color;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  for (const pos of positions) {
    ctx.save();
    ctx.translate(pos.x, pos.y);
    ctx.rotate(rotation);
    ctx.fillText(text, 0, 0);
    ctx.restore();
  }

  ctx.restore();
}
