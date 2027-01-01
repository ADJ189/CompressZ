/**
 * aiWorkerClient.ts — Watchdog-guarded, cancellable main-thread bridge to `aiWorker.ts`.
 *
 * Isolates all AI WASM execution and Hugging Face network downloads inside a single
 * same-origin Web Worker. Supports per-call timeouts, AbortSignal worker termination,
 * progress forwarding, and browser-profile-bounded RGBA image extraction.
 */

import { clampCanvasDimensions } from "../browserProfile";
import { EngineError } from "../engineError";
import { decodeImageBitmap } from "../imageDecode";
import { resolveExecutionProfile } from "../settings";
import type { AiWorkerRequest } from "./aiWorker";

const DEFAULT_AI_TIMEOUT_MS = 180_000;
const MAX_DOWNLOAD_TIMEOUT_MS = 600_000;

interface QueuedJob {
  id: string;
  req: AiWorkerRequest;
  transfer: Transferable[];
  timeoutMs: number;
  signal?: AbortSignal;
  onProgress?: (pct: number, note: string) => void;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  settled: boolean;
  stallTimer: ReturnType<typeof setTimeout> | null;
  overallTimer: ReturnType<typeof setTimeout> | null;
  inferenceTimer: ReturnType<typeof setTimeout> | null;
  onAbort?: () => void;
}

let _worker: Worker | null = null;
let _workerEpoch = 0;
let _activeJob: QueuedJob | null = null;
const _queue: QueuedJob[] = [];
let _reqSeq = 0;

/** Monotonically incremented whenever the underlying AI worker is terminated or replaced. */
export function getAiWorkerEpoch(): number {
  return _workerEpoch;
}

function clearJobTimers(job: QueuedJob): void {
  if (job.stallTimer !== null) {
    clearTimeout(job.stallTimer);
    job.stallTimer = null;
  }
  if (job.overallTimer !== null) {
    clearTimeout(job.overallTimer);
    job.overallTimer = null;
  }
  if (job.inferenceTimer !== null) {
    clearTimeout(job.inferenceTimer);
    job.inferenceTimer = null;
  }
}

function detachAbortListener(job: QueuedJob): void {
  if (job.signal && job.onAbort) {
    job.signal.removeEventListener("abort", job.onAbort);
    job.onAbort = undefined;
  }
}

function settleJob(job: QueuedJob, err: unknown | null, result?: unknown): void {
  if (job.settled) return;
  job.settled = true;
  clearJobTimers(job);
  detachAbortListener(job);
  if (_activeJob === job) {
    _activeJob = null;
  } else {
    const idx = _queue.indexOf(job);
    if (idx !== -1) _queue.splice(idx, 1);
  }
  if (err !== null) {
    job.reject(err);
  } else {
    job.resolve(result);
  }
}

function resetWorkerOnly(): void {
  if (_worker) {
    try {
      _worker.terminate();
    } catch {
      /* ignore */
    }
    _worker = null;
  }
  _workerEpoch += 1;
}

function failActiveJobAndRotateWorker(reason: string): void {
  const active = _activeJob;
  resetWorkerOnly();
  if (active) {
    settleJob(active, new EngineError(reason, "ai"));
  }
  pumpQueue();
}

export function terminateAiWorker(reason = "AI worker terminated"): void {
  const active = _activeJob;
  const queued = _queue.splice(0, _queue.length);
  resetWorkerOnly();
  if (active) {
    settleJob(active, new EngineError(reason, "ai"));
  }
  for (const job of queued) {
    settleJob(job, new EngineError(reason, "ai"));
  }
}

function startInferenceWatchdog(job: QueuedJob): void {
  if (job.settled || job.inferenceTimer !== null) return;
  if (job.stallTimer !== null) {
    clearTimeout(job.stallTimer);
    job.stallTimer = null;
  }
  if (job.overallTimer !== null) {
    clearTimeout(job.overallTimer);
    job.overallTimer = null;
  }
  job.inferenceTimer = setTimeout(() => {
    if (_activeJob === job && !job.settled) {
      failActiveJobAndRotateWorker(`AI worker timed out after ${Math.round(job.timeoutMs / 1000)}s.`);
    }
  }, job.timeoutMs);
}

