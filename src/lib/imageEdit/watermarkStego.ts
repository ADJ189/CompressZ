import { computeCrc32 } from "../wasmMath.ts";

const STEGO_MAGIC = [0x43, 0x5a, 0x53, 0x47] as const; // "CZSG"

export interface WatermarkPlan {
  text: string;
  opacity: number;
  fontSize: number;
  color: string;
  angleDeg: number;
  tiled: boolean;
  spacing: number;
}

/**
 * Computes maximum UTF-8 message byte capacity in 1-bit RGB LSB across W*H pixels.
 * Header is 12 bytes: 4-byte magic ("CZSG") + 4-byte uint32 length + 4-byte CRC-32.
 */
export function maxStegoCapacityBytes(width: number, height: number): number {
  const totalBits = width * height * 3;
  const totalBytes = Math.floor(totalBits / 8);
  return Math.max(0, totalBytes - 12);
}

/**
 * Embeds a UTF-8 secret message into the least-significant bits of the RGB channels
 * with a "CZSG" magic header, length, and CRC-32 integrity checksum.
 * Note: Lossless containers (PNG, BMP, QOI, lossless WebP) must be used to preserve bits.
 */
export function embedLsbMessage(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  message: string,
): Uint8ClampedArray {
  const payload = new TextEncoder().encode(message);
  const maxBytes = maxStegoCapacityBytes(width, height);
  if (payload.length > maxBytes) {
    throw new Error(
      `Message (${payload.length} bytes) exceeds image capacity (${maxBytes} bytes). Use a larger image or shorter text.`,
    );
  }

  const crc = computeCrc32(payload);
  const packet = new Uint8Array(12 + payload.length);
  packet[0] = STEGO_MAGIC[0];
  packet[1] = STEGO_MAGIC[1];
  packet[2] = STEGO_MAGIC[2];
  packet[3] = STEGO_MAGIC[3];
  const dv = new DataView(packet.buffer);
  dv.setUint32(4, payload.length, false);
  dv.setUint32(8, crc >>> 0, false);
  packet.set(payload, 12);

  const out = new Uint8ClampedArray(src);
  let bitIdx = 0;
  const totalBits = packet.length * 8;

  for (let p = 0; p < out.length && bitIdx < totalBits; p += 4) {
    for (let ch = 0; ch < 3 && bitIdx < totalBits; ch++) {
      const bytePos = bitIdx >> 3;
      const bitPos = 7 - (bitIdx & 7);
      const bit = (packet[bytePos] >> bitPos) & 1;
      out[p + ch] = (out[p + ch] & 0xfe) | bit;
      bitIdx++;
    }
  }
  return out;
}

export interface StegoDecodeResult {
  found: boolean;
  message: string;
  byteLength: number;
  crcValid: boolean;
  error?: string;
}

/**
 * Extracts and verifies a CZSG LSB-embedded message from RGBA pixels.
 */
export function extractLsbMessage(src: Uint8ClampedArray): StegoDecodeResult {
  const maxBytes = Math.floor(((src.length / 4) * 3) / 8);
  if (maxBytes < 12) {
    return { found: false, message: "", byteLength: 0, crcValid: false, error: "Image too small for header" };
  }

  const readBytes = (byteCount: number): Uint8Array => {
    const buf = new Uint8Array(byteCount);
    const totalBits = byteCount * 8;
    let bitIdx = 0;
    for (let p = 0; p < src.length && bitIdx < totalBits; p += 4) {
      for (let ch = 0; ch < 3 && bitIdx < totalBits; ch++) {
        const bit = src[p + ch] & 1;
        const bytePos = bitIdx >> 3;
        const bitPos = 7 - (bitIdx & 7);
        if (bit) buf[bytePos] |= 1 << bitPos;
        bitIdx++;
      }
    }
    return buf;
  };

  const header = readBytes(12);
  if (
    header[0] !== STEGO_MAGIC[0] ||
    header[1] !== STEGO_MAGIC[1] ||
    header[2] !== STEGO_MAGIC[2] ||
    header[3] !== STEGO_MAGIC[3]
  ) {
    return {
      found: false,
      message: "",
      byteLength: 0,
      crcValid: false,
      error: "No CZSG hidden payload detected in pixels.",
    };
  }

  const dv = new DataView(header.buffer);
  const length = dv.getUint32(4, false);
  const expectedCrc = dv.getUint32(8, false) >>> 0;

  if (length + 12 > maxBytes) {
    return {
      found: false,
      message: "",
      byteLength: length,
      crcValid: false,
      error: "Corrupt steganography header length.",
    };
  }

  const fullPacket = readBytes(12 + length);
  const payload = fullPacket.subarray(12);
  const actualCrc = computeCrc32(payload) >>> 0;
  if (actualCrc !== expectedCrc) {
    return {
      found: true,
      message: "",
      byteLength: length,
      crcValid: false,
      error: "CRC-32 mismatch: image was likely re-encoded with lossy compression.",
    };
  }

  return {
    found: true,
    message: new TextDecoder().decode(payload),
    byteLength: length,
    crcValid: true,
  };
}
