/**
 * redactPdf.ts — True, irreversible redaction for sensitive PDF documents.
 *
 * Compliance with Invariant #7: Never merely place a visual overlay over text
 * streams (which leaves sensitive strings extractable via pdftotext or clipboard).
 * Redacted pages are sanitized by purging underlying text streams and burning in
 * opaque solid blocks onto a 300-DPI archival raster layer. Untouched pages retain
 * their original crisp vector streams.
 */

import { getPdfLib, openPdfDocument } from "../pdfLibs";
import { clampCanvasDimensions } from "../browserProfile";
import { resolveExecutionProfile } from "../settings";

export interface RedactionRegion {
  pageIndex: number; // 0-based
  x: number; // PDF points from bottom-left
  y: number;
  width: number;
  height: number;
  reason?: string; // Standard label e.g. "REDACTED", "PII"
  overlayText?: string; // Backward-compatible alias for reason
}

/**
 * Transform a visual coordinate (from top-left of rotated viewport)
 * to unrotated PDF coordinate space (from bottom-left).
 */
export function transformVisualPointToPdf(
  vx: number,
  vy: number,
  pageWidth: number,
  pageHeight: number,
  rotation: number,
): { x: number; y: number } {
  const rot = ((rotation % 360) + 360) % 360;
  switch (rot) {
    case 90:
      return { x: vy, y: vx };
    case 180:
      return { x: pageWidth - vx, y: vy };
    case 270:
      return { x: pageWidth - vy, y: pageHeight - vx };
    case 0:
    default:
      return { x: vx, y: pageHeight - vy };
  }
}

/**
 * Transform a visual rectangle to an upright bounding box in PDF coordinate space.
 * Correctly computes bounding box dimensions for quarter-turned (90° and 270°) pages.
 */
