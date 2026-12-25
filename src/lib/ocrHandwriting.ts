/**
 * ocrHandwriting.ts — Dedicated handwriting recognition adapter powered by Rust/WASM TrOCR.
 *
 * Strict boundary rules:
 *   1. English handwriting only. Does NOT claim or attempt multilingual handwriting.
 *   2. Line-oriented recognition executed via `compressz_ai_ocr.wasm` (RTen ONNX TrOCR
 *      quantized encoder/decoder + pure-Rust Hugging Face `tokenizers` WordPiece/BPE).
 *   3. Never guesses handwritten math, formulas, or equations into fake LaTeX.
 *   4. Honest download size notice (~65 MB verified Safetensors/ONNX assets cached in `cz-ai-models-v1`).
 *   5. Honest runtime backend: always reports `"wasm"` (CPU Rust/WASM in isolated Web Worker).
 */

import { AI_MODEL_MANIFEST } from "./ai/modelManifest";
import {
  extractBoundedRgba,
  getAiWorkerEpoch,
  runAiWorkerRequest,
  terminateAiWorker,
} from "./ai/aiWorkerClient";
import { EngineError } from "./engineError";
import type { OcrLineResult, OcrPageResult } from "./ocrEngines";

export const TROCR_MODEL_ID = AI_MODEL_MANIFEST["ocr-handwriting"].id;
export const TROCR_ESTIMATED_DOWNLOAD_MB = AI_MODEL_MANIFEST["ocr-handwriting"].estimatedMb;

let warmedWorkerEpoch: number | null = null;

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Handwriting OCR cancelled.", "AbortError");
  }
}

export async function isHandwritingModelLoaded(): Promise<boolean> {
  return warmedWorkerEpoch !== null && warmedWorkerEpoch === getAiWorkerEpoch();
}

export function getHandwritingBackend(): "webgpu" | "wasm" {
  return "wasm";
}

export async function unloadHandwritingModel(): Promise<void> {
  warmedWorkerEpoch = null;
  terminateAiWorker("Handwriting model unloaded");
}

export async function loadHandwritingPipeline(
  onProgress?: (progress: number, status: string) => void,
): Promise<null> {
  onProgress?.(0.1, "Ready to load verified TrOCR weights on first line recognition (Rust/WASM)...");
  return null;
}

/** Horizontal projection profile for detecting text line strips in a grayscale/RGBA image. */
export function detectTextLines(
  canvas: HTMLCanvasElement,
  opts: { threshold?: number; minLineHeight?: number } = {},
): Array<{ y: number; h: number }> {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx || canvas.width <= 0 || canvas.height <= 0) return [];

  const { width, height } = canvas;
  const imgData = ctx.getImageData(0, 0, width, height);
  const data = imgData.data;

  const rowDensity = new Float32Array(height);
  for (let y = 0; y < height; y++) {
    let darkCount = 0;
    const offset = y * width * 4;
    for (let x = 0; x < width; x++) {
      const idx = offset + x * 4;
      const luma =
        0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
      if (luma < 200 && data[idx + 3] > 64) {
        darkCount++;
      }
    }
    rowDensity[y] = darkCount / width;
  }

  const lines: Array<{ y: number; h: number }> = [];
  const threshold = opts.threshold ?? 0.02;
  const minLineHeight = opts.minLineHeight ?? 12;
  let inLine = false;
  let startY = 0;

  for (let y = 0; y < height; y++) {
    if (rowDensity[y] >= threshold) {
      if (!inLine) {
        inLine = true;
        startY = y;
      }
    } else if (inLine) {
      inLine = false;
      const lineH = y - startY;
      if (lineH >= minLineHeight) {
        const top = Math.max(0, startY - 3);
        lines.push({
          y: top,
          h: Math.min(height - top, lineH + 6),
        });
      }
    }
  }

  if (inLine && height - startY >= minLineHeight) {
    lines.push({ y: startY, h: height - startY });
  }

  return lines;
}

function canvasHasDarkInk(canvas: HTMLCanvasElement): boolean {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx || canvas.width <= 0 || canvas.height <= 0) return false;
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  for (let i = 0; i < data.length; i += 4) {
    const luma = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    if (luma < 200 && data[i + 3] > 64) {
      return true;
    }
  }
  return false;
}

