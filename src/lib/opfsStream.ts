/**
 * opfsStream.ts — Origin Private File System (OPFS) scratch streaming and
 * File System Access API (`showSaveFilePicker`) disk-save helpers.
 *
 * Allows multi-hundred-MB and multi-GB operations to stream chunks instead of
 * accumulating duplicate buffers in JavaScript/WASM RAM, with automatic
 * fallback to Blob downloads on browsers or contexts without OPFS/picker.
 */

export interface OpfsTempHandle {
  readonly name: string;
  write: (chunk: Uint8Array) => Promise<void>;
  close: () => Promise<void>;
  readBlob: () => Promise<Blob>;
  cleanup: () => Promise<void>;
}

interface WritableLike {
  write: (data: BufferSource) => Promise<void>;
  close: () => Promise<void>;
  abort?: (reason?: unknown) => Promise<void>;
}

interface FileHandleLike {
  createWritable?: () => Promise<WritableLike>;
  getFile: () => Promise<File>;
}

interface DirectoryHandleLike {
  getDirectoryHandle: (
    name: string,
    opts?: { create?: boolean },
  ) => Promise<DirectoryHandleLike>;
  getFileHandle: (
    name: string,
    opts?: { create?: boolean },
  ) => Promise<FileHandleLike>;
  removeEntry: (name: string) => Promise<void>;
  keys?: () => AsyncIterable<string>;
}

const TMP_DIR_NAME = "cz-tmp";
const OPFS_STALE_MS = 10 * 60 * 1000;
const OPFS_DOWNLOAD_CLEANUP_MS = 60 * 1000;
const TMP_NAME_TS_RE = /^[^-]+-(\d{13})-[a-z0-9]+\.bin$/i;

function opfsLockName(fileName: string): string {
  return `cz-opfs-tmp:${fileName}`;
}

interface LocksLike {
  request: <T>(
    name: string,
    optsOrCb: { ifAvailable?: boolean; mode?: "exclusive" | "shared" } | ((lock: unknown) => Promise<T>),
    cb?: (lock: unknown) => Promise<T>,
  ) => Promise<T>;
}

function getLocksApi(): LocksLike | null {
  if (typeof navigator === "undefined") return null;
  const locks = (navigator as unknown as { locks?: LocksLike }).locks;
  return locks && typeof locks.request === "function" ? locks : null;
}

async function acquireOpfsEntryLock(fileName: string): Promise<() => void> {
  const locks = getLocksApi();
  if (!locks) return () => {};

  let release: () => void = () => {};
  let settled = false;
  await new Promise<void>((ready) => {
    const finishReady = () => {
      if (!settled) {
        settled = true;
        ready();
      }
    };
    void locks
      .request(
        opfsLockName(fileName),
        () =>
          new Promise<void>((done) => {
            release = done;
            finishReady();
          }),
      )
      .catch(() => {
        finishReady();
      });
  });
  return release;
}

async function sweepStaleOpfsFiles(dir: DirectoryHandleLike): Promise<void> {
  if (typeof dir.keys !== "function") return;
  const cutoff = Date.now() - OPFS_STALE_MS;
  const locks = getLocksApi();
  try {
    for await (const name of dir.keys()) {
      const m = TMP_NAME_TS_RE.exec(name);
      if (!m) continue;
      const ts = Number(m[1]);
      if (!Number.isFinite(ts) || ts >= cutoff) continue;

      if (locks) {
        await locks
          .request(opfsLockName(name), { ifAvailable: true }, async (lock) => {
            if (!lock) return;
            await dir.removeEntry(name).catch(() => {});
          })
          .catch(() => {});
      } else {
        await dir.removeEntry(name).catch(() => {});
      }
    }
  } catch {
    // Ignore stale-sweep failures
  }
}

let _pendingSweepPromise: Promise<void> | null = null;