function armDownloadWatchdog(job: QueuedJob): void {
  if (job.settled || job.inferenceTimer !== null) return;
  if (job.stallTimer !== null) {
    clearTimeout(job.stallTimer);
  }
  job.stallTimer = setTimeout(() => {
    if (_activeJob === job && !job.settled) {
      failActiveJobAndRotateWorker(`AI worker timed out after ${Math.round(job.timeoutMs / 1000)}s.`);
    }
  }, job.timeoutMs);

  if (job.overallTimer === null) {
    const overallMs = Math.max(job.timeoutMs, MAX_DOWNLOAD_TIMEOUT_MS);
    job.overallTimer = setTimeout(() => {
      if (_activeJob === job && !job.settled) {
        failActiveJobAndRotateWorker(`AI model download timed out after ${Math.round(overallMs / 1000)}s.`);
      }
    }, overallMs);
  }
}

function getOrSpawnWorker(): Worker {
  if (typeof Worker === "undefined") {
    throw new EngineError("Web Workers are unavailable in this runtime for AI inference.", "ai");
  }
  if (_worker) return _worker;

  const worker = new Worker(new URL("./aiWorker.ts", import.meta.url), { type: "module" });
  worker.onmessage = (
    ev: MessageEvent<{
      type: string;
      id: string;
      ok?: boolean;
      result?: unknown;
      error?: string;
      pct?: number;
      note?: string;
      phase?: "download" | "inference";
    }>,
  ) => {
    const msg = ev.data;
    if (!msg || !msg.id) return;
    const job = _activeJob;
    if (!job || job.id !== msg.id) return;
    if (msg.type === "progress") {
      if (msg.phase === "inference") {
        startInferenceWatchdog(job);
      } else {
        armDownloadWatchdog(job);
      }
      job.onProgress?.(msg.pct ?? 0, msg.note ?? "");
      return;
    }
    if (msg.type === "result") {
      if (msg.ok) {
        settleJob(job, null, msg.result);
      } else {
        settleJob(job, new EngineError(msg.error || "AI inference failed in worker.", "ai"));
      }
      pumpQueue();
    }
  };
  worker.onerror = (ev) => {
    if (_worker !== worker) return;
    const errMsg = ev?.message || "AI Web Worker crashed unexpectedly.";
    failActiveJobAndRotateWorker(errMsg);
  };
  worker.onmessageerror = () => {
    if (_worker !== worker) return;
    failActiveJobAndRotateWorker("AI Web Worker returned an undeserializable message.");
  };
  _worker = worker;
  return worker;
}

function pumpQueue(): void {
  if (_activeJob || _queue.length === 0) return;
  const next = _queue.shift()!;
  if (next.settled) {
    pumpQueue();
    return;
  }
  if (next.signal?.aborted) {
    settleJob(next, new EngineError("AI operation cancelled.", "ai"));
    pumpQueue();
    return;
  }

  let worker: Worker;
  try {
    worker = getOrSpawnWorker();
  } catch (err) {
    settleJob(next, err);
    pumpQueue();
    return;
  }

  _activeJob = next;
  armDownloadWatchdog(next);
  try {
    worker.postMessage(next.req, next.transfer);
  } catch (err) {
    settleJob(next, err);
    pumpQueue();
  }
}