/** Run handwriting OCR over an image canvas in isolated Rust/WASM TrOCR worker. */
export async function runHandwritingOcr(
  canvas: HTMLCanvasElement,
  options: {
    onProgress?: (progress: number, status: string) => void;
    signal?: AbortSignal;
  } = {},
): Promise<OcrPageResult> {
  throwIfAborted(options.signal);
  const startTime = performance.now();
  let lineBands = detectTextLines(canvas);
  const warnings: string[] = [
    "Handwriting recognition scoped to English text only (Rust/WASM TrOCR). Formulas and technical notation preserved visually.",
  ];
  if (lineBands.length === 0) {
    if (canvas.width <= 0 || canvas.height <= 0 || !canvasHasDarkInk(canvas)) {
      options.onProgress?.(1.0, "No handwriting detected on blank page.");
      return {
        text: "",
        confidence: 0,
        lines: [],
        engineId: "trocr",
        language: "eng",
        profile: "handwriting",
        warnings,
        executionTimeMs: Math.round(performance.now() - startTime),
      };
    }
    // Retry segmentation with relaxed thresholds for short or sparse handwriting lines.
    lineBands = detectTextLines(canvas, { threshold: 0.003, minLineHeight: 4 });
    if (
      lineBands.length === 0 ||
      (canvas.height > 160 && lineBands.length === 1 && lineBands[0].h >= canvas.height * 0.9)
    ) {
      warnings.push(
        "Handwriting ink was detected, but individual text lines could not be segmented; skipped full-page single-line TrOCR recognition.",
      );
      options.onProgress?.(1.0, "Could not segment handwriting lines.");
      return {
        text: "",
        confidence: 0,
        lines: [],
        engineId: "trocr",
        language: "eng",
        profile: "handwriting",
        warnings,
        executionTimeMs: Math.round(performance.now() - startTime),
      };
    }
  }
  const lines: OcrLineResult[] = [];
  const fullTextPieces: string[] = [];

  let succeededLines = 0;
  let lastLineError: unknown = null;
  const totalLines = lineBands.length;
  for (let i = 0; i < totalLines; i++) {
    throwIfAborted(options.signal);
    const band = lineBands[i];
    options.onProgress?.(
      i / totalLines,
      `Recognising handwriting line ${i + 1} of ${totalLines}...`,
    );

    const lineCanvas = document.createElement("canvas");
    lineCanvas.width = canvas.width;
    lineCanvas.height = band.h;
    try {
      const lineCtx = lineCanvas.getContext("2d", { willReadFrequently: true });
      if (!lineCtx) {
        throw new Error("Could not initialize 2D canvas context for handwriting line crop.");
      }
      lineCtx.drawImage(
        canvas,
        0,
        band.y,
        canvas.width,
        band.h,
        0,
        0,
        canvas.width,
        band.h,
      );

      const { rgba, width, height } = await extractBoundedRgba(lineCanvas, 1024);
      throwIfAborted(options.signal);
      const buf = rgba.buffer.slice(rgba.byteOffset, rgba.byteOffset + rgba.byteLength) as ArrayBuffer;
      const text = await runAiWorkerRequest<string>(
        (id) => ({ id, op: "trocr-line", rgba: buf, width, height }),
        {
          transfer: [buf],
          signal: options.signal,
          onProgress: (pct, note) => {
            options.onProgress?.((i + pct / 100) / totalLines, note);
          },
        },
      );
      succeededLines += 1;
      warmedWorkerEpoch = getAiWorkerEpoch();
      const cleanText = text.trim();
      if (cleanText) {
        fullTextPieces.push(cleanText);
        // TrOCR returns decoded text only (no calibrated confidence or word boxes).
        // Never fabricate numeric confidence scores or zero-width word geometry.
        lines.push({
          text: cleanText,
          confidence: null,
          confidenceUnavailable: true,
          bbox: { x: 0, y: band.y, w: canvas.width, h: band.h },
          words: [],
        });
      }
    } catch (err) {
      if (
        options.signal?.aborted ||
        isAbortError(err) ||
        (err instanceof EngineError && /cancelled|aborted/i.test(err.message))
      ) {
        throw err;
      }
      lastLineError = err;
      warnings.push(`Line ${i + 1} extraction failed: ${(err as Error).message}`);
    } finally {
      lineCanvas.width = 0;
      lineCanvas.height = 0;
    }
  }

  if (succeededLines === 0 && lastLineError !== null) {
    throw lastLineError instanceof Error
      ? lastLineError
      : new EngineError(String(lastLineError), "ai");
  }

  options.onProgress?.(1.0, "Handwriting recognition complete.");

  return {
    text: fullTextPieces.join("\n"),
    confidence: null,
    confidenceUnavailable: true,
    lines,
    engineId: "trocr",
    language: "eng",
    profile: "handwriting",
    warnings,
    executionTimeMs: Math.round(performance.now() - startTime),
  };
}
