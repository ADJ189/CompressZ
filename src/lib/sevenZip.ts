/**
 * sevenZip.ts — Client-side 7-Zip (.7z) engine via CDN-loaded `7z-wasm`.
 *
 * Zero binaries are hosted in the repository. Runs inside a same-origin `'self'`
 * module worker (`sevenZipWorker.ts`), enforces mobile/desktop LZMA2 dictionary
 * ceilings so 32-bit WASM never OOMs, and surfaces structured EngineErrors.
 */

import { EngineError, cleanLogLines } from "./engineError";
import { beginEngineWarmup, endEngineWarmup, updateEngineWarmup } from "./engineWarmup";
import { resolveExecutionProfile } from "./settings";
import { sanitizeZipPath, resolveUniqueZipPath } from "./zip";
import type { ArchiveFile, ArchiveResult } from "./archives";
import {
  executeSevenZipRequest,
  getSevenZipModule,
  type SevenZipExtractRequest,
  type SevenZipModuleLike,
  type SevenZipPackRequest,
} from "./sevenZipWorker";

export type SevenZipPreset = "fast" | "balanced" | "high";

export const MAX_SEVENZIP_DESKTOP_BYTES = 256 * 1024 * 1024;
export const MAX_SEVENZIP_MOBILE_BYTES = 128 * 1024 * 1024;

let _moduleOverrideForTesting: SevenZipModuleLike | null = null;
let _worker: Worker | null = null;
let _nextJobId = 1;
const _pending = new Map<
  number,
  {
    resolve: (res: Awaited<ReturnType<typeof executeSevenZipRequest>>) => void;
    reject: (err: Error) => void;
  }
>();
let _queue: Promise<void> = Promise.resolve();

export function setSevenZipModuleForTesting(mod: SevenZipModuleLike | null): void {
  _moduleOverrideForTesting = mod;
}

export function resetSevenZipForTesting(): void {
  _moduleOverrideForTesting = null;
  if (_worker) {
    try {
      _worker.terminate();
    } catch {
      // ignore
    }
    _worker = null;
  }
  for (const [, p] of _pending) {
    p.reject(new Error("7-Zip worker was reset."));
  }
  _pending.clear();
}

export function sevenZipDictMBForPreset(
  preset: SevenZipPreset,
  maxDictMB: number,
): number {
  const ceiling = Math.max(1, Math.min(32, Math.floor(maxDictMB)));
  switch (preset) {
    case "fast":
      return 1;
    case "high":
      return Math.min(32, ceiling);
    case "balanced":
    default:
      return Math.min(16, ceiling);
  }
}

export function sevenZipArgsForPack(
  preset: SevenZipPreset,
  maxDictMB: number,
  threads: number,
  archiveName: string,
  entryNames: string[],
  password?: string,
): string[] {
  const dictMB = sevenZipDictMBForPreset(preset, maxDictMB);
  const mx = preset === "fast" ? 1 : preset === "high" ? 7 : 5;
  const safeThreads = Math.max(1, Math.min(2, Math.floor(threads || 1)));

  const args = [
    "a",
    "-t7z",
    `-mx=${mx}`,
    `-md=${dictMB}m`,
    `-mmt=${safeThreads}`,
    "-spd",
  ];
  if (password) {
    if (/[\r\n\0]/.test(password)) {
      throw new Error("7-Zip password cannot contain newline or null control characters.");
    }
    // 7z (-t7z) uses 256-bit AES (7zAES + SHA-256) exclusively; -mhe=on encrypts headers & filenames.
    args.push(`-p${password}`, "-mhe=on");
  }
  args.push("-y", "--", archiveName, ...entryNames);
  return args;
}