export async function runAiWorkerRequest<T>(
  buildReq: (id: string) => AiWorkerRequest,
  opts: {
    timeoutMs?: number;
    signal?: AbortSignal;
    transfer?: Transferable[];
    onProgress?: (pct: number, note: string) => void;
  } = {},
): Promise<T> {
  if (opts.signal?.aborted) {
    throw new EngineError("AI operation cancelled.", "ai");
  }
  if (typeof Worker === "undefined") {
    throw new EngineError("Web Workers are unavailable in this runtime for AI inference.", "ai");
  }

  const id = `ai_${++_reqSeq}`;
  const req = buildReq(id);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS;

  return new Promise<T>((resolve, reject) => {
    const job: QueuedJob = {
      id,
      req,
      transfer: opts.transfer ?? [],
      timeoutMs,
      signal: opts.signal,
      onProgress: opts.onProgress,
      resolve: (val) => resolve(val as T),
      reject,
      settled: false,
      stallTimer: null,
      overallTimer: null,
      inferenceTimer: null,
    };

    if (opts.signal) {
      const onAbort = () => {
        if (job.settled) return;
        if (_activeJob === job) {
          failActiveJobAndRotateWorker("AI operation cancelled.");
        } else {
          settleJob(job, new EngineError("AI operation cancelled.", "ai"));
        }
      };
      job.onAbort = onAbort;
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    _queue.push(job);
    pumpQueue();
  });
}

function computeBoundedDimensions(
  srcWidth: number,
  srcHeight: number,
  maxEdge: number,
): { width: number; height: number } {
  const profile = resolveExecutionProfile().browserProfile;
  const rawScale = Math.min(1, maxEdge / Math.max(srcWidth || 1, srcHeight || 1));
  const targetW = Math.max(1, Math.round(srcWidth * rawScale));
  const targetH = Math.max(1, Math.round(srcHeight * rawScale));
  return clampCanvasDimensions(targetW, targetH, profile);
}

/**
 * Decodes an image `File | Blob | string (object/data URL) | HTMLCanvasElement`
 * into RGBA8 bytes, honoring browser-profile max canvas/edge bounds without upscaling.
 */
export async function extractBoundedRgba(
  input: File | Blob | string | HTMLCanvasElement,
  maxEdge = 1024,
): Promise<{ rgba: Uint8ClampedArray; width: number; height: number; srcWidth: number; srcHeight: number }> {
  if (typeof HTMLCanvasElement !== "undefined" && input instanceof HTMLCanvasElement) {
    const srcWidth = input.width;
    const srcHeight = input.height;
    const { width, height } = computeBoundedDimensions(srcWidth, srcHeight, maxEdge);
    if (width === srcWidth && height === srcHeight) {
      const ctx = input.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new EngineError("Canvas 2D context unavailable for AI extraction.", "ai");
      const data = ctx.getImageData(0, 0, width, height).data;
      return { rgba: data, width, height, srcWidth, srcHeight };
    }
    if (typeof OffscreenCanvas !== "undefined") {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (ctx) {
        ctx.drawImage(input, 0, 0, width, height);
        const img = ctx.getImageData(0, 0, width, height);
        return { rgba: img.data, width, height, srcWidth, srcHeight };
      }
    }
    if (typeof document !== "undefined") {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      try {
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) throw new EngineError("Canvas 2D context unavailable for AI extraction.", "ai");
        ctx.drawImage(input, 0, 0, width, height);
        const img = ctx.getImageData(0, 0, width, height);
        return { rgba: img.data, width, height, srcWidth, srcHeight };
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
    throw new EngineError("No canvas surface available to downscale canvas for AI inference.", "ai");
  }

  let file: File;
  if (typeof input === "string") {
    if (!input.startsWith("blob:") && !input.startsWith("data:")) {
      throw new EngineError("Refusing non-local image URL in AI extraction.", "ai");
    }
    const res = await fetch(input);
    const blob = await res.blob();
    file = new File([blob], "ai-input.png", { type: blob.type || "image/png" });
  } else if (input instanceof File) {
    file = input;
  } else if (typeof Blob !== "undefined" && input instanceof Blob) {
    file = new File([input], "ai-input.png", { type: input.type || "image/png" });
  } else {
    throw new EngineError("Unsupported input type for AI image extraction.", "ai");
  }

  const bmp = await decodeImageBitmap(file);
  try {
    const srcWidth = bmp.width || 1;
    const srcHeight = bmp.height || 1;
    const { width, height } = computeBoundedDimensions(srcWidth, srcHeight, maxEdge);

    if (typeof OffscreenCanvas !== "undefined") {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (ctx) {
        ctx.drawImage(bmp, 0, 0, width, height);
        const img = ctx.getImageData(0, 0, width, height);
        return { rgba: img.data, width, height, srcWidth, srcHeight };
      }
    }
    if (typeof document !== "undefined") {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      try {
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) throw new EngineError("Canvas 2D context unavailable.", "ai");
        ctx.drawImage(bmp, 0, 0, width, height);
        const img = ctx.getImageData(0, 0, width, height);
        return { rgba: img.data, width, height, srcWidth, srcHeight };
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
    throw new EngineError("No canvas surface available to decode image for AI inference.", "ai");
  } finally {
    bmp.close?.();
  }
}
