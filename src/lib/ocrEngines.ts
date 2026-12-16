/**
 * ocrEngines.ts — Unified OCR engine adapters and recognition contracts.
 *
 * Distinguishes:
 *   - Native PDF text extraction (always tried first for digital PDFs)
 *   - Printed-text OCR (Tesseract.js 5 LSTM default, optional experimental PaddleOCR PP-OCRv3)
 *   - Handwriting recognition (TrOCR candidate via ocrHandwriting.ts)
 *
 * Core principles:
 *   - Never invent confidence scores. Only include confidence when reported by the engine.
 *   - Disclose engine, version, and language capabilities honestly.
 *   - Single-page sequential processing to prevent browser tab crashes.
 *   - Clean release of workers, canvases, and buffers on cancellation/completion.
 */

import { EngineError, toErrorMessage } from "./engineError";
import { beginEngineWarmup, endEngineWarmup, updateEngineWarmup } from "./engineWarmup";
import { applyScriptSri, fetchVerifiedBlobUrl } from "./cdnIntegrity";
import { isPagesProxyActive, probePagesProxy, toPagesCdnUrl } from "./cfCdn";
import { supportsWasmSimd } from "./browserProfile";
import { resolveExecutionProfile } from "./settings";
import { extractBoundedRgba, runAiWorkerRequest } from "./ai/aiWorkerClient";
import type { EngineWarning } from "./types";

export type OcrProfile = "auto" | "printed" | "handwriting" | "mixed";
export type OcrEngineId = "auto" | "tesseract" | "paddle" | "trocr";
export type OcrEngine = OcrEngineId;

export type OcrLanguage =
  | "auto"
  | "eng"
  | "fra"
  | "deu"
  | "spa"
  | "ita"
  | "por"
  | "rus"
  | "nld"
  | "pol"
  | "swe"
  | "nor"
  | "dan"
  | "fin"
  | "tur"
  | "chi_sim"
  | "chi_tra"
  | "jpn"
  | "kor"
  | "ara"
  | "hin"
  | "ben";

export interface OcrWordBox {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  confidence: number;
}

export interface OcrLineResult {
  text: string;
  confidence: number;
  bbox: { x: number; y: number; w: number; h: number };
  words: OcrWordBox[];
}

export interface OcrPageResult {
  text: string;
  confidence: number;
  lines: OcrLineResult[];
  engineId: OcrEngineId;
  language: OcrLanguage;
  profile: OcrProfile;
  warnings?: string[];
  engineWarnings?: EngineWarning[];
  executionTimeMs?: number;
}

// ── CDN URLs (lazy-loaded) ──────────────────────────────────
export const TESS_UMD =
  "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
export const TESS_CORE =
  "https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0/tesseract-core-simd-lstm.wasm.js";
export const TESS_CORE_NOSIMD =
  "https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0/tesseract-core-lstm.wasm.js";
export const TESS_LANGS = "https://tessdata.projectnaptha.com/4.0.0";
export const TESS_WKR =
  "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js";

// Validated languages per engine
export const TESSERACT_LANGUAGES: ReadonlySet<OcrLanguage> = new Set([
  "auto",
  "eng",
  "fra",
  "deu",
  "spa",
  "ita",
  "por",
  "rus",
  "nld",
  "pol",
  "swe",
  "nor",
  "dan",
  "fin",
  "tur",
  "chi_sim",
  "chi_tra",
  "jpn",
  "kor",
  "ara",
  "hin",
  "ben",
]);

export const PADDLE_LANGUAGES: ReadonlySet<OcrLanguage> = new Set([
  "auto",
  "eng",
  "chi_sim",
  "chi_tra",
]);

/**
 * Checks whether an engine genuinely supports a given language code.
 */
export function isLanguageSupported(
  engine: OcrEngineId,
  lang: OcrLanguage,
): boolean {
  if (engine === "trocr") {
    // TrOCR small handwritten candidate is strictly validated for English
    return lang === "eng" || lang === "auto";
  }
  if (engine === "paddle") {
    return PADDLE_LANGUAGES.has(lang);
  }
  return TESSERACT_LANGUAGES.has(lang);
}

// Global cached Tesseract worker promise (singleton per active language)
let activeTessWorker: any = null;
let activeTessLang: string | null = null;
let activeTessPromise: Promise<unknown> | null = null;
let activeTessProgress: ((progress: number, status: string) => void) | undefined;
let activeTessUses = 0;
let activeTessBlobUrls: string[] = [];
let tessJobChain: Promise<void> = Promise.resolve();