/** Awaits any in-flight background stale-file sweep triggered by `getOpfsTmpDir()`. */
export async function waitForPendingOpfsSweepForTesting(): Promise<void> {
  if (_pendingSweepPromise) {
    await _pendingSweepPromise;
  }
}

async function getOpfsTmpDir(): Promise<DirectoryHandleLike | null> {
  if (typeof navigator === "undefined") return null;
  const storage = navigator.storage as
    | (StorageManager & { getDirectory?: () => Promise<DirectoryHandleLike> })
    | undefined;
  if (!storage || typeof storage.getDirectory !== "function") return null;
  try {
    const root = await storage.getDirectory();
    const dir = await root.getDirectoryHandle(TMP_DIR_NAME, { create: true });
    const sweep = sweepStaleOpfsFiles(dir);
    _pendingSweepPromise = sweep;
    void sweep.finally(() => {
      if (_pendingSweepPromise === sweep) _pendingSweepPromise = null;
    });
    return dir;
  } catch {
    return null;
  }
}

export async function isOpfsSupported(): Promise<boolean> {
  const dir = await getOpfsTmpDir();
  if (!dir) return false;
  if (
    typeof FileSystemFileHandle !== "undefined" &&
    typeof FileSystemFileHandle.prototype?.createWritable !== "function"
  ) {
    return false;
  }
  return true;
}

async function openOpfsTempFile(
  prefix: string,
  mimeType = "application/octet-stream",
): Promise<OpfsTempHandle> {
  const dir = await getOpfsTmpDir();
  if (!dir) {
    throw new Error("OPFS is not available in this browser context.");
  }

  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24) || "tmp";
  const fileName = `${safePrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bin`;
  // Hold a cross-tab exclusive Web Lock from entry creation through cleanup so stale sweeps
  // in other tabs never remove an active entry while writing or between close() and getFile().
  const releaseLock = await acquireOpfsEntryLock(fileName);
  let writable: WritableLike;
  let fileHandle: FileHandleLike;
  try {
    fileHandle = await dir.getFileHandle(fileName, { create: true });
    if (typeof fileHandle.createWritable !== "function") {
      await dir.removeEntry(fileName).catch(() => {});
      throw new Error("OPFS writable streams are not supported in this browser context.");
    }
    writable = await fileHandle.createWritable();
  } catch (err) {
    releaseLock();
    throw err;
  }

  let closed = false;
  let cleaned = false;

  let closePromise: Promise<void> | null = null;
  let cleanupPromise: Promise<void> | null = null;

  const ensureClosed = async () => {
    if (closed) return;
    if (!closePromise) {
      closePromise = writable.close().then(() => {
        closed = true;
      });
    }
    await closePromise;
  };

  return {
    name: fileName,
    async write(chunk: Uint8Array) {
      if (cleaned || closed || closePromise) {
        throw new Error("Cannot write to a closed or cleaned OPFS temp file.");
      }
      if (chunk.byteLength === 0) return;
      await writable.write(chunk as unknown as BufferSource);
    },
    async close() {
      await ensureClosed();
    },
    async readBlob() {
      await ensureClosed();
      const f = await fileHandle.getFile();
      return mimeType && f.type !== mimeType ? f.slice(0, f.size, mimeType) : f;
    },
    async cleanup() {
      if (cleaned && cleanupPromise) {
        await cleanupPromise;
        return;
      }
      if (cleanupPromise) {
        await cleanupPromise;
        return;
      }
      cleanupPromise = (async () => {
        try {
          if (closePromise) {
            await closePromise.catch(() => {});
          }
          if (!closed) {
            closed = true;
            if (typeof writable.abort === "function") {
              await writable.abort().catch(() => {});
            } else {
              await writable.close().catch(() => {});
            }
          }
          await dir.removeEntry(fileName).catch(() => {});
        } finally {
          cleaned = true;
          releaseLock();
        }
      })();
      await cleanupPromise;
    },
  };
}

