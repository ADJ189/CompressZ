/**
 * archives.ts — Multi-engine multi-file archive creator and extractor.
 *
 * Supports:
 *  - .zip (Standard Deflate & Store via zip.ts)
 *  - .tar.gz / .tgz (POSIX UStar tarball streamed through native CompressionStream('gzip'))
 *  - .gz (Single file native Gzip stream)
 *  - .tar (Fast uncompressed POSIX container)
 *
 * Bounded streaming chunking (64 KiB segments) to minimize heap pressure on low-memory devices.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { writeZip, readZip, streamZip, resolveUniqueZipPath, type ZipEntryIn } from "./zip";
import { writeTar, readTar, streamTar, sanitizeTarPath, type TarEntry } from "./tar";
import { packSevenZip, extractSevenZip, type SevenZipPreset } from "./sevenZip";
import type { EngineWarning } from "./types";

export type ArchiveFormat = "zip" | "tar.gz" | "gz" | "tar" | "7z";

export interface ArchiveFile {
  name: string;
  data: Uint8Array;
}

export interface ArchiveResult {
  data: Uint8Array;
  format: ArchiveFormat;
  filename: string;
  mimeType: string;
  uncompressedBytes: number;
  compressedBytes: number;
  ratio: number;
  warnings?: EngineWarning[];
}

/**
 * Checks if modern Web Streams CompressionStream is supported in the environment.
 */
export function isNativeCompressionSupported(format: "gzip" | "deflate" | "deflate-raw" = "gzip"): boolean {
  if (typeof CompressionStream === "undefined") return false;
  try {
    new CompressionStream(format);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pipes a byte buffer through a native Web Streams CompressionStream in 64 KiB chunks.
 */
export async function streamCompressBytes(
  bytes: Uint8Array,
  format: "gzip" | "deflate" | "deflate-raw" = "gzip",
  onProgress?: (ratio: number) => void,
): Promise<Uint8Array> {
  const cs = new CompressionStream(format);
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();

  const chunkSize = 64 * 1024; // 64 KiB chunks for smooth memory footprint
  const total = bytes.length;
  let written = 0;

  // Stream write in background. Attach a rejection observer immediately to prevent
  // unhandled rejection warnings, but preserve the writer promise's error for the final await.
  let writerError: unknown = null;
  const writePromise = (async () => {
    for (let offset = 0; offset < total; offset += chunkSize) {
      const slice = bytes.subarray(offset, Math.min(total, offset + chunkSize));
      await writer.write(slice as BufferSource);
      written += slice.length;
      onProgress?.(total > 0 ? (written / total) * 0.7 : 0.5);
    }
    await writer.close();
  })();

  writePromise.catch((err) => {
    writerError = err;
  });

  // Collect compressed chunks
  const outChunks: Uint8Array[] = [];
  let compressedTotal = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      outChunks.push(value);
      compressedTotal += value.length;
    }
  } catch (readerErr) {
    try {
      await writer.abort(readerErr);
    } catch {
      // Ignored: writer abort error
    }
    throw readerErr;
  }

  try {
    await writePromise;
  } catch (err) {
    throw writerError ?? err;
  }
  if (writerError) {
    throw writerError;
  }

  onProgress?.(1.0);

  const combined = new Uint8Array(compressedTotal);
  let pos = 0;
  for (const chunk of outChunks) {
    combined.set(chunk, pos);
    pos += chunk.length;
  }

  return combined;
}

/**
 * Upper bound for a single decompressed `.gz` / `.tar.gz` / `.tar` payload.
 * Matches the ZIP reader's aggregate limit; a gzip bomb must fail in bounded
 * time and memory rather than filling the heap.
 */
export const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024;

/**
 * Reads the uncompressed size recorded in a gzip trailer (ISIZE). The value is
 * modulo 2^32, so it is only a cheap pre-check: the streaming cap below is the
 * real guard.
 */
export function gzipUncompressedSize(bytes: Uint8Array): number | null {
  if (bytes.length < 18) return null;
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return dv.getUint32(bytes.length - 4, true);
}

