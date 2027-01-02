/**
 * zip.ts — minimal in-memory ZIP reader/writer.
 *
 * Uses the native CompressionStream/DecompressionStream('deflate-raw') APIs
 * instead of pulling in a JS zip library, matching this project's
 * zero-dependency architecture. Supported in all current browser engines
 * (Chrome/Edge 80+, Firefox 113+, Safari 16.4+); callers should feature-
 * detect via `zipSupported()` before relying on it.
 *
 * Round-trip and cross-compatibility verified against the system `zip`/
 * `unzip` tools — files written here open with any standard ZIP tool, and
 * files produced by other tools (DOCX/PPTX/XLSX are just ZIP containers)
 * read correctly here.
 *
 * Supported subset: single-disk archives, Store (0) and Deflate (8)
 * compression methods, entries/archives under the 32-bit (4GiB) Zip64
 * threshold. CRC-32 is verified on every read. Zip64 and multi-disk
 * archives are detected and rejected with a clear error rather than
 * silently misread.
 */

import { computeCrc32, crc32Step, crc32Finish } from "./wasmMath";

export function zipSupported(): boolean {
  return (
    typeof CompressionStream !== "undefined" &&
    typeof DecompressionStream !== "undefined"
  );
}

// ── CRC32 (WASM accelerated with pure-JS fallback) ─────────────
function crc32(data: Uint8Array): number {
  return computeCrc32(data);
}

interface ByteTransformStream {
  writable: WritableStream<BufferSource>;
  readable: ReadableStream<Uint8Array>;
}

interface ReadAllRatioGuard {
  entryName: string;
  compressedBytes: number;
  maxCompressionRatio: number;
}

async function transformRaw(
  transform: ByteTransformStream,
  bytes: Uint8Array,
  maxBytes?: number,
  ratioGuard?: ReadAllRatioGuard,
): Promise<Uint8Array> {
  const writer = transform.writable.getWriter();
  void (async () => {
    try {
      await writer.write(bytes as unknown as BufferSource);
      await writer.close();
    } catch {
      // Ignored: errors caught via readAll
    }
  })();
  return readAll(transform.readable, maxBytes, ratioGuard);
}

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  return transformRaw(new CompressionStream("deflate-raw"), bytes);
}
async function inflateRaw(
  bytes: Uint8Array,
  maxBytes?: number,
  ratioGuard?: ReadAllRatioGuard,
): Promise<Uint8Array> {
  return transformRaw(
    new DecompressionStream("deflate-raw"),
    bytes,
    maxBytes,
    ratioGuard,
  );
}
async function readAll(
  stream: ReadableStream<Uint8Array>,
  maxBytes?: number,
  ratioGuard?: ReadAllRatioGuard,
): Promise<Uint8Array> {
  const out: Uint8Array[] = [];
  const reader = stream.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out.push(value);
    total += value.length;
    if (maxBytes !== undefined && total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        // Ignored: cancellation error
      }
      throw new Error(
        `Decompressed entry exceeds safety limit of ${Math.round(maxBytes / (1024 * 1024))} MB.`,
      );
    }
    if (
      ratioGuard &&
      total > RATIO_GUARD_MIN_BYTES &&
      ratioGuard.compressedBytes > 0 &&
      total / ratioGuard.compressedBytes > ratioGuard.maxCompressionRatio
    ) {
      try {
        await reader.cancel();
      } catch {
        // Ignored: cancellation error
      }
      throw new Error(
        `Decompressed entry "${ratioGuard.entryName}" exceeded the ${ratioGuard.maxCompressionRatio}:1 compression-ratio safety limit (possible ZIP bomb).`,
      );
    }
  }
  return concat(out);
}
function concat(arrs: Uint8Array[]): Uint8Array {
  const len = arrs.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const a of arrs) {
    out.set(a, o);
    o += a.length;
  }
  return out;
}

function dosDateTime(d = new Date()) {
  const time =
    ((d.getHours() & 0x1f) << 11) |
    ((d.getMinutes() & 0x3f) << 5) |
    ((d.getSeconds() >> 1) & 0x1f);
  const date =
    (((d.getFullYear() - 1980) & 0x7f) << 9) |
    (((d.getMonth() + 1) & 0xf) << 5) |
    (d.getDate() & 0x1f);
  return { time, date };
}

export interface ZipEntryIn {
  name: string;
  data: Uint8Array;
  /** Force compression method 0 (STORE, uncompressed), e.g. for ODF/EPUB `mimetype`. */
  store?: boolean;
}

export interface WriteZipOptions {
  /**
   * When set, deflated entries larger than 1 MiB whose compression ratio exceeds
   * this limit fall back to STORE (method 0) so self-extracting archives remain
   * readable under the same ratio guard.
   */
  maxCompressionRatio?: number;
}

async function selectZipEntryPayload(
  data: Uint8Array,
  store?: boolean,
  maxCompressionRatio?: number,
): Promise<{ payload: Uint8Array; method: 0 | 8 }> {
  if (store) return { payload: data, method: 0 };
  const compressed = await deflateRaw(data);
  if (compressed.length >= data.length) {
    return { payload: data, method: 0 };
  }
  if (
    maxCompressionRatio !== undefined &&
    data.length > RATIO_GUARD_MIN_BYTES &&
    compressed.length > 0 &&
    data.length / compressed.length > maxCompressionRatio
  ) {
    return { payload: data, method: 0 };
  }
  return { payload: compressed, method: 8 };
}

