/**
 * jxlCodec.ts — Worker-isolated JPEG XL (JXL) WASM encoder & decoder bridge.
 */

import {
  JSQUASH_JXL_DEC_URL,
  JSQUASH_JXL_ENC_URL,
  decodeJxlBuffer,
  encodeJxlBuffer,
} from "./jxlWorker";

export { JSQUASH_JXL_DEC_URL, JSQUASH_JXL_ENC_URL };

interface PendingJob {
  resolve: (res: { buffer: ArrayBuffer; width?: number; height?: number }) => void;
  reject: (err: Error) => void;
}

let _worker: Worker | null = null;
let _nextJobId = 1;
const _pendingJobs = new Map<number, PendingJob>();
let _workerQueue: Promise<void> = Promise.resolve();

function resetWorker(err: Error): void {
  if (_worker) {
    try {
      _worker.terminate();
    } catch {
      /* ignore */
    }
    _worker = null;
  }
  for (const job of _pendingJobs.values()) {
    job.reject(err);
  }
  _pendingJobs.clear();
}

function getOrCreateWorker(): Worker {
  if (_worker) return _worker;
  const worker = new Worker(new URL("./jxlWorker.ts", import.meta.url), {
    type: "module",
  });
  worker.onmessage = (
    event: MessageEvent<{
      id: number;
      ok: boolean;
      buffer?: ArrayBuffer;
      width?: number;
      height?: number;
      error?: string;
    }>,
  ) => {
    const msg = event.data;
    const job = _pendingJobs.get(msg.id);
    if (!job) return;
    _pendingJobs.delete(msg.id);
    if (msg.ok && msg.buffer) {
      job.resolve({ buffer: msg.buffer, width: msg.width, height: msg.height });
    } else {
      job.reject(new Error(msg.error || "JXL worker operation failed"));
    }
  };
  worker.onerror = (event: ErrorEvent) => {
    resetWorker(new Error(event?.message || "JXL worker crashed"));
  };
  _worker = worker;
  return worker;
}

function runWorkerJob(
  payload: Record<string, unknown>,
  transfer: ArrayBuffer[],
): Promise<{ buffer: ArrayBuffer; width?: number; height?: number }> {
  const run = async () => {
    const worker = getOrCreateWorker();
    const id = _nextJobId++;
    return await new Promise<{ buffer: ArrayBuffer; width?: number; height?: number }>(
      (resolve, reject) => {
        _pendingJobs.set(id, { resolve, reject });
        try {
          worker.postMessage({ ...payload, id }, transfer);
        } catch (err) {
          _pendingJobs.delete(id);
          const error = err instanceof Error ? err : new Error(String(err));
          resetWorker(error);
          reject(error);
        }
      },
    );
  };
  const next = _workerQueue.then(run, run);
  _workerQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/** Encode RGBA ImageData to an `image/jxl` Blob via `@jsquash/jxl`. */
export async function encodeJxlWasm(
  imageData: ImageData,
  qualityUnit: number,
  options: { effort?: number; lossless?: boolean } = {},
): Promise<Blob> {
  const quality = Math.max(1, Math.min(100, Math.round(qualityUnit * 100)));
  const effort = options.effort ?? 7;

  if (typeof Worker !== "undefined") {
    try {
      const pixels = new Uint8ClampedArray(imageData.data.byteLength);
      pixels.set(imageData.data);
      const res = await runWorkerJob(
        {
          op: "encode",
          data: pixels.buffer,
          width: imageData.width,
          height: imageData.height,
          quality,
          effort,
          lossless: Boolean(options.lossless),
        },
        [pixels.buffer],
      );
      return new Blob([res.buffer], { type: "image/jxl" });
    } catch {
      /* fall through to main-thread WASM */
    }
  }

  const buffer = await encodeJxlBuffer(imageData.data, imageData.width, imageData.height, {
    quality,
    effort,
    lossless: options.lossless,
  });
  return new Blob([buffer], { type: "image/jxl" });
}

/** Decode `.jxl` bytes to RGBA pixels + dimensions. */
export async function decodeJxlWasm(
  bytes: Uint8Array,
): Promise<{ data: Uint8ClampedArray; width: number; height: number }> {
  if (typeof Worker !== "undefined") {
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const res = await runWorkerJob({ op: "decode", data: copy.buffer }, [copy.buffer]);
      if (res.width && res.height) {
        return {
          data: new Uint8ClampedArray(res.buffer),
          width: res.width,
          height: res.height,
        };
      }
    } catch {
      /* fall through */
    }
  }

  const res = await decodeJxlBuffer(bytes);
  return {
    data: new Uint8ClampedArray(res.data),
    width: res.width,
    height: res.height,
  };
}
