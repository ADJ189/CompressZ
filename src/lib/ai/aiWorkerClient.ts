/**
 * aiWorkerClient.ts — Watchdog-guarded, cancellable main-thread bridge to `aiWorker.ts`.
 *
 * Isolates all AI WASM execution and Hugging Face network downloads inside a single
 * same-origin Web Worker. Supports per-call timeouts, AbortSignal worker termination,
 * progress forwarding, and browser-profile-bounded RGBA image extraction.
 */

import { clampCanvasDimensions, resolveBrowserProfile } from "../browserProfile";
import { EngineError } from "../engineError";
import { decodeImageBitmap } from "../imageDecode";
import type { AiWorkerRequest } from "./aiWorker";

const DEFAULT_AI_TIMEOUT_MS = 180_000;

interface PendingJob {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  onProgress?: (pct: number, note: string) => void;
  timer: ReturnType<typeof setTimeout>;
}

let _worker: Worker | null = null;
const _pending = new Map<string, PendingJob>();
let _reqSeq = 0;

function rejectAllPending(reason: string): void {
  for (const [id, job] of _pending.entries()) {
    clearTimeout(job.timer);
    _pending.delete(id);
    job.reject(new EngineError(reason, "ai"));
  }
}

export function terminateAiWorker(reason = "AI worker terminated"): void {
  if (_worker) {
    try {
      _worker.terminate();
    } catch {
      /* ignore */
    }
    _worker = null;
  }
  rejectAllPending(reason);
}

function getOrSpawnWorker(): Worker {
  if (typeof Worker === "undefined") {
    throw new EngineError("Web Workers are unavailable in this runtime for AI inference.", "ai");
  }
  if (_worker) return _worker;

  const worker = new Worker(new URL("./aiWorker.ts", import.meta.url), { type: "module" });
  worker.onmessage = (ev: MessageEvent<{ type: string; id: string; ok?: boolean; result?: unknown; error?: string; pct?: number; note?: string }>) => {
    const msg = ev.data;
    if (!msg || !msg.id) return;
    const job = _pending.get(msg.id);
    if (!job) return;
    if (msg.type === "progress") {
      job.onProgress?.(msg.pct ?? 0, msg.note ?? "");
      return;
    }
    if (msg.type === "result") {
      clearTimeout(job.timer);
      _pending.delete(msg.id);
      if (msg.ok) {
        job.resolve(msg.result);
      } else {
        job.reject(new EngineError(msg.error || "AI inference failed in worker.", "ai"));
      }
    }
  };
  worker.onerror = (ev) => {
    const errMsg = ev?.message || "AI Web Worker crashed unexpectedly.";
    terminateAiWorker(errMsg);
  };
  _worker = worker;
  return worker;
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
  const worker = getOrSpawnWorker();
  const id = `ai_${++_reqSeq}`;
  const req = buildReq(id);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS;

  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (_pending.has(id)) {
        _pending.delete(id);
        terminateAiWorker(`AI worker timed out after ${Math.round(timeoutMs / 1000)}s.`);
        reject(new EngineError(`AI worker timed out after ${Math.round(timeoutMs / 1000)}s.`, "ai"));
      }
    }, timeoutMs);

    const onAbort = () => {
      if (_pending.has(id)) {
        _pending.delete(id);
        clearTimeout(timer);
        terminateAiWorker("AI operation cancelled by user.");
        reject(new EngineError("AI operation cancelled.", "ai"));
      }
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    _pending.set(id, {
      resolve: (val) => {
        opts.signal?.removeEventListener("abort", onAbort);
        resolve(val as T);
      },
      reject: (err) => {
        opts.signal?.removeEventListener("abort", onAbort);
        reject(err);
      },
      onProgress: opts.onProgress,
      timer,
    });

    worker.postMessage(req, opts.transfer ?? []);
  });
}

/**
 * Decodes an image `File | Blob | string (object/data URL) | HTMLCanvasElement`
 * into RGBA8 bytes, honoring browser-profile max canvas/edge bounds without upscaling.
 */
export async function extractBoundedRgba(
  input: File | Blob | string | HTMLCanvasElement,
  maxEdge = 1024,
): Promise<{ rgba: Uint8ClampedArray; width: number; height: number }> {
  if (typeof HTMLCanvasElement !== "undefined" && input instanceof HTMLCanvasElement) {
    const ctx = input.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new EngineError("Canvas 2D context unavailable for AI extraction.", "ai");
    const data = ctx.getImageData(0, 0, input.width, input.height).data;
    return { rgba: data, width: input.width, height: input.height };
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
    const profile = resolveBrowserProfile("auto");
    const rawScale = Math.min(1, maxEdge / Math.max(bmp.width || 1, bmp.height || 1));
    const targetW = Math.max(1, Math.round(bmp.width * rawScale));
    const targetH = Math.max(1, Math.round(bmp.height * rawScale));
    const { width, height } = clampCanvasDimensions(targetW, targetH, profile);

    if (typeof OffscreenCanvas !== "undefined") {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (ctx) {
        ctx.drawImage(bmp, 0, 0, width, height);
        const img = ctx.getImageData(0, 0, width, height);
        return { rgba: img.data, width, height };
      }
    }
    if (typeof document !== "undefined") {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new EngineError("Canvas 2D context unavailable.", "ai");
      ctx.drawImage(bmp, 0, 0, width, height);
      const img = ctx.getImageData(0, 0, width, height);
      canvas.width = 0;
      canvas.height = 0;
      return { rgba: img.data, width, height };
    }
    throw new EngineError("No canvas surface available to decode image for AI inference.", "ai");
  } finally {
    bmp.close?.();
  }
}
