/**
 * aiEngine.ts — Local, in-browser image understanding powered by self-hosted Rust/WASM.
 *
 * Neural classification runs inside an isolated same-origin Web Worker (`aiWorker.ts`)
 * executing `compressz_ai_classify.wasm` (RTen pure-Rust ONNX for MobileNetV2-q8 and
 * Hugging Face Candle for ViT-Base Safetensors) with commit-pinned weights verified
 * against SHA-256 checksums before loading.
 *
 * Honest backend reporting:
 *   - Neural classifier inference runs in CPU Rust/WASM (`backend: "wasm"`).
 *   - WebGPU is reserved for explicit WGSL compute post-processing in `Vision Lab`
 *     when enabled by settings and supported by hardware.
 */

import { decodeImageBitmap } from "./imageDecode";
import { getSettings, resolveExecutionProfile } from "./settings";
import { toErrorMessage } from "./engineError";
import { AI_MODEL_MANIFEST } from "./ai/modelManifest";
import {
  extractBoundedRgba,
  getAiWorkerEpoch,
  runAiWorkerRequest,
  terminateAiWorker,
} from "./ai/aiWorkerClient";
import { EngineError } from "./engineError";
import {
  acquireWebGpuDevice,
  disposeWebGpuKernels,
  hasWebGpuNavigator,
} from "./ai/webgpuKernels";
import type { EngineWarning } from "./types";

export type AiModelTier = "efficient" | "powerful";
export type AiBackend = "webgpu" | "wasm";

const MODEL_IDS: Record<AiModelTier, string> = {
  efficient: AI_MODEL_MANIFEST["classify-efficient"].id,
  powerful: AI_MODEL_MANIFEST["classify-powerful"].id,
};

/** Model ID shown in diagnostics — keep this in sync with MODEL_IDS. */
export function aiModelId(tier: AiModelTier): string {
  return MODEL_IDS[tier];
}

export interface AiTag {
  label: string;
  score: number; // 0..1
}

export interface ContentGuess {
  contentType: "photo" | "graphic";
  suggestedFormat: "image/webp" | "image/png";
  suggestedQuality: number;
  reason: string;
}

export interface SmartAnalysis {
  file: File;
  tag: AiTag | null;
  content: ContentGuess;
}

// ── Capability check ─────────────────────────────────────────

export function aiSupported(): boolean {
  return typeof WebAssembly !== "undefined";
}

export function hasWebGpuApi(): boolean {
  return hasWebGpuNavigator();
}

let _webgpuProbe: Promise<boolean> | null = null;

async function canUseWebGpu(): Promise<boolean> {
  if (!hasWebGpuApi()) return false;
  if (!_webgpuProbe) {
    _webgpuProbe = (async () => {
      const dev = await acquireWebGpuDevice();
      return dev !== null;
    })();
  }
  return _webgpuProbe;
}

export async function probeWebGpu(): Promise<boolean> {
  return canUseWebGpu();
}

// ── Classifier state & test hook ─────────────────────────────

type Classifier = (
  input: File | string,
  opts?: { topk?: number; onProgress?: (pct: number, note: string) => void },
) => Promise<{ label: string; score: number }[]>;

interface LoadedClassifierInfo {
  classifier: Classifier;
  backend: AiBackend;
  fallbackWarning: EngineWarning | null;
  confirmed: boolean;
  workerEpoch?: number;
}

const pipelines = new Map<AiModelTier, Promise<LoadedClassifierInfo>>();
const loadedBackends = new Map<AiModelTier, AiBackend>();
let _lastLoaded: { tier: AiModelTier; backend: AiBackend; workerEpoch?: number } | null = null;
let _lastFallbackWarning: EngineWarning | null = null;
let _modelGeneration = 0;

type PipelineLoader = (
  task: string,
  model: string,
  opts: Record<string, unknown>,
) => Promise<(input: unknown, opts?: unknown) => Promise<{ label: string; score: number }[]>>;

let _pipelineLoaderOverrideForTesting: PipelineLoader | null = null;

