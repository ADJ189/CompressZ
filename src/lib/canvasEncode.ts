/**
 * canvasEncode.ts — Resilient Canvas → Blob encoding with WASM/deflate fallback.
 *
 * On normal browsers/devices, OffscreenCanvas.convertToBlob() and
 * HTMLCanvasElement.toBlob() encode natively with zero extra dependencies.
 * In virtualized or restricted WebKit environments (e.g. headless macOS VMs
 * where ImageIO/GPUProcess canvas readback fails with EncodingError or null),
 * we fall back cleanly to:
 *   1. HTMLCanvasElement.toBlob() when OffscreenCanvas.convertToBlob() fails
 *   2. Pure-TS PNG (via CompressionStream deflate) or lazy single-threaded
 *      @jsquash/jpeg / @jsquash/webp WASM encoders from esm.sh using ImageData.
 *
 * Scope limit: step 2 needs readable pixels, so this cannot rescue a session
 * whose `getImageData()` throws (a hosted macOS VM's Safari does — see the
 * `capabilities-*.json` preflight in scripts/safari/suites.mjs). It helps when
 * only the *encoder* is unavailable, not when the canvas backing store itself
 * cannot be read back. Callers must still handle a thrown `EncodingError`.
 */

import { get2D, makeCanvas, needsWillReadFrequently2D } from "./gpu";
import { crc32Finish, crc32Step } from "./wasmMath";

const JSQUASH_JPEG_URL = "https://esm.sh/@jsquash/jpeg@1.6.0";
const JSQUASH_WEBP_URL = "https://esm.sh/@jsquash/webp@1.5.0";

export interface CanvasEncodeResult {
  blob: Blob;
  usedWasmFallback: boolean;
}

type WasmImageEncodeFn = (
  data: ImageData,
  options?: { quality?: number },
) => Promise<ArrayBuffer>;

let _jpegEncoderOverride: WasmImageEncodeFn | null = null;
let _webpEncoderOverride: WasmImageEncodeFn | null = null;

/** Test-only hook for offline unit tests. */
export function setCanvasWasmEncodersForTesting(overrides: {
  jpeg?: WasmImageEncodeFn | null;
  webp?: WasmImageEncodeFn | null;
}): void {
  if ("jpeg" in overrides) _jpegEncoderOverride = overrides.jpeg ?? null;
  if ("webp" in overrides) _webpEncoderOverride = overrides.webp ?? null;
}

/** Extract RGBA ImageData from any 2D or WebGL2 canvas. */
export function canvasToImageData(
  canvas: HTMLCanvasElement | OffscreenCanvas,
): ImageData {
  const existing2d = (canvas as HTMLCanvasElement).getContext?.("2d") as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null;
  if (existing2d) {
    return existing2d.getImageData(0, 0, canvas.width, canvas.height);
  }
  const copy = makeCanvas(canvas.width, canvas.height);
  try {
    const ctx = get2D(copy, "images");
    ctx.drawImage(canvas, 0, 0);
    return ctx.getImageData(0, 0, canvas.width, canvas.height);
  } finally {
    copy.width = 0;
    copy.height = 0;
  }
}

async function nativeToBlob(
  c: HTMLCanvasElement | OffscreenCanvas,
  mime: string,
  quality?: number,
): Promise<Blob> {
  if (typeof OffscreenCanvas !== "undefined" && c instanceof OffscreenCanvas) {
    const b = await c.convertToBlob({ type: mime, quality });
    if (b && b.size > 0) return b;
    throw new Error("convertToBlob returned empty");
  }
  return new Promise<Blob>((res, rej) =>
    (c as HTMLCanvasElement).toBlob(
      (b) => (b && b.size > 0 ? res(b) : rej(new Error("toBlob null"))),
      mime,
      quality,
    ),
  );
}

async function tryHtmlCanvasToBlob(
  source: OffscreenCanvas,
  mime: string,
  quality?: number,
): Promise<Blob | null> {
  if (typeof document === "undefined") return null;
  const htmlCanvas = document.createElement("canvas");
  htmlCanvas.width = source.width;
  htmlCanvas.height = source.height;
  try {
    const ctx = htmlCanvas.getContext(
      "2d",
      needsWillReadFrequently2D() ? { willReadFrequently: true } : undefined,
    );
    if (!ctx) return null;
    ctx.drawImage(source, 0, 0);
    return await new Promise<Blob | null>((res) =>
      htmlCanvas.toBlob((b) => res(b && b.size > 0 ? b : null), mime, quality),
    );
  } catch {
    return null;
  } finally {
    htmlCanvas.width = 0;
    htmlCanvas.height = 0;
  }
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32Finish(crc32Step(0xffffffff, out.subarray(4, 8 + data.length)));
  view.setUint32(8 + data.length, crc, false);
  return out;
}

