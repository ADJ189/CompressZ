/**
 * bmpIcoQoi.ts — Zero-dependency pure TypeScript binary codecs for BMP, ICO, and QOI.
 *
 * Designed for headless execution in Node/Deno unit tests, Workers, and browsers.
 */

import { isAbortError, throwIfAborted } from "../types";
import { canUseImageCodecWorker, getImageCodecPool } from "./imageCodecPool";
import { decodeQoiWasmSync, encodeQoiWasmSync, getImagingWasm } from "../wasm/imagingWasm";

export interface DecodedRgbaImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
  channels: 3 | 4;
}

export interface IcoPngEntry {
  width: number;
  height: number;
  png: Uint8Array;
}

const MAX_CODEC_PIXELS = 64_000_000;

function assertValidDimensions(width: number, height: number, rgbaLen?: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`Invalid image dimensions: ${width}x${height}`);
  }
  const totalPixels = width * height;
  if (!Number.isSafeInteger(totalPixels) || totalPixels > MAX_CODEC_PIXELS) {
    throw new Error(`Image pixel count (${totalPixels}) exceeds codec limit (${MAX_CODEC_PIXELS})`);
  }
  if (rgbaLen !== undefined && rgbaLen < totalPixels * 4) {
    throw new Error(`RGBA buffer too small: expected ${totalPixels * 4}, got ${rgbaLen}`);
  }
}

// ── QOI (Quite OK Image) ───────────────────────────────────────────────

const QOI_MAGIC = 0x716f6966; // "qoif"
const QOI_OP_INDEX = 0x00;
const QOI_OP_DIFF = 0x40;
const QOI_OP_LUMA = 0x80;
const QOI_OP_RUN = 0xc0;
const QOI_OP_RGB = 0xfe;
const QOI_OP_RGBA = 0xff;
const QOI_MASK_2 = 0xc0;
const QOI_PADDING = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]);

export function isQoiBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 14 &&
    bytes[0] === 0x71 &&
    bytes[1] === 0x6f &&
    bytes[2] === 0x69 &&
    bytes[3] === 0x66
  );
}

/** Encode RGBA pixels to QOI format. */
export function encodeQoi(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  channels: 3 | 4 = 4,
): Uint8Array {
  assertValidDimensions(width, height, rgba.length);
  const wasmOut = encodeQoiWasmSync(rgba, width, height, channels);
  if (wasmOut) return wasmOut;
  const pixelCount = width * height;
  const maxSize = 14 + pixelCount * (channels + 1) + 8;
  const out = new Uint8Array(maxSize);
  const view = new DataView(out.buffer);

  view.setUint32(0, QOI_MAGIC, false);
  view.setUint32(4, width, false);
  view.setUint32(8, height, false);
  out[12] = channels;
  out[13] = 0; // sRGB with linear alpha

  const index = new Uint8Array(64 * 4);
  let p = 14;
  let run = 0;
  let pr = 0;
  let pg = 0;
  let pb = 0;
  let pa = 255;

  for (let i = 0; i < pixelCount; i++) {
    const off = i * 4;
    const r = rgba[off];
    const g = rgba[off + 1];
    const b = rgba[off + 2];
    const a = channels === 4 ? rgba[off + 3] : 255;

    if (r === pr && g === pg && b === pb && a === pa) {
      run++;
      if (run === 62 || i === pixelCount - 1) {
        out[p++] = QOI_OP_RUN | (run - 1);
        run = 0;
      }
      continue;
    }

    if (run > 0) {
      out[p++] = QOI_OP_RUN | (run - 1);
      run = 0;
    }

    const hash = ((r * 3 + g * 5 + b * 7 + a * 11) & 63) * 4;
    if (
      index[hash] === r &&
      index[hash + 1] === g &&
      index[hash + 2] === b &&
      index[hash + 3] === a
    ) {
      out[p++] = QOI_OP_INDEX | (hash >> 2);
    } else {
      index[hash] = r;
      index[hash + 1] = g;
      index[hash + 2] = b;
      index[hash + 3] = a;

      if (a === pa) {
        const vr = ((r - pr) << 24) >> 24;
        const vg = ((g - pg) << 24) >> 24;
        const vb = ((b - pb) << 24) >> 24;
        const vgR = vr - vg;
        const vgB = vb - vg;

        if (vr > -3 && vr < 2 && vg > -3 && vg < 2 && vb > -3 && vb < 2) {
          out[p++] = QOI_OP_DIFF | ((vr + 2) << 4) | ((vg + 2) << 2) | (vb + 2);
        } else if (
          vgR > -9 &&
          vgR < 8 &&
          vg > -33 &&
          vg < 32 &&
          vgB > -9 &&
          vgB < 8
        ) {
          out[p++] = QOI_OP_LUMA | (vg + 32);
          out[p++] = ((vgR + 8) << 4) | (vgB + 8);
        } else {
          out[p++] = QOI_OP_RGB;
          out[p++] = r;
          out[p++] = g;
          out[p++] = b;
        }
      } else {
        out[p++] = QOI_OP_RGBA;
        out[p++] = r;
        out[p++] = g;
        out[p++] = b;
        out[p++] = a;
      }
    }

    pr = r;
    pg = g;
    pb = b;
    pa = a;
  }

  out.set(QOI_PADDING, p);
  p += QOI_PADDING.length;
  return out.subarray(0, p);
}