/**
 * Sanitize a ZIP entry path to prevent directory traversal or absolute path injection.
 */
export function sanitizeZipPath(raw: string): string {
  let prev = raw;
  for (;;) {
    let next = prev.replace(/^[a-zA-Z]:[\\/]/, "").replace(/^[\\/]+/, "");
    next = next
      .split(/[\\/]/)
      .filter((part) => part !== ".." && part !== "." && part.length > 0)
      .join("/");
    if (next === prev) {
      return next || "file";
    }
    prev = next;
  }
}

/**
 * Resolves a collision-free zip entry path given a set of already used entry names.
 */
export function resolveUniqueZipPath(
  name: string,
  usedNames: Set<string>,
  reservedNames?: ReadonlySet<string>,
  nextSuffixByBase?: Map<string, number>,
): string {
  let safeName = sanitizeZipPath(name);
  if (usedNames.has(safeName)) {
    const slash = safeName.lastIndexOf("/");
    const dot = safeName.lastIndexOf(".");
    const hasExt = dot > slash;
    const base = hasExt ? safeName.slice(0, dot) : safeName;
    const ext = hasExt ? safeName.slice(dot) : "";
    let n = nextSuffixByBase?.get(safeName) ?? 2;
    while (
      usedNames.has(`${base} (${n})${ext}`) ||
      reservedNames?.has(`${base} (${n})${ext}`)
    ) {
      n++;
    }
    const baseName = safeName;
    safeName = `${base} (${n})${ext}`;
    nextSuffixByBase?.set(baseName, n + 1);
  }
  usedNames.add(safeName);
  return safeName;
}

export const MAX_ZIP_32_BYTES = 0xffffffff;
const MAX_ZIP_NAME_BYTES = 0xffff;

function encodeUniqueZipName(
  rawName: string,
  usedNames: Set<string>,
  encoder = new TextEncoder(),
): Uint8Array {
  const safeName = resolveUniqueZipPath(rawName, usedNames);
  const nameBytes = encoder.encode(safeName);
  if (nameBytes.length > MAX_ZIP_NAME_BYTES) {
    throw new Error(
      `ZIP entry filename exceeds the 65,535 UTF-8 byte limit (${nameBytes.length} bytes): "${safeName.slice(0, 80)}"`,
    );
  }
  return nameBytes;
}

/**
 * Conservatively estimates the uncompressed ZIP archive size including local file headers,
 * central directory headers, UTF-8 filenames, and end-of-central-directory records.
 */
export function estimateZipArchiveSize(items: { name: string; size: number }[]): number {
  const EOCD_BYTES = 22;
  const PER_ENTRY_OVERHEAD = 76; // 30 bytes local header + 46 bytes central directory header
  let total = EOCD_BYTES;
  const usedNames = new Set<string>();
  const encoder = new TextEncoder();

  for (const item of items) {
    const safeName = resolveUniqueZipPath(item.name, usedNames);
    const nameLen = encoder.encode(safeName).length;
    total += item.size + PER_ENTRY_OVERHEAD + (2 * nameLen);
  }
  return total;
}

/**
 * Checks whether the items list is projected to exceed the 32-bit (4 GiB) classic ZIP threshold.
 */
export function exceedsZipLimit(items: { name: string; size: number }[]): boolean {
  return estimateZipArchiveSize(items) >= MAX_ZIP_32_BYTES;
}

