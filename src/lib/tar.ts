/**
 * tar.ts — Lightweight, streaming POSIX UStar tar archive pack & unpack.
 *
 * Implements standard POSIX 1003.1 ustar header layout with zero external dependencies.
 * Designed to pipe directly into native CompressionStream('gzip') for .tar.gz / .tgz bundles.
 */

import { scanTarEntriesCoreWasmSync } from "./wasm/coreWasm";

export interface TarEntry {
  name: string;
  data: Uint8Array;
  mtime?: number;
}

export interface ReadTarOptions {
  /** Maximum number of file entries to return. */
  maxEntries?: number;
  /** Maximum number of uncompressed bytes across all returned entries. */
  maxTotalBytes?: number;
}

/**
 * Sanitize a TAR entry path to prevent directory traversal or absolute path
 * injection. Mirrors `sanitizeZipPath()` in zip.ts: entry names are
 * attacker-controlled, and a caller may write them back to disk.
 */
export function sanitizeTarPath(raw: string): string {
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

function writeString(buf: Uint8Array, offset: number, str: string, length: number): void {
  const enc = new TextEncoder();
  const encoded = enc.encode(str);
  let copyLen = Math.min(encoded.length, length);
  // Never cut a multi-byte UTF-8 sequence in half: the trailing bytes would
  // decode as U+FFFD in every compliant TAR reader.
  if (copyLen < encoded.length) {
    while (copyLen > 0 && (encoded[copyLen] & 0xc0) === 0x80) copyLen--;
  }
  buf.set(encoded.subarray(0, copyLen), offset);
}

function writeOctal(buf: Uint8Array, offset: number, val: number, length: number): void {
  if (!Number.isFinite(val) || val < 0) {
    throw new Error(`Cannot encode TAR field: ${val} is not a nonnegative integer.`);
  }
  const octal = Math.floor(val).toString(8);
  // Silently truncating the leading digits would produce a different (and
  // potentially negative-looking) number in the header.
  if (octal.length > length - 1) {
    throw new Error(
      `TAR field value ${val} does not fit in ${length - 1} octal digits.`,
    );
  }
  writeString(buf, offset, octal.padStart(length - 1, "0"), length - 1);
  buf[offset + length - 1] = 0; // null terminator
}

/**
 * Verify the UStar header checksum. Historic writers occasionally leave the
 * field blank; that is tolerated so older archives still open, but a checksum
 * that *is* present must match (unsigned or, for pre-POSIX writers, signed).
 */
function verifyHeaderChecksum(bytes: Uint8Array, offset: number): void {
  let end = offset + 148;
  while (end < offset + 156 && bytes[end] !== 0 && bytes[end] !== 0x20) end++;
  const raw = new TextDecoder().decode(bytes.subarray(offset + 148, end)).trim();
  if (raw === "") return;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(
      `Invalid TAR header: checksum field "${raw}" is not a nonnegative octal integer.`,
    );
  }
  const stored = Number.parseInt(raw, 8);
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < 512; i++) {
    const b = i >= 148 && i < 156 ? 0x20 : bytes[offset + i];
    unsigned += b;
    signed += b > 127 ? b - 256 : b;
  }
  if (stored !== unsigned && stored !== signed) {
    throw new Error(
      `Invalid TAR header: checksum mismatch (stored ${stored}, computed ${unsigned}) — archive may be corrupt.`,
    );
  }
}

const TAR_ENC = new TextEncoder();
const TAR_DEC = new TextDecoder();
const USTAR_NAME_MAX_BYTES = 100;
const USTAR_PREFIX_MAX_BYTES = 155;

function truncateUtf8Bytes(str: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const encoded = TAR_ENC.encode(str);
  if (encoded.length <= maxBytes) return str;
  let end = maxBytes;
  while (end > 0 && (encoded[end] & 0xc0) === 0x80) end--;
  return TAR_DEC.decode(encoded.subarray(0, end));
}