/**
 * Pipes a compressed byte buffer through a native Web Streams DecompressionStream,
 * cancelling as soon as the output passes `maxBytes`.
 */
export async function streamDecompressBytes(
  bytes: Uint8Array,
  format: "gzip" | "deflate" | "deflate-raw" = "gzip",
  maxBytes: number = MAX_DECOMPRESSED_BYTES,
): Promise<Uint8Array> {
  const ds = new DecompressionStream(format);
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  const writePromise = (async () => {
    try {
      await writer.write(bytes as BufferSource);
      await writer.close();
    } catch {
      // Ignore write errors if decompression stream is closed or aborted early
    }
  })();

  const outChunks: Uint8Array[] = [];
  let decompressedTotal = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    outChunks.push(value);
    decompressedTotal += value.length;
    if (decompressedTotal > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        // Ignored: cancellation error
      }
      void writePromise;
      throw new Error(
        `Decompressed data exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`,
      );
    }
  }

  await writePromise;

  const combined = new Uint8Array(decompressedTotal);
  let pos = 0;
  for (const chunk of outChunks) {
    combined.set(chunk, pos);
    pos += chunk.length;
  }

  return combined;
}

function assertGzipWithinLimit(bytes: Uint8Array): void {
  const declared = gzipUncompressedSize(bytes);
  if (declared !== null && declared > MAX_DECOMPRESSED_BYTES) {
    throw new Error(
      `Decompressed data exceeds ${Math.round(MAX_DECOMPRESSED_BYTES / (1024 * 1024))} MB limit.`,
    );
  }
}

const TEXT_ENCODER = new TextEncoder();
const TAR_NAME_MAX_BYTES = 255;
const STREAM_HASH_CHUNK_BYTES = 2 * 1024 * 1024;

function utf8ByteLength(str: string): number {
  return TEXT_ENCODER.encode(str).length;
}