/** Test-only injection hook for offline getClassifier / getAiRuntimeInfo tests. */
export function setAiPipelineForTesting(fn: PipelineLoader | null): void {
  _pipelineLoaderOverrideForTesting = fn;
  _webgpuProbe = null;
}

/**
 * What the last successful model load actually used. Null until a model has
 * loaded in this session; never claims "WebGPU" when WASM ran.
 */
export function getAiRuntimeInfo(): {
  tier: AiModelTier;
  model: string;
  backend: AiBackend;
  lastFallbackWarning?: EngineWarning;
} | null {
  if (!_lastLoaded) return null;
  if (_lastLoaded.workerEpoch !== undefined && _lastLoaded.workerEpoch !== getAiWorkerEpoch()) {
    return null;
  }
  return {
    tier: _lastLoaded.tier,
    model: MODEL_IDS[_lastLoaded.tier],
    backend: _lastLoaded.backend,
    ...(_lastFallbackWarning ? { lastFallbackWarning: _lastFallbackWarning } : {}),
  };
}

interface LoadAttempt {
  backend: AiBackend;
  dtype?: "q8" | "fp16" | "fp32";
}

async function loadTestOverrideClassifier(
  tier: AiModelTier,
  attempts: LoadAttempt[],
  warnOnWasmFallback: boolean,
  unavailableDetail: string | undefined,
  onProgress: ((pct: number, note: string) => void) | undefined,
  pipeline: PipelineLoader,
): Promise<LoadedClassifierInfo> {
  let lastError: unknown = null;
  let webGpuError: unknown = null;

  for (const attempt of attempts) {
    try {
      onProgress?.(
        0,
        attempt.backend === "webgpu" ? "Loading model on WebGPU…" : "Loading model on WASM…",
      );
      const clf = await pipeline("image-classification", MODEL_IDS[tier], {
        device: attempt.backend,
        ...(attempt.dtype ? { dtype: attempt.dtype } : {}),
      });
      loadedBackends.set(tier, attempt.backend);
      let fallbackWarning: EngineWarning | null = null;
      if (warnOnWasmFallback && attempt.backend === "wasm") {
        const detail = webGpuError
          ? toErrorMessage(webGpuError, "WebGPU unavailable")
          : unavailableDetail;
        fallbackWarning = {
          code: "ai-webgpu-wasm-fallback",
          engine: "ai",
          severity: "warn",
          message: "WebGPU AI inference failed; fell back to CPU/WASM execution.",
          ...(detail ? { detail } : {}),
        };
      }
      _lastLoaded = { tier, backend: attempt.backend };
      _lastFallbackWarning = fallbackWarning;
      onProgress?.(100, "Ready");
      return {
        classifier: (async (input, opts) => {
          const url = typeof input === "string" ? input : URL.createObjectURL(input);
          try {
            return await clf(url, opts);
          } finally {
            if (typeof input !== "string") URL.revokeObjectURL(url);
          }
        }) as Classifier,
        backend: attempt.backend,
        fallbackWarning,
        confirmed: true,
      };
    } catch (err) {
      lastError = err;
      if (attempt.backend === "webgpu" && !webGpuError) {
        webGpuError = err;
      }
      console.warn(
        `[ai] ${tier} model failed on ${attempt.backend}${attempt.dtype ? ` (${attempt.dtype})` : ""}, trying next backend:`,
        err,
      );
    }
  }
  throw lastError ?? new Error("No usable AI backend");
}