function revokeBlobUrls(urls: readonly string[]): void {
  if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
  for (const u of urls) {
    if (u.startsWith("blob:")) {
      try {
        URL.revokeObjectURL(u);
      } catch {
        // Ignored
      }
    }
  }
}

function enqueueTessJob<T>(fn: () => Promise<T>): Promise<T> {
  const next = tessJobChain.then(fn, fn);
  tessJobChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function getTesseractWorkerInternal(
  lang: string,
  onProgress?: (progress: number, status: string) => void,
): Promise<any> {
  activeTessProgress = onProgress;
  beginEngineWarmup("tesseract", `Loading Tesseract OCR (${lang === "auto" ? "eng" : lang})…`, 15);
  try {
    const Tesseract = await loadTesseract();
    const targetLang = lang === "auto" ? "eng" : lang;

    if (activeTessWorker && activeTessLang === targetLang) {
      return activeTessWorker;
    }

    if (activeTessPromise && activeTessLang === targetLang) {
      return activeTessPromise;
    }

    const prevPromise = activeTessPromise;
    const initPromise = (async () => {
      if (prevPromise) {
        await prevPromise.catch(() => {});
      }

      if (activeTessWorker && activeTessLang === targetLang) {
        return activeTessWorker;
      }

      if (activeTessWorker) {
        try {
          await activeTessWorker.terminate();
        } catch {
          // Ignored
        }
        revokeBlobUrls(activeTessBlobUrls);
        activeTessBlobUrls = [];
        activeTessWorker = null;
        activeTessLang = null;
      }

      activeTessLang = targetLang;
      const rawCoreUrl = supportsWasmSimd() ? TESS_CORE : TESS_CORE_NOSIMD;
      let workerPath = TESS_WKR;
      let corePath = rawCoreUrl;
      const createdBlobUrls: string[] = [];
      if (typeof document !== "undefined" && typeof fetch === "function" && typeof Blob !== "undefined") {
        updateEngineWarmup("tesseract", 38, `Fetching verified Tesseract WASM core…`);
        const [wkrRes, coreRes] = await Promise.allSettled([
          fetchVerifiedBlobUrl(TESS_WKR, "text/javascript"),
          fetchVerifiedBlobUrl(rawCoreUrl, "text/javascript"),
        ]);
        if (wkrRes.status === "fulfilled") createdBlobUrls.push(wkrRes.value);
        if (coreRes.status === "fulfilled") createdBlobUrls.push(coreRes.value);
        if (wkrRes.status === "rejected" || coreRes.status === "rejected") {
          revokeBlobUrls(createdBlobUrls);
          throw wkrRes.status === "rejected"
            ? wkrRes.reason
            : (coreRes as PromiseRejectedResult).reason;
        }
        workerPath = wkrRes.value;
        // Tesseract's getCore checks `corePath.slice(-2) === 'js'` before loading the single core file.
        corePath = coreRes.value.endsWith(".js") ? coreRes.value : `${coreRes.value}#.js`;
      }
      let worker: any;
      try {
        updateEngineWarmup("tesseract", 70, `Initializing ${targetLang} LSTM language model…`);
        const langPath = isPagesProxyActive()
          ? (toPagesCdnUrl(TESS_LANGS) ?? TESS_LANGS)
          : TESS_LANGS;
        worker = await Tesseract.createWorker(targetLang, 1, {
          workerPath,
          corePath,
          workerBlobURL: false,
          langPath,
          logger: (m: any) => {
            if (m.status === "recognizing text" && typeof m.progress === "number") {
              activeTessProgress?.(m.progress, "Recognising printed text...");
            } else if (typeof m.status === "string") {
              activeTessProgress?.(0, m.status);
            }
          },
        });
      } catch (err) {
        revokeBlobUrls(createdBlobUrls);
        throw err;
      }

      activeTessBlobUrls = createdBlobUrls;
      activeTessWorker = worker;
      return worker;
    })();

    activeTessPromise = initPromise;
    try {
      return await initPromise;
    } catch (err) {
      if (activeTessPromise === initPromise) {
        activeTessLang = null;
      }
      throw err;
    } finally {
      if (activeTessPromise === initPromise) {
        activeTessPromise = null;
      }
    }
  } finally {
    endEngineWarmup("tesseract");
  }
}

export async function getTesseractWorker(
  lang: string,
  onProgress?: (progress: number, status: string) => void,
): Promise<any> {
  return enqueueTessJob(() => getTesseractWorkerInternal(lang, onProgress));
}

/** Release active Tesseract worker and memory once any in-flight recognition finishes. */
export async function terminateOcrWorkers(): Promise<void> {
  return enqueueTessJob(async () => {
    if (activeTessPromise) {
      await activeTessPromise.catch(() => {});
    }
    if (activeTessWorker && activeTessUses === 0) {
      try {
        await activeTessWorker.terminate();
      } catch {
        // Ignored
      }
      revokeBlobUrls(activeTessBlobUrls);
      activeTessBlobUrls = [];
      activeTessWorker = null;
      activeTessLang = null;
    }
  });
}

let tessLoadPromise: Promise<any> | null = null;
export function loadTesseract(): Promise<any> {
  if (typeof (window as any).Tesseract !== "undefined") {
    return Promise.resolve((window as any).Tesseract);
  }
  if (tessLoadPromise) return tessLoadPromise;

  tessLoadPromise = new Promise((resolve, reject) => {
    const attachScript = (srcUrl: string, allowProxyFallback: boolean) => {
      const s = document.createElement("script");
      applyScriptSri(s, TESS_UMD);
      s.src = srcUrl;
      const timer = setTimeout(() => {
        tessLoadPromise = null;
        s.remove();
        reject(new EngineError("Timed out loading Tesseract.js runtime from CDN", "tesseract"));
      }, 30_000);
      s.onload = () => {
        clearTimeout(timer);
        const lib = (window as any).Tesseract;
        if (!lib) {
          tessLoadPromise = null;
          reject(new EngineError("Tesseract.js global unavailable after script load", "tesseract"));
          return;
        }
        resolve(lib);
      };
      s.onerror = () => {
        clearTimeout(timer);
        s.remove();
        const proxyUrl = allowProxyFallback ? toPagesCdnUrl(TESS_UMD) : null;
        if (proxyUrl) {
          void probePagesProxy(TESS_UMD, { timeoutMs: 5_000 }).then(
            (active) => {
              if (active) {
                attachScript(proxyUrl, false);
                return;
              }
              tessLoadPromise = null;
              reject(new EngineError("Failed to load Tesseract.js runtime from CDN", "tesseract"));
            },
            () => {
              tessLoadPromise = null;
              reject(new EngineError("Timed out probing CDN proxy for Tesseract.js runtime", "tesseract"));
            },
          );
          return;
        }
        tessLoadPromise = null;
        reject(new EngineError("Failed to load Tesseract.js runtime from CDN", "tesseract"));
      };
      document.head.appendChild(s);
    };

    const initialSrc = isPagesProxyActive()
      ? (toPagesCdnUrl(TESS_UMD) ?? TESS_UMD)
      : TESS_UMD;
    attachScript(initialSrc, initialSrc === TESS_UMD);
  });
  return tessLoadPromise;
}

function appendLowConfidenceWarning(
  overallConfidence: number,
  lineCount: number,
  warnings: string[],
  engineWarnings: EngineWarning[],
): void {
  if (overallConfidence < 60 && lineCount > 0) {
    const msg = "Low OCR confidence detected; review page preview for fidelity.";
    warnings.push(msg);
    engineWarnings.push({
      code: "ocr-low-confidence",
      engine: "ocr",
      severity: "warn",
      message: msg,
      detail: `Page confidence: ${overallConfidence}%`,
    });
  }
}

async function extractBoundedOcrRgba(
  imageSource: HTMLCanvasElement | Blob | ImageData,
  requestedMaxEdge = 2048,
): Promise<{ rgba: Uint8ClampedArray; width: number; height: number; srcWidth: number; srcHeight: number }> {
  let profileCap = requestedMaxEdge;
  try {
    const bp = resolveExecutionProfile().browserProfile;
    const dpiScaledMax = Math.round((bp.wasm.ocrMaxRenderDpi / 300) * requestedMaxEdge);
    profileCap = Math.max(1024, Math.min(requestedMaxEdge, dpiScaledMax, bp.canvas.maxCanvasDim));
  } catch {
    // Non-browser environment fallback
  }
  const maxEdge = profileCap;
  if (typeof ImageData !== "undefined" && imageSource instanceof ImageData) {
    const srcWidth = imageSource.width;
    const srcHeight = imageSource.height;
    if (typeof OffscreenCanvas !== "undefined") {
      const srcCanvas = new OffscreenCanvas(srcWidth, srcHeight);
      const srcCtx = srcCanvas.getContext("2d", { willReadFrequently: true });
      if (srcCtx) {
        srcCtx.putImageData(imageSource, 0, 0);
        if (Math.max(srcWidth, srcHeight) <= maxEdge) {
          return { rgba: imageSource.data, width: srcWidth, height: srcHeight, srcWidth, srcHeight };
        }
        const scale = maxEdge / Math.max(srcWidth, srcHeight);
        const targetW = Math.max(1, Math.round(srcWidth * scale));
        const targetH = Math.max(1, Math.round(srcHeight * scale));
        const dstCanvas = new OffscreenCanvas(targetW, targetH);
        const dstCtx = dstCanvas.getContext("2d", { willReadFrequently: true });
        if (dstCtx) {
          dstCtx.drawImage(srcCanvas, 0, 0, targetW, targetH);
          const resized = dstCtx.getImageData(0, 0, targetW, targetH).data;
          return { rgba: resized, width: targetW, height: targetH, srcWidth, srcHeight };
        }
      }
    }
    if (typeof document !== "undefined") {
      const srcCanvas = document.createElement("canvas");
      srcCanvas.width = srcWidth;
      srcCanvas.height = srcHeight;
      try {
        const srcCtx = srcCanvas.getContext("2d", { willReadFrequently: true });
        if (srcCtx) {
          srcCtx.putImageData(imageSource, 0, 0);
          return await extractBoundedRgba(srcCanvas, maxEdge);
        }
      } finally {
        srcCanvas.width = 0;
        srcCanvas.height = 0;
      }
    }
    return { rgba: imageSource.data, width: srcWidth, height: srcHeight, srcWidth, srcHeight };
  }
  return extractBoundedRgba(imageSource as HTMLCanvasElement | Blob, maxEdge);
}

/**
 * Run printed text OCR on an image canvas or Blob using Tesseract.
 */
export async function runPrintedOcr(
  imageSource: HTMLCanvasElement | Blob | ImageData,
  options: {
    language?: OcrLanguage;
    symbolMode?: boolean;
    preferredEngine?: OcrEngineId;
    onProgress?: (progress: number, status: string) => void;
  } = {},
): Promise<OcrPageResult> {
  const startTime = performance.now();
  const baseLang =
    !options.language || options.language === "auto"
      ? "eng"
      : options.language;
  const warnings: string[] = [];
  const engineWarnings: EngineWarning[] = [];

  if (options.preferredEngine === "paddle") {
    const canTryRustPaddle =
      !options.symbolMode &&
      typeof Worker !== "undefined" &&
      PADDLE_LANGUAGES.has(baseLang);
    if (canTryRustPaddle) {
      try {
        options.onProgress?.(0.05, "Running Rust/WASM PaddleOCR PP-OCRv4...");
        const extracted = await extractBoundedOcrRgba(imageSource, 2048);
        const { rgba, width, height, srcWidth, srcHeight } = extracted;
        const buf = rgba.buffer.slice(rgba.byteOffset, rgba.byteOffset + rgba.byteLength) as ArrayBuffer;
        const paddleLang = baseLang === "eng" ? "eng" : "chi";
        const paddleRes = await runAiWorkerRequest<{
          lines: Array<{
            text: string;
            confidence: number;
            bbox: { x: number; y: number; w: number; h: number };
          }>;
          text: string;
        }>(
          (id) => ({ id, op: "paddle-ocr", language: paddleLang, rgba: buf, width, height }),
          {
            transfer: [buf],
            onProgress: (pct, note) => options.onProgress?.(pct / 100, note),
          },
        );
        const sx = width > 0 ? srcWidth / width : 1;
        const sy = height > 0 ? srcHeight / height : 1;
        const mappedLines: OcrLineResult[] = paddleRes.lines.map((l) => {
          const scaledBbox = {
            x: Math.round(l.bbox.x * sx),
            y: Math.round(l.bbox.y * sy),
            w: Math.max(1, Math.round(l.bbox.w * sx)),
            h: Math.max(1, Math.round(l.bbox.h * sy)),
          };
          const tokens = l.text.split(/\s+/).filter(Boolean);
          const totalChars = tokens.reduce((sum, t) => sum + t.length, 0);
          let cursorX = scaledBbox.x;
          const words: OcrWordBox[] = tokens.map((word, idx) => {
            const remainingW = Math.max(1, scaledBbox.x + scaledBbox.w - cursorX);
            const wordW =
              idx === tokens.length - 1
                ? remainingW
                : Math.max(1, Math.round((word.length / Math.max(1, totalChars)) * scaledBbox.w));
            const box: OcrWordBox = {
              text: word,
              x: Math.round(cursorX),
              y: scaledBbox.y,
              w: wordW,
              h: scaledBbox.h,
              confidence: l.confidence,
            };
            cursorX += wordW;
            return box;
          });
          return {
            text: l.text,
            confidence: l.confidence,
            bbox: scaledBbox,
            words,
          };
        });
        const avgConf = mappedLines.length > 0
          ? Math.round(mappedLines.reduce((s, l) => s + l.confidence, 0) / mappedLines.length)
          : 0;
        appendLowConfidenceWarning(avgConf, mappedLines.length, warnings, engineWarnings);
        return {
          text: paddleRes.text,
          confidence: avgConf,
          lines: mappedLines,
          engineId: "paddle",
          language: options.language ?? "eng",
          profile: "printed",
          ...(warnings.length > 0 ? { warnings } : {}),
          ...(engineWarnings.length > 0 ? { engineWarnings } : {}),
          executionTimeMs: Math.round(performance.now() - startTime),
        };
      } catch (err) {
        const msg = `Rust PaddleOCR fallback to Tesseract: ${toErrorMessage(err, "unavailable")}`;
        warnings.push(msg);
        engineWarnings.push({
          code: "paddle-fallback-tesseract",
          engine: "ocr",
          severity: "warn",
          message: msg,
        });
      }
    } else {
      const msg = "PaddleOCR PP-OCRv4 unavailable for this configuration; ran Tesseract OCR instead.";
      warnings.push(msg);
      engineWarnings.push({
        code: "paddle-fallback-tesseract",
        engine: "ocr",
        severity: "warn",
        message: msg,
      });
    }
  }

  const lang = options.symbolMode ? `${baseLang}+equ` : (options.language ?? "eng");

  const result = await enqueueTessJob(async () => {
    activeTessUses++;
    try {
      const worker = await getTesseractWorkerInternal(lang, options.onProgress);
      activeTessProgress = options.onProgress;
      return await worker.recognize(imageSource);
    } catch (err) {
      if (err instanceof EngineError) throw err;
      throw new EngineError(
        `Tesseract failed to recognise text: ${toErrorMessage(err, "engine error")}`,
        "tesseract",
      );
    } finally {
      activeTessUses = Math.max(0, activeTessUses - 1);
      if (activeTessProgress === options.onProgress) {
        activeTessProgress = undefined;
      }
    }
  });

  const lines: OcrLineResult[] = [];

  const rawLines = result.data?.lines ?? [];
  for (const l of rawLines) {
    const words: OcrWordBox[] = (l.words ?? []).map((w: any) => ({
      text: w.text?.trim() ?? "",
      x: w.bbox?.x0 ?? 0,
      y: w.bbox?.y0 ?? 0,
      w: (w.bbox?.x1 ?? 0) - (w.bbox?.x0 ?? 0),
      h: (w.bbox?.y1 ?? 0) - (w.bbox?.y0 ?? 0),
      confidence: Math.round(w.confidence ?? 0),
    }));

    lines.push({
      text: l.text?.trim() ?? "",
      confidence: Math.round(l.confidence ?? 0),
      bbox: {
        x: l.bbox?.x0 ?? 0,
        y: l.bbox?.y0 ?? 0,
        w: (l.bbox?.x1 ?? 0) - (l.bbox?.x0 ?? 0),
        h: (l.bbox?.y1 ?? 0) - (l.bbox?.y0 ?? 0),
      },
      words,
    });
  }

  const overallConfidence = Math.round(result.data?.confidence ?? 0);
  appendLowConfidenceWarning(overallConfidence, lines.length, warnings, engineWarnings);

  return {
    text: result.data?.text?.trim() ?? "",
    confidence: overallConfidence,
    lines,
    engineId: "tesseract",
    language: (options.language ?? "eng"),
    profile: "printed",
    warnings: warnings.length > 0 ? warnings : undefined,
    ...(engineWarnings.length > 0 ? { engineWarnings } : {}),
    executionTimeMs: Math.round(performance.now() - startTime),
  };
}