/** Pure-platform fallback PNG encoder using built-in CompressionStream("deflate"). */
async function encodePngFromImageData(imageData: ImageData): Promise<Blob> {
  const { width, height, data } = imageData;
  const stride = 1 + width * 4;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // filter None
    raw.set(data.subarray(y * width * 4, (y + 1) * width * 4), rowOff + 1);
  }

  let idatPayload: Uint8Array;
  if (typeof CompressionStream !== "undefined") {
    const cs = new CompressionStream("deflate");
    const writer = cs.writable.getWriter();
    // Drain cs.readable concurrently so large payloads cannot deadlock on stream backpressure.
    const [buf] = await Promise.all([
      new Response(cs.readable).arrayBuffer(),
      (async () => {
        await writer.write(raw);
        await writer.close();
      })(),
    ]);
    idatPayload = new Uint8Array(buf);
  } else {
    throw new Error("CompressionStream('deflate') unavailable for PNG fallback");
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA

  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrChunk = makePngChunk("IHDR", ihdr);
  const idatChunk = makePngChunk("IDAT", idatPayload);
  const iendChunk = makePngChunk("IEND", new Uint8Array(0));

  return new Blob([sig as BlobPart, ihdrChunk as BlobPart, idatChunk as BlobPart, iendChunk as BlobPart], {
    type: "image/png",
  });
}

let _jpegMod: Promise<{ encode: WasmImageEncodeFn }> | null = null;
let _webpMod: Promise<{ encode: WasmImageEncodeFn }> | null = null;

async function encodeJpegWasm(imageData: ImageData, qualityUnit: number): Promise<Blob> {
  const quality = Math.max(1, Math.min(100, Math.round(qualityUnit * 100)));
  if (_jpegEncoderOverride) {
    const buf = await _jpegEncoderOverride(imageData, { quality });
    return new Blob([buf], { type: "image/jpeg" });
  }
  if (!_jpegMod) {
    _jpegMod = import(/* @vite-ignore */ JSQUASH_JPEG_URL) as Promise<{
      encode: WasmImageEncodeFn;
    }>;
  }
  const mod = await _jpegMod.catch((err) => {
    _jpegMod = null;
    throw err;
  });
  const buf = await mod.encode(imageData, { quality });
  return new Blob([buf], { type: "image/jpeg" });
}

async function encodeWebpWasm(imageData: ImageData, qualityUnit: number): Promise<Blob> {
  const quality = Math.max(1, Math.min(100, Math.round(qualityUnit * 100)));
  if (_webpEncoderOverride) {
    const buf = await _webpEncoderOverride(imageData, { quality });
    return new Blob([buf], { type: "image/webp" });
  }
  if (!_webpMod) {
    _webpMod = import(/* @vite-ignore */ JSQUASH_WEBP_URL) as Promise<{
      encode: WasmImageEncodeFn;
    }>;
  }
  const mod = await _webpMod.catch((err) => {
    _webpMod = null;
    throw err;
  });
  const buf = await mod.encode(imageData, { quality });
  return new Blob([buf], { type: "image/webp" });
}

/**
 * Encode a canvas to `mime` (`image/webp`, `image/jpeg`, or `image/png`) with
 * automatic fallback to HTMLCanvasElement.toBlob() and WASM/deflate when
 * native OffscreenCanvas/Canvas encoding fails.
 */
export async function encodeCanvasBlob(
  c: HTMLCanvasElement | OffscreenCanvas,
  mime: string,
  quality?: number,
): Promise<CanvasEncodeResult> {
  try {
    const blob = await nativeToBlob(c, mime, quality);
    return { blob, usedWasmFallback: false };
  } catch (nativeErr) {
    if (typeof OffscreenCanvas !== "undefined" && c instanceof OffscreenCanvas) {
      const htmlBlob = await tryHtmlCanvasToBlob(c, mime, quality);
      if (htmlBlob) {
        return { blob: htmlBlob, usedWasmFallback: false };
      }
    }

    const q = typeof quality === "number" && Number.isFinite(quality) ? quality : 0.85;
    if (mime === "image/png") {
      const blob = await encodePngFromImageData(canvasToImageData(c));
      return { blob, usedWasmFallback: true };
    }
    if (mime === "image/jpeg") {
      const blob = await encodeJpegWasm(canvasToImageData(c), q);
      return { blob, usedWasmFallback: true };
    }
    if (mime === "image/webp") {
      const blob = await encodeWebpWasm(canvasToImageData(c), q);
      return { blob, usedWasmFallback: true };
    }
    throw nativeErr;
  }
}
