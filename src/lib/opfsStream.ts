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

async function sweepStaleOpfsFiles(dir: DirectoryHandleLike): Promise<void> {
  if (typeof dir.keys !== "function") return;
  const cutoff = Date.now() - OPFS_STALE_MS;
  try {
    for await (const name of dir.keys()) {
      const m = TMP_NAME_TS_RE.exec(name);
      if (!m) continue;
      const ts = Number(m[1]);
      if (Number.isFinite(ts) && ts < cutoff) {
        await dir.removeEntry(name).catch(() => {});
      }
    }
  } catch {
    // Ignore stale-sweep failures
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
    void sweepStaleOpfsFiles(dir);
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
  const fileHandle = await dir.getFileHandle(fileName, { create: true });
  if (typeof fileHandle.createWritable !== "function") {
    await dir.removeEntry(fileName).catch(() => {});
    throw new Error("OPFS writable streams are not supported in this browser context.");
  }

  const writable = await fileHandle.createWritable();
  let closed = false;
  let cleaned = false;

  return {
    name: fileName,
    async write(chunk: Uint8Array) {
      if (chunk.byteLength === 0) return;
      await writable.write(chunk as unknown as BufferSource);
    },
    async close() {
      if (closed) return;
      closed = true;
      await writable.close();
    },
    async readBlob() {
      if (!closed) {
        closed = true;
        await writable.close();
      }
      const f = await fileHandle.getFile();
      return mimeType && f.type !== mimeType ? f.slice(0, f.size, mimeType) : f;
    },
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      if (!closed) {
        closed = true;
        if (typeof writable.abort === "function") {
          await writable.abort().catch(() => {});
        } else {
          await writable.close().catch(() => {});
        }
      }
      await dir.removeEntry(fileName).catch(() => {});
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

/**
 * Stream produced chunks directly to disk via `showSaveFilePicker` when supported,
 * otherwise buffer chunks (preferring OPFS when available) and emit a Blob download.
 */
export async function saveStreamOrBlob(
  filename: string,
  mimeType: string,
  producer: (writeChunk: (chunk: Uint8Array) => Promise<void>) => Promise<void>,
  fallbackTrigger: (blob: Blob, filename: string) => void | Promise<void> = triggerBlobDownload,
): Promise<{ method: "picker" | "blob"; bytes: number }> {
  const picker =
    typeof window !== "undefined"
      ? (window as unknown as {
          showSaveFilePicker?: (opts: {
            suggestedName: string;
          }) => Promise<{ createWritable: () => Promise<WritableLike> }>;
        }).showSaveFilePicker
      : undefined;

  if (typeof picker === "function") {
    let pickerHandle: { createWritable: () => Promise<WritableLike> } | null;
    try {
      pickerHandle = await picker({ suggestedName: filename });
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError") {
        throw err;
      }
      pickerHandle = null;
    }

    if (pickerHandle) {
      const writable = await pickerHandle.createWritable();
      let bytes = 0;
      try {
        await producer(async (chunk) => {
          if (chunk.byteLength === 0) return;
          bytes += chunk.byteLength;
          await writable.write(chunk as unknown as BufferSource);
        });
        await writable.close();
        return { method: "picker", bytes };
      } catch (err) {
        if (typeof writable.abort === "function") {
          await writable.abort(err).catch(() => {});
        } else {
          await writable.close().catch(() => {});
        }
        throw err;
      }
    }
  }

  // Fallback: collect chunks in OPFS (if supported) or memory and emit Blob.
  // Retain the OPFS temp file across `fallbackTrigger` so the returned lazy File/Blob
  // remains readable while the browser initiates an asynchronous object-URL download.
  let opfsHandle: OpfsTempHandle | null = null;
  if (await isOpfsSupported()) {
    try {
      opfsHandle = await openOpfsTempFile("save", mimeType);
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
      await Promise.resolve(fallbackTrigger(blob, filename));
      if (typeof document !== "undefined") {
        setTimeout(() => {
          void activeOpfsHandle.cleanup();
        }, OPFS_DOWNLOAD_CLEANUP_MS);
      }
      return { method: "blob", bytes };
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
  const blob = new Blob(chunks, { type: mimeType });
  await Promise.resolve(fallbackTrigger(blob, filename));
  return { method: "blob", bytes };
}
