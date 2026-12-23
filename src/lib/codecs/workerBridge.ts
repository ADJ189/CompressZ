/**
 * workerBridge.ts — Bounded multi-worker Web Worker pool and cached CDN ESM loader
 * used across image & document codecs (`avifEncode.ts`, `jxlCodec.ts`, `imageCodecPool.ts`, `officeWasm.ts`).
 *
 * Previously this maintained a single Worker instance and serialized every job
 * onto one Promise chain, which forced batch runs (e.g. 4-8 concurrent AVIF
 * encodes) to execute one after another. It now dispatches across a dynamic
 * pool of up to `maxWorkers` (defaulting to `resolvedConcurrency()`), evicts
 * excess idle workers after a grace timeout, and isolates worker crashes to the
 * individual slot without tearing down sibling workers.
 */

import { importCdnModule } from "../cfCdn";
import { resolvedConcurrency } from "../settings";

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

export interface WorkerBridgeOptions {
  /** Maximum concurrent workers in this pool (static count or dynamic getter). Defaults to `resolvedConcurrency`. */
  maxWorkers?: number | (() => number);
  /** Idle worker eviction delay in ms (`0` keeps workers alive indefinitely). Defaults to 30,000 ms. */
  idleTimeoutMs?: number;
}

export interface WorkerBridgeRunner {
  (
    payload: Record<string, unknown>,
    transfer: ArrayBuffer[],
    signal?: AbortSignal,
  ): Promise<WorkerJobResult>;
  /** Terminate all idle and active workers in this pool (mainly for tests/cleanup). */
  terminateAll: () => void;
  /** Current pool diagnostic counts. */
  stats: () => { totalWorkers: number; busyWorkers: number; queuedJobs: number };
}

export class WorkerUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorkerUnavailableError";
  }
}