function getOrCreateWorker(): Worker {
  if (_worker) return _worker;
  const worker = new Worker(new URL("./sevenZipWorker.ts", import.meta.url), {
    type: "module",
  });
  worker.onmessage = (
    ev: MessageEvent<
      | { id: number; ok: true; archiveBytes?: ArrayBuffer; files?: Array<{ name: string; data: ArrayBuffer }>; logs: string[] }
      | { id: number; ok: false; error: string }
    >,
  ) => {
    const job = _pending.get(ev.data.id);
    if (!job) return;
    _pending.delete(ev.data.id);
    if (ev.data.ok) {
      job.resolve(ev.data);
    } else {
      job.reject(new Error(ev.data.error || "7-Zip worker error"));
    }
  };
  worker.onerror = (ev) => {
    const err = new Error(ev.message || "7-Zip worker crashed");
    if (_worker) {
      try {
        _worker.terminate();
      } catch {
        // ignore
      }
      _worker = null;
    }
    for (const job of _pending.values()) job.reject(err);
    for (const [, p] of _pending) {
    p.reject(new Error("7-Zip worker was reset."));
  }
  _pending.clear();
  };
  _worker = worker;
  return worker;
}

function runInWorkerOrDirect(
  payload: SevenZipPackRequest | SevenZipExtractRequest,
): Promise<Awaited<ReturnType<typeof executeSevenZipRequest>>> {
  const job = _queue.then(async () => {
    if (_moduleOverrideForTesting) {
      return await executeSevenZipRequest(_moduleOverrideForTesting, payload);
    }
    if (typeof Worker === "undefined") {
      beginEngineWarmup("7z", "Loading 7-Zip WASM runtime…", 20);
      try {
        const mod = await getSevenZipModule();
        updateEngineWarmup("7z", 75, "Running 7-Zip WASM archive engine…");
        return await executeSevenZipRequest(mod, payload);
      } finally {
        endEngineWarmup("7z");
      }
    }
    const worker = getOrCreateWorker();
    const id = _nextJobId++;
    const transfers: Transferable[] = [];
    if (payload.op === "pack") {
      for (const f of payload.files) transfers.push(f.data);
    } else {
      transfers.push(payload.archiveBytes);
    }
    beginEngineWarmup("7z", "Initializing 7-Zip WASM worker…", 25);
    try {
      return await new Promise<Awaited<ReturnType<typeof executeSevenZipRequest>>>(
        (resolve, reject) => {
          _pending.set(id, { resolve, reject });
          updateEngineWarmup("7z", 65, "Processing 7-Zip archive in worker…");
          worker.postMessage({ id, payload }, transfers);
        },
      );
    } finally {
      endEngineWarmup("7z");
    }
  });
  _queue = job.then(
    () => undefined,
    () => undefined,
  );
  return job;
}

function normalizeSevenZipError(err: unknown, op: "pack" | "extract", password?: string): EngineError {
  let msg = err instanceof Error ? err.message : String(err);
  if (password) {
    if (password.length >= 3) {
      msg = msg.split(password).join("[redacted]");
    } else {
      msg = msg.split(`-p${password}`).join("-p[redacted]");
    }
  }
  if (/cannot allocate|out of memory|memory access|enlarge memory|abort/i.test(msg)) {
    return new EngineError(
      op === "extract"
        ? "7-Zip archive dictionary or payload exceeds browser 32-bit WASM memory ceiling."
        : "7-Zip compression exceeded browser memory limits. Try Fast/Balanced preset or fewer files.",
      "sevenzip",
      { log: cleanLogLines(msg) },
    );
  }
  if (/wrong password|encrypted|data error/i.test(msg)) {
    return new EngineError(
      "7-Zip could not decrypt or verify this archive (incorrect password or corrupted data).",
      "sevenzip",
      { log: cleanLogLines(msg) },
    );
  }
  return new EngineError(
    `7-Zip ${op} failed: ${msg}`,
    "sevenzip",
    { log: cleanLogLines(msg) },
  );
}