// ── Writer ────────────────────────────────────────────────────
export async function writeZip(
  entries: ZipEntryIn[],
  options: WriteZipOptions = {},
): Promise<Uint8Array> {
  if (entries.length >= 0xffff) {
    throw new Error(
      `Archive contains ${entries.length} entries, exceeding the maximum allowed limit of 65534 entries without Zip64.`,
    );
  }

  const { time, date } = dosDateTime();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  const usedNames = new Set<string>();
  let offset = 0;

  // Preflight check: prevent exceeding 32-bit / 4GiB ZIP limit including headers
  const estimatedTotal = estimateZipArchiveSize(
    entries.map((e) => ({ name: e.name, size: e.data.length })),
  );
  if (estimatedTotal >= MAX_ZIP_32_BYTES) {
    throw new Error(
      "Archive size exceeds the 32-bit (4 GiB) ZIP limit. Cannot package safely without Zip64.",
    );
  }

  for (const { name, data, store } of entries) {
    // Two source names can sanitise to the same path (`a/../b` and `b`), so
    // de-duplicate before writing or the central directory would contain two
    // entries with identical names.
    const nameBytes = encodeUniqueZipName(name, usedNames);
    const crc = crc32(data);
    const { payload, method } = await selectZipEntryPayload(
      data,
      store,
      options.maxCompressionRatio,
    );

    if (offset + 30 + nameBytes.length + payload.length >= MAX_ZIP_32_BYTES) {
      throw new Error("Archive offset exceeds the 32-bit (4 GiB) ZIP limit.");
    }

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // bit 11: filename/comment are UTF-8
    local.setUint16(8, method, true);
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, payload.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true);

    chunks.push(new Uint8Array(local.buffer), nameBytes, payload);

    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 20, true);
    ch.setUint16(6, 20, true);
    ch.setUint16(8, 0x0800, true); // bit 11: filename/comment are UTF-8 — required for
    // interoperability: without it, standard unzip tools fall back to the
    // local codepage and mangle any non-ASCII filename, even though our own
    // reader (which always assumes UTF-8) round-trips it fine either way.
    ch.setUint16(10, method, true);
    ch.setUint16(12, time, true);
    ch.setUint16(14, date, true);
    ch.setUint32(16, crc, true);
    ch.setUint32(20, payload.length, true);
    ch.setUint32(24, data.length, true);
    ch.setUint16(28, nameBytes.length, true);
    ch.setUint16(30, 0, true);
    ch.setUint16(32, 0, true);
    ch.setUint16(34, 0, true);
    ch.setUint16(36, 0, true);
    ch.setUint32(38, 0, true);
    ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), nameBytes);

    offset += 30 + nameBytes.length + payload.length;
  }

  const centralStart = offset;
  const centralSize = central.reduce((s, c) => s + c.length, 0);

  if (
    centralStart >= MAX_ZIP_32_BYTES ||
    centralSize >= MAX_ZIP_32_BYTES ||
    centralStart + centralSize + 22 >= MAX_ZIP_32_BYTES
  ) {
    throw new Error(
      "Central directory exceeds the 32-bit (4 GiB) ZIP limit. Cannot package safely without Zip64.",
    );
  }

  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, entries.length, true);
  eocd.setUint16(10, entries.length, true);
  eocd.setUint32(12, centralSize, true);
  eocd.setUint32(16, centralStart, true);

  return concat([...chunks, ...central, new Uint8Array(eocd.buffer)]);
}

export async function zipToBlob(entries: ZipEntryIn[]): Promise<Blob> {
  const bytes = await writeZip(entries);
  return new Blob([new Uint8Array(bytes)], { type: "application/zip" });
}

function buildZip64CdExtra(
  uncompSize: number,
  compSize: number,
  localOffset: number,
  forceZip64: boolean,
): { extra: Uint8Array; needSize64: boolean; needOffset64: boolean } {
  const needSize64 =
    forceZip64 || uncompSize >= MAX_ZIP_32_BYTES || compSize >= MAX_ZIP_32_BYTES;
  const needOffset64 = forceZip64 || localOffset >= MAX_ZIP_32_BYTES;
  if (!needSize64 && !needOffset64) {
    return { extra: new Uint8Array(0), needSize64: false, needOffset64: false };
  }
  const fields: number[] = [];
  if (needSize64) fields.push(uncompSize, compSize);
  if (needOffset64) fields.push(localOffset);

  const buf = new ArrayBuffer(4 + fields.length * 8);
  const dv = new DataView(buf);
  dv.setUint16(0, 0x0001, true);
  dv.setUint16(2, fields.length * 8, true);
  for (let i = 0; i < fields.length; i++) {
    dv.setBigUint64(4 + i * 8, BigInt(fields[i]), true);
  }
  return { extra: new Uint8Array(buf), needSize64, needOffset64 };
}

function appendZip64Trailer(
  centralCount: number,
  centralSize: number,
  centralStart: number,
): Uint8Array {
  const eocd64Offset = centralStart + centralSize;
  const eocd64 = new ArrayBuffer(56);
  const dv64 = new DataView(eocd64);
  dv64.setUint32(0, 0x06064b50, true);
  dv64.setBigUint64(4, 44n, true);
  dv64.setUint16(12, 45, true);
  dv64.setUint16(14, 45, true);
  dv64.setUint32(16, 0, true);
  dv64.setUint32(20, 0, true);
  dv64.setBigUint64(24, BigInt(centralCount), true);
  dv64.setBigUint64(32, BigInt(centralCount), true);
  dv64.setBigUint64(40, BigInt(centralSize), true);
  dv64.setBigUint64(48, BigInt(centralStart), true);

  const loc = new ArrayBuffer(20);
  const dvLoc = new DataView(loc);
  dvLoc.setUint32(0, 0x07064b50, true);
  dvLoc.setUint32(4, 0, true);
  dvLoc.setBigUint64(8, BigInt(eocd64Offset), true);
  dvLoc.setUint32(16, 1, true);

  const eocd = new ArrayBuffer(22);
  const dvEocd = new DataView(eocd);
  dvEocd.setUint32(0, 0x06054b50, true);
  dvEocd.setUint16(8, Math.min(0xffff, centralCount), true);
  dvEocd.setUint16(10, Math.min(0xffff, centralCount), true);
  dvEocd.setUint32(12, 0xffffffff, true);
  dvEocd.setUint32(16, 0xffffffff, true);

  return concat([new Uint8Array(eocd64), new Uint8Array(loc), new Uint8Array(eocd)]);
}

/**
 * Builds an in-memory ZIP archive with automatic Zip64 extension support
 * when entry counts reach 65,535+ or sizes/offsets exceed 4 GiB (or `forceZip64` is set).
 */