export function transformVisualRectToPdf(
  vx: number,
  vy: number,
  vw: number,
  vh: number,
  pageWidth: number,
  pageHeight: number,
  rotation: number,
): { x: number; y: number; width: number; height: number } {
  const p1 = transformVisualPointToPdf(vx, vy, pageWidth, pageHeight, rotation);
  const p2 = transformVisualPointToPdf(vx + vw, vy, pageWidth, pageHeight, rotation);
  const p3 = transformVisualPointToPdf(vx, vy + vh, pageWidth, pageHeight, rotation);
  const p4 = transformVisualPointToPdf(vx + vw, vy + vh, pageWidth, pageHeight, rotation);

  const minX = Math.min(p1.x, p2.x, p3.x, p4.x);
  const maxX = Math.max(p1.x, p2.x, p3.x, p4.x);
  const minY = Math.min(p1.y, p2.y, p3.y, p4.y);
  const maxY = Math.max(p1.y, p2.y, p3.y, p4.y);

  return {
    x: minX,
    y: minY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

export interface RedactionOptions {
  regions: RedactionRegion[];
  onProgress?: (pct: number) => void;
  renderDpi?: number; // default 300 DPI for high print fidelity
}

/**
 * Filter and group redaction regions by 0-based page index.
 */
export function groupRedactionsByPage(
  regions: RedactionRegion[],
  totalPages: number,
): Map<number, RedactionRegion[]> {
  const map = new Map<number, RedactionRegion[]>();

  for (const r of regions) {
    if (
      Number.isInteger(r.pageIndex) &&
      r.pageIndex >= 0 &&
      r.pageIndex < totalPages &&
      Number.isFinite(r.x) &&
      Number.isFinite(r.y) &&
      Number.isFinite(r.width) &&
      Number.isFinite(r.height) &&
      r.width > 0 &&
      r.height > 0
    ) {
      const list = map.get(r.pageIndex) || [];
      list.push(r);
      map.set(r.pageIndex, list);
    }
  }

  return map;
}

/**
 * Render a single PDF page to a sanitized raster canvas with permanent redaction burn-in.
 */
export async function renderSanitizedRasterPage(
  pdfJsDoc: any,
  pageIndex: number,
  redactions: RedactionRegion[],
  dpi: number = 300,
): Promise<{ pngBytes: Uint8Array; widthPt: number; heightPt: number }> {
  const page = await pdfJsDoc.getPage(pageIndex + 1);
  const rawScale = dpi / 72; // 72 pt = 1 inch
  const rawViewport = page.getViewport({ scale: rawScale });
  const safeDims = clampCanvasDimensions(
    rawViewport.width,
    rawViewport.height,
    resolveExecutionProfile().browserProfile,
  );
  const scale =
    safeDims.clamped && rawViewport.width > 0
      ? rawScale * (safeDims.width / rawViewport.width)
      : rawScale;
  const viewport = safeDims.clamped ? page.getViewport({ scale }) : rawViewport;

  const canvas = document.createElement("canvas");
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Could not initialize 2D canvas context for PDF redaction.");
    }

    // Render base PDF page
    await page.render({
      canvasContext: ctx,
      viewport,
    }).promise;

    // Burn in permanent opaque redaction blocks using viewport transform
    ctx.save();
    for (const r of redactions) {
      // Convert PDF coordinates to Canvas viewport coordinates via PDF.js transform
      // (correctly accounts for MediaBox origin, rotation, and DPI scaling)
      const [p1x, p1y] = viewport.convertToViewportPoint(r.x, r.y + r.height);
      const [p2x, p2y] = viewport.convertToViewportPoint(r.x + r.width, r.y);
      const canvasX = Math.min(p1x, p2x);
      const canvasY = Math.min(p1y, p2y);
      const canvasW = Math.abs(p2x - p1x);
      const canvasH = Math.abs(p2y - p1y);

      ctx.fillStyle = "#000000";
      ctx.fillRect(canvasX, canvasY, canvasW, canvasH);

      const label = r.reason || r.overlayText;
      if (label) {
        ctx.fillStyle = "#ffffff";
        ctx.font = `bold ${Math.max(12, Math.round(10 * scale))}px sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(
          `[${label.toUpperCase()}]`,
          canvasX + canvasW / 2,
          canvasY + canvasH / 2,
          canvasW - 4,
        );
      }
    }
    ctx.restore();

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("toBlob failed"))), "image/png");
    });

    const pngBytes = new Uint8Array(await blob.arrayBuffer());

    return {
      pngBytes,
      widthPt: viewport.width / scale,
      heightPt: viewport.height / scale,
    };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    try {
      page.cleanup?.();
    } catch {
      // Ignored
    }
  }
}

export const REDACTED_PAGE_DELETED_KEYS = [
  "Contents",
  "Annots",
  "Thumb",
  "PieceInfo",
  "Metadata",
  "AA",
  "B",
  "AF",
  "StructParents",
] as const;

export const REDACTED_FIELD_CLEARED_KEYS = [
  "V",
  "DV",
  "RV",
  "AP",
  "AS",
  "I",
] as const;

export const REDACTED_ANNOT_DELETED_KEYS = [
  "Contents",
  "V",
  "DV",
  "RV",
  "AP",
  "AS",
  "I",
  "A",
  "AA",
  "P",
  "Parent",
  "Kids",
  "Popup",
  "T",
  "TU",
  "TM",
  "MK",
  "BS",
  "DA",
  "DS",
  "RC",
] as const;

interface PdfLikeDict {
  get?: (key: unknown) => unknown;
  has?: (key: unknown) => boolean;
  set: (key: unknown, value: unknown) => void;
  delete: (key: unknown) => void;
}

interface PdfLikeArray {
  size: () => number;
  get: (index: number) => unknown;
  remove?: (index: number) => void;
}

function isPdfLikeDict(val: unknown): val is PdfLikeDict {
  return Boolean(
    val &&
      typeof val === "object" &&
      typeof (val as PdfLikeDict).set === "function" &&
      typeof (val as PdfLikeDict).delete === "function",
  );
}

function isPdfLikeArray(val: unknown): val is PdfLikeArray {
  return Boolean(
    val &&
      typeof val === "object" &&
      typeof (val as PdfLikeArray).size === "function" &&
      typeof (val as PdfLikeArray).get === "function",
  );
}

function arrayLength(val: unknown): number {
  if (Array.isArray(val)) return val.length;
  if (isPdfLikeArray(val)) return val.size();
  return 0;
}

function arrayItemAt(val: unknown, idx: number): unknown {
  if (Array.isArray(val)) return val[idx];
  if (isPdfLikeArray(val)) return val.get(idx);
  return undefined;
}

function dictHasKey(dict: PdfLikeDict, key: unknown): boolean {
  if (typeof dict.has === "function") return dict.has(key);
  if (typeof dict.get === "function") return dict.get(key) !== undefined;
  return false;
}

function dictGetKey(dict: PdfLikeDict, key: unknown): unknown {
  return typeof dict.get === "function" ? dict.get(key) : undefined;
}

function removeArrayIndices(val: unknown, indicesDesc: number[]): void {
  if (Array.isArray(val)) {
    for (const idx of indicesDesc) val.splice(idx, 1);
    return;
  }
  if (isPdfLikeArray(val) && typeof val.remove === "function") {
    for (const idx of indicesDesc) val.remove(idx);
  }
}

/**
 * Purge redacted page dictionaries AND any linked/shared form field state in
 * `srcDoc` BEFORE copying any untouched pages. `pdf-lib`'s `copyPages()`
 * transitively copies referenced objects — a link annotation (`/Dest` or
 * `/GoTo`) on an untouched page pointing at a redacted page, or a widget on
 * an untouched page sharing a `/Parent` field (including intermediate parent
 * fields) with a widget on a redacted page, would otherwise pull unredacted
 * streams, resources, annotations, thumbnails, metadata, field values, or
 * appearances into the saved PDF.
 */
export function purgeRedactedPageNodes(
  srcDoc: {
    getPage: (idx: number) => {
      node: PdfLikeDict;
      ref?: unknown;
    };
    context: {
      obj: (v: Record<string, never>) => unknown;
      lookup?: (ref: unknown) => unknown;
    };
  },
  redactedPageIndices: Iterable<number>,
  PDFName: { of: (name: string) => unknown },
): void {
  const lookup = (val: unknown): unknown =>
    val !== undefined && typeof srcDoc.context.lookup === "function"
      ? srcDoc.context.lookup(val)
      : val;

  const redactedPageNodes = new Set<unknown>();
  const redactedAnnots = new Set<unknown>();
  const pendingParents: unknown[] = [];
  const scrubbedAnnots = new Set<unknown>();
  const redactedFieldNames = new Set<string>();

  const kAnnots = PDFName.of("Annots");
  const kParent = PDFName.of("Parent");
  const kKids = PDFName.of("Kids");
  const kP = PDFName.of("P");
  const kT = PDFName.of("T");
  const kV = PDFName.of("V");
  const kResources = PDFName.of("Resources");

  const scrubAnnotSubtree = (rawAnnot: unknown): void => {
    const annot = lookup(rawAnnot);
    if (!isPdfLikeDict(annot) || scrubbedAnnots.has(annot)) return;
    scrubbedAnnots.add(annot);
    redactedAnnots.add(annot);
    if (rawAnnot !== annot) redactedAnnots.add(rawAnnot);

    const rawT = dictGetKey(annot, kT);
    if (rawT !== undefined) {
      redactedFieldNames.add(String(lookup(rawT)));
    }
    const rawParent = dictGetKey(annot, kParent);
    if (rawParent !== undefined) {
      pendingParents.push(rawParent);
    }
    const rawKids = lookup(dictGetKey(annot, kKids));
    const kidCount = arrayLength(rawKids);
    for (let i = 0; i < kidCount; i++) {
      scrubAnnotSubtree(arrayItemAt(rawKids, i));
    }
    for (const k of REDACTED_ANNOT_DELETED_KEYS) {
      annot.delete(PDFName.of(k));
    }
  };

  for (const idx of redactedPageIndices) {
    const page = srcDoc.getPage(idx);
    const node = page.node;
    redactedPageNodes.add(node);
    if (page.ref !== undefined) redactedPageNodes.add(page.ref);

    const annots = lookup(dictGetKey(node, kAnnots));
    const annotCount = arrayLength(annots);
    for (let i = 0; i < annotCount; i++) {
      scrubAnnotSubtree(arrayItemAt(annots, i));
    }

    node.set(kResources, srcDoc.context.obj({}));
    for (const k of REDACTED_PAGE_DELETED_KEYS) {
      node.delete(PDFName.of(k));
    }
  }

  // Clear values/appearances on every ancestor /Parent field (including
  // intermediate parents) and detach redacted widgets / clear sibling widgets
  // that share the redacted field or inherit its cleared value.
  const visitedAncestors = new Set<unknown>();
  const visitedDescendants = new Set<unknown>();

  const clearSharedSubtree = (rawNode: unknown, ancestorClearedValue: boolean): void => {
    const node = lookup(rawNode);
    if (!isPdfLikeDict(node) || visitedDescendants.has(node) || scrubbedAnnots.has(node)) return;
    visitedDescendants.add(node);

    const hasOwnT = dictHasKey(node, kT);
    const ownTVal = hasOwnT ? String(lookup(dictGetKey(node, kT))) : "";
    const hasOwnV = dictHasKey(node, kV);
    const isSameNamedField = hasOwnT && redactedFieldNames.has(ownTVal);
    const shouldClear = !hasOwnT || isSameNamedField || (ancestorClearedValue && !hasOwnV);

    if (shouldClear) {
      for (const k of REDACTED_FIELD_CLEARED_KEYS) {
        node.delete(PDFName.of(k));
      }
      const rawKids = lookup(dictGetKey(node, kKids));
      const kidCount = arrayLength(rawKids);
      for (let i = 0; i < kidCount; i++) {
        clearSharedSubtree(arrayItemAt(rawKids, i), ancestorClearedValue || !hasOwnV);
      }
    }
  };

  while (pendingParents.length > 0) {
    const parent = lookup(pendingParents.pop());
    if (!isPdfLikeDict(parent) || visitedAncestors.has(parent)) continue;
    visitedAncestors.add(parent);

    const parentHadValue =
      dictHasKey(parent, kV) ||
      dictHasKey(parent, PDFName.of("DV")) ||
      dictHasKey(parent, PDFName.of("RV")) ||
      dictHasKey(parent, PDFName.of("AP"));

    for (const k of REDACTED_FIELD_CLEARED_KEYS) {
      parent.delete(PDFName.of(k));
    }

    const nextParent = dictGetKey(parent, kParent);
    if (nextParent !== undefined) {
      pendingParents.push(nextParent);
    }

    const rawKids = lookup(dictGetKey(parent, kKids));
    const kidCount = arrayLength(rawKids);
    const toRemoveDesc: number[] = [];
    for (let i = 0; i < kidCount; i++) {
      const rawKid = arrayItemAt(rawKids, i);
      const kid = lookup(rawKid);
      const kidPage = isPdfLikeDict(kid) ? lookup(dictGetKey(kid, kP)) : undefined;
      const onRedactedPage =
        redactedAnnots.has(rawKid) ||
        redactedAnnots.has(kid) ||
        (kidPage !== undefined && redactedPageNodes.has(kidPage));

      if (onRedactedPage) {
        scrubAnnotSubtree(rawKid);
        toRemoveDesc.push(i);
      } else {
        clearSharedSubtree(rawKid, parentHadValue);
      }
    }
    if (toRemoveDesc.length > 0) {
      toRemoveDesc.sort((a, b) => b - a);
      removeArrayIndices(rawKids, toRemoveDesc);
      if (arrayLength(rawKids) === 0) {
        parent.delete(kKids);
      }
    }
  }
}

/**
 * Execute true redaction on PDF document.
 */
export async function applyTrueRedaction(
  pdfBytes: Uint8Array,
  options: RedactionOptions,
): Promise<Uint8Array> {
  options.onProgress?.(5);

  const { PDFDocument, PDFName } = await getPdfLib();
  const srcDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  if (srcDoc.isEncrypted) {
    throw new Error("The PDF is encrypted with a password. Please unlock or decrypt it in PDF Protect / Unlock before redacting content.");
  }
  const totalPages = srcDoc.getPageCount();

  const redactionsMap = groupRedactionsByPage(options.regions, totalPages);
  // Validate/clip each region against the actual page visible box (CropBox or MediaBox)
  for (const [pageIdx, pageRegions] of Array.from(redactionsMap.entries())) {
    const page = srcDoc.getPage(pageIdx);
    const box = typeof page.getCropBox === "function" ? page.getCropBox() : page.getMediaBox();
    const boxMinX = Math.min(box.x, box.x + box.width);
    const boxMinY = Math.min(box.y, box.y + box.height);
    const boxMaxX = Math.max(box.x, box.x + box.width);
    const boxMaxY = Math.max(box.y, box.y + box.height);
    const clipped: RedactionRegion[] = [];
    for (const r of pageRegions) {
      const ix0 = Math.max(boxMinX, r.x);
      const iy0 = Math.max(boxMinY, r.y);
      const ix1 = Math.min(boxMaxX, r.x + r.width);
      const iy1 = Math.min(boxMaxY, r.y + r.height);
      if (ix1 > ix0 && iy1 > iy0) {
        clipped.push({ ...r, x: ix0, y: iy0, width: ix1 - ix0, height: iy1 - iy0 });
      }
    }
    if (clipped.length === 0) {
      throw new Error(
        `Redaction region(s) on page ${pageIdx + 1} fell outside the visible page bounds. Refusing to return a partially unredacted PDF.`,
      );
    }
    redactionsMap.set(pageIdx, clipped);
  }
  if (redactionsMap.size === 0) {
    throw new Error("No valid redaction regions intersected the document pages. Refusing to return an unredacted PDF.");
  }

  purgeRedactedPageNodes(srcDoc, redactionsMap.keys(), PDFName);

  const pdfJsDoc = await openPdfDocument(pdfBytes);
  try {
    const outDoc = await PDFDocument.create();

    for (let i = 0; i < totalPages; i++) {
      const pageRedactions = redactionsMap.get(i);

      if (pageRedactions && pageRedactions.length > 0) {
        // Redacted page: burn in permanently into sanitized raster layer
        const { pngBytes, widthPt, heightPt } = await renderSanitizedRasterPage(
          pdfJsDoc,
          i,
          pageRedactions,
          options.renderDpi || 300,
        );
        const embeddedPng = await outDoc.embedPng(pngBytes);
        const newPage = outDoc.addPage([widthPt, heightPt]);
        newPage.drawImage(embeddedPng, {
          x: 0,
          y: 0,
          width: widthPt,
          height: heightPt,
        });
      } else {
        // Untouched page: copy structural vectors and text verbatim
        const [copiedPage] = await outDoc.copyPages(srcDoc, [i]);
        outDoc.addPage(copiedPage);
      }

      const pct = Math.round(10 + ((i + 1) / totalPages) * 80);
      options.onProgress?.(pct);
    }

    const resultBytes = await outDoc.save();
    options.onProgress?.(100);
    return resultBytes;
  } finally {
    try {
      await pdfJsDoc.destroy();
    } catch {
      // Ignore worker destruction errors
    }
  }
}
