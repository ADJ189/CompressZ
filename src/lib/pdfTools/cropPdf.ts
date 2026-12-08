/**
 * cropPdf.ts — Lossless global & per-page PDF page cropping + reattachment.
 *
 * Sets CropBox and TrimBox coordinates on targeted pages in accordance with ISO-32000
 * while supporting individual per-page crop rectangles, whitespace auto-crop bounds,
 * exact page extraction & reattachment with uncropped pages, and optional cropped-only export.
 */

import { getPdfLib } from "../pdfLibs";

export interface CropMargins {
  top: number; // in points (1 pt = 1/72 inch)
  right: number;
  bottom: number;
  left: number;
}

export interface CropBoxRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NormalizedCropRect {
  x: number; // 0..1 from visual left
  y: number; // 0..1 from visual top
  width: number; // 0..1
  height: number; // 0..1
}

export interface CropOptions {
  mode: "margins" | "box";
  margins?: CropMargins;
  box?: CropBoxRect;
  pages?: "all" | number[]; // 0-based page indices or "all"
}

export interface PageCropSpec {
  pageIndex: number; // 0-based
  mode: "none" | "margins" | "normalized-box" | "box";
  margins?: CropMargins;
  normalizedBox?: NormalizedCropRect;
  box?: CropBoxRect;
}

export interface PerPageCropOptions {
  perPage: PageCropSpec[];
  hardTrimMediaBox?: boolean;
  outputScope?: "reattach-all" | "cropped-only";
}

export interface PerPageCropResult {
  bytes: Uint8Array;
  croppedPageIndices: number[];
  totalOutputPages: number;
}

/**
 * Pure calculation: map a visual top-left normalized crop box `[0..1]` onto an
 * unrotated PDF CropBox while accounting for page `/Rotate` (`0 | 90 | 180 | 270`).
 */
export function normalizedRectToPdfBox(
  original: CropBoxRect,
  norm: NormalizedCropRect,
  rotationDeg = 0,
): CropBoxRect {
  const vx = Math.max(0, Math.min(1, norm.x));
  const vy = Math.max(0, Math.min(1, norm.y));
  const vw = Math.max(0.01, Math.min(1 - vx, norm.width));
  const vh = Math.max(0.01, Math.min(1 - vy, norm.height));
  const rot = (((Math.round(rotationDeg / 90) * 90) % 360) + 360) % 360;

  let raw: CropBoxRect;
  switch (rot) {
    case 90:
      raw = {
        x: original.x + vy * original.width,
        y: original.y + vx * original.height,
        width: vh * original.width,
        height: vw * original.height,
      };
      break;
    case 180:
      raw = {
        x: original.x + (1 - vx - vw) * original.width,
        y: original.y + vy * original.height,
        width: vw * original.width,
        height: vh * original.height,
      };
      break;
    case 270:
      raw = {
        x: original.x + (1 - vy - vh) * original.width,
        y: original.y + (1 - vx - vw) * original.height,
        width: vh * original.width,
        height: vw * original.height,
      };
      break;
    default:
      raw = {
        x: original.x + vx * original.width,
        y: original.y + (1 - vy - vh) * original.height,
        width: vw * original.width,
        height: vh * original.height,
      };
      break;
  }

  const minW = Math.min(original.width, Math.max(1, raw.width));
  const minH = Math.min(original.height, Math.max(1, raw.height));
  return {
    x: Math.max(original.x, Math.min(raw.x, original.x + original.width - minW)),
    y: Math.max(original.y, Math.min(raw.y, original.y + original.height - minH)),
    width: minW,
    height: minH,
  };
}

/**
 * Pure calculation: compute new box coordinates given original dimensions and options.
 * Enforces minimum 20x20 dimensions and stays bounded within source dimensions.
 */
export function calculateCroppedBox(
  original: { x: number; y: number; width: number; height: number },
  options: CropOptions,
): CropBoxRect {
  if (options.mode === "box" && options.box) {
    const minW = Math.min(Math.max(20, options.box.width), original.width);
    const minH = Math.min(Math.max(20, options.box.height), original.height);
    const clampedX = Math.max(original.x, Math.min(options.box.x, original.x + original.width - minW));
    const clampedY = Math.max(original.y, Math.min(options.box.y, original.y + original.height - minH));
    return {
      x: clampedX,
      y: clampedY,
      width: minW,
      height: minH,
    };
  }

  // Margin mode
  const m = options.margins || { top: 0, right: 0, bottom: 0, left: 0 };
  const left = Math.max(0, m.left);
  const bottom = Math.max(0, m.bottom);
  const right = Math.max(0, m.right);
  const top = Math.max(0, m.top);

  const newW = original.width - left - right;
  const newH = original.height - top - bottom;

  if (newW < 20 || newH < 20) {
    throw new Error(
      `Crop margins (L:${left}, R:${right}, T:${top}, B:${bottom}) leave less than 20pt of visible content.`,
    );
  }

  return {
    x: original.x + left,
    y: original.y + bottom,
    width: newW,
    height: newH,
  };
}

/**
 * Apply uniform crop to a PDF document buffer.
 */