export async function writeZip64(
  entries: ZipEntryIn[],
  opts: { forceZip64?: boolean } = {},
): Promise<Uint8Array> {
  const { time, date } = dosDateTime();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  const usedNames = new Set<string>();
  let offset = 0;
  let needsZip64Archive = Boolean(opts.forceZip64) || entries.length >= 0xffff;

  for (const { name, data, store } of entries) {
    const nameBytes = encodeUniqueZipName(name, usedNames);
    const crc = crc32(data);
    const { payload, method } = await selectZipEntryPayload(data, store);

    const { extra: cdExtra, needSize64, needOffset64 } = buildZip64CdExtra(
      data.length,
      payload.length,
      offset,
      Boolean(opts.forceZip64),
    );
    if (needSize64 || needOffset64) needsZip64Archive = true;

    let localExtra = new Uint8Array(0);
    if (needSize64) {
      const le = new ArrayBuffer(20);
      const ldv = new DataView(le);
      ldv.setUint16(0, 0x0001, true);
      ldv.setUint16(2, 16, true);
      ldv.setBigUint64(4, BigInt(data.length), true);
      ldv.setBigUint64(12, BigInt(payload.length), true);
      localExtra = new Uint8Array(le);
    }

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, needSize64 ? 45 : 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint16(8, method, true);
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, needSize64 ? 0xffffffff : payload.length, true);
    local.setUint32(22, needSize64 ? 0xffffffff : data.length, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, localExtra.length, true);

    chunks.push(new Uint8Array(local.buffer), nameBytes, localExtra, payload);

    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, needSize64 || needOffset64 ? 45 : 20, true);
    ch.setUint16(6, needSize64 || needOffset64 ? 45 : 20, true);
    ch.setUint16(8, 0x0800, true);
    ch.setUint16(10, method, true);
    ch.setUint16(12, time, true);
    ch.setUint16(14, date, true);
    ch.setUint32(16, crc, true);
    ch.setUint32(20, needSize64 ? 0xffffffff : payload.length, true);
    ch.setUint32(24, needSize64 ? 0xffffffff : data.length, true);
    ch.setUint16(28, nameBytes.length, true);
    ch.setUint16(30, cdExtra.length, true);
    ch.setUint16(32, 0, true);
    ch.setUint16(34, 0, true);
    ch.setUint16(36, 0, true);
    ch.setUint32(38, 0, true);
    ch.setUint32(42, needOffset64 ? 0xffffffff : offset, true);
    central.push(new Uint8Array(ch.buffer), nameBytes, cdExtra);

    offset += 30 + nameBytes.length + localExtra.length + payload.length;
  }

  const centralStart = offset;
  const centralSize = central.reduce((s, c) => s + c.length, 0);
  if (
    needsZip64Archive ||
    centralStart >= MAX_ZIP_32_BYTES ||
    centralSize >= MAX_ZIP_32_BYTES ||
    centralStart + centralSize + 22 >= MAX_ZIP_32_BYTES
  ) {
    const trailer = appendZip64Trailer(entries.length, centralSize, centralStart);
    return concat([...chunks, ...central, trailer]);
  }

  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, entries.length, true);
  eocd.setUint16(10, entries.length, true);
  eocd.setUint32(12, centralSize, true);
  eocd.setUint32(16, centralStart, true);
  return concat([...chunks, ...central, new Uint8Array(eocd.buffer)]);
}

/**
 * Streaming probe to check whether deflating `file` would exceed `maxCompressionRatio`
 * without buffering output in memory. Exits early as soon as compressed output makes
 * exceeding the ratio mathematically impossible.
 */
async function wouldExceedCompressionRatio(
  file: Blob,
  maxCompressionRatio: number,
  sliceBytes: number,
): Promise<boolean> {
  const uncompSize = file.size;
  if (uncompSize <= RATIO_GUARD_MIN_BYTES || maxCompressionRatio <= 0) return false;
  const cs = new CompressionStream("deflate-raw");
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();
  let compSize = 0;
  let stoppedEarly = false;
  let writeErr: unknown = null;

  const writePromise = (async () => {
    try {
      for (let off = 0; off < uncompSize; off += sliceBytes) {
        if (stoppedEarly) break;
        const slice = file.slice(off, Math.min(uncompSize, off + sliceBytes));
        const buf = new Uint8Array(await slice.arrayBuffer());
        if (stoppedEarly) break;
        await writer.write(buf as unknown as BufferSource);
      }
      if (!stoppedEarly) {
        await writer.close();
      } else {
        try {
          await writer.abort();
        } catch {
          // ignore expected abort on early exit
        }
      }
    } catch (err) {
      if (!stoppedEarly) {
        writeErr = err;
        try {
          await writer.abort(err);
        } catch {
          // ignore
        }
      }
    }
  })();

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        compSize += value.byteLength;
        if (uncompSize / compSize <= maxCompressionRatio) {
          stoppedEarly = true;
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
          break;
        }
      }
    }
  } finally {
    await writePromise;
  }
  if (stoppedEarly) return false;
  if (writeErr) throw writeErr;
  return compSize === 0 || uncompSize / compSize > maxCompressionRatio;
}

/**
 * Streaming ZIP writer with automatic Zip64 support.
 * Pipes each Blob/File slice through `CompressionStream('deflate-raw')` while
 * computing incremental CRC-32, emitting chunks directly to `sink` without
 * holding entire input files or output archives in RAM.
 */