function truncateUtf8ToBytes(str: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const encoded = TEXT_ENCODER.encode(str);
  if (encoded.length <= maxBytes) return str;
  let end = maxBytes;
  while (end > 0 && (encoded[end] & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(encoded.subarray(0, end));
}

/**
 * Resolves a collision-free TAR entry path fitting within the 100-byte UStar name field.
 */
export function resolveUniqueTarPath(name: string, usedNames: Set<string>): string {
  const safeName = sanitizeTarPath(name);
  let candidate = sanitizeTarPath(truncateUtf8ToBytes(safeName, TAR_NAME_MAX_BYTES));
  if (!usedNames.has(candidate)) {
    usedNames.add(candidate);
    return candidate;
  }

  const slash = safeName.lastIndexOf("/");
  const dot = safeName.lastIndexOf(".");
  const hasExt = dot > slash;
  let base = hasExt ? safeName.slice(0, dot) : safeName;
  let ext = hasExt ? safeName.slice(dot) : "";
  if (utf8ByteLength(ext) > TAR_NAME_MAX_BYTES - 12) {
    base = safeName;
    ext = "";
  }

  let n = 2;
  for (;;) {
    const suffix = ` (${n})${ext}`;
    const maxBaseBytes = TAR_NAME_MAX_BYTES - utf8ByteLength(suffix);
    let trimmedBase = truncateUtf8ToBytes(base, maxBaseBytes);
    let trimmedEnd = trimmedBase.length;
    while (trimmedEnd > 0 && trimmedBase.charCodeAt(trimmedEnd - 1) === 0x2f) {
      trimmedEnd--;
    }
    if (trimmedEnd < trimmedBase.length) {
      trimmedBase = trimmedBase.slice(0, trimmedEnd);
    }
    candidate = sanitizeTarPath(`${trimmedBase}${suffix}`);
    if (utf8ByteLength(candidate) > TAR_NAME_MAX_BYTES) {
      candidate = sanitizeTarPath(truncateUtf8ToBytes(candidate, TAR_NAME_MAX_BYTES));
    }
    if (!usedNames.has(candidate)) {
      usedNames.add(candidate);
      return candidate;
    }
    n++;
  }
}

export interface PlannedArchivePaths {
  entryPaths: string[];
  manifestPath?: string;
}

/**
 * Computes deterministic, collision-free entry paths (and optional manifest path)
 * matching the target archive format's filename constraints.
 */
export function planArchivePaths(
  names: readonly string[],
  format: ArchiveFormat = "zip",
  options?: { includeManifest?: boolean; manifestName?: string },
): PlannedArchivePaths {
  const isTar = format === "tar" || format === "tar.gz";
  const resolvePath = isTar ? resolveUniqueTarPath : resolveUniqueZipPath;
  const used = new Set<string>();
  const entryPaths = names.map((name) => resolvePath(name, used));
  if (!options?.includeManifest) {
    return { entryPaths };
  }
  const manifestPath = resolvePath(options.manifestName ?? "CHECKSUMS.sha256", used);
  return { entryPaths, manifestPath };
}

function escapeGnuChecksumPath(path: string): { escaped: string; needsPrefix: boolean } {
  let needsPrefix = false;
  let escaped = "";
  for (let i = 0; i < path.length; i++) {
    const ch = path[i];
    if (ch === "\\") {
      escaped += "\\\\";
      needsPrefix = true;
    } else if (ch === "\n") {
      escaped += "\\n";
      needsPrefix = true;
    } else if (ch === "\r") {
      escaped += "\\r";
      needsPrefix = true;
    } else {
      escaped += ch;
    }
  }
  return { escaped, needsPrefix };
}

function formatSha256ManifestLine(hex: string, cleanPath: string): string {
  const { escaped, needsPrefix } = escapeGnuChecksumPath(cleanPath);
  return `${needsPrefix ? "\\" : ""}${hex}  ${escaped}`;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Build a standard `sha256sum`-compatible UTF-8 checksum manifest (`<hex>  <path>\n`).
 */
export async function buildSha256Manifest(
  files: ArchiveFile[],
  options?: { format?: ArchiveFormat; plannedPaths?: readonly string[] },
): Promise<Uint8Array> {
  const paths =
    options?.plannedPaths ??
    planArchivePaths(
      files.map((f) => f.name),
      options?.format ?? "zip",
    ).entryPaths;
  const lines: string[] = [];
  for (let i = 0; i < files.length; i++) {
    const cleanPath = paths[i];
    const digest = await crypto.subtle.digest("SHA-256", files[i].data as BufferSource);
    const hex = bytesToHex(new Uint8Array(digest));
    lines.push(formatSha256ManifestLine(hex, cleanPath));
  }
  return TEXT_ENCODER.encode(`${lines.join("\n")}\n`);
}

/**
 * Stream-hash Blob/File inputs in bounded chunks so checksumming does not retain
 * full file buffers in memory before archive streaming begins.
 */
export async function buildSha256ManifestFromBlobs(
  items: ReadonlyArray<{ name: string; file: Blob }>,
  options?: { format?: ArchiveFormat },
): Promise<{ manifestData: Uint8Array; entryPaths: string[]; manifestPath: string }> {
  const plan = planArchivePaths(
    items.map((it) => it.name),
    options?.format ?? "zip",
    { includeManifest: true },
  );
  const lines: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const blob = items[i].file;
    const hasher = sha256.create();
    for (let off = 0; off < blob.size; off += STREAM_HASH_CHUNK_BYTES) {
      const chunk = new Uint8Array(
        await blob.slice(off, Math.min(blob.size, off + STREAM_HASH_CHUNK_BYTES)).arrayBuffer(),
      );
      hasher.update(chunk);
    }
    const hex = bytesToHex(hasher.digest());
    lines.push(formatSha256ManifestLine(hex, plan.entryPaths[i]));
  }
  return {
    manifestData: TEXT_ENCODER.encode(`${lines.join("\n")}\n`),
    entryPaths: plan.entryPaths,
    manifestPath: plan.manifestPath!,
  };
}

/**
 * Bundles multiple files into a chosen archive format.
 */
export async function createArchive(
  files: ArchiveFile[],
  format: ArchiveFormat = "zip",
  bundleBaseName: string = "archive",
  onProgress?: (ratio: number, message: string) => void,
  options?: { sevenZipPreset?: SevenZipPreset; password?: string; includeChecksums?: boolean },
): Promise<ArchiveResult> {
  if (files.length === 0) {
    throw new Error("Cannot create archive: no files provided.");
  }

  const isTarFormat = format === "tar" || format === "tar.gz";
  const includeManifest = Boolean(options?.includeChecksums && format !== "gz");
  const plan =
    format === "gz"
      ? null
      : planArchivePaths(
          files.map((f) => f.name),
          format,
          { includeManifest },
        );

  let effectiveFiles = isTarFormat
    ? files.map((f, i) => ({ name: plan!.entryPaths[i], data: f.data }))
    : files;

  if (includeManifest && plan) {
    onProgress?.(0.1, "Computing SHA-256 manifest...");
    const manifestData = await buildSha256Manifest(files, {
      format,
      plannedPaths: plan.entryPaths,
    });
    effectiveFiles = [...effectiveFiles, { name: plan.manifestPath!, data: manifestData }];
  }

  if (format === "7z") {
    return await packSevenZip(effectiveFiles, bundleBaseName, {
      preset: options?.sevenZipPreset,
      password: options?.password,
      onProgress,
    });
  }

  const uncompressedBytes = effectiveFiles.reduce((acc, f) => acc + f.data.length, 0);

  let outputBytes: Uint8Array;
  let filename: string;
  let mimeType: string;

  switch (format) {
    case "zip": {
      onProgress?.(0.2, "Packing ZIP archive...");
      const zipEntries: ZipEntryIn[] = effectiveFiles.map((f) => ({
        name: f.name,
        data: f.data,
      }));
      outputBytes = await writeZip(zipEntries, {
        maxCompressionRatio: ZIP_EXTRACT_LIMITS.maxCompressionRatio,
      });
      filename = `${bundleBaseName}.zip`;
      mimeType = "application/zip";
      break;
    }
    case "tar.gz": {
      onProgress?.(0.2, "Building POSIX tarball...");
      const tarEntries: TarEntry[] = effectiveFiles.map((f) => ({
        name: f.name,
        data: f.data,
      }));
      const rawTar = writeTar(tarEntries);
      onProgress?.(0.5, "Streaming Gzip compression...");
      outputBytes = await streamCompressBytes(rawTar, "gzip", (p) =>
        onProgress?.(0.5 + p * 0.45, `Compressing Gzip: ${Math.round(p * 100)}%`),
      );
      filename = `${bundleBaseName}.tar.gz`;
      mimeType = "application/gzip";
      break;
    }
    case "gz": {
      if (files.length > 1) {
        // Multi-file Gzip automatically converts to tar.gz
        return createArchive(files, "tar.gz", bundleBaseName, onProgress, options);
      }
      onProgress?.(0.3, "Streaming single-file Gzip...");
      outputBytes = await streamCompressBytes(files[0].data, "gzip", (p) =>
        onProgress?.(0.3 + p * 0.65, `Gzip compression: ${Math.round(p * 100)}%`),
      );
      filename = `${files[0].name}.gz`;
      mimeType = "application/gzip";
      break;
    }
    case "tar": {
      onProgress?.(0.5, "Packaging uncompressed tarball...");
      const tarEntries: TarEntry[] = effectiveFiles.map((f) => ({
        name: f.name,
        data: f.data,
      }));
      outputBytes = writeTar(tarEntries);
      filename = `${bundleBaseName}.tar`;
      mimeType = "application/x-tar";
      break;
    }
  }

  onProgress?.(1.0, "Archive complete.");

  const compressedBytes = outputBytes.length;
  const ratio = uncompressedBytes > 0 ? (uncompressedBytes - compressedBytes) / uncompressedBytes : 0;

  return {
    data: outputBytes,
    format,
    filename,
    mimeType,
    uncompressedBytes,
    compressedBytes,
    ratio: Math.max(0, ratio),
  };
}

/**
 * Raised limits for user-initiated archive extraction in Archives Workbench,
 * while retaining a strict compression-ratio guard against decompression bombs.
 */
export const ZIP_EXTRACT_LIMITS = {
  maxEntries: 50_000,
  maxEntryBytes: 512 * 1024 * 1024,
  maxAggregateBytes: 1024 * 1024 * 1024,
  maxCompressionRatio: 200,
} as const;

async function extractZipBytes(
  archiveBytes: Uint8Array,
  onDuplicate?: (originalName: string, renamedName: string) => void,
): Promise<ArchiveFile[]> {
  const arrayBuffer = archiveBytes.buffer.slice(
    archiveBytes.byteOffset,
    archiveBytes.byteOffset + archiveBytes.byteLength,
  ) as ArrayBuffer;
  const entries = await readZip(arrayBuffer, {
    ...ZIP_EXTRACT_LIMITS,
    onDuplicate,
  });
  const result: ArchiveFile[] = [];
  for (const [name, data] of entries.entries()) {
    result.push({ name, data });
  }
  return result;
}

function extractTarBytes(archiveBytes: Uint8Array): ArchiveFile[] {
  if (archiveBytes.byteLength > MAX_DECOMPRESSED_BYTES) {
    throw new Error(
      `Decompressed data exceeds ${Math.round(MAX_DECOMPRESSED_BYTES / (1024 * 1024))} MB limit.`,
    );
  }
  const tarEntries = readTar(archiveBytes, { maxTotalBytes: MAX_DECOMPRESSED_BYTES });
  return tarEntries.map((t) => ({ name: t.name, data: t.data }));
}

function hasUstarMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 263 &&
    bytes[257] === 0x75 &&
    bytes[258] === 0x73 &&
    bytes[259] === 0x74 &&
    bytes[260] === 0x61 &&
    bytes[261] === 0x72
  );
}