export async function applyPdfCrop(
  pdfBytes: Uint8Array,
  options: CropOptions,
  onProgress?: (pct: number) => void,
): Promise<Uint8Array> {
  onProgress?.(10);

  const { PDFDocument } = await getPdfLib();
  const pdfDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  if (pdfDoc.isEncrypted) {
    throw new Error(
      "The PDF is encrypted with a password. Please unlock or decrypt it in PDF Protect / Unlock before cropping.",
    );
  }
  const totalPages = pdfDoc.getPageCount();

  if (totalPages === 0) {
    throw new Error("PDF document has 0 pages.");
  }

  const targetIndices =
    options.pages === undefined || options.pages === "all"
      ? Array.from({ length: totalPages }, (_, i) => i)
      : options.pages.filter((p) => p >= 0 && p < totalPages);

  for (let i = 0; i < targetIndices.length; i++) {
    const pageIndex = targetIndices[i];
    const page = pdfDoc.getPage(pageIndex);
    const origBox = page.getCropBox();

    const cropped = calculateCroppedBox(
      {
        x: origBox.x,
        y: origBox.y,
        width: origBox.width,
        height: origBox.height,
      },
      options,
    );

    // Set CropBox and TrimBox per PDF standard without mutating underlying MediaBox
    page.setCropBox(cropped.x, cropped.y, cropped.width, cropped.height);
    page.setTrimBox(cropped.x, cropped.y, cropped.width, cropped.height);

    const pct = Math.round(15 + ((i + 1) / targetIndices.length) * 75);
    onProgress?.(pct);
  }

  const result = await pdfDoc.save();
  onProgress?.(100);
  return result;
}

/**
 * Extract pages individually, apply per-page crop rules of choice, and reattach
 * them seamlessly with any untouched pages in original page order (or output
 * only cropped pages when `outputScope === "cropped-only"`).
 */
export async function applyPerPagePdfCrop(
  pdfBytes: Uint8Array,
  options: PerPageCropOptions,
  onProgress?: (pct: number) => void,
): Promise<PerPageCropResult> {
  onProgress?.(8);
  const { PDFDocument } = await getPdfLib();
  const srcDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  if (srcDoc.isEncrypted) {
    throw new Error(
      "The PDF is encrypted with a password. Please unlock or decrypt it in PDF Protect / Unlock before cropping.",
    );
  }
  const totalPages = srcDoc.getPageCount();
  if (totalPages === 0) {
    throw new Error("PDF document has 0 pages.");
  }

  const specByPage = new Map<number, PageCropSpec>();
  for (const spec of options.perPage) {
    if (spec.pageIndex >= 0 && spec.pageIndex < totalPages && spec.mode !== "none") {
      specByPage.set(spec.pageIndex, spec);
    }
  }

  const scope = options.outputScope ?? "reattach-all";
  const indicesToInclude =
    scope === "cropped-only"
      ? Array.from({ length: totalPages }, (_, i) => i).filter((idx) => specByPage.has(idx))
      : Array.from({ length: totalPages }, (_, i) => i);

  if (indicesToInclude.length === 0) {
    throw new Error("No pages are marked for cropping. Select at least one page crop before exporting.");
  }

  const croppedPageIndices: number[] = [];

  const applySpecToPage = (page: ReturnType<typeof srcDoc.getPage>, srcIdx: number, idxPos: number) => {
    const spec = specByPage.get(srcIdx);
    if (spec) {
      const origBox = page.getCropBox();
      const rotAngle = page.getRotation().angle;
      let targetBox: CropBoxRect;

      if (spec.mode === "normalized-box" && spec.normalizedBox) {
        targetBox = normalizedRectToPdfBox(origBox, spec.normalizedBox, rotAngle);
      } else if (spec.mode === "box" && spec.box) {
        targetBox = calculateCroppedBox(origBox, { mode: "box", box: spec.box });
      } else {
        targetBox = calculateCroppedBox(origBox, {
          mode: "margins",
          margins: spec.margins ?? { top: 0, right: 0, bottom: 0, left: 0 },
        });
      }

      page.setCropBox(targetBox.x, targetBox.y, targetBox.width, targetBox.height);
      page.setTrimBox(targetBox.x, targetBox.y, targetBox.width, targetBox.height);
      if (options.hardTrimMediaBox) {
        page.setMediaBox(targetBox.x, targetBox.y, targetBox.width, targetBox.height);
      }
      croppedPageIndices.push(srcIdx);
    }
    onProgress?.(Math.round(15 + ((idxPos + 1) / indicesToInclude.length) * 75));
  };

  let bytes: Uint8Array;
  if (scope === "reattach-all") {
    for (let i = 0; i < indicesToInclude.length; i++) {
      const srcIdx = indicesToInclude[i];
      applySpecToPage(srcDoc.getPage(srcIdx), srcIdx, i);
    }
    bytes = await srcDoc.save();
  } else {
    const outDoc = await PDFDocument.create();
    const copiedPages = await outDoc.copyPages(srcDoc, indicesToInclude);
    for (let i = 0; i < copiedPages.length; i++) {
      const copiedPage = copiedPages[i];
      applySpecToPage(copiedPage, indicesToInclude[i], i);
      outDoc.addPage(copiedPage);
    }
    bytes = await outDoc.save();
  }
  onProgress?.(100);
  return {
    bytes,
    croppedPageIndices,
    totalOutputPages: indicesToInclude.length,
  };
}
