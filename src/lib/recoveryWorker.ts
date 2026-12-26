/**
 * recoveryWorker.ts — Same-origin ('self') module worker for PAR2 create, verify, and repair.
 *
 * Keeps GF(2^16) Reed-Solomon parity generation and matrix recovery off the main UI thread,
 * falling back cleanly to direct async execution when Web Workers are unavailable.
 */

import {
  createPar2,
  verifyPar2,
  repairWithPar2,
  type Par2CreateOptions,
  type Par2CreateResult,
  type Par2InputFile,
  type Par2RepairedFile,
  type Par2VerifyReport,
} from "./par2";

type RecoveryWorkerRequest =
  | {
      id: number;
      op: "create";
      files: Array<{ name: string; data: ArrayBuffer }>;
      redundancyPct: 5 | 10 | 20;
      blockSize?: number;
    }
  | {
      id: number;
      op: "verify";
      par2Buffers: ArrayBuffer[];
      targetFiles: Array<{ name: string; data: ArrayBuffer }>;
    }
  | {
      id: number;
      op: "repair";
      par2Buffers: ArrayBuffer[];
      targetFiles: Array<{ name: string; data: ArrayBuffer }>;
    };

type RecoveryWorkerResponse =
  | { id: number; ok: true; kind: "progress"; ratio: number; message: string }
  | {
      id: number;
      ok: true;
      kind: "create";
      result: {
        indexPar2: ArrayBuffer;
        volumePar2: ArrayBuffer;
        combinedPar2: ArrayBuffer;
        sliceSize: number;
        dataSliceCount: number;
        recoverySliceCount: number;
        setIdHex: string;
      };
    }
  | { id: number; ok: true; kind: "verify"; report: Par2VerifyReport }
  | {
      id: number;
      ok: true;
      kind: "repair";
      files: Array<{ name: string; data: ArrayBuffer; repairedSlices: number }>;
    }
  | { id: number; ok: false; error: string };

function copyToBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function toTransferableBuffer(bytes: Uint8Array, transferred: Set<ArrayBuffer>): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    !transferred.has(bytes.buffer)
  ) {
    transferred.add(bytes.buffer);
    return bytes.buffer;
  }
  const copy = copyToBuffer(bytes);
  transferred.add(copy);
  return copy;
}

type RecoveryCreateRequest = Extract<RecoveryWorkerRequest, { op: "create" }>;
type RecoveryVerifyRequest = Extract<RecoveryWorkerRequest, { op: "verify" }>;
type RecoveryRepairRequest = Extract<RecoveryWorkerRequest, { op: "repair" }>;