/**
 * Extracts files from a supported archive (.zip, .7z, .tar.gz, .tgz, .tar, .gz).
 */
export async function extractArchive(
  archiveBytes: Uint8Array,
  filename: string,
  options?: {
    password?: string;
    onProgress?: (ratio: number, message: string) => void;
    onDuplicate?: (originalName: string, renamedName: string) => void;
  },
): Promise<ArchiveFile[]> {
  const lower = filename.toLowerCase();

  if (lower.endsWith(".7z")) {
    return await extractSevenZip(archiveBytes, filename, {
      password: options?.password,
      onProgress: options?.onProgress,
    });
  }

  if (lower.endsWith(".zip")) {
    return await extractZipBytes(archiveBytes, options?.onDuplicate);
  }

  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
    assertGzipWithinLimit(archiveBytes);
    const rawTar = await streamDecompressBytes(archiveBytes, "gzip");
    return readTar(rawTar, { maxTotalBytes: MAX_DECOMPRESSED_BYTES }).map((t) => ({
      name: t.name,
      data: t.data,
    }));
  }

  if (lower.endsWith(".tar")) {
    return extractTarBytes(archiveBytes);
  }

  if (lower.endsWith(".gz")) {
    assertGzipWithinLimit(archiveBytes);
    const decompressed = await streamDecompressBytes(archiveBytes, "gzip");
    const cleanName = filename.replace(/\.gz$/i, "");
    return [{ name: cleanName, data: decompressed }];
  }

  // Fallback to binary magic signature detection when the filename extension is unrecognized.
  if (
    archiveBytes.length >= 6 &&
    archiveBytes[0] === 0x37 &&
    archiveBytes[1] === 0x7a &&
    archiveBytes[2] === 0xbc &&
    archiveBytes[3] === 0xaf &&
    archiveBytes[4] === 0x27 &&
    archiveBytes[5] === 0x1c
  ) {
    return await extractSevenZip(archiveBytes, filename, {
      password: options?.password,
      onProgress: options?.onProgress,
    });
  }

  if (
    archiveBytes.length >= 4 &&
    archiveBytes[0] === 0x50 &&
    archiveBytes[1] === 0x4b &&
    ((archiveBytes[2] === 0x03 && archiveBytes[3] === 0x04) ||
      (archiveBytes[2] === 0x05 && archiveBytes[3] === 0x06))
  ) {
    return await extractZipBytes(archiveBytes, options?.onDuplicate);
  }

  if (archiveBytes.length >= 2 && archiveBytes[0] === 0x1f && archiveBytes[1] === 0x8b) {
    assertGzipWithinLimit(archiveBytes);
    const decompressed = await streamDecompressBytes(archiveBytes, "gzip");
    if (hasUstarMagic(decompressed)) {
      return readTar(decompressed, { maxTotalBytes: MAX_DECOMPRESSED_BYTES }).map((t) => ({
        name: t.name,
        data: t.data,
      }));
    }
    const cleanName = filename.includes(".")
      ? filename.replace(/\.[^.]+$/, "") || "extracted-file"
      : `${filename}-decompressed`;
    return [{ name: cleanName, data: decompressed }];
  }

  if (archiveBytes.length >= 512 && hasUstarMagic(archiveBytes)) {
    return extractTarBytes(archiveBytes);
  }

  throw new Error(`Unsupported archive format for file "${filename}". Expected .zip, .tar.gz, .tar, .gz, or .7z.`);
}

