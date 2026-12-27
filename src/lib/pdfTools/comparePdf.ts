/**
 * comparePdf.ts — Client-side PDF Visual + Extracted Text Comparison Engine.
 *
 * Uses PDF.js to render paired pages & extract readable text lines,
 * Rust/WASM (`compressz-imaging` + `compressz-core`) for SSIM/PSNR/MAE/RMSE +
 * pixel diff heatmaps + Myers line diffing, with pure-TS fallback.
 */

import { openPdfDocument } from "../pdfLibs";
import { clampCanvasDimensions } from "../browserProfile";
import { get2D } from "../gpu";
import { resolveExecutionProfile } from "../settings";
import {
  computeComparisonMetricsAsync,
  renderPixelDiffRgbaAsync,
  type CompareMetrics,
} from "../imageCompare";
import { diffLinesCoreWasm } from "../wasm/coreWasm";

export interface PdfTextDiffLine {
  kind: "eq" | "del" | "add";
  aLineNum: number | null;
  bLineNum: number | null;
  text: string;
}

export interface PdfPageCompareReport {
  pageNumber: number; // 1-based
  hasPageA: boolean;
  hasPageB: boolean;
  metrics: CompareMetrics | null;
  diffRgba: Uint8ClampedArray | null;
  leftRgba: Uint8ClampedArray | null;
  rightRgba: Uint8ClampedArray | null;
  width: number;
  height: number;
  textDiff: PdfTextDiffLine[];
  addedLines: number;
  removedLines: number;
  unchangedLines: number;
}

function splitCleanLines(text: string): string[] {
  if (!text.trim()) return [];
  return text.replace(/\r\n?/g, "\n").split("\n");
}

