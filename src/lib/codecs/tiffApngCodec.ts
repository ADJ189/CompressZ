/**
 * tiffApngCodec.ts — Lazy-loaded TIFF (UTIF.js) and Quantized/Animated PNG (UPNG.js) codecs.
 */

import { isAbortError, throwIfAborted } from "../types";
import { canUseImageCodecWorker, getImageCodecPool } from "./imageCodecPool";
import { createCdnModuleLoader } from "./workerBridge";
import {
  decodeTiffRustWasm,
  encodePngOrApngRustWasm,
  encodeTiffRustWasm,
  splitApngFramesRustWasm,
} from "../wasm/codecsWasm";

export const UTIF_CDN_URL = "https://esm.sh/utif@3.1.0";
export const UPNG_CDN_URL = "https://esm.sh/upng-js@2.1.0";

interface UtifModule {
  decode: (buffer: ArrayBuffer) => Array<{ width: number; height: number; data?: Uint8Array }>;
  decodeImage: (buffer: ArrayBuffer, ifd: Record<string, unknown>) => void;
  toRGBA8: (ifd: Record<string, unknown>) => Uint8Array;
  encodeImage: (rgba: Uint8Array, w: number, h: number) => ArrayBuffer;
}

interface UpngModule {
  decode: (buffer: ArrayBuffer) => { width: number; height: number };
  toRGBA8: (img: unknown) => ArrayBuffer[];
  encode: (
    imgs: ArrayBuffer[],
    w: number,
    h: number,
    cnum: number,
    delays?: number[],
  ) => ArrayBuffer;
}

const getUtif = createCdnModuleLoader<UtifModule>(UTIF_CDN_URL, (m) => (m.default ?? m) as UtifModule);
const getUpng = createCdnModuleLoader<UpngModule>(UPNG_CDN_URL, (m) => (m.default ?? m) as UpngModule);

export async function encodeTiffBytesDirect(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): Promise<Uint8Array> {
  const rustOut = await encodeTiffRustWasm(rgba, width, height);
  if (rustOut) return rustOut;
  const utif = await getUtif();
  const buf = utif.encodeImage(
    rgba instanceof Uint8Array ? rgba : new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength),
    width,
    height,
  );
  return new Uint8Array(buf);
}

export async function encodeTiffBytes(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  throwIfAborted(signal);
  if (canUseImageCodecWorker()) {
    try {
      const copy = new Uint8ClampedArray(rgba.byteLength);
      copy.set(rgba);
      const res = await getImageCodecPool()(
        { op: "tiff-encode", data: copy.buffer, width, height },
        [copy.buffer],
        signal,
      );
      return new Uint8Array(res.buffer);
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err;
    }
  }
  throwIfAborted(signal);
  return encodeTiffBytesDirect(rgba, width, height);
}

export async function decodeTiffBytesDirect(
  bytes: Uint8Array,
): Promise<{ data: Uint8ClampedArray; width: number; height: number }> {
  const rustOut = await decodeTiffRustWasm(bytes);
  if (rustOut) return rustOut;
  const utif = await getUtif();
  const buf = bytes.slice().buffer;
  const ifds = utif.decode(buf);
  if (!ifds.length) throw new Error("No IFD frames found in TIFF file");
  utif.decodeImage(buf, ifds[0] as unknown as Record<string, unknown>);
  const rgba = utif.toRGBA8(ifds[0] as unknown as Record<string, unknown>);
  return {
    data: new Uint8ClampedArray(rgba),
    width: ifds[0].width,
    height: ifds[0].height,
  };
}

export async function decodeTiffBytes(
  bytes: Uint8Array,
): Promise<{ data: Uint8ClampedArray; width: number; height: number }> {
  if (canUseImageCodecWorker()) {
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const res = await getImageCodecPool()(
        { op: "tiff-decode", data: copy.buffer },
        [copy.buffer],
      );
      if (res.width && res.height) {
        return {
          data: new Uint8ClampedArray(res.buffer),
          width: res.width,
          height: res.height,
        };
      }
    } catch {
      /* fall through to direct decode */
    }
  }
  return decodeTiffBytesDirect(bytes);
}

export async function encodeQuantizedPngDirect(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  qualityUnit: number,
): Promise<Uint8Array> {
  const cnum = qualityUnit >= 0.98 ? 0 : Math.max(16, Math.min(256, Math.round(qualityUnit * 256)));
  const rustOut = await encodePngOrApngRustWasm([rgba], width, height, cnum);
  if (rustOut) return rustOut;
  const upng = await getUpng();
  const frameBuf = rgba.slice().buffer;
  const out = upng.encode([frameBuf], width, height, cnum);
  return new Uint8Array(out);
}

/** Lossy palette-quantized PNG encoding (pooled worker + self-hosted Rust exoquant + png, UPNG.js fallback). */
export async function encodeQuantizedPng(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  qualityUnit: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  throwIfAborted(signal);
  if (canUseImageCodecWorker()) {
    try {
      const copy = new Uint8ClampedArray(rgba.byteLength);
      copy.set(rgba);
      const res = await getImageCodecPool()(
        { op: "imagequant", data: copy.buffer, width, height, qualityUnit },
        [copy.buffer],
        signal,
      );
      return new Uint8Array(res.buffer);
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err;
    }
  }
  throwIfAborted(signal);
  return encodeQuantizedPngDirect(rgba, width, height, qualityUnit);
}

/** Split a PNG/APNG buffer into RGBA frames. */
export async function splitApngFrames(
  bytes: Uint8Array,
): Promise<{ width: number; height: number; frames: Uint8ClampedArray[] }> {
  const rustOut = await splitApngFramesRustWasm(bytes);
  if (rustOut) return rustOut;
  const upng = await getUpng();
  const decoded = upng.decode(bytes.slice().buffer);
  const rgbaFrames = upng.toRGBA8(decoded);
  return {
    width: decoded.width,
    height: decoded.height,
    frames: rgbaFrames.map((buf) => new Uint8ClampedArray(buf)),
  };
}

/** Encode multiple RGBA frames into an APNG binary. */
export async function encodeApngFrames(
  frames: Array<Uint8ClampedArray | Uint8Array>,
  width: number,
  height: number,
  delaysMs: number[],
  colors = 256,
): Promise<Uint8Array> {
  const rustOut = await encodePngOrApngRustWasm(frames, width, height, colors, delaysMs);
  if (rustOut) return rustOut;
  const upng = await getUpng();
  const bufs = frames.map((f) => f.slice().buffer);
  const out = upng.encode(bufs, width, height, colors, delaysMs);
  return new Uint8Array(out);
}