/** Decode QOI bytes to RGBA pixel data. */
export function decodeQoi(bytes: Uint8Array): DecodedRgbaImage {
  if (bytes.length < 22 || !isQoiBytes(bytes)) {
    throw new Error("Invalid QOI header");
  }
  const wasmDec = decodeQoiWasmSync(bytes);
  if (wasmDec) return wasmDec;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(4, false);
  const height = view.getUint32(8, false);
  const channels = bytes[12];
  if (channels !== 3 && channels !== 4) {
    throw new Error(`Unsupported QOI channel count: ${channels}`);
  }
  assertValidDimensions(width, height);

  const pixelCount = width * height;
  const out = new Uint8ClampedArray(pixelCount * 4);
  const index = new Uint8Array(64 * 4);

  let r = 0;
  let g = 0;
  let b = 0;
  let a = 255;
  let run = 0;
  let p = 14;
  const dataEnd = bytes.length - 8;

  for (let i = 0; i < pixelCount; i++) {
    if (run > 0) {
      run--;
    } else if (p < dataEnd) {
      const b1 = bytes[p++];
      if (b1 === QOI_OP_RGB) {
        if (p + 3 > dataEnd) throw new Error("Truncated QOI RGB chunk");
        r = bytes[p++];
        g = bytes[p++];
        b = bytes[p++];
      } else if (b1 === QOI_OP_RGBA) {
        if (p + 4 > dataEnd) throw new Error("Truncated QOI RGBA chunk");
        r = bytes[p++];
        g = bytes[p++];
        b = bytes[p++];
        a = bytes[p++];
      } else if ((b1 & QOI_MASK_2) === QOI_OP_INDEX) {
        const hash = (b1 & 0x3f) * 4;
        r = index[hash];
        g = index[hash + 1];
        b = index[hash + 2];
        a = index[hash + 3];
      } else if ((b1 & QOI_MASK_2) === QOI_OP_DIFF) {
        r = (r + ((b1 >> 4) & 0x03) - 2) & 255;
        g = (g + ((b1 >> 2) & 0x03) - 2) & 255;
        b = (b + (b1 & 0x03) - 2) & 255;
      } else if ((b1 & QOI_MASK_2) === QOI_OP_LUMA) {
        if (p >= dataEnd) throw new Error("Truncated QOI LUMA chunk");
        const b2 = bytes[p++];
        const vg = (b1 & 0x3f) - 32;
        r = (r + vg - 8 + ((b2 >> 4) & 0x0f)) & 255;
        g = (g + vg) & 255;
        b = (b + vg - 8 + (b2 & 0x0f)) & 255;
      } else if ((b1 & QOI_MASK_2) === QOI_OP_RUN) {
        run = b1 & 0x3f;
      }

      const hash = ((r * 3 + g * 5 + b * 7 + a * 11) & 63) * 4;
      index[hash] = r;
      index[hash + 1] = g;
      index[hash + 2] = b;
      index[hash + 3] = a;
    } else {
      throw new Error("Truncated QOI pixel stream");
    }

    const off = i * 4;
    out[off] = r;
    out[off + 1] = g;
    out[off + 2] = b;
    out[off + 3] = a;
  }

  return { data: out, width, height, channels };
}