/**
 * Stream-creates `.zip` (with Zip64 support), `.tar`, or `.tar.gz` archives
 * directly from Blob/File inputs into a chunk `sink` (OPFS or `showSaveFilePicker`),
 * keeping memory usage bounded to small chunks instead of buffering full archives.
 */
export async function streamCreateArchive(
  items: Array<{ name: string; file: Blob }>,
  format: "zip" | "tar" | "tar.gz",
  sink: (chunk: Uint8Array) => Promise<void>,
  opts: {
    forceZip64?: boolean;
    prePlanned?: boolean;
    onProgress?: (ratio: number, message: string) => void;
  } = {},
): Promise<{ totalBytes: number; isZip64?: boolean }> {
  if (items.length === 0) {
    throw new Error("Cannot create archive: no files provided.");
  }

  if (format === "zip") {
    opts.onProgress?.(0.05, "Streaming ZIP archive...");
    const res = await streamZip(items, sink, {
      forceZip64: opts.forceZip64,
      maxCompressionRatio: ZIP_EXTRACT_LIMITS.maxCompressionRatio,
      onProgress: (r) => opts.onProgress?.(r, `Packing ZIP: ${Math.round(r * 100)}%`),
    });
    return { totalBytes: res.totalBytes, isZip64: res.isZip64 };
  }

  const plannedTarItems = opts.prePlanned
    ? items
    : (() => {
        const tarPlan = planArchivePaths(
          items.map((it) => it.name),
          format,
        );
        return items.map((it, i) => ({ ...it, name: tarPlan.entryPaths[i] }));
      })();

  if (format === "tar") {
    opts.onProgress?.(0.05, "Streaming POSIX TAR archive...");
    const totalBytes = await streamTar(plannedTarItems, sink, {
      onProgress: (r) => opts.onProgress?.(r, `Packing TAR: ${Math.round(r * 100)}%`),
    });
    return { totalBytes };
  }

  // tar.gz: streamTar -> CompressionStream('gzip') -> sink
  opts.onProgress?.(0.05, "Streaming TAR + Gzip...");
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();
  let totalBytes = 0;
  let writeErr: unknown = null;

  const writePromise = (async () => {
    try {
      await streamTar(
        plannedTarItems,
        async (chunk) => {
          await writer.write(chunk as unknown as BufferSource);
        },
        {
          onProgress: (r) =>
            opts.onProgress?.(r * 0.95, `Compressing tar.gz: ${Math.round(r * 100)}%`),
        },
      );
      await writer.close();
    } catch (err) {
      writeErr = err;
      try {
        await writer.abort(err);
      } catch {
        // ignore
      }
    }
  })();

  let sinkErr: unknown = null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        totalBytes += value.byteLength;
        try {
          await sink(value);
        } catch (err) {
          sinkErr = err;
          throw err;
        }
      }
    }
  } catch (err) {
    try {
      await reader.cancel(err);
    } catch {
      // ignore
    }
    await writePromise;
    if (sinkErr !== null) throw sinkErr;
    throw writeErr ?? err;
  }
  await writePromise;
  if (writeErr) throw writeErr;
  opts.onProgress?.(1, "Archive complete.");
  return { totalBytes };
}
