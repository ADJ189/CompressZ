/**
 * imageDecode.ts — Shared "turn a user File into an ImageBitmap" helper.
 *
 * Every image entry point (compressImage.ts, imagesToPdf.ts, aiEngine.ts,
 * thumb.ts) used to call `createImageBitmap(file)` directly and just throw
 * on failure. That's silently broken for HEIC/HEIF: only Safari/WebKit
 * (macOS + iOS, including Chrome/Firefox-on-iOS since Apple mandates WebKit
 * there) can decode HEIC through the canvas pipeline. Chrome, Firefox and
 * Edge on Android, Windows, Linux and ChromeOS all fail `createImageBitmap`
 * on a real iPhone-shot .heic — which is the single most common photo
 * format users drag in, so this was the top HEIC complaint.
 *
 * Fix: try the native path everywhere first (free, GPU-backed, works for
 * every non-HEIC format and for HEIC itself on WebKit). Only when that
 * fails AND the file looks like HEIC/HEIF do we lazy-load a WASM HEIC
 * decoder (heic2any, which wraps libheif) from CDN — same
 * load-on-first-use pattern as ffmpeg.ts/pdfLibs.ts, so the ~2-3MB WASM
 * payload never touches RAM/CPU/network for the vast majority of users
 * who never open a HEIC file.
 */

import { decodeBmp, decodeQoiAsync, isBmpBytes, isQoiBytes } from "./codecs/bmpIcoQoi";
import { decodeJxlWasm } from "./codecs/jxlCodec";
import { decodeTiffBytes } from "./codecs/tiffApngCodec";
import type { EngineWarning } from "./types";
import { importCdnModule } from "./cfCdn";
import {
  decodeGifFirstFrameRustWasm,
  decodeJpegRustWasm,
  decodeWebpRustWasm,
} from "./wasm/codecsWasm";

const HEIC_EXT_RE = /\.(heic|heif)$/i;
const HEIC_MIME_RE = /^image\/hei[cf]/i;
const QOI_EXT_RE = /\.qoi$/i;
const JXL_EXT_RE = /\.jxl$/i;
const TIFF_EXT_RE = /\.tiff?$/i;
const BMP_EXT_RE = /\.bmp$/i;

function isBmpHeaderCheck(head: Uint8Array, file: File): boolean {
  return isBmpBytes(head) || BMP_EXT_RE.test(file.name) || file.type === "image/bmp";
}

function isWebpHeader(head: Uint8Array): boolean {
  return (
    head.length >= 12 &&
    head[0] === 0x52 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x46 &&
    head[8] === 0x57 &&
    head[9] === 0x45 &&
    head[10] === 0x42 &&
    head[11] === 0x50
  );
}

function isJpegHeader(head: Uint8Array): boolean {
  return head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
}

function isGifHeader(head: Uint8Array): boolean {
  return (
    head.length >= 6 &&
    head[0] === 0x47 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x38 &&
    (head[4] === 0x37 || head[4] === 0x39) &&
    head[5] === 0x61
  );
}

function isTiffHeader(head: Uint8Array): boolean {
  if (head.length < 4) return false;
  return (
    (head[0] === 0x49 && head[1] === 0x49 && head[2] === 0x2a && head[3] === 0x00) ||
    (head[0] === 0x4d && head[1] === 0x4d && head[2] === 0x00 && head[3] === 0x2a)
  );
}

function isJxlHeader(head: Uint8Array): boolean {
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0x0a) return true;
  return (
    head.length >= 12 &&
    head[4] === 0x4a &&
    head[5] === 0x58 &&
    head[6] === 0x4c &&
    head[7] === 0x20
  );
}

async function rgbaToBitmap(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): Promise<ImageBitmap> {
  const copy = new Uint8ClampedArray(data.byteLength);
  copy.set(data);
  const imgData = new ImageData(copy, width, height);
  return await createImageBitmap(imgData);
}

export function isHeicFile(file: File): boolean {
  return HEIC_MIME_RE.test(file.type) || HEIC_EXT_RE.test(file.name);
}

const HEIC2ANY_CDN = "https://esm.sh/heic2any@0.0.4";

// Per-File cache of the decoded-to-PNG blob. HEIC decoding via WASM is slow
// and memory-heavy (full-res decode + re-encode); without this, opening the
// same file for a thumbnail *and* then compressing it would pay that cost
// twice. WeakMap means the cache entry is freed automatically once the File
// itself is no longer referenced (e.g. removed from the queue).
const heicPngCache = new WeakMap<File, Promise<Blob>>();

async function heicToPngBlob(file: File): Promise<Blob> {
  let pending = heicPngCache.get(file);
  if (!pending) {
    pending = (async () => {
      const mod: any = await importCdnModule<any>(HEIC2ANY_CDN);
      const heic2any = mod.default ?? mod;
      const out = await heic2any({
        blob: file,
        toType: "image/png",
        quality: 0.92,
      });
      return (Array.isArray(out) ? out[0] : out) as Blob;
    })();
    heicPngCache.set(file, pending);
    const p = pending;
    p.catch(() => {
      if (heicPngCache.get(file) === p) heicPngCache.delete(file);
    });
  }
  return pending;
}