async function getClassifier(
  tier: AiModelTier,
  onProgress?: (pct: number, note: string) => void,
): Promise<Classifier> {
  let p = pipelines.get(tier);
  if (!p) {
    const capturedGen = _modelGeneration;
    p = (async (): Promise<LoadedClassifierInfo> => {
      let preference: "auto" | "webgpu" | "wasm" = "auto";
      let resolvedBackend: "webgpu" | "wasm" = "wasm";
      try {
        const s = getSettings();
        preference = s.ai.backend ?? "auto";
        resolvedBackend = resolveExecutionProfile(s).aiBackendPreference;
      } catch {
        /* settings unavailable (test/SSR) — fall back to conservative WASM */
      }

      if (_pipelineLoaderOverrideForTesting) {
        const canWebGpu = resolvedBackend !== "wasm" && (await canUseWebGpu());
        if (capturedGen !== _modelGeneration) {
          throw new EngineError("AI models were unloaded.", "ai");
        }
        const attempts: LoadAttempt[] = canWebGpu
          ? [
              { backend: "webgpu", dtype: "fp16" },
              { backend: "webgpu", dtype: "fp32" },
              { backend: "wasm", dtype: "q8" },
              { backend: "wasm" },
            ]
          : [
              { backend: "wasm", dtype: "q8" },
              { backend: "wasm" },
            ];
        const warnOnWasmFallback = preference === "webgpu" || canWebGpu;
        const unavailableDetail =
          preference === "webgpu" && !canWebGpu
            ? "WebGPU adapter or device unavailable"
            : undefined;
        return loadTestOverrideClassifier(
          tier,
          attempts,
          warnOnWasmFallback,
          unavailableDetail,
          onProgress,
          _pipelineLoaderOverrideForTesting,
        );
      }

      let fallbackWarning: EngineWarning | null = null;
      if (preference === "webgpu") {
        const canWebGpu = await canUseWebGpu();
        if (capturedGen !== _modelGeneration) {
          throw new EngineError("AI models were unloaded.", "ai");
        }
        fallbackWarning = canWebGpu
          ? {
              code: "ai-webgpu-wasm-fallback",
              engine: "ai",
              severity: "info",
              message:
                "Image classification ran in isolated Rust/WASM by design rather than WebGPU.",
              detail: `Using self-hosted Rust/WASM (${tier === "efficient" ? "RTen ONNX" : "Candle Safetensors"})`,
            }
          : {
              code: "ai-webgpu-wasm-fallback",
              engine: "ai",
              severity: "warn",
              message: "WebGPU is unavailable on this device; image classification ran in CPU/WASM.",
              detail: "WebGPU adapter or device unavailable",
            };
      }

      const classifier: Classifier = async (input, opts) => {
        if (capturedGen !== _modelGeneration) {
          throw new EngineError("AI models were unloaded.", "ai");
        }
        const { rgba, width, height } = await extractBoundedRgba(input, 384);
        if (capturedGen !== _modelGeneration) {
          throw new EngineError("AI models were unloaded while preparing classification.", "ai");
        }
        const buf = rgba.buffer.slice(rgba.byteOffset, rgba.byteOffset + rgba.byteLength) as ArrayBuffer;
        const result = await runAiWorkerRequest<{ label: string; score: number }[]>(
          (id) => ({
            id,
            op: "classify",
            tier,
            rgba: buf,
            width,
            height,
            topk: opts?.topk ?? 1,
          }),
          { transfer: [buf], onProgress: opts?.onProgress ?? onProgress },
        );
        if (capturedGen === _modelGeneration) {
          const workerEpoch = getAiWorkerEpoch();
          loadedBackends.set(tier, "wasm");
          _lastLoaded = { tier, backend: "wasm", workerEpoch };
          _lastFallbackWarning = fallbackWarning;
        }
        return result;
      };

      return {
        classifier,
        backend: "wasm",
        fallbackWarning,
        confirmed: false,
      };
    })();

    p.catch(() => {
      if (pipelines.get(tier) === p) pipelines.delete(tier);
      if (capturedGen === _modelGeneration) {
        loadedBackends.delete(tier);
        if (_lastLoaded?.tier === tier) {
          _lastLoaded = null;
          _lastFallbackWarning = null;
        }
      }
    });
    pipelines.set(tier, p);
  }

  const loaded = await p;
  if (loaded.confirmed && pipelines.get(tier) === p) {
    _lastLoaded = { tier, backend: loaded.backend };
    _lastFallbackWarning = loaded.fallbackWarning;
  }
  return loaded.classifier;
}