function parseInputFiles(
  raw: unknown,
  label: string,
): Par2InputFile[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Invalid PAR2 ${label} file list.`);
  }
  return raw.map((item) => {
    if (
      !item ||
      typeof item !== "object" ||
      typeof (item as { name?: unknown }).name !== "string" ||
      !((item as { data?: unknown }).data instanceof ArrayBuffer)
    ) {
      throw new Error(`Invalid PAR2 ${label} file entry.`);
    }
    return {
      name: (item as { name: string }).name,
      data: new Uint8Array((item as { data: ArrayBuffer }).data),
    };
  });
}

function parseBufferList(raw: unknown): Uint8Array[] {
  if (!Array.isArray(raw)) {
    throw new Error("Invalid PAR2 buffer list.");
  }
  return raw.map((buf) => {
    if (!(buf instanceof ArrayBuffer)) {
      throw new Error("Invalid PAR2 buffer entry.");
    }
    return new Uint8Array(buf);
  });
}

async function handleCreateRequest(req: RecoveryCreateRequest): Promise<void> {
  const files = parseInputFiles(req.files, "input");
  const res = await createPar2(files, {
    redundancyPct: req.redundancyPct,
    blockSize: req.blockSize,
    onProgress: (ratio, message) => {
      self.postMessage({ id: req.id, ok: true, kind: "progress", ratio, message });
    },
  });
  const transferred = new Set<ArrayBuffer>();
  const indexPar2 = toTransferableBuffer(res.indexPar2, transferred);
  const volumePar2 = toTransferableBuffer(res.volumePar2, transferred);
  const combinedPar2 = toTransferableBuffer(res.combinedPar2, transferred);
  self.postMessage(
    {
      id: req.id,
      ok: true,
      kind: "create",
      result: {
        indexPar2,
        volumePar2,
        combinedPar2,
        sliceSize: res.sliceSize,
        dataSliceCount: res.dataSliceCount,
        recoverySliceCount: res.recoverySliceCount,
        setIdHex: res.setIdHex,
      },
    },
    { transfer: [indexPar2, volumePar2, combinedPar2] },
  );
}

async function handleVerifyRequest(req: RecoveryVerifyRequest): Promise<void> {
  const par2Buffers = parseBufferList(req.par2Buffers);
  const targetFiles = parseInputFiles(req.targetFiles, "target");
  const report = await verifyPar2(par2Buffers, targetFiles);
  self.postMessage({ id: req.id, ok: true, kind: "verify", report });
}

async function handleRepairRequest(req: RecoveryRepairRequest): Promise<void> {
  const par2Buffers = parseBufferList(req.par2Buffers);
  const targetFiles = parseInputFiles(req.targetFiles, "target");
  const repaired = await repairWithPar2(par2Buffers, targetFiles, {
    onProgress: (ratio, message) => {
      self.postMessage({ id: req.id, ok: true, kind: "progress", ratio, message });
    },
  });
  const transferred = new Set<ArrayBuffer>();
  const files = repaired.map((f) => ({
    name: f.name,
    data: toTransferableBuffer(f.data, transferred),
    repairedSlices: f.repairedSlices,
  }));
  self.postMessage(
    { id: req.id, ok: true, kind: "repair", files },
    { transfer: files.map((f) => f.data) },
  );
}

type RecoveryOpHandler = (req: RecoveryWorkerRequest) => Promise<void>;

const RECOVERY_OP_HANDLERS = new Map<RecoveryWorkerRequest["op"], RecoveryOpHandler>([
  ["create", (req) => handleCreateRequest(req as RecoveryCreateRequest)],
  ["verify", (req) => handleVerifyRequest(req as RecoveryVerifyRequest)],
  ["repair", (req) => handleRepairRequest(req as RecoveryRepairRequest)],
]);

if (
  typeof self !== "undefined" &&
  typeof (self as unknown as { document?: unknown }).document === "undefined"
) {
  self.onmessage = async (ev: MessageEvent<RecoveryWorkerRequest>) => {
    if (ev.origin === "null") return;
    if (ev.origin !== "") {
      if (ev.origin !== self.location?.origin) return;
    }
    const req = ev.data;
    if (
      !req ||
      typeof req !== "object" ||
      typeof req.id !== "number" ||
      !Number.isFinite(req.id) ||
      typeof req.op !== "string"
    ) {
      return;
    }
    const handler = RECOVERY_OP_HANDLERS.get(req.op);
    if (!handler) return;
    try {
      await handler(req);
    } catch (err) {
      self.postMessage({
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

let _worker: Worker | null = null;
let _jobId = 1;
const _pending = new Map<
  number,
  {
    onProgress?: (ratio: number, message: string) => void;
    resolve: (res: RecoveryWorkerResponse) => void;
    reject: (err: Error) => void;
  }
>();

function getWorker(): Worker {
  if (_worker) return _worker;
  const worker = new Worker(new URL("./recoveryWorker.ts", import.meta.url), {
    type: "module",
  });
  worker.onmessage = (ev: MessageEvent<RecoveryWorkerResponse>) => {
    const msg = ev.data;
    const job = _pending.get(msg.id);
    if (!job) return;
    if (msg.ok && msg.kind === "progress") {
      job.onProgress?.(msg.ratio, msg.message);
      return;
    }
    _pending.delete(msg.id);
    if (msg.ok) job.resolve(msg);
    else job.reject(new Error(msg.error || "PAR2 worker error"));
  };
  worker.onerror = (ev) => {
    const err = new Error(ev.message || "PAR2 worker crashed");
    if (_worker) {
      try {
        _worker.terminate();
      } catch {
        // ignore
      }
      _worker = null;
    }
    for (const job of _pending.values()) job.reject(err);
    _pending.clear();
  };
  _worker = worker;
  return worker;
}

export async function createPar2Async(
  files: Par2InputFile[],
  opts: Par2CreateOptions = {},
): Promise<Par2CreateResult> {
  if (opts.signal?.aborted) {
    throw new DOMException("PAR2 operation aborted", "AbortError");
  }
  if (typeof Worker === "undefined") {
    const out = await createPar2(files, opts);
    if (opts.signal?.aborted) {
      throw new DOMException("PAR2 operation aborted", "AbortError");
    }
    return out;
  }
  const signal = opts.signal;
  const cloned = files.map((f) => ({ name: f.name, data: copyToBuffer(f.data) }));
  if (signal?.aborted) {
    throw new DOMException("PAR2 operation aborted", "AbortError");
  }
  // Cancellable jobs run on an isolated one-shot Worker so aborting one caller
  // never terminates the shared worker or cancels unrelated pending jobs.
  const isolated = Boolean(signal);
  const worker = isolated
    ? new Worker(new URL("./recoveryWorker.ts", import.meta.url), { type: "module" })
    : getWorker();
  const id = _jobId++;
  const res = await new Promise<RecoveryWorkerResponse>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
      if (isolated) {
        try {
          worker.terminate();
        } catch {
          /* ignore */
        }
      }
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (!isolated) _pending.delete(id);
      cleanup();
      reject(new DOMException("PAR2 operation aborted", "AbortError"));
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (isolated) {
      worker.onmessage = (ev: MessageEvent<RecoveryWorkerResponse>) => {
        const msg = ev.data;
        if (msg.id !== id) return;
        if (msg.ok && msg.kind === "progress") {
          opts.onProgress?.(msg.ratio, msg.message);
          return;
        }
        if (settled) return;
        settled = true;
        cleanup();
        if (msg.ok) resolve(msg);
        else reject(new Error(msg.error || "PAR2 worker error"));
      };
      worker.onerror = (ev) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(ev.message || "PAR2 worker crashed"));
      };
    } else {
      _pending.set(id, {
        onProgress: opts.onProgress,
        resolve: (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      });
    }
    if (signal?.aborted) {
      onAbort();
      return;
    }
    try {
      worker.postMessage(
        {
          id,
          op: "create",
          files: cloned,
          redundancyPct: opts.redundancyPct ?? 10,
          blockSize: opts.blockSize,
        },
        cloned.map((f) => f.data),
      );
    } catch (err) {
      if (!settled) {
        settled = true;
        if (!isolated) _pending.delete(id);
        cleanup();
        reject(err);
      }
    }
  });
  if (!res.ok || res.kind !== "create") {
    throw new Error("Unexpected PAR2 worker response.");
  }
  return {
    indexPar2: new Uint8Array(res.result.indexPar2),
    volumePar2: new Uint8Array(res.result.volumePar2),
    combinedPar2: new Uint8Array(res.result.combinedPar2),
    sliceSize: res.result.sliceSize,
    dataSliceCount: res.result.dataSliceCount,
    recoverySliceCount: res.result.recoverySliceCount,
    setIdHex: res.result.setIdHex,
  };
}

export async function verifyPar2Async(
  par2Buffers: Uint8Array[],
  targetFiles: Par2InputFile[],
): Promise<Par2VerifyReport> {
  if (typeof Worker === "undefined") {
    return await verifyPar2(par2Buffers, targetFiles);
  }
  const worker = getWorker();
  const id = _jobId++;
  const clonedPar2 = par2Buffers.map(copyToBuffer);
  const clonedTargets = targetFiles.map((f) => ({ name: f.name, data: copyToBuffer(f.data) }));
  const res = await new Promise<RecoveryWorkerResponse>((resolve, reject) => {
    _pending.set(id, { resolve, reject });
    try {
      worker.postMessage(
        {
          id,
          op: "verify",
          par2Buffers: clonedPar2,
          targetFiles: clonedTargets,
        },
        [...clonedPar2, ...clonedTargets.map((f) => f.data)],
      );
    } catch (err) {
      _pending.delete(id);
      reject(err);
    }
  });
  if (!res.ok || res.kind !== "verify") {
    throw new Error("Unexpected PAR2 worker response.");
  }
  return res.report;
}

export async function repairWithPar2Async(
  par2Buffers: Uint8Array[],
  targetFiles: Par2InputFile[],
  opts: { onProgress?: (ratio: number, message: string) => void } = {},
): Promise<Par2RepairedFile[]> {
  if (typeof Worker === "undefined") {
    return await repairWithPar2(par2Buffers, targetFiles, opts);
  }
  const worker = getWorker();
  const id = _jobId++;
  const clonedPar2 = par2Buffers.map(copyToBuffer);
  const clonedTargets = targetFiles.map((f) => ({ name: f.name, data: copyToBuffer(f.data) }));
  const res = await new Promise<RecoveryWorkerResponse>((resolve, reject) => {
    _pending.set(id, { onProgress: opts.onProgress, resolve, reject });
    try {
      worker.postMessage(
        {
          id,
          op: "repair",
          par2Buffers: clonedPar2,
          targetFiles: clonedTargets,
        },
        [...clonedPar2, ...clonedTargets.map((f) => f.data)],
      );
    } catch (err) {
      _pending.delete(id);
      reject(err);
    }
  });
  if (!res.ok || res.kind !== "repair") {
    throw new Error("Unexpected PAR2 worker response.");
  }
  return res.files.map((f) => ({
    name: f.name,
    data: new Uint8Array(f.data),
    repairedSlices: f.repairedSlices,
  }));
}