export async function encodeQoiAsyncDirect(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  channels: 3 | 4 = 4,
): Promise<Uint8Array> {
  await getImagingWasm();
  return encodeQoi(rgba, width, height, channels);
}

export async function decodeQoiAsyncDirect(bytes: Uint8Array): Promise<DecodedRgbaImage> {
  await getImagingWasm();
  return decodeQoi(bytes);
}

export async function encodeQoiAsync(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  channels: 3 | 4 = 4,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  throwIfAborted(signal);
  if (canUseImageCodecWorker()) {
    try {
      const copy = new Uint8ClampedArray(rgba.byteLength);
      copy.set(rgba);
      const res = await getImageCodecPool()(
        { op: "qoi-encode", data: copy.buffer, width, height, channels },
        [copy.buffer],
        signal,
      );
      return new Uint8Array(res.buffer);
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err;
    }
  }
  throwIfAborted(signal);
  return encodeQoiAsyncDirect(rgba, width, height, channels);
}

export async function decodeQoiAsync(bytes: Uint8Array): Promise<DecodedRgbaImage> {
  if (canUseImageCodecWorker()) {
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const res = await getImageCodecPool()(
        { op: "qoi-decode", data: copy.buffer },
        [copy.buffer],
      );
      if (res.width && res.height) {
        return {
          data: new Uint8ClampedArray(res.buffer),
          width: res.width,
          height: res.height,
          channels: 4,
        };
      }
    } catch {
      /* fall through to direct decode */
    }
  }
  return decodeQoiAsyncDirect(bytes);
}

// ── BMP (Windows Bitmap 24/32-bit uncompressed) ────────────────────────

export function isBmpBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d; // "BM"
}

/** Encode RGBA pixels as an uncompressed 32-bit BGRA BMP (top-down negative height). */
export function encodeBmp(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  assertValidDimensions(width, height, rgba.length);
  const headerSize = 54;
  const pixelBytes = width * height * 4;
  const totalSize = headerSize + pixelBytes;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);

  // BITMAPFILEHEADER (14 bytes)
  out[0] = 0x42;
  out[1] = 0x4d;
  view.setUint32(2, totalSize, true);
  view.setUint32(10, headerSize, true);

  // BITMAPINFOHEADER (40 bytes)
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, -height, true); // top-down scanlines
  view.setUint16(26, 1, true); // planes
  view.setUint16(28, 32, true); // 32 bpp BGRA
  view.setUint32(30, 0, true); // BI_RGB
  view.setUint32(34, pixelBytes, true);
  view.setInt32(38, 2835, true);
  view.setInt32(42, 2835, true);

  for (let i = 0; i < width * height; i++) {
    const srcOff = i * 4;
    const dstOff = headerSize + i * 4;
    out[dstOff] = rgba[srcOff + 2];
    out[dstOff + 1] = rgba[srcOff + 1];
    out[dstOff + 2] = rgba[srcOff];
    out[dstOff + 3] = rgba[srcOff + 3];
  }
  return out;
}