export async function streamZip(
  items: Array<{ name: string; file: Blob }>,
  sink: (chunk: Uint8Array) => Promise<void>,
  opts: {
    forceZip64?: boolean;
    maxCompressionRatio?: number;
    onProgress?: (ratio: number) => void;
  } = {},
): Promise<{ totalBytes: number; isZip64: boolean; entryCount: number }> {
  const { time, date } = dosDateTime();
  const central: Uint8Array[] = [];
  const usedNames = new Set<string>();
  const totalInputBytes = items.reduce((s, it) => s + it.file.size, 0);
  let processedInput = 0;
  let offset = 0;
  let isZip64 = Boolean(opts.forceZip64) || items.length >= 0xffff;
  const SLICE_BYTES = 1024 * 1024;
  // Reserve Zip64 local format whenever forceZip64 is set or input nears 4 GiB
  // (leaving headroom for deflate-raw overhead on incompressible inputs).
  const ZIP64_STREAM_INPUT_THRESHOLD = MAX_ZIP_32_BYTES - 16 * 1024 * 1024;

  for (const item of items) {
    const nameBytes = encodeUniqueZipName(item.name, usedNames);
    const entryOffset = offset;
    const entryZip64Sizes =
      Boolean(opts.forceZip64) || item.file.size >= ZIP64_STREAM_INPUT_THRESHOLD;
    if (entryZip64Sizes) isZip64 = true;

    const useStore =
      opts.maxCompressionRatio !== undefined
        ? await wouldExceedCompressionRatio(item.file, opts.maxCompressionRatio, SLICE_BYTES)
        : false;
    const method = useStore ? 0 : 8;
    // Per PKWARE APPNOTE & OpenJDK ZipInputStream, STORE (method 0) entries must
    // NOT set bit 3 (data descriptor); compute CRC upfront so headers are complete.
    const gpFlags = useStore ? 0x0800 : 0x0808;
    const uncompSize = item.file.size;
    let crc = 0;
    if (useStore) {
      let preCrc = 0xffffffff;
      for (let off = 0; off < uncompSize; off += SLICE_BYTES) {
        const slice = item.file.slice(off, Math.min(uncompSize, off + SLICE_BYTES));
        preCrc = crc32Step(preCrc, new Uint8Array(await slice.arrayBuffer()));
      }
      crc = crc32Finish(preCrc);
    }

    let localExtra = new Uint8Array(0);
    if (entryZip64Sizes) {
      const le = new ArrayBuffer(20);
      const ldv = new DataView(le);
      ldv.setUint16(0, 0x0001, true);
      ldv.setUint16(2, 16, true);
      ldv.setBigUint64(4, useStore ? BigInt(uncompSize) : 0n, true);
      ldv.setBigUint64(12, useStore ? BigInt(uncompSize) : 0n, true);
      localExtra = new Uint8Array(le);
    }

    // Local header: bit 11 (UTF-8), plus bit 3 (Data Descriptor) only for Deflate
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, entryZip64Sizes ? 45 : 20, true);
    local.setUint16(6, gpFlags, true);
    local.setUint16(8, method, true); // Store (0) or Deflate (8)
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, useStore ? crc : 0, true);
    local.setUint32(18, entryZip64Sizes ? 0xffffffff : useStore ? uncompSize : 0, true);
    local.setUint32(22, entryZip64Sizes ? 0xffffffff : useStore ? uncompSize : 0, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, localExtra.length, true);

    await sink(new Uint8Array(local.buffer));
    await sink(nameBytes);
    if (localExtra.length > 0) await sink(localExtra);
    offset += 30 + nameBytes.length + localExtra.length;

    let crcState = 0xffffffff;
    let compSize = 0;

    if (useStore) {
      for (let off = 0; off < uncompSize; off += SLICE_BYTES) {
        const slice = item.file.slice(off, Math.min(uncompSize, off + SLICE_BYTES));
        const buf = new Uint8Array(await slice.arrayBuffer());
        await sink(buf);
        compSize += buf.byteLength;
        offset += buf.byteLength;
        processedInput += buf.byteLength;
        if (totalInputBytes > 0) {
          opts.onProgress?.(Math.min(0.95, processedInput / totalInputBytes));
        }
      }
    } else {
      const cs = new CompressionStream("deflate-raw");
      const writer = cs.writable.getWriter();
      const reader = cs.readable.getReader();
      let writeErr: unknown = null;

      const writePromise = (async () => {
        try {
          for (let off = 0; off < uncompSize; off += SLICE_BYTES) {
            const slice = item.file.slice(off, Math.min(uncompSize, off + SLICE_BYTES));
            const buf = new Uint8Array(await slice.arrayBuffer());
            crcState = crc32Step(crcState, buf);
            await writer.write(buf as unknown as BufferSource);
            processedInput += buf.byteLength;
            if (totalInputBytes > 0) {
              opts.onProgress?.(Math.min(0.95, processedInput / totalInputBytes));
            }
          }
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
            try {
              await sink(value);
            } catch (err) {
              sinkErr = err;
              throw err;
            }
            compSize += value.byteLength;
            offset += value.byteLength;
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
      crc = crc32Finish(crcState);
    }

    const { extra: cdExtra, needSize64, needOffset64 } = buildZip64CdExtra(
      uncompSize,
      compSize,
      entryOffset,
      entryZip64Sizes,
    );
    if (needSize64 || needOffset64) isZip64 = true;

    // Emit data descriptor only for Deflate entries (bit 3 set).
    if (!useStore) {
      if (entryZip64Sizes) {
        const dd = new DataView(new ArrayBuffer(24));
        dd.setUint32(0, 0x08074b50, true);
        dd.setUint32(4, crc, true);
        dd.setBigUint64(8, BigInt(compSize), true);
        dd.setBigUint64(16, BigInt(uncompSize), true);
        await sink(new Uint8Array(dd.buffer));
        offset += 24;
      } else {
        const dd = new DataView(new ArrayBuffer(16));
        dd.setUint32(0, 0x08074b50, true);
        dd.setUint32(4, crc, true);
        dd.setUint32(8, compSize, true);
        dd.setUint32(12, uncompSize, true);
        await sink(new Uint8Array(dd.buffer));
        offset += 16;
      }
    }

    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, needSize64 || needOffset64 ? 45 : 20, true);
    ch.setUint16(6, needSize64 || needOffset64 ? 45 : 20, true);
    ch.setUint16(8, gpFlags, true);
    ch.setUint16(10, method, true);
    ch.setUint16(12, time, true);
    ch.setUint16(14, date, true);
    ch.setUint32(16, crc, true);
    ch.setUint32(20, needSize64 ? 0xffffffff : compSize, true);
    ch.setUint32(24, needSize64 ? 0xffffffff : uncompSize, true);
    ch.setUint16(28, nameBytes.length, true);
    ch.setUint16(30, cdExtra.length, true);
    ch.setUint32(42, needOffset64 ? 0xffffffff : entryOffset, true);
    central.push(new Uint8Array(ch.buffer), nameBytes, cdExtra);
  }

  const centralStart = offset;
  let centralSize = 0;
  for (const c of central) {
    await sink(c);
    centralSize += c.length;
    offset += c.length;
  }

  if (
    isZip64 ||
    centralStart >= MAX_ZIP_32_BYTES ||
    centralSize >= MAX_ZIP_32_BYTES ||
    centralStart + centralSize + 22 >= MAX_ZIP_32_BYTES
  ) {
    isZip64 = true;
    const trailer = appendZip64Trailer(items.length, centralSize, centralStart);
    await sink(trailer);
    offset += trailer.length;
  } else {
    const eocd = new DataView(new ArrayBuffer(22));
    eocd.setUint32(0, 0x06054b50, true);
    eocd.setUint16(8, items.length, true);
    eocd.setUint16(10, items.length, true);
    eocd.setUint32(12, centralSize, true);
    eocd.setUint32(16, centralStart, true);
    const eocdBytes = new Uint8Array(eocd.buffer);
    await sink(eocdBytes);
    offset += eocdBytes.length;
  }

  opts.onProgress?.(1);
  return { totalBytes: offset, isZip64, entryCount: items.length };
}

