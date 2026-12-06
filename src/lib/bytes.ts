/**
 * bytes.ts — Shared low-level binary helpers (concatenation, container signatures, FourCC, PNG chunks).
 */
import { crc32Finish, crc32Step } from "./wasmMath";

/** Concatenate multiple `Uint8Array` chunks into a single contiguous array. */
export function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/** Read a 4-byte ASCII FourCC / chunk type starting at `offset`. */
export function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

/** True when `bytes` begins with the 4-byte PNG magic (`\x89PNG`) or full 8-byte signature. */
export function isPngSignature(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  );
}

/** True when `bytes` begins with a RIFF/WEBP 12-byte container header. */
export function isWebpSignature(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

/** Encode a PNG chunk with 4-byte big-endian length, 4-byte type, data, and CRC-32. */
export function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32Finish(crc32Step(0xffffffff, out.subarray(4, 8 + data.length)));
  view.setUint32(8 + data.length, crc, false);
  return out;
}