export async function packSevenZip(
  files: ArchiveFile[],
  bundleBaseName = "archive",
  opts: {
    preset?: SevenZipPreset;
    password?: string;
    onProgress?: (ratio: number, message: string) => void;
  } = {},
): Promise<ArchiveResult> {
  if (files.length === 0) {
    throw new Error("Cannot create 7z archive: no files provided.");
  }
  const profile = resolveExecutionProfile();
  const isMobile = profile.browserProfile.formFactor === "mobile";
  const maxBytes = isMobile ? MAX_SEVENZIP_MOBILE_BYTES : MAX_SEVENZIP_DESKTOP_BYTES;
  const uncompressedBytes = files.reduce((acc, f) => acc + f.data.length, 0);
  if (uncompressedBytes > maxBytes) {
    throw new EngineError(
      `Total input size (${Math.round(uncompressedBytes / (1024 * 1024))} MB) exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB 7-Zip WASM memory cap.`,
      "sevenzip",
    );
  }

  opts.onProgress?.(0.15, "Loading 7-Zip WASM runtime from CDN...");
  const preset = opts.preset ?? "balanced";
  const maxDictMB = profile.browserProfile.wasm.maxSevenZipDictMB;
  const archiveName = `/${sanitizeZipPath(bundleBaseName).replace(/\//g, "_")}.7z`;

  const cleanEntries: Array<{ name: string; data: ArrayBuffer }> = [];
  const relativeInputs: string[] = [];
  const usedNames = new Set<string>();
  for (const f of files) {
    const clean = resolveUniqueZipPath(f.name, usedNames);
    const copy = new Uint8Array(f.data.byteLength);
    copy.set(f.data);
    cleanEntries.push({ name: clean, data: copy.buffer });
    relativeInputs.push(clean);
  }

  const args = sevenZipArgsForPack(
    preset,
    maxDictMB,
    profile.ffmpegThreaded ? 2 : 1,
    archiveName,
    relativeInputs,
    opts.password,
  );

  opts.onProgress?.(0.45, "Compressing with LZMA2...");
  try {
    const res = await runInWorkerOrDirect({
      op: "pack",
      args,
      archivePath: archiveName,
      files: cleanEntries,
    });
    if (!res.archiveBytes || res.archiveBytes.byteLength === 0) {
      throw new Error("7-Zip worker returned an empty or missing archive payload.");
    }
    const outputBytes = new Uint8Array(res.archiveBytes);
    opts.onProgress?.(1.0, "7z archive complete.");
    const compressedBytes = outputBytes.length;
    const ratio =
      uncompressedBytes > 0
        ? Math.max(0, (uncompressedBytes - compressedBytes) / uncompressedBytes)
        : 0;

    return {
      data: outputBytes,
      format: "7z",
      filename: `${bundleBaseName}.7z`,
      mimeType: "application/x-7z-compressed",
      uncompressedBytes,
      compressedBytes,
      ratio,
    };
  } catch (err) {
    throw normalizeSevenZipError(err, "pack", opts.password);
  }
}

export async function extractSevenZip(
  archiveInput: Uint8Array | File,
  filename: string,
  opts: {
    password?: string;
    onProgress?: (ratio: number, message: string) => void;
  } = {},
): Promise<ArchiveFile[]> {
  const profile = resolveExecutionProfile();
  const isMobile = profile.browserProfile.formFactor === "mobile";
  const maxBytes = isMobile ? MAX_SEVENZIP_MOBILE_BYTES : MAX_SEVENZIP_DESKTOP_BYTES;

  opts.onProgress?.(0.2, "Loading 7-Zip WASM runtime from CDN...");
  try {
    const inputSize = archiveInput instanceof Uint8Array ? archiveInput.byteLength : archiveInput.size;
    if (inputSize > maxBytes) {
      throw new Error(`Archive size (${inputSize} bytes) exceeds safety limit (${maxBytes} bytes).`);
    }
    const rawBytes =
      archiveInput instanceof Uint8Array
        ? archiveInput
        : new Uint8Array(await archiveInput.arrayBuffer());
    const copy = new Uint8Array(rawBytes.byteLength);
    copy.set(rawBytes);

    opts.onProgress?.(0.5, "Extracting 7z archive...");
    const res = await runInWorkerOrDirect({
      op: "extract",
      archiveName: filename || "archive.7z",
      archiveBytes: copy.buffer,
      password: opts.password,
      maxTotalBytes: maxBytes,
    });
    if (!Array.isArray(res.files)) {
      throw new Error("7-Zip worker returned an invalid extraction payload.");
    }
    opts.onProgress?.(1.0, "Extraction complete.");
    return res.files.map((f) => ({
      name: f.name,
      data: new Uint8Array(f.data),
    }));
  } catch (err) {
    throw normalizeSevenZipError(err, "extract", opts.password);
  }
}