function truncatePreservingExtension(name: string, maxBytes: number): string {
  const encoded = TAR_ENC.encode(name);
  if (encoded.length <= maxBytes) return name;
  const slash = name.lastIndexOf("/");
  const dot = name.lastIndexOf(".");
  const hasExt = dot > slash && dot > 0;
  if (hasExt) {
    const ext = name.slice(dot);
    const extBytes = TAR_ENC.encode(ext).length;
    if (extBytes > 0 && extBytes < maxBytes - 4) {
      const base = truncateUtf8Bytes(name.slice(0, dot), maxBytes - extBytes);
      return `${base}${ext}`;
    }
  }
  return truncateUtf8Bytes(name, maxBytes);
}

/**
 * Split a sanitized path into POSIX UStar `prefix` (≤155 UTF-8 bytes) and
 * `name` (≤100 UTF-8 bytes) on a `/` boundary when possible.
 */
function splitUstarName(fullName: string): {
  name: string;
  prefix: string;
  fitsUstar: boolean;
} {
  const encodedLen = TAR_ENC.encode(fullName).length;
  if (encodedLen <= USTAR_NAME_MAX_BYTES) {
    return { name: fullName, prefix: "", fitsUstar: true };
  }
  let splitIdx = fullName.lastIndexOf("/");
  while (splitIdx > 0) {
    const prefix = fullName.slice(0, splitIdx);
    const base = fullName.slice(splitIdx + 1);
    const prefixLen = TAR_ENC.encode(prefix).length;
    const baseLen = TAR_ENC.encode(base).length;
    if (baseLen > 0 && baseLen <= USTAR_NAME_MAX_BYTES && prefixLen <= USTAR_PREFIX_MAX_BYTES) {
      return { name: base, prefix, fitsUstar: true };
    }
    splitIdx = fullName.lastIndexOf("/", splitIdx - 1);
  }
  return {
    name: truncatePreservingExtension(fullName, USTAR_NAME_MAX_BYTES),
    prefix: "",
    fitsUstar: false,
  };
}

function createGnuLongNameBlocks(fullName: string, mtime: number): Uint8Array[] {
  const payload = TAR_ENC.encode(`${fullName}\0`);
  const header = new Uint8Array(512);
  writeString(header, 0, "././@LongLink", USTAR_NAME_MAX_BYTES);
  writeOctal(header, 100, 0o644, 8);
  writeOctal(header, 108, 0, 8);
  writeOctal(header, 116, 0, 8);
  writeOctal(header, 124, payload.length, 12);
  writeOctal(header, 136, Math.floor(mtime / 1000), 12);
  header.fill(0x20, 148, 156);
  header[156] = 0x4c; // 'L' = GNU long filename
  writeString(header, 257, "ustar\0", 6);
  header[263] = 0x30;
  header[264] = 0x30;
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  writeString(header, 148, sum.toString(8).padStart(6, "0"), 6);
  header[154] = 0;
  header[155] = 0x20;

  const remainder = payload.length % 512;
  const pad = remainder > 0 ? new Uint8Array(512 - remainder) : null;
  return pad ? [header, payload, pad] : [header, payload];
}

/**
 * Creates a standard 512-byte POSIX UStar header block for a file entry.
 * Uses the 155-byte UStar `prefix` field for paths > 100 UTF-8 bytes so deep
 * paths and file extensions are preserved.
 */
export function createUstarHeader(name: string, size: number, mtime: number = Date.now()): Uint8Array {
  const header = new Uint8Array(512);
  const split = splitUstarName(name);

  // File name (0..99)
  writeString(header, 0, split.name, USTAR_NAME_MAX_BYTES);

  // File mode (100..107): standard 0644
  writeOctal(header, 100, 0o644, 8);

  // Owner UID & GID (108..123): 0
  writeOctal(header, 108, 0, 8);
  writeOctal(header, 116, 0, 8);

  // File size in octal (124..135): 12 bytes
  writeOctal(header, 124, size, 12);

  // Modification time in seconds (136..147): 12 bytes
  const mtimeSec = Math.floor(mtime / 1000);
  writeOctal(header, 136, mtimeSec, 12);

  // Checksum placeholder: 8 spaces (0x20) at (148..155)
  header.fill(0x20, 148, 156);

  // Type flag (156): '0' = regular file
  header[156] = 0x30;

  // Magic & Version (257..264): "ustar\000"
  writeString(header, 257, "ustar\0", 6);
  header[263] = 0x30;
  header[264] = 0x30;

  // UStar filename prefix (345..499): up to 155 UTF-8 bytes
  if (split.prefix) {
    writeString(header, 345, split.prefix, USTAR_PREFIX_MAX_BYTES);
  }

  // Compute checksum: unsigned sum of all 512 bytes with 8 spaces in checksum field
  let sum = 0;
  for (let i = 0; i < 512; i++) {
    sum += header[i];
  }

  // Write checksum (148..154) as 6-digit octal + null + space
  const octSum = sum.toString(8).padStart(6, "0");
  writeString(header, 148, octSum, 6);
  header[154] = 0;
  header[155] = 0x20;

  return header;
}