export async function withOpfsTempFile<T>(
  prefix: string,
  fn: (handle: OpfsTempHandle) => Promise<T>,
  mimeType = "application/octet-stream",
): Promise<T> {
  const handle = await openOpfsTempFile(prefix, mimeType);
  try {
    return await fn(handle);
  } finally {
    await handle.cleanup();
  }
}

export async function streamFileToOpfs(
  file: Blob,
  handle: OpfsTempHandle,
  chunkSize = 4 * 1024 * 1024,
): Promise<void> {
  for (let offset = 0; offset < file.size; offset += chunkSize) {
    const slice = file.slice(offset, Math.min(file.size, offset + chunkSize));
    const buf = new Uint8Array(await slice.arrayBuffer());
    await handle.write(buf);
  }
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export interface SavePickerHandle {
  createWritable: () => Promise<WritableLike>;
}

/**
 * Prompt `showSaveFilePicker` immediately within a user-activation gesture.
 * Re-throws `AbortError` when the user cancels; returns `null` when unavailable.
 */
export async function tryOpenSaveFilePicker(
  filename: string,
): Promise<SavePickerHandle | null> {
  const picker =
    typeof window !== "undefined"
      ? (window as unknown as {
          showSaveFilePicker?: (opts: {
            suggestedName: string;
          }) => Promise<SavePickerHandle>;
        }).showSaveFilePicker
      : undefined;

  if (typeof picker !== "function") return null;
  try {
    return await picker({ suggestedName: filename });
  } catch (err) {
    if ((err as { name?: string })?.name === "AbortError") {
      throw err;
    }
    return null;
  }
}

/**
 * Stream produced chunks into an already-opened `SavePickerHandle`,
 * aborting (never committing) the writable swap file if writing fails.
 */
export async function writeProducerToPickerHandle(
  pickerHandle: SavePickerHandle,
  producer: (writeChunk: (chunk: Uint8Array) => Promise<void>) => Promise<void>,
): Promise<number> {
  const writable = await pickerHandle.createWritable();
  let bytes = 0;
  try {
    await producer(async (chunk) => {
      if (chunk.byteLength === 0) return;
      bytes += chunk.byteLength;
      await writable.write(chunk as unknown as BufferSource);
    });
    await writable.close();
    return bytes;
  } catch (err) {
    if (typeof writable.abort === "function") {
      await writable.abort(err).catch(() => {});
    } else {
      await writable.close().catch(() => {});
    }
    throw err;
  }
}

async function runProducerToTempBlob(
  prefix: string,
  mimeType: string,
  producer: (writeChunk: (chunk: Uint8Array) => Promise<void>) => Promise<void>,
): Promise<{ blob: Blob; bytes: number; isOpfs: boolean; cleanup: () => Promise<void> }> {
  let opfsHandle: OpfsTempHandle | null = null;
  if (await isOpfsSupported()) {
    try {
      opfsHandle = await openOpfsTempFile(prefix, mimeType);
    } catch {
      opfsHandle = null;
    }
  }

  if (opfsHandle) {
    const activeOpfsHandle = opfsHandle;
    let bytes = 0;
    try {
      await producer(async (chunk) => {
        if (chunk.byteLength === 0) return;
        bytes += chunk.byteLength;
        await activeOpfsHandle.write(chunk);
      });
      const blob = await activeOpfsHandle.readBlob();
      return {
        blob,
        bytes,
        isOpfs: true,
        cleanup: () => activeOpfsHandle.cleanup(),
      };
    } catch (err) {
      await activeOpfsHandle.cleanup().catch(() => {});
      throw err;
    }
  }

  const chunks: BlobPart[] = [];
  let bytes = 0;
  await producer(async (chunk) => {
    if (chunk.byteLength === 0) return;
    bytes += chunk.byteLength;
    chunks.push(new Uint8Array(chunk));
  });
  return {
    blob: new Blob(chunks, { type: mimeType }),
    bytes,
    isOpfs: false,
    cleanup: async () => {},
  };
}

/**
 * Stage produced chunks into temporary OPFS storage (falling back to in-memory Blob)
 * without opening a destination save handle upfront. Cleans up immediately on error;
 * caller owns `cleanup()` on success once the staged Blob is no longer needed.
 */
export async function stageProducerToTempBlob(
  producer: (writeChunk: (chunk: Uint8Array) => Promise<void>) => Promise<void>,
  mimeType = "application/octet-stream",
): Promise<{ blob: Blob; bytes: number; cleanup: () => Promise<void> }> {
  const staged = await runProducerToTempBlob("stage", mimeType, producer);
  return {
    blob: staged.blob,
    bytes: staged.bytes,
    cleanup: staged.cleanup,
  };
}

/**
 * Prompt `showSaveFilePicker` directly inside a Save click handler and stream
 * `blob` to disk, falling back to `triggerBlobDownload` if picker is unavailable.
 */
export async function saveBlobViaPickerOrDownload(
  blob: Blob,
  filename: string,
  chunkSize = 4 * 1024 * 1024,
): Promise<{ method: "picker" | "blob"; bytes: number }> {
  const pickerHandle = await tryOpenSaveFilePicker(filename);
  if (pickerHandle) {
    const bytes = await writeProducerToPickerHandle(pickerHandle, async (writeChunk) => {
      for (let offset = 0; offset < blob.size; offset += chunkSize) {
        const slice = blob.slice(offset, Math.min(blob.size, offset + chunkSize));
        await writeChunk(new Uint8Array(await slice.arrayBuffer()));
      }
    });
    return { method: "picker", bytes };
  }
  triggerBlobDownload(blob, filename);
  return { method: "blob", bytes: blob.size };
}

/**
 * Stream produced chunks directly to disk via `showSaveFilePicker` when supported,
 * otherwise buffer chunks (preferring OPFS when available) and emit a Blob download.
 */
export async function saveStreamOrBlob(
  filename: string,
  mimeType: string,
  producer: (writeChunk: (chunk: Uint8Array) => Promise<void>) => Promise<void>,
  fallbackTrigger: (blob: Blob, filename: string) => void | Promise<void> = triggerBlobDownload,
  preOpenedPicker?: SavePickerHandle | null,
): Promise<{ method: "picker" | "blob"; bytes: number; cleanup?: () => Promise<void> }> {
  const pickerHandle =
    preOpenedPicker !== undefined
      ? preOpenedPicker
      : await tryOpenSaveFilePicker(filename);
  if (pickerHandle) {
    const bytes = await writeProducerToPickerHandle(pickerHandle, producer);
    return { method: "picker", bytes };
  }

  // Fallback: collect chunks in OPFS (if supported) or memory and emit Blob.
  // Retain the OPFS temp file across `fallbackTrigger` so the returned lazy File/Blob
  // remains readable while the browser initiates an asynchronous object-URL download.
  const staged = await runProducerToTempBlob("save", mimeType, producer);
  try {
    await Promise.resolve(fallbackTrigger(staged.blob, filename));
    let cleanup: (() => Promise<void>) | undefined;
    if (staged.isOpfs) {
      let cleaned = false;
      let timer: ReturnType<typeof setTimeout>;
      const runCleanup = async () => {
        if (cleaned) return;
        cleaned = true;
        clearTimeout(timer);
        await staged.cleanup().catch(() => {});
      };
      timer = setTimeout(() => {
        void runCleanup();
      }, OPFS_DOWNLOAD_CLEANUP_MS);
      if (typeof document === "undefined") {
        (timer as unknown as { unref?: () => void }).unref?.();
      }
      cleanup = runCleanup;
    }
    return {
      method: "blob",
      bytes: staged.bytes,
      ...(cleanup ? { cleanup } : {}),
    };
  } catch (err) {
    await staged.cleanup().catch(() => {});
    throw err;
  }
}