function loadViaImgTag(source: File | Blob): Promise<ImageBitmap> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(source);
    const img = new Image();
    img.onload = async () => {
      URL.revokeObjectURL(url);
      try {
        resolve(await createImageBitmap(img));
      } catch (e) {
        reject(e);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Image load failed"));
    };
    img.src = url;
  });
}

export interface DecodedImageResult {
  bitmap: ImageBitmap;
  fallbackWarning?: EngineWarning;
}

/**
 * Decode any user-supplied image File into an ImageBitmap, reporting any Rust/WASM
 * fallback used when native browser decoding failed.
 */
export async function decodeImageBitmapWithInfo(file: File): Promise<DecodedImageResult> {
  try {
    return { bitmap: await createImageBitmap(file) };
  } catch {
    if (isHeicFile(file)) {
      try {
        const png = await heicToPngBlob(file);
        return { bitmap: await createImageBitmap(png) };
      } catch (heicErr: any) {
        throw new Error(
          `The selected file is a HEIC/HEIF photo this browser can't decode natively, and the ` +
            `built-in HEIC converter couldn't read it either${heicErr?.message ? ` (${heicErr.message})` : ""}. ` +
            `It may be a Live Photo or a corrupted export — try re-exporting it as JPEG from your Photos app.`,
          { cause: heicErr },
        );
      }
    }

    // Inspect magic bytes / extensions for formats browsers may not natively decode (QOI, JXL, TIFF, BMP).
    try {
      const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
      if (isQoiBytes(head) || QOI_EXT_RE.test(file.name) || file.type === "image/qoi") {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const dec = await decodeQoiAsync(bytes);
        return { bitmap: await rgbaToBitmap(dec.data, dec.width, dec.height) };
      }
      if (isJxlHeader(head) || JXL_EXT_RE.test(file.name) || file.type === "image/jxl") {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const dec = await decodeJxlWasm(bytes);
        return { bitmap: await rgbaToBitmap(dec.data, dec.width, dec.height) };
      }
      if (isTiffHeader(head) || TIFF_EXT_RE.test(file.name) || file.type === "image/tiff") {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const dec = await decodeTiffBytes(bytes);
        return { bitmap: await rgbaToBitmap(dec.data, dec.width, dec.height) };
      }
      if (isBmpHeaderCheck(head, file)) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const dec = decodeBmp(bytes);
        return { bitmap: await rgbaToBitmap(dec.data, dec.width, dec.height) };
      }
      if (isWebpHeader(head) || /\.webp$/i.test(file.name) || file.type === "image/webp") {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const dec = await decodeWebpRustWasm(bytes);
        if (dec) {
          return {
            bitmap: await rgbaToBitmap(dec.data, dec.width, dec.height),
            fallbackWarning: {
              code: "webp-rust-decode-fallback",
              engine: "image",
              severity: "warn",
              message: "Browser failed native WebP decode; decoded via Rust/WASM fallback.",
            },
          };
        }
      }
      if (isJpegHeader(head) || /\.jpe?g$/i.test(file.name) || file.type === "image/jpeg") {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const dec = await decodeJpegRustWasm(bytes);
        if (dec) {
          return {
            bitmap: await rgbaToBitmap(dec.data, dec.width, dec.height),
            fallbackWarning: {
              code: "jpeg-rust-decode-fallback",
              engine: "image",
              severity: "warn",
              message: "Browser failed native JPEG decode; decoded via Rust/WASM fallback.",
            },
          };
        }
      }
      if (isGifHeader(head) || /\.gif$/i.test(file.name) || file.type === "image/gif") {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const dec = await decodeGifFirstFrameRustWasm(bytes);
        if (dec) {
          return {
            bitmap: await rgbaToBitmap(dec.data, dec.width, dec.height),
            fallbackWarning: {
              code: "gif-rust-decode-fallback",
              engine: "image",
              severity: "warn",
              message: "Browser failed native GIF decode; decoded first frame via Rust/WASM fallback.",
            },
          };
        }
      }
    } catch {
      /* fall through to <img> tag fallback */
    }
    // Non-HEIC decode failure — last-resort <img> tag path. Handles some
    // edge cases createImageBitmap rejects outright but the browser can
    // still paint (a handful of malformed-but-renderable files).
    try {
      return { bitmap: await loadViaImgTag(file) };
    } catch {
      throw new Error("The selected file isn't a readable image.");
    }
  }
}

/**
 * Decode any user-supplied image File into an ImageBitmap. Throws a
 * user-facing error (not a raw browser exception) when the file truly can't
 * be read, including a clear explanation for the HEIC-specific failure mode.
 */
export async function decodeImageBitmap(file: File): Promise<ImageBitmap> {
  const { bitmap } = await decodeImageBitmapWithInfo(file);
  return bitmap;
}

/**
 * Best-effort small preview of a HEIC file as a data/object URL, for use in
 * file-queue thumbnails (see thumb.ts). Returns null rather than throwing —
 * callers fall back to a generic icon.
 */
export async function heicPreviewBlob(file: File): Promise<Blob | null> {
  try {
    return await heicToPngBlob(file);
  } catch {
    return null;
  }
}