/**
 * Bundles multiple entries into a standard POSIX UStar tarball byte array.
 */
export function writeTar(entries: TarEntry[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  let totalLength = 0;

  for (const entry of entries) {
    const cleanName = sanitizeTarPath(entry.name);
    const mtime = entry.mtime ?? Date.now();
    if (!splitUstarName(cleanName).fitsUstar) {
      for (const blk of createGnuLongNameBlocks(cleanName, mtime)) {
        chunks.push(blk);
        totalLength += blk.length;
      }
    }
    const header = createUstarHeader(cleanName, entry.data.length, mtime);
    chunks.push(header);
    totalLength += 512;

    if (entry.data.length > 0) {
      chunks.push(entry.data);
      totalLength += entry.data.length;

      // 512-byte block padding
      const remainder = entry.data.length % 512;
      if (remainder > 0) {
        const padSize = 512 - remainder;
        chunks.push(new Uint8Array(padSize));
        totalLength += padSize;
      }
    }
  }

  // Tar terminator: two 512-byte zero blocks (1024 bytes)
  const terminator = new Uint8Array(1024);
  chunks.push(terminator);
  totalLength += 1024;

  const result = new Uint8Array(totalLength);
  let pos = 0;
  for (const chunk of chunks) {
    result.set(chunk, pos);
    pos += chunk.length;
  }

  return result;
}

/**
 * Streams multiple Blob/File entries as a POSIX UStar TAR archive to `sink`
 * in 1 MiB slices, keeping memory O(chunk) regardless of total archive size.
 */
export async function streamTar(
  items: Array<{ name: string; file: Blob; mtime?: number }>,
  sink: (chunk: Uint8Array) => Promise<void>,
  opts: { chunkSize?: number; onProgress?: (ratio: number) => void } = {},
): Promise<number> {
  const chunkSize = opts.chunkSize ?? 1024 * 1024;
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) {
    throw new Error(`Invalid TAR stream chunkSize: ${String(chunkSize)}. Expected a positive safe integer.`);
  }
  const totalInputBytes = items.reduce((sum, it) => sum + it.file.size, 0);
  let processed = 0;
  let written = 0;

  for (const item of items) {
    const cleanName = sanitizeTarPath(item.name);
    const mtime = item.mtime ?? Date.now();
    if (!splitUstarName(cleanName).fitsUstar) {
      for (const blk of createGnuLongNameBlocks(cleanName, mtime)) {
        await sink(blk);
        written += blk.length;
      }
    }
    const header = createUstarHeader(cleanName, item.file.size, mtime);
    await sink(header);
    written += 512;

    for (let off = 0; off < item.file.size; off += chunkSize) {
      const slice = item.file.slice(off, Math.min(item.file.size, off + chunkSize));
      const chunk = new Uint8Array(await slice.arrayBuffer());
      await sink(chunk);
      written += chunk.byteLength;
      processed += chunk.byteLength;
      if (totalInputBytes > 0) {
        opts.onProgress?.(Math.min(0.98, processed / totalInputBytes));
      }
    }

    const remainder = item.file.size % 512;
    if (remainder > 0) {
      const pad = new Uint8Array(512 - remainder);
      await sink(pad);
      written += pad.byteLength;
    }
  }

  const terminator = new Uint8Array(1024);
  await sink(terminator);
  written += 1024;
  opts.onProgress?.(1);
  return written;
}

