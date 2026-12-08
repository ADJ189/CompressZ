/**
 * comparePdf.ts — Client-side PDF Visual + Extracted Text Comparison Engine.
 *
 * Uses PDF.js to render paired pages & extract readable text lines,
 * Rust/WASM (`compressz-imaging` + `compressz-core`) for SSIM/PSNR/MAE/RMSE +
 * pixel diff heatmaps + Myers line diffing, with pure-TS fallback.
 */

import { openPdfDocument } from "../pdfLibs";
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
  if (n * m > 2_500_000) {
    return [
      ...aLines.map((text, idx) => ({ kind: "del" as const, aLineNum: idx + 1, bLineNum: null, text })),
      ...bLines.map((text, idx) => ({ kind: "add" as const, aLineNum: null, bLineNum: idx + 1, text })),
    ];
  }
  const stride = m + 1;
  const dp = new Uint32Array((n + 1) * stride);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * stride + j] =
        aLines[i] === bLines[j]
          ? dp[(i + 1) * stride + (j + 1)] + 1
          : Math.max(dp[(i + 1) * stride + j], dp[i * stride + (j + 1)]);
    }
  }
  const out: PdfTextDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (aLines[i] === bLines[j]) {
      out.push({ kind: "eq", aLineNum: i + 1, bLineNum: j + 1, text: aLines[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
      out.push({ kind: "del", aLineNum: i + 1, bLineNum: null, text: aLines[i] });
      i++;
    } else {
      out.push({ kind: "add", aLineNum: null, bLineNum: j + 1, text: bLines[j] });
      j++;
    }
  }
  while (i < n) {
    out.push({ kind: "del", aLineNum: i + 1, bLineNum: null, text: aLines[i] });
    i++;
  }
  while (j < m) {
    out.push({ kind: "add", aLineNum: null, bLineNum: j + 1, text: bLines[j] });
    j++;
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

async function renderPdfPageForCompare(
  doc: Awaited<ReturnType<typeof openPdfDocument>>,
  pageNumber: number,
  targetScale = 1.25,
): Promise<{ rgba: Uint8ClampedArray; width: number; height: number; text: string } | null> {
  if (pageNumber < 1 || pageNumber > doc.numPages) return null;
  const page = await doc.getPage(pageNumber);
  const viewport = page.getViewport({ scale: targetScale });
  const width = Math.max(1, Math.round(viewport.width));
  const height = Math.max(1, Math.round(viewport.height));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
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
  const [docA, docB] = await Promise.all([openPdfDocument(bytesA), openPdfDocument(bytesB)]);
  try {
    const pageCountA = docA.numPages;
    const pageCountB = docB.numPages;
    const [a, b] = await Promise.all([
      renderPdfPageForCompare(docA, pageNumber),
      renderPdfPageForCompare(docB, pageNumber),
    ]);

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
    await Promise.allSettled([docA.destroy(), docB.destroy()]);
  }
}