// ── Reader ────────────────────────────────────────────────────
export interface ReadZipOptions {
  maxEntries?: number;
  maxEntryBytes?: number;
  maxAggregateBytes?: number;
  /** Reject deflated entries over 1 MiB whose uncompressed/compressed ratio exceeds this bound. */
  maxCompressionRatio?: number;
  /** Optional callback invoked when a duplicate sanitized entry name is renamed to avoid overwriting. */
  onDuplicate?: (originalName: string, renamedName: string) => void;
}

const RATIO_GUARD_MIN_BYTES = 1024 * 1024; // 1 MiB

/**
 * Reads a ZIP archive from an ArrayBuffer, returning a Map of filenames to Uint8Array contents.
 * Enforces resource bounds and compression-ratio guards against decompression bombs.
 * Duplicate entry names are preserved with deterministic unique suffixes (`name (2).ext`).
 */
export async function readZip(
  buf: ArrayBuffer,
  options: ReadZipOptions = {},
): Promise<Map<string, Uint8Array>> {
  const {
    maxEntries = 1000,
    maxEntryBytes = 64 * 1024 * 1024,
    maxAggregateBytes = 256 * 1024 * 1024,
    maxCompressionRatio = 200,
    onDuplicate,
  } = options;

  const bytes = new Uint8Array(buf);
  const dv = new DataView(buf);

  // A ZIP has to be at least as long as an empty end-of-central-directory
  // record. Checking first keeps the scan below from probing a negative
  // DataView offset (which throws a raw RangeError instead of a useful
  // "not a ZIP" message).
  if (bytes.length < 22) {
    throw new Error(
      "Not a valid ZIP file (too small to contain an end-of-central-directory record)",
    );
  }

  let eocdOffset = -1;
  const scanFrom = Math.max(0, bytes.length - 22 - 65536);
  for (let i = bytes.length - 22; i >= scanFrom; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0)
    throw new Error(
      "Not a valid ZIP file (end-of-central-directory not found)",
    );

  const diskNumber = dv.getUint16(eocdOffset + 4, true);
  const diskWithCentral = dv.getUint16(eocdOffset + 6, true);
  const entriesOnDisk = dv.getUint16(eocdOffset + 8, true);
  let entryCount = dv.getUint16(eocdOffset + 10, true);
  const centralSize = dv.getUint32(eocdOffset + 12, true);
  let centralStart = dv.getUint32(eocdOffset + 16, true);

  const needsZip64Eocd =
    diskNumber === 0xffff ||
    diskWithCentral === 0xffff ||
    entriesOnDisk === 0xffff ||
    entryCount === 0xffff ||
    centralSize === 0xffffffff ||
    centralStart === 0xffffffff;

  // Parse Zip64 EOCD Locator + Zip64 EOCD record when classic EOCD holds sentinel values
  if (needsZip64Eocd) {
    const locOffset = eocdOffset - 20;
    if (locOffset < 0 || dv.getUint32(locOffset, true) !== 0x07064b50) {
      throw new Error("Invalid or missing Zip64 end-of-central-directory locator");
    }
    const locDiskWithEocd64 = dv.getUint32(locOffset + 4, true);
    const locTotalDisks = dv.getUint32(locOffset + 16, true);
    if (locDiskWithEocd64 !== 0 || locTotalDisks !== 1) {
      throw new Error("Multi-disk/spanned ZIP archives are not supported");
    }
    const eocd64OffsetBig = dv.getBigUint64(locOffset + 8, true);
    if (eocd64OffsetBig > BigInt(bytes.length)) {
      throw new Error("Corrupt Zip64 archive: EOCD64 offset points outside the archive");
    }
    const eocd64Offset = Number(eocd64OffsetBig);
    if (
      eocd64Offset < 0 ||
      eocd64Offset + 56 > bytes.length ||
      dv.getUint32(eocd64Offset, true) !== 0x06064b50
    ) {
      throw new Error("Invalid or truncated Zip64 end-of-central-directory record");
    }
    const eocd64Disk = dv.getUint32(eocd64Offset + 16, true);
    const eocd64DiskWithCentral = dv.getUint32(eocd64Offset + 20, true);
    const resolvedDisk = diskNumber === 0xffff ? eocd64Disk : diskNumber;
    const resolvedDiskWithCentral =
      diskWithCentral === 0xffff ? eocd64DiskWithCentral : diskWithCentral;
    if (
      eocd64Disk !== 0 ||
      eocd64DiskWithCentral !== 0 ||
      resolvedDisk !== 0 ||
      resolvedDiskWithCentral !== 0
    ) {
      throw new Error("Multi-disk/spanned ZIP archives are not supported");
    }
    const totalEntriesBig = dv.getBigUint64(eocd64Offset + 32, true);
    const centralStartBig = dv.getBigUint64(eocd64Offset + 48, true);
    if (
      totalEntriesBig > BigInt(Number.MAX_SAFE_INTEGER) ||
      centralStartBig > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      throw new Error("Zip64 values exceed safe JavaScript integer bounds");
    }
    entryCount = Number(totalEntriesBig);
    centralStart = Number(centralStartBig);
  } else if (diskNumber !== 0 || diskWithCentral !== 0) {
    throw new Error("Multi-disk/spanned ZIP archives are not supported");
  }

  if (entryCount > maxEntries) {
    throw new Error(
      `ZIP contains ${entryCount} entries, exceeding the maximum allowed limit of ${maxEntries}.`,
    );
  }

  const out = new Map<string, Uint8Array>();
  const usedNames = new Set<string>();
  const nextSuffixByBase = new Map<string, number>();
  // Pre-collect all literal sanitized entry names so a generated duplicate suffix
  // (e.g. `report (2).txt` for a second `report.txt`) never steals the name of a
  // distinct entry listed later in the central directory.
  const reservedNames = new Set<string>();
  {
    const decoder = new TextDecoder();
    let scan = centralStart;
    for (let i = 0; i < entryCount; i++) {
      if (scan < 0 || scan + 46 > bytes.length) break;
      if (dv.getUint32(scan, true) !== 0x02014b50) break;
      const nLen = dv.getUint16(scan + 28, true);
      const eLen = dv.getUint16(scan + 30, true);
      const cLen = dv.getUint16(scan + 32, true);
      if (scan + 46 + nLen > bytes.length) break;
      reservedNames.add(
        sanitizeZipPath(decoder.decode(bytes.subarray(scan + 46, scan + 46 + nLen))),
      );
      scan += 46 + nLen + eLen + cLen;
    }
  }
  let aggregateBytes = 0;
  let p = centralStart;
  for (let i = 0; i < entryCount; i++) {
    // Every read below is bounds-checked against the actual buffer. A crafted
    // central-directory offset used to reach straight into DataView and throw
    // an opaque RangeError; callers should get a diagnosable corruption error.
    if (p < 0 || p + 46 > bytes.length) {
      throw new Error(
        "Corrupt ZIP: central directory offset points outside the archive",
      );
    }
    if (dv.getUint32(p, true) !== 0x02014b50)
      throw new Error("Corrupt ZIP central directory");
    const method = dv.getUint16(p + 10, true);
    const expectedCrc = dv.getUint32(p + 16, true);
    let compSize = dv.getUint32(p + 20, true);
    let uncompSize = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    let localOffset = dv.getUint32(p + 42, true);

    if (p + 46 + nameLen > bytes.length) {
      throw new Error("Corrupt ZIP: central directory entry name is truncated");
    }
    const name = new TextDecoder().decode(
      bytes.subarray(p + 46, p + 46 + nameLen),
    );

    const needUncomp64 = uncompSize === 0xffffffff;
    const needComp64 = compSize === 0xffffffff;
    const needOffset64 = localOffset === 0xffffffff;
    if (needUncomp64 || needComp64 || needOffset64) {
      const extraStart = p + 46 + nameLen;
      const extraEnd = extraStart + extraLen;
      if (extraEnd > bytes.length) {
        throw new Error(`"${name}" Zip64 extra field is truncated`);
      }
      let ep = extraStart;
      let parsedZip64 = false;
      let hasUncomp64 = !needUncomp64;
      let hasComp64 = !needComp64;
      let hasOffset64 = !needOffset64;
      while (ep + 4 <= extraEnd) {
        const tag = dv.getUint16(ep, true);
        const len = dv.getUint16(ep + 2, true);
        if (ep + 4 + len > extraEnd) break;
        if (tag === 0x0001) {
          let fp = ep + 4;
          const fieldEnd = ep + 4 + len;
          if (needUncomp64 && fp + 8 <= fieldEnd) {
            uncompSize = Number(dv.getBigUint64(fp, true));
            hasUncomp64 = true;
            fp += 8;
          }
          if (needComp64 && fp + 8 <= fieldEnd) {
            compSize = Number(dv.getBigUint64(fp, true));
            hasComp64 = true;
            fp += 8;
          }
          if (needOffset64 && fp + 8 <= fieldEnd) {
            localOffset = Number(dv.getBigUint64(fp, true));
            hasOffset64 = true;
          }
          parsedZip64 = true;
          break;
        }
        ep += 4 + len;
      }
      if (!parsedZip64 || !hasUncomp64 || !hasComp64 || !hasOffset64) {
        throw new Error(`"${name}" has incomplete Zip64 metadata`);
      }
      if (
        !Number.isSafeInteger(uncompSize) ||
        !Number.isSafeInteger(compSize) ||
        !Number.isSafeInteger(localOffset)
      ) {
        throw new Error(`"${name}" Zip64 metadata exceeds safe JavaScript integer bounds`);
      }
    }
    if (method !== 0 && method !== 8) {
      throw new Error(
        `"${name}" uses unsupported ZIP compression method ${method} (only Store and Deflate are supported)`,
      );
    }

    if (localOffset + 30 > bytes.length) {
      throw new Error(
        `"${name}" local file header points outside the archive`,
      );
    }
    const lNameLen = dv.getUint16(localOffset + 26, true);
    const lExtraLen = dv.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart > bytes.length || dataStart + compSize > bytes.length) {
      throw new Error(
        `"${name}" entry data points outside the archive (truncated ZIP)`,
      );
    }
    const raw = bytes.subarray(dataStart, dataStart + compSize);

    if (!name.endsWith("/")) {
      if (method === 0 && raw.length > maxEntryBytes) {
        throw new Error(
          `Decompressed entry exceeds safety limit of ${Math.round(maxEntryBytes / (1024 * 1024))} MB.`,
        );
      }
      const data =
        method === 8
          ? await inflateRaw(raw, maxEntryBytes, {
              entryName: name,
              compressedBytes: raw.length,
              maxCompressionRatio,
            })
          : new Uint8Array(raw);
      if (data.length > maxEntryBytes) {
        throw new Error(
          `Decompressed entry exceeds safety limit of ${Math.round(maxEntryBytes / (1024 * 1024))} MB.`,
        );
      }
      if (
        method === 8 &&
        data.length > RATIO_GUARD_MIN_BYTES &&
        raw.length > 0 &&
        data.length / raw.length > maxCompressionRatio
      ) {
        throw new Error(
          `Decompressed entry "${name}" exceeded the ${maxCompressionRatio}:1 compression-ratio safety limit (possible ZIP bomb).`,
        );
      }
      aggregateBytes += data.length;
      if (aggregateBytes > maxAggregateBytes) {
        throw new Error(
          `Total decompressed size exceeds safety limit of ${Math.round(maxAggregateBytes / (1024 * 1024))} MB.`,
        );
      }
      const actualCrc = crc32(data);
      if (actualCrc !== expectedCrc) {
        throw new Error(
          `"${name}" failed CRC check (expected ${expectedCrc.toString(16)}, got ${actualCrc.toString(16)}) — archive may be corrupt`,
        );
      }
      // Entry names are attacker-controlled. Sanitise before exposing them as
      // map keys so a caller writing these paths back to disk (ZIP bundle
      // export, OOXML extraction) can never be tricked into `../` traversal.
      // Preserve duplicate entries under unique suffixes rather than silently dropping them.
      const sanitized = sanitizeZipPath(name);
      const uniqueName = resolveUniqueZipPath(sanitized, usedNames, reservedNames, nextSuffixByBase);
      if (uniqueName !== sanitized) {
        onDuplicate?.(sanitized, uniqueName);
      }
      out.set(uniqueName, data);
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}