/** Decode uncompressed 24-bit BGR or 32-bit BGRA BMP bytes into RGBA. */
export function decodeBmp(bytes: Uint8Array): DecodedRgbaImage {
  if (!isBmpBytes(bytes) || bytes.length < 54) {
    throw new Error("Invalid BMP header");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pixelOffset = view.getUint32(10, true);
  const dibSize = view.getUint32(14, true);
  if (dibSize < 40 || pixelOffset >= bytes.length) {
    throw new Error("Unsupported or corrupt BMP DIB header");
  }

  const width = view.getInt32(18, true);
  const rawHeight = view.getInt32(22, true);
  const topDown = rawHeight < 0;
  const height = Math.abs(rawHeight);
  const bpp = view.getUint16(28, true);
  const compression = view.getUint32(30, true);

  if (bpp !== 24 && bpp !== 32) {
    throw new Error(`Unsupported BMP bit depth: ${bpp}`);
  }
  if (compression !== 0 && !(bpp === 32 && compression === 3)) {
    throw new Error(`Unsupported BMP compression mode: ${compression}`);
  }
  assertValidDimensions(width, height);

  const rowStride = bpp === 24 ? ((width * 3 + 3) & ~3) : width * 4;
  if (pixelOffset + rowStride * height > bytes.length) {
    throw new Error("Truncated BMP pixel data");
  }

  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const srcRow = topDown ? y : height - 1 - y;
    const rowStart = pixelOffset + srcRow * rowStride;
    for (let x = 0; x < width; x++) {
      const dstOff = (y * width + x) * 4;
      if (bpp === 24) {
        const s = rowStart + x * 3;
        out[dstOff] = bytes[s + 2];
        out[dstOff + 1] = bytes[s + 1];
        out[dstOff + 2] = bytes[s];
        out[dstOff + 3] = 255;
      } else {
        const s = rowStart + x * 4;
        out[dstOff] = bytes[s + 2];
        out[dstOff + 1] = bytes[s + 1];
        out[dstOff + 2] = bytes[s];
        out[dstOff + 3] = bytes[s + 3];
      }
    }
  }

  return { data: out, width, height, channels: bpp === 32 ? 4 : 3 };
}

// ── ICO (Multi-resolution PNG-in-ICO container) ────────────────────────

/**
 * Package one or more PNG-encoded icon sizes (16..256 px) into a standard `.ico` file.
 * Per the ICO specification, 256 px dimensions are stored as byte `0`.
 */
export function encodeIcoFromPngs(entries: IcoPngEntry[]): Uint8Array {
  if (!entries.length || entries.length > 16) {
    throw new Error("ICO requires between 1 and 16 icon entries");
  }
  let payloadBytes = 0;
  for (const e of entries) {
    if (e.width <= 0 || e.width > 256 || e.height <= 0 || e.height > 256) {
      throw new Error(`Invalid ICO entry size: ${e.width}x${e.height}`);
    }
    if (!e.png.length) {
      throw new Error("ICO entry PNG payload is empty");
    }
    payloadBytes += e.png.length;
  }

  const headerSize = 6 + entries.length * 16;
  const out = new Uint8Array(headerSize + payloadBytes);
  const view = new DataView(out.buffer);

  view.setUint16(0, 0, true); // reserved
  view.setUint16(2, 1, true); // image type 1 = ICO
  view.setUint16(4, entries.length, true);

  let dataOffset = headerSize;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const dirOff = 6 + i * 16;
    out[dirOff] = entry.width === 256 ? 0 : entry.width;
    out[dirOff + 1] = entry.height === 256 ? 0 : entry.height;
    out[dirOff + 2] = 0; // palette count
    out[dirOff + 3] = 0; // reserved
    view.setUint16(dirOff + 4, 1, true); // color planes
    view.setUint16(dirOff + 6, 32, true); // bits per pixel
    view.setUint32(dirOff + 8, entry.png.length, true);
    view.setUint32(dirOff + 12, dataOffset, true);

    out.set(entry.png, dataOffset);
    dataOffset += entry.png.length;
  }

  return out;
}