interface PoolSlot {
  worker: Worker;
  busy: boolean;
  activeJobId: number | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

interface QueuedJob {
  id: number;
  payload: Record<string, unknown>;
  transfer: ArrayBuffer[];
  signal?: AbortSignal;
  resolve: (res: WorkerJobResult) => void;
  reject: (err: Error) => void;
  onAbort?: () => void;
  timeoutTimer?: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_JOB_TIMEOUT_MS = 120_000;

function makeAbortError(): Error {
  const err = new Error("Operation cancelled");
  err.name = "AbortError";
  return err;
}

const activePools = new Set<WorkerBridgeRunner>();

export function terminateAllWorkerPools(): void {
  for (const pool of activePools) {
    pool.terminateAll();
  }
}

export function createWorkerBridge(
  spawnWorker: () => Worker,
  label: string,
  options: WorkerBridgeOptions = {},
): WorkerBridgeRunner {
  const slots = new Set<PoolSlot>();
  const queue: QueuedJob[] = [];
  const inFlight = new Map<number, { slot: PoolSlot; job: QueuedJob }>();
  let nextJobId = 1;
  const idleTimeoutMs = options.idleTimeoutMs ?? 30_000;

  function getMaxWorkers(): number {
    let raw: number;
    try {
      raw =
        typeof options.maxWorkers === "function"
          ? options.maxWorkers()
          : (options.maxWorkers ?? resolvedConcurrency());
    } catch {
      raw = 1;
    }
    if (!Number.isFinite(raw)) return 1;
    return Math.max(1, Math.min(16, Math.floor(raw)));
  }

  function clearIdleTimer(slot: PoolSlot): void {
    if (slot.idleTimer !== null) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
  }

  function destroySlot(slot: PoolSlot, failReason?: Error): void {
    clearIdleTimer(slot);
    slots.delete(slot);
    if (slot.activeJobId !== null) {
      const flight = inFlight.get(slot.activeJobId);
      if (flight) {
        inFlight.delete(slot.activeJobId);
        if (flight.job.signal && flight.job.onAbort) {
          flight.job.signal.removeEventListener("abort", flight.job.onAbort);
        }
        if (flight.job.timeoutTimer) {
          clearTimeout(flight.job.timeoutTimer);
          flight.job.timeoutTimer = null;
        }
        if (failReason) {
          flight.job.reject(failReason);
        }
      }
      slot.activeJobId = null;
    }
    slot.busy = false;
    try {
      slot.worker.terminate();
    } catch {
      /* ignore termination errors */
    }
  }

  function scheduleIdleEviction(slot: PoolSlot): void {
    clearIdleTimer(slot);
    if (slots.size > getMaxWorkers()) {
      destroySlot(slot);
      return;
    }
    if (idleTimeoutMs <= 0) return;
    slot.idleTimer = setTimeout(() => {
      if (!slot.busy && queue.length === 0) {
        destroySlot(slot);
      }
    }, idleTimeoutMs);
  }

  function createSlot(): PoolSlot {
    const w = spawnWorker();
    const slot: PoolSlot = {
      worker: w,
      busy: false,
      activeJobId: null,
      idleTimer: null,
    };

    w.onmessage = (event: MessageEvent<WorkerReply>) => {
      const msg = event.data;
      const flight = inFlight.get(msg.id);
      if (!flight) return;
      inFlight.delete(msg.id);
      if (flight.job.signal && flight.job.onAbort) {
        flight.job.signal.removeEventListener("abort", flight.job.onAbort);
      }
      if (flight.job.timeoutTimer) {
        clearTimeout(flight.job.timeoutTimer);
        flight.job.timeoutTimer = null;
      }
      slot.busy = false;
      slot.activeJobId = null;

      if (msg.ok && msg.buffer && msg.buffer.byteLength > 0) {
        flight.job.resolve({
          buffer: msg.buffer,
          width: msg.width,
          height: msg.height,
          warnings: msg.warnings,
        });
      } else {
        flight.job.reject(
          new Error(
            msg.error ||
              (msg.ok
                ? `${label} worker returned empty output (0 bytes)`
                : `${label} worker operation failed`),
          ),
        );
      }

      if (queue.length > 0) {
        pump();
      } else {
        scheduleIdleEviction(slot);
      }
    };

    w.onmessageerror = () => {
      const err = new WorkerUnavailableError(`${label} worker message deserialization failed`);
      destroySlot(slot, err);
      pump();
    };

    w.onerror = (event: ErrorEvent) => {
      const err = new WorkerUnavailableError(
        event?.message || `${label} worker crashed`,
      );
      destroySlot(slot, err);
      pump();
    };

    slots.add(slot);
    return slot;
  }

  function findIdleSlot(): PoolSlot | null {
    for (const slot of slots) {
      if (!slot.busy) return slot;
    }
    return null;
  }

  function pump(): void {
    const limit = getMaxWorkers();

    while (queue.length > 0) {
      let slot = findIdleSlot();
      if (!slot) {
        if (slots.size >= limit) break;
        try {
          slot = createSlot();
        } catch (err) {
          if (slots.size === 0) {
            const job = queue.shift()!;
            if (job.signal && job.onAbort) {
              job.signal.removeEventListener("abort", job.onAbort);
            }
            const message =
              err instanceof Error ? err.message : `${label} worker failed to start`;
            job.reject(new WorkerUnavailableError(message, { cause: err }));
            continue;
          }
          // At least one worker is already running; wait for it to finish.
          break;
        }
      }

      const job = queue.shift()!;
      if (job.signal?.aborted) {
        if (job.onAbort) job.signal.removeEventListener("abort", job.onAbort);
        job.reject(makeAbortError());
        continue;
      }

      clearIdleTimer(slot);
      slot.busy = true;
      slot.activeJobId = job.id;
      inFlight.set(job.id, { slot, job });
      job.timeoutTimer = setTimeout(() => {
        if (inFlight.has(job.id)) {
          destroySlot(slot, new WorkerUnavailableError(`${label} worker timed out after ${DEFAULT_JOB_TIMEOUT_MS}ms`));
          pump();
        }
      }, DEFAULT_JOB_TIMEOUT_MS);

      try {
        slot.worker.postMessage({ ...job.payload, id: job.id }, job.transfer);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const wrapped = new WorkerUnavailableError(message, { cause: err });
        destroySlot(slot, wrapped);
      }
    }
  }

  const runWorkerJob: WorkerBridgeRunner = ((
    payload: Record<string, unknown>,
    transfer: ArrayBuffer[],
    signal?: AbortSignal,
  ): Promise<WorkerJobResult> => {
    if (signal?.aborted) {
      return Promise.reject(makeAbortError());
    }
    return new Promise<WorkerJobResult>((resolve, reject) => {
      const id = nextJobId++;
      const job: QueuedJob = {
        id,
        payload,
        transfer,
        signal,
        resolve,
        reject,
      };
      if (signal) {
        job.onAbort = () => {
          const qIdx = queue.indexOf(job);
          if (qIdx >= 0) {
            queue.splice(qIdx, 1);
            reject(makeAbortError());
            return;
          }
          const flight = inFlight.get(id);
          if (flight) {
            destroySlot(flight.slot, makeAbortError());
            pump();
          }
        };
        signal.addEventListener("abort", job.onAbort, { once: true });
      }
      queue.push(job);
      pump();
    });
  }) as WorkerBridgeRunner;

  runWorkerJob.terminateAll = () => {
    const cancelErr = makeAbortError();
    while (queue.length > 0) {
      const job = queue.shift()!;
      if (job.signal && job.onAbort) {
        job.signal.removeEventListener("abort", job.onAbort);
      }
      job.reject(cancelErr);
    }
    for (const slot of [...slots]) {
      destroySlot(slot, cancelErr);
    }
  };

  runWorkerJob.stats = () => {
    let busyWorkers = 0;
    for (const s of slots) {
      if (s.busy) busyWorkers++;
    }
    return {
      totalWorkers: slots.size,
      busyWorkers,
      queuedJobs: queue.length,
    };
  };

  activePools.add(runWorkerJob);
  return runWorkerJob;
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
      promise = importCdnModule<Record<string, unknown>>(baseUrl, { retryCount })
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