/** Pure-TS fallback LCS line diff when `compressz_core.wasm` is not initialized. */
function diffLinesFallback(aLines: string[], bLines: string[]): PdfTextDiffLine[] {
  const n = aLines.length;
  const m = bLines.length;
  if (n === 0 && m === 0) return [];
  if (n === m && aLines.every((line, idx) => line === bLines[idx])) {
    return aLines.map((text, idx) => ({ kind: "eq", aLineNum: idx + 1, bLineNum: idx + 1, text }));
  }

  const minLen = Math.min(n, m);
  let prefix = 0;
  while (prefix < minLen && aLines[prefix] === bLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (suffix + prefix < minLen && aLines[n - 1 - suffix] === bLines[m - 1 - suffix]) {
    suffix++;
  }

  const out: PdfTextDiffLine[] = [];
  for (let k = 0; k < prefix; k++) {
    out.push({ kind: "eq", aLineNum: k + 1, bLineNum: k + 1, text: aLines[k] });
  }

  const remN = n - prefix - suffix;
  const remM = m - prefix - suffix;
  if (remN * remM > 2_500_000) {
    for (let i = 0; i < remN; i++) {
      out.push({ kind: "del", aLineNum: prefix + i + 1, bLineNum: null, text: aLines[prefix + i] });
    }
    for (let j = 0; j < remM; j++) {
      out.push({ kind: "add", aLineNum: null, bLineNum: prefix + j + 1, text: bLines[prefix + j] });
    }
  } else {
    const stride = remM + 1;
    const dp = new Uint32Array((remN + 1) * stride);
    for (let i = remN - 1; i >= 0; i--) {
      for (let j = remM - 1; j >= 0; j--) {
        dp[i * stride + j] =
          aLines[prefix + i] === bLines[prefix + j]
            ? dp[(i + 1) * stride + (j + 1)] + 1
            : Math.max(dp[(i + 1) * stride + j], dp[i * stride + (j + 1)]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < remN && j < remM) {
      if (aLines[prefix + i] === bLines[prefix + j]) {
        out.push({
          kind: "eq",
          aLineNum: prefix + i + 1,
          bLineNum: prefix + j + 1,
          text: aLines[prefix + i],
        });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        out.push({ kind: "del", aLineNum: prefix + i + 1, bLineNum: null, text: aLines[prefix + i] });
        i++;
      } else {
        out.push({ kind: "add", aLineNum: null, bLineNum: prefix + j + 1, text: bLines[prefix + j] });
        j++;
      }
    }
    while (i < remN) {
      out.push({ kind: "del", aLineNum: prefix + i + 1, bLineNum: null, text: aLines[prefix + i] });
      i++;
    }
    while (j < remM) {
      out.push({ kind: "add", aLineNum: null, bLineNum: prefix + j + 1, text: bLines[prefix + j] });
      j++;
    }
  }

  for (let s = 0; s < suffix; s++) {
    const aIdx = n - suffix + s;
    const bIdx = m - suffix + s;
    out.push({ kind: "eq", aLineNum: aIdx + 1, bLineNum: bIdx + 1, text: aLines[aIdx] });
  }
  return out;
}

export async function diffPdfTextStrings(aText: string, bText: string): Promise<PdfTextDiffLine[]> {
  const aLines = splitCleanLines(aText);
  const bLines = splitCleanLines(bText);
  const wasmOps = await diffLinesCoreWasm(aLines.join("\n"), bLines.join("\n"));
  if (wasmOps) {
    return wasmOps.map((op) => {
      if (op.op === "eq") {
        return { kind: "eq", aLineNum: op.aLine + 1, bLineNum: op.bLine + 1, text: aLines[op.aLine] ?? "" };
      }
      if (op.op === "del") {
        return { kind: "del", aLineNum: op.aLine + 1, bLineNum: null, text: aLines[op.aLine] ?? "" };
      }
      return { kind: "add", aLineNum: null, bLineNum: op.bLine + 1, text: bLines[op.bLine] ?? "" };
    });
  }
  return diffLinesFallback(aLines, bLines);
}

export function computeSharedPdfCompareScale(
  dims: Array<{ width: number; height: number }>,
  targetScale: number,
  maxWidth: number,
  maxHeight: number,
  maxArea: number,
): number {
  let shared = targetScale;
  const clampProfile = {
    canvas: {
      maxCanvasDim: Math.max(maxWidth, maxHeight),
      maxCanvasPixels: maxArea,
    },
  };
  for (const dim of dims) {
    if (dim.width <= 0 || dim.height <= 0) continue;
    const rawW = dim.width * targetScale;
    const rawH = dim.height * targetScale;
    const w0 = Math.max(1, Math.round(rawW));
    const h0 = Math.max(1, Math.round(rawH));
    const byW = maxWidth > 0 && w0 > maxWidth ? maxWidth / rawW : 1;
    const byH = maxHeight > 0 && h0 > maxHeight ? maxHeight / rawH : 1;
    const safeDims = clampCanvasDimensions(rawW, rawH, clampProfile);
    const bySafe =
      safeDims.clamped && rawW > 0 && rawH > 0
        ? Math.min(safeDims.width / rawW, safeDims.height / rawH)
        : 1;
    const factor = Math.min(1, byW, byH, bySafe);
    if (factor < 1) {
      shared = Math.min(shared, targetScale * factor);
    }
  }
  return shared;
}

type PdfLoadedPage = Awaited<
  ReturnType<Awaited<ReturnType<typeof openPdfDocument>>["getPage"]>
>;

async function renderPdfPageForCompare(
  page: PdfLoadedPage,
  renderScale: number,
  browserProfile = resolveExecutionProfile().browserProfile,
): Promise<{ rgba: Uint8ClampedArray; width: number; height: number; text: string }> {
  if (typeof document === "undefined") {
    throw new Error("HTMLCanvasElement unavailable for PDF page comparison.");
  }
  let canvas: HTMLCanvasElement | null = null;
  try {
    const rawViewport = page.getViewport({ scale: renderScale });
    const safeDims = clampCanvasDimensions(
      rawViewport.width,
      rawViewport.height,
      browserProfile,
    );
    const scale =
      safeDims.clamped && rawViewport.width > 0 && rawViewport.height > 0
        ? renderScale *
          Math.min(
            safeDims.width / rawViewport.width,
            safeDims.height / rawViewport.height,
          )
        : renderScale;
    const viewport = safeDims.clamped ? page.getViewport({ scale }) : rawViewport;
    const width = Math.max(1, Math.round(viewport.width));
    const height = Math.max(1, Math.round(viewport.height));

    // Keep PDF.js comparison renders on HTMLCanvasElement for reliable rendering across browsers.
    canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = get2D(canvas, "pdf") as CanvasRenderingContext2D;
    if (!ctx) throw new Error("Canvas 2D unavailable for PDF page rendering.");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
    await page.render({ canvasContext: ctx, viewport, intent: "print" } as never).promise;
    const imgData = ctx.getImageData(0, 0, width, height);

    const textContent = await page.getTextContent();
    const lines: string[] = [];
    let currentLine = "";
    let lastY: number | null = null;
    for (const item of textContent.items) {
      if (!("str" in item)) continue;
      const tr = item.transform as number[] | undefined;
      const y = tr ? Math.round(tr[5]) : null;
      if (lastY !== null && y !== null && Math.abs(y - lastY) > 3 && currentLine.trim()) {
        lines.push(currentLine.trim());
        currentLine = "";
      }
      currentLine += (currentLine && !currentLine.endsWith(" ") && !item.str.startsWith(" ") ? " " : "") + item.str;
      if (y !== null) lastY = y;
    }
    if (currentLine.trim()) lines.push(currentLine.trim());

    return { rgba: imgData.data, width, height, text: lines.join("\n") };
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

function padRgbaCanvas(
  src: Uint8ClampedArray,
  sw: number,
  sh: number,
  tw: number,
  th: number,
): Uint8ClampedArray {
  if (sw === tw && sh === th) return src;
  const out = new Uint8ClampedArray(tw * th * 4).fill(255);
  const copyW = Math.min(sw, tw);
  const copyH = Math.min(sh, th);
  for (let y = 0; y < copyH; y++) {
    out.set(src.subarray(y * sw * 4, (y * sw + copyW) * 4), y * tw * 4);
  }
  return out;
}

/**
 * Inspect metadata page counts for two PDFs and compare a single requested 1-based page.
 */
export async function comparePdfPagePair(
  bytesA: Uint8Array,
  bytesB: Uint8Array,
  pageNumber = 1,
  amplification = 4,
): Promise<{
  pageCountA: number;
  pageCountB: number;
  report: PdfPageCompareReport;
}> {
  const [resA, resB] = await Promise.allSettled([openPdfDocument(bytesA), openPdfDocument(bytesB)]);
  const docA = resA.status === "fulfilled" ? resA.value : null;
  const docB = resB.status === "fulfilled" ? resB.value : null;
  let pageA: PdfLoadedPage | null = null;
  let pageB: PdfLoadedPage | null = null;
  try {
    if (resA.status === "rejected") throw resA.reason;
    if (resB.status === "rejected") throw resB.reason;
    if (!docA || !docB) throw new Error("Failed to open PDF documents for comparison.");
    const pageCountA = docA.numPages;
    const pageCountB = docB.numPages;

    if (pageNumber >= 1 && pageNumber <= pageCountA) {
      pageA = await docA.getPage(pageNumber);
    }
    if (pageNumber >= 1 && pageNumber <= pageCountB) {
      pageB = await docB.getPage(pageNumber);
    }

    const baseDims: Array<{ width: number; height: number }> = [];
    if (pageA) {
      const vp = pageA.getViewport({ scale: 1 });
      baseDims.push({ width: vp.width, height: vp.height });
    }
    if (pageB) {
      const vp = pageB.getViewport({ scale: 1 });
      baseDims.push({ width: vp.width, height: vp.height });
    }
    const browserProfile = resolveExecutionProfile().browserProfile;
    const limits = browserProfile.canvas;
    const sharedScale = computeSharedPdfCompareScale(
      baseDims,
      1.25,
      limits.maxCanvasDim,
      limits.maxCanvasDim,
      limits.maxCanvasPixels,
    );

    const a = pageA ? await renderPdfPageForCompare(pageA, sharedScale, browserProfile) : null;
    const b = pageB ? await renderPdfPageForCompare(pageB, sharedScale, browserProfile) : null;

    const textDiff = await diffPdfTextStrings(a?.text ?? "", b?.text ?? "");
    const addedLines = textDiff.filter((l) => l.kind === "add").length;
    const removedLines = textDiff.filter((l) => l.kind === "del").length;
    const unchangedLines = textDiff.filter((l) => l.kind === "eq").length;

    if (!a || !b) {
      return {
        pageCountA,
        pageCountB,
        report: {
          pageNumber,
          hasPageA: Boolean(a),
          hasPageB: Boolean(b),
          metrics: null,
          diffRgba: null,
          leftRgba: a?.rgba ?? null,
          rightRgba: b?.rgba ?? null,
          width: a?.width ?? b?.width ?? 0,
          height: a?.height ?? b?.height ?? 0,
          textDiff,
          addedLines,
          removedLines,
          unchangedLines,
        },
      };
    }

    const width = Math.max(a.width, b.width);
    const height = Math.max(a.height, b.height);
    const normA = padRgbaCanvas(a.rgba, a.width, a.height, width, height);
    const normB = padRgbaCanvas(b.rgba, b.width, b.height, width, height);

    const [metrics, diffRgba] = await Promise.all([
      computeComparisonMetricsAsync(normA, normB, width, height),
      renderPixelDiffRgbaAsync(normA, normB, width, height, amplification),
    ]);

    return {
      pageCountA,
      pageCountB,
      report: {
        pageNumber,
        hasPageA: true,
        hasPageB: true,
        metrics,
        diffRgba,
        leftRgba: normA,
        rightRgba: normB,
        width,
        height,
        textDiff,
        addedLines,
        removedLines,
        unchangedLines,
      },
    };
  } finally {
    try {
      pageA?.cleanup?.();
    } catch {
      // Ignored
    }
    try {
      pageB?.cleanup?.();
    } catch {
      // Ignored
    }
    await Promise.allSettled([
      ...(docA ? [docA.destroy()] : []),
      ...(docB ? [docB.destroy()] : []),
    ]);
  }
}
