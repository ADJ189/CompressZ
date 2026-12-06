/**
 * workerBridge.ts — Shared serialized Worker job queue and cached CDN ESM loader
 * used across image codecs (`avifEncode.ts`, `jxlCodec.ts`, `oxipngCodec.ts`, etc.).
 */

export interface WorkerReply {
  id: number;
  ok: boolean;
  buffer?: ArrayBuffer;
  width?: number;
  height?: number;
  warnings?: string[];
  error?: string;
}

export interface WorkerJobResult {
  buffer: ArrayBuffer;
  width?: number;
  height?: number;
  warnings?: string[];
}

export class WorkerUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorkerUnavailableError";
  }
}

interface PendingJob {
  resolve: (res: WorkerJobResult) => void;
  reject: (err: Error) => void;
}

export function createWorkerBridge(
  spawnWorker: () => Worker,
  label: string,
): (payload: Record<string, unknown>, transfer: ArrayBuffer[]) => Promise<WorkerJobResult> {
  let worker: Worker | null = null;
  let nextJobId = 1;
  const pendingJobs = new Map<number, PendingJob>();
  let queue: Promise<void> = Promise.resolve();

  function resetWorker(err: Error): void {
    if (worker) {
      try {
        worker.terminate();
      } catch {
        /* ignore termination errors */
      }
      worker = null;
    }
    for (const job of pendingJobs.values()) {
      job.reject(err);
    }
    pendingJobs.clear();
  }

  function getOrCreateWorker(): Worker {
    if (worker) return worker;
    const w = spawnWorker();
    w.onmessage = (event: MessageEvent<WorkerReply>) => {
      const msg = event.data;
      const job = pendingJobs.get(msg.id);
      if (!job) return;
      pendingJobs.delete(msg.id);
      if (msg.ok && msg.buffer) {
        job.resolve({
          buffer: msg.buffer,
          width: msg.width,
          height: msg.height,
          warnings: msg.warnings,
        });
      } else {
        job.reject(new Error(msg.error || `${label} worker operation failed`));
      }
    };
    w.onerror = (event: ErrorEvent) => {
      resetWorker(new WorkerUnavailableError(event?.message || `${label} worker crashed`));
    };
    worker = w;
    return w;
  }

  return function runWorkerJob(
    payload: Record<string, unknown>,
    transfer: ArrayBuffer[],
  ): Promise<WorkerJobResult> {
    const run = async (): Promise<WorkerJobResult> => {
      let w: Worker;
      try {
        w = getOrCreateWorker();
      } catch (err) {
        const message = err instanceof Error ? err.message : `${label} worker failed to start`;
        throw new WorkerUnavailableError(message, { cause: err });
      }
      const id = nextJobId++;
      return await new Promise<WorkerJobResult>((resolve, reject) => {
        pendingJobs.set(id, { resolve, reject });
        try {
          w.postMessage({ ...payload, id }, transfer);
        } catch (err) {
          pendingJobs.delete(id);
          const message = err instanceof Error ? err.message : String(err);
          const wrapped = new WorkerUnavailableError(message, { cause: err });
          resetWorker(wrapped);
          reject(wrapped);
        }
      });
    };
    const next = queue.then(run, run);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
}

/**
 * Lazy-loading cached dynamic ESM loader with automatic cache-bust retry on rejection.
 */
export function createCdnModuleLoader<T>(
  baseUrl: string,
  unwrap?: (mod: Record<string, unknown>) => T,
): () => Promise<T> {
  let promise: Promise<T> | null = null;
  let retryCount = 0;

  return (): Promise<T> => {
    if (!promise) {
      const url = retryCount === 0 ? baseUrl : `${baseUrl}?retry=${retryCount}`;
      promise = (import(/* @vite-ignore */ url) as Promise<Record<string, unknown>>)
        .then((m) => (unwrap ? unwrap(m) : (m as unknown as T)))
        .catch((err) => {
          promise = null;
          retryCount += 1;
          throw err;
        });
    }
    return promise;
  };
}