/** Drop cached pipelines and release the isolated AI worker + GPU buffers. */
export function unloadModels() {
  _modelGeneration += 1;
  pipelines.clear();
  loadedBackends.clear();
  _lastLoaded = null;
  _lastFallbackWarning = null;
  _webgpuProbe = null;
  disposeWebGpuKernels();
  terminateAiWorker("AI models unloaded");
}

// ── Classification ────────────────────────────────────────────

export async function classifyImage(
  file: File,
  tier: AiModelTier,
  onProgress?: (pct: number, note: string) => void,
): Promise<AiTag | null> {
  try {
    const clf = await getClassifier(tier, onProgress);
    const out = await clf(file, { topk: 1, onProgress });
    if (!out?.length) return null;
    return { label: cleanLabel(out[0].label), score: out[0].score };
  } catch {
    return null;
  }
}

function cleanLabel(raw: string): string {
  const first = raw.split(",")[0].trim();
  return first.replace(/\b\w/g, (c) => c.toUpperCase());
}

// ── Content-type heuristic (no model — pure canvas analysis) ──

export async function guessContentType(file: File): Promise<ContentGuess> {
  try {
    const bmp = await decodeImageBitmap(file);
    const size = 64;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    let data: Uint8ClampedArray;
    try {
      const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
      ctx.drawImage(bmp, 0, 0, size, size);
      data = ctx.getImageData(0, 0, size, size).data;
    } finally {
      bmp.close?.();
      canvas.width = 0;
      canvas.height = 0;
    }

    let gradSum = 0,
      gradCount = 0;
    const colors = new Set<number>();
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const i = (y * size + x) * 4;
        const r = data[i],
          g = data[i + 1],
          b = data[i + 2];
        colors.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
        if (x < size - 1) {
          const j = i + 4;
          gradSum +=
            Math.abs(r - data[j]) +
            Math.abs(g - data[j + 1]) +
            Math.abs(b - data[j + 2]);
          gradCount++;
        }
      }
    }
    const avgGrad = gradSum / Math.max(1, gradCount);
    const uniqueColors = colors.size;

    const isGraphic = avgGrad < 10 || uniqueColors < 40;
    return isGraphic
      ? {
          contentType: "graphic",
          suggestedFormat: "image/png",
          suggestedQuality: 95,
          reason:
            "Flat colour regions and a small palette — looks like a screenshot, illustration, or document, so lossless-leaning PNG tends to hold up better than a lossy re-encode.",
        }
      : {
          contentType: "photo",
          suggestedFormat: "image/webp",
          suggestedQuality: 80,
          reason:
            "Continuous tonal variation typical of a photo — WebP at moderate quality usually gives the best size-for-quality trade-off.",
        };
  } catch {
    return {
      contentType: "photo",
      suggestedFormat: "image/webp",
      suggestedQuality: 82,
      reason:
        "Could not analyse the image — using the general-purpose default.",
    };
  }
}

// ── Batch orchestration ────────────────────────────────────────

export async function smartAnalyze(
  files: File[],
  tier: AiModelTier,
  onProgress?: (done: number, total: number, note: string) => void,
): Promise<SmartAnalysis[]> {
  const out: SmartAnalysis[] = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    onProgress?.(i, files.length, `Analysing ${file.name}…`);
    const [tag, content] = await Promise.all([
      classifyImage(file, tier, (pct, note) =>
        onProgress?.(
          i,
          files.length,
          pct < 100 ? note : `Analysing ${file.name}…`,
        ),
      ),
      guessContentType(file),
    ]);
    out.push({ file, tag, content });
  }
  onProgress?.(files.length, files.length, "Done");
  return out;
}

export function sortByPredictedLabel(
  files: File[],
  analysis: SmartAnalysis[],
): File[] {
  const labelOf = new Map(
    analysis.map((a) => [a.file, a.tag?.label ?? null]),
  );
  return files
    .slice()
    .sort((a, b) => {
      const la = labelOf.get(a) ?? null;
      const lb = labelOf.get(b) ?? null;
      if (la === null && lb !== null) return 1;
      if (la !== null && lb === null) return -1;
      return (la ?? a.name).localeCompare(lb ?? b.name);
    });
}