/**
 * Unpacks a POSIX UStar tar byte array into entries.
 *
 * Entry sizes are validated before they reach the offset math: a negative or
 * non-octal size field used to make the next header offset equal the current
 * one, which hung the tab in a synchronous infinite loop. Entry count and total
 * size are bounded as well, mirroring the ZIP reader's bomb limits.
 */
export function readTar(tarBytes: Uint8Array, options: ReadTarOptions = {}): TarEntry[] {
  const { maxEntries = 10_000, maxTotalBytes = 512 * 1024 * 1024 } = options;
  const wasmScan = scanTarEntriesCoreWasmSync(tarBytes, maxEntries, maxTotalBytes);
  if (wasmScan?.ok && !wasmScan.records.some((r) => r.paxMode)) {
    const dec = new TextDecoder();
    const out: TarEntry[] = [];
    for (const rec of wasmScan.records) {
      let rawName: string;
      if (rec.useLongName) {
        const rawLongName = dec.decode(tarBytes.subarray(rec.nameOff, rec.nameOff + rec.nameLen));
        const nul = rawLongName.indexOf("\0");
        rawName = (nul === -1 ? rawLongName : rawLongName.slice(0, nul)).trim();
      } else {
        const name = dec.decode(tarBytes.subarray(rec.nameOff, rec.nameOff + rec.nameLen)).trim();
        const prefix =
          rec.prefixLen > 0
            ? dec.decode(tarBytes.subarray(rec.prefixOff, rec.prefixOff + rec.prefixLen)).trim()
            : "";
        rawName = prefix && name ? `${prefix}/${name}` : name;
      }
      if (rawName) {
        out.push({
          name: sanitizeTarPath(rawName),
          data: tarBytes.slice(rec.dataOff, rec.dataOff + rec.dataLen),
        });
      }
    }
    return out;
  }
  const entries: TarEntry[] = [];
  let offset = 0;
  let headerCount = 0;
  let totalBytes = 0;
  const dec = new TextDecoder();
  let pendingName: string | null = null;

  while (offset + 512 <= tarBytes.length) {
    // A zero block ends the archive (EOF is two, but one is conclusive).
    let isZero = true;
    for (let i = 0; i < 512; i++) {
      if (tarBytes[offset + i] !== 0) {
        isZero = false;
        break;
      }
    }
    if (isZero) break;

    headerCount++;
    if (headerCount > maxEntries * 2) {
      throw new Error(
        `TAR contains more than ${maxEntries} entries, exceeding the safety limit.`,
      );
    }

    // Reject a corrupt header before trusting any of its offset fields.
    verifyHeaderChecksum(tarBytes, offset);

    // Read name (0..100)
    let nameEnd = offset;
    while (nameEnd < offset + 100 && tarBytes[nameEnd] !== 0) nameEnd++;
    let name = dec.decode(tarBytes.subarray(offset, nameEnd)).trim();

    // Read size (octal at 124..135)
    let sizeEnd = offset + 124;
    while (sizeEnd < offset + 136 && tarBytes[sizeEnd] !== 0 && tarBytes[sizeEnd] !== 0x20) sizeEnd++;
    const sizeStr = dec.decode(tarBytes.subarray(offset + 124, sizeEnd)).trim();

    // POSIX octal. An empty field is treated as 0 only because some historic
    // writers leave it blank; anything else malformed is rejected outright.
    if (sizeStr !== "" && !/^[0-7]+$/.test(sizeStr)) {
      throw new Error(
        `Invalid TAR header: size field "${sizeStr}" is not a nonnegative octal integer.`,
      );
    }
    const size = sizeStr === "" ? 0 : Number.parseInt(sizeStr, 8);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error(
        `Invalid TAR header: size field "${sizeStr}" is not a nonnegative integer.`,
      );
    }

    // Read typeflag (byte 156)
    const typeflagByte = tarBytes[offset + 156];
    const typeflag = String.fromCharCode(typeflagByte);

    // Read ustar magic (257..262) & prefix (345..499)
    let magicEnd = offset + 257;
    while (magicEnd < offset + 262 && tarBytes[magicEnd] !== 0 && tarBytes[magicEnd] !== 0x20) magicEnd++;
    const magic = dec.decode(tarBytes.subarray(offset + 257, magicEnd)).trim();
    if (magic === "ustar") {
      let prefixEnd = offset + 345;
      while (prefixEnd < offset + 500 && tarBytes[prefixEnd] !== 0) prefixEnd++;
      const prefix = dec.decode(tarBytes.subarray(offset + 345, prefixEnd)).trim();
      if (prefix && name) {
        name = `${prefix}/${name}`;
      }
    }

    const dataOffset = offset + 512;
    const padding = (512 - (size % 512)) % 512;
    const nextHeaderOffset = dataOffset + size + padding;

    // Every header must advance and stay inside the buffer. Without this a
    // crafted size can point backwards (or nowhere), looping forever.
    if (nextHeaderOffset <= offset || nextHeaderOffset > tarBytes.length) {
      throw new Error("Corrupt TAR: entry size points outside the archive.");
    }

    // GNU long filename extension ('L')
    if (typeflag === "L") {
      // Metadata payloads still consume memory while they are decoded, so they
      // count against the same aggregate budget as file data. Otherwise a
      // crafted archive could fill the heap with long-name records that never
      // appear in `entries`.
      totalBytes += size;
      if (totalBytes > maxTotalBytes) {
        throw new Error(
          `Decompressed data exceeds ${Math.round(maxTotalBytes / (1024 * 1024))} MB limit.`,
        );
      }
      const rawLongName = dec.decode(tarBytes.subarray(dataOffset, dataOffset + size));
      const nul = rawLongName.indexOf("\0");
      pendingName = (nul === -1 ? rawLongName : rawLongName.slice(0, nul)).trim();
      offset = nextHeaderOffset;
      continue;
    }

    // PAX extended header ('x')
    if (typeflag === "x") {
      totalBytes += size;
      if (totalBytes > maxTotalBytes) {
        throw new Error(
          `Decompressed data exceeds ${Math.round(maxTotalBytes / (1024 * 1024))} MB limit.`,
        );
      }
      const paxText = dec.decode(tarBytes.subarray(dataOffset, dataOffset + size));
      for (const line of paxText.split("\n")) {
        const match = /^\d+\s+path=(.*)$/.exec(line);
        if (match) {
          pendingName = match[1].trim();
        }
      }
      offset = nextHeaderOffset;
      continue;
    }

    // Global PAX extended header ('g') - ignore
    if (typeflag === "g") {
      totalBytes += size;
      if (totalBytes > maxTotalBytes) {
        throw new Error(
          `Decompressed data exceeds ${Math.round(maxTotalBytes / (1024 * 1024))} MB limit.`,
        );
      }
      offset = nextHeaderOffset;
      continue;
    }

    // Directory ('5') - skip while still advancing past data
    if (typeflag === "5") {
      pendingName = null;
      offset = nextHeaderOffset;
      continue;
    }

    // Regular file: '0' (0x30) or NUL (0x00)
    if (typeflag === "0" || typeflagByte === 0) {
      const rawName = pendingName || name;
      pendingName = null;
      if (rawName) {
        if (entries.length >= maxEntries) {
          throw new Error(
            `TAR contains more than ${maxEntries} entries, exceeding the safety limit.`,
          );
        }
        totalBytes += size;
        if (totalBytes > maxTotalBytes) {
          throw new Error(
            `Decompressed data exceeds ${Math.round(maxTotalBytes / (1024 * 1024))} MB limit.`,
          );
        }
        entries.push({
          name: sanitizeTarPath(rawName),
          data: new Uint8Array(tarBytes.subarray(dataOffset, dataOffset + size)),
        });
      }
    } else {
      // Any other non-regular entry (symlink, hardlink, fifo, etc.) skips without leaking pending name
      pendingName = null;
    }

    offset = nextHeaderOffset;
  }

  return entries;
}
