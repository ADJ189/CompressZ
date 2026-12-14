import {
  throwIfAborted,
  type CompressOptions,
  type CompressResult,
  type EngineWarning,
  type ImageFormat,
} from "./types";
import { EngineError, toErrorMessage } from "./engineError";
import { makeCanvas, get2D, resizeViaWebGL } from "./gpu";
import { decodeImageBitmap } from "./imageDecode";
import { resolveExecutionProfile } from "./settings";
import {
  clampCanvasDimensions,
  supportsWebpCanvasEncode,
} from "./browserProfile";
import { encodeAvifWasm } from "./avifEncode";
import { encodeBmp, encodeIcoFromPngs, encodeQoiAsync } from "./codecs/bmpIcoQoi";
import { encodeJxlWasm } from "./codecs/jxlCodec";
import { encodeMozjpegWasm } from "./codecs/mozjpegCodec";
import { optimizePngWasm } from "./codecs/oxipngCodec";
import { MAX_RESAMPLE_PIXELS, resampleRgbaAsync } from "./codecs/resample";
import { encodeQuantizedPng, encodeTiffBytes } from "./codecs/tiffApngCodec";
import { encodeWebpLosslessRustWasm } from "./wasm/codecsWasm";
import { canvasToImageData, encodeCanvasBlob, type CanvasEncodeResult } from "./canvasEncode";
import {
  computeSsim,
  decideQualityGuard,
  planOutputSize,
  sampleLuma,
} from "./qualityGuard";

// AVIF *encoding* support varies a lot more than decoding support (notably
// Safari and Chromium can display AVIF but can't encode it via canvas).
// Feature-detect once via toDataURL; when native canvas encoding is missing,
// we lazily load @jsquash/avif (WASM) instead of silently downgrading to WebP.
let _avifEncodeSupport: boolean | null = null;
function supportsAvifEncode(): boolean {
  if (_avifEncodeSupport !== null) return _avifEncodeSupport;
  try {
    const c = document.createElement("canvas");
    c.width = c.height = 1;
    _avifEncodeSupport = c
      .toDataURL("image/avif")
      .startsWith("data:image/avif");
  } catch {
    _avifEncodeSupport = false;
  }
  return _avifEncodeSupport;
}

export function getBestFormat(requested: ImageFormat): ImageFormat {
  return requested;
}

export async function compressImage(
  file: File,
  options: CompressOptions,
  onProgress?: (pct: number) => void,
): Promise<CompressResult> {
  throwIfAborted(options.signal);
  onProgress?.(5);
  let format = getBestFormat((options.format ?? "image/webp") as ImageFormat);
  // The per-tool maxWidth/maxHeight (from the Images page's own settings)
  // is clamped further by the global Settings → Performance → "Max image
  // dimension" resource limit, if the person has set one — this is the one
  // guardrail that applies no matter what a specific tool's own settings
  // say, so a manual RAM cap actually holds even if someone left an
  // individual tool set to "no limit".
  const execProfile = resolveExecutionProfile();
  const resourceCap = execProfile.maxDecodedImageDimension;
  const maxW = Math.min(options.maxWidth ?? 16384, resourceCap || 16384);
  const maxH = Math.min(options.maxHeight ?? 16384, resourceCap || 16384);

  const bitmap = await decodeImageBitmap(file);
  if (options.signal?.aborted) {
    bitmap.close();
    throwIfAborted(options.signal);
  }
  onProgress?.(18);

  const origW = bitmap.width,
    origH = bitmap.height;
  // planOutputSize() never upscales: a max dimension is a ceiling, so a
  // 1200px source stays 1200px even when the cap is 4000px.
  const plannedSize = planOutputSize(origW, origH, maxW, maxH);
  // Clamp against the active browser profile's safe canvas area ceiling
  // (e.g. 16 MP on iOS WebKit so canvases never silently blank out).
  const safeBounds = clampCanvasDimensions(
    plannedSize.width,
    plannedSize.height,
    execProfile.browserProfile,
  );
  const w = safeBounds.width,
    h = safeBounds.height;
  const needsResize = plannedSize.resized || safeBounds.clamped;

  // GPU path: when we're actually downscaling, run the resize as a WebGL2
  // texture draw (hardware bilinear filtering) instead of Canvas2D's
  // CPU-bound drawImage() scaler. Falls back to plain Canvas2D — silently,
  // same visual result — when WebGL2 is unavailable, the Images GPU
  // toggle is off in Settings, or the GPU draw throws for any reason.
  const srcBounds = needsResize
    ? clampCanvasDimensions(origW, origH, execProfile.browserProfile)
    : { width: origW, height: origH, clamped: false };
  const fitsCustomResampler =
    srcBounds.width * srcBounds.height <= MAX_RESAMPLE_PIXELS &&
    w * h <= MAX_RESAMPLE_PIXELS;
  const useCustomResample =
    needsResize &&
    fitsCustomResampler &&
    (srcBounds.width !== w || srcBounds.height !== h) &&
    ((options.resampleKernel && options.resampleKernel !== "auto") ||
      Boolean(options.linearScaling));

  let canvas: HTMLCanvasElement | OffscreenCanvas | null = null;
  if (useCustomResample) {
    const srcCanvas = makeCanvas(srcBounds.width, srcBounds.height);
    try {
      const sctx = get2D(srcCanvas, "images");
      if (format === "image/jpeg") {
        sctx.fillStyle = "#ffffff";
        sctx.fillRect(0, 0, srcBounds.width, srcBounds.height);
      }
      sctx.drawImage(bitmap, 0, 0, srcBounds.width, srcBounds.height);
      const srcRgba = sctx.getImageData(0, 0, srcBounds.width, srcBounds.height).data;
      const dstRgba = await resampleRgbaAsync(
        srcRgba,
        srcBounds.width,
        srcBounds.height,
        w,
        h,
        options.resampleKernel ?? "lanczos3",
        Boolean(options.linearScaling),
      );
      canvas = makeCanvas(w, h);
      const dctx = get2D(canvas, "images");
      const outData = new ImageData(new Uint8ClampedArray(dstRgba), w, h);
      dctx.putImageData(outData, 0, 0);
    } catch (err) {
      console.warn("[compressImage] custom resampler fallback:", err);
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
        canvas = null;
      }
    } finally {
      srcCanvas.width = 0;
      srcCanvas.height = 0;
    }
  }
  if (!canvas && needsResize) {
    canvas = resizeViaWebGL(
      bitmap,
      w,
      h,
      "images",
      format === "image/jpeg" ? "#ffffff" : undefined,
    );
  }
  if (!canvas) {
    canvas = makeCanvas(w, h);
    const ctx = get2D(canvas, "images");
    if (format === "image/jpeg") {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
    }
    ctx.drawImage(bitmap, 0, 0, w, h);
  }
  bitmap.close();
  onProgress?.(32);

  const defaultQ =
    format === "image/avif" ? 0.7 : format === "image/jpeg" ? 0.85 : 0.82;
  const clamp = (q: number) =>
    format === "image/png" ? 1 : Math.max(0.01, Math.min(0.99, q));
  const requestedQ = clamp(options.quality ?? defaultQ);

  let blob!: Blob;
  let avifFellBack!: boolean;
  let webpFellBack!: boolean;
  let usedWasmFallback!: boolean;
  let avifErrorDetail: string | undefined;
  let extraWarnings: EngineWarning[];
  let guardCode: string | null = null;
  let guardNote!: string;
  let measured: MeasuredImage | null = null;
  let outFormat!: ImageFormat;
  let outW!: number;
  let outH!: number;

  const isPhoneProfile =
    execProfile.browserProfile.formFactor === "mobile" &&
    execProfile.deviceClass !== "tablet";
  const avifSpeed = isPhoneProfile ? 8 : 6;

  try {
    throwIfAborted(options.signal);
    if (options.targetSizeKB && options.targetSizeKB > 0) {
      const searched = await binarySearch(
        canvas,
        format,
        options.targetSizeKB * 1024,
        onProgress,
        avifSpeed,
        options,
      );
      blob = searched.blob;
      format = searched.actualFormat;
      avifFellBack = searched.fellBack;
      webpFellBack = searched.webpFellBack;
      usedWasmFallback = searched.usedWasmFallback;
      avifErrorDetail = searched.avifErrorDetail;
      extraWarnings = searched.extraWarnings ?? [];
    } else {
      const encoded = await encodeWithFallback(canvas, format, requestedQ, avifSpeed, options);
      blob = encoded.blob;
      format = encoded.actualFormat;
      avifFellBack = encoded.fellBack;
      webpFellBack = encoded.webpFellBack;
      usedWasmFallback = encoded.usedWasmFallback;
      avifErrorDetail = encoded.avifErrorDetail;
      extraWarnings = encoded.extraWarnings ?? [];
      onProgress?.(95);
    }

    guardNote = fallbackNote(avifFellBack && (format === "image/webp" || format === "image/jpeg"), webpFellBack);
    const skipLossyGuard =
      format === "image/png" ||
      format === "image/qoi" ||
      format === "image/bmp" ||
      format === "image/tiff" ||
      format === "image/x-icon";
    if (!skipLossyGuard) {
      measured = await measureEncoded(canvas, w, h, blob);
      if (measured) {
        const base = {
          format,
          requestedQuality: requestedQ,
          targetSizeKB: options.targetSizeKB,
          planned: { width: w, height: h },
        };
        const first = decideQualityGuard({
          ...base,
          ssim: measured.ssim,
          actual: measured,
        });
        if (first.action === "retry") {
          throwIfAborted(options.signal);
          const retryRes = await encodeWithFallback(canvas, format, clamp(first.quality), avifSpeed);
          const retriedMeasure = await measureEncoded(canvas, w, h, retryRes.blob);
          if (retriedMeasure && retriedMeasure.ssim > measured.ssim) {
            const second = decideQualityGuard({
              ...base,
              format: retryRes.actualFormat,
              ssim: retriedMeasure.ssim,
              actual: retriedMeasure,
              requestedQuality: first.quality,
              alreadyRetried: true,
            });
            blob = retryRes.blob;
            format = retryRes.actualFormat;
            avifFellBack = avifFellBack || retryRes.fellBack;
            webpFellBack = webpFellBack || retryRes.webpFellBack;
            usedWasmFallback = retryRes.usedWasmFallback;
            avifErrorDetail = avifErrorDetail ?? retryRes.avifErrorDetail;
            measured = retriedMeasure;
            if (second.action === "warn") {
              guardCode = second.code;
            }
            guardNote =
              fallbackNote(
                avifFellBack &&
                  (retryRes.actualFormat === "image/webp" || retryRes.actualFormat === "image/jpeg"),
                webpFellBack,
              ) ||
              (second.action === "warn" ? guardLabel(second.code) : "");
          } else {
            const second = decideQualityGuard({
              ...base,
              ssim: measured.ssim,
              actual: measured,
              requestedQuality: first.quality,
              alreadyRetried: true,
            });
            guardCode = second.action === "warn" ? second.code : "low-ssim";
            if (!guardNote) {
              guardNote = guardLabel(guardCode);
            }
          }
        } else if (first.action === "warn") {
          guardCode = first.code;
          if (!guardNote) {
            guardNote = guardLabel(first.code);
          }
        }
      }
    }

    outFormat = format;
    outW = measured?.width || w;
    outH = measured?.height || h;
    if (
      !needsResize &&
      format === "image/png" &&
      blob.size >= file.size &&
      (await isPngSource(file))
    ) {
      blob = file;
      outFormat = "image/png";
      outW = origW;
      outH = origH;
      usedWasmFallback = false;
      guardNote = "";
      guardCode = null;
    }
  } finally {
    // Release backing store eagerly — critical on iOS WebKit / mobile browsers
    // with strict canvas memory budgets during batch jobs.
    canvas.width = 0;
    canvas.height = 0;
  }
  throwIfAborted(options.signal);
  onProgress?.(100);

  const warnings = [
    ...buildImageWarnings({
      avifFellBack,
      webpFellBack,
      usedWasmFallback,
      avifErrorDetail,
      guardCode,
      actualFormat: outFormat,
    }),
    ...extraWarnings,
  ];

  return {
    blob,
    originalSize: file.size,
    compressedSize: blob.size,
    compressionRatio: file.size / blob.size,
    // `components.ts` shows everything after the "·" as the engine/note
    // badge, so the guard note rides along without changing the MIME type.
    format: guardNote ? `${outFormat} · ${guardNote}` : outFormat,
    width: outW,
    height: outH,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

interface MeasuredImage {
  ssim: number;
  width: number;
  height: number;
}

/**
 * Decode the encoded blob into a bounded sample instead of a full-resolution
 * bitmap, then sample source and output to a ≤96×96 luma grid and return
 * global SSIM plus the encoded image's real dimensions. Returns null when the
 * browser cannot decode its own output — the caller then treats the encode as
 * unmeasured rather than inventing a score.
 *
 * `createImageBitmap` can downscale while decoding, so a 6000px output never
 * has to materialise at full size just to be measured. Dimensions are read
 * from the encoded header (`encodedDimensions`) because a resized bitmap no
 * longer reports them.
 */
async function measureEncoded(
  source: HTMLCanvasElement | OffscreenCanvas,
  width: number,
  height: number,
  blob: Blob,
): Promise<MeasuredImage | null> {
  if (typeof createImageBitmap !== "function") return null;
  try {
    const { width: sw, height: sh } = sampleSize(width, height);
    let decoded: ImageBitmap;
    try {
      decoded = await createImageBitmap(blob, {
        resizeWidth: sw,
        resizeHeight: sh,
        resizeQuality: "high",
      });
    } catch {
      // Some engines reject the resize options themselves. Fall back to a
      // plain decode rather than losing the measurement entirely.
      decoded = await createImageBitmap(blob);
    }
    const a = await sampleCanvasLuma(source, width, height);
    const b = await sampleCanvasLuma(decoded, sw, sh);
    decoded.close();
    // The planned dimensions are the encoder's own input, so they are the
    // correct fallback when the header can't be parsed (unknown container).
    const actual = (await encodedDimensions(blob)) ?? { width, height };
    return { ssim: computeSsim(a, b), width: actual.width, height: actual.height };
  } catch {
    return null;
  }
}

/** The ≤96px sampling grid used for both source and output. */
function sampleSize(width: number, height: number): { width: number; height: number } {
  const MAX_SIDE = 96;
  const scale = Math.min(1, MAX_SIDE / Math.max(1, width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * Read image dimensions from the encoded header without decoding pixels.
 * Covers the formats this app encodes (JPEG, WebP, AVIF); unknown input
 * returns null. Only the first 64 KiB are read.
 */
async function encodedDimensions(
  blob: Blob,
): Promise<{ width: number; height: number } | null> {
  try {
    const head = new Uint8Array(
      await blob.slice(0, 64 * 1024).arrayBuffer(),
    );
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);

    // JPEG: walk the marker chain until a Start Of Frame segment.
    if (head[0] === 0xff && head[1] === 0xd8) {
      let off = 2;
      while (off + 9 <= head.length) {
        if (head[off] !== 0xff) {
          off++;
          continue;
        }
        const marker = head[off + 1];
        if (marker === 0xd8 || marker === 0xd9) {
          off += 2;
          continue;
        }
        const len = view.getUint16(off + 2);
        if (len < 2) return null;
        const isSof =
          marker >= 0xc0 &&
          marker <= 0xcf &&
          marker !== 0xc4 && // DHT
          marker !== 0xc8 && // JPG extension
          marker !== 0xcc; // DAC
        if (isSof) {
          return {
            height: view.getUint16(off + 5),
            width: view.getUint16(off + 7),
          };
        }
        off += 2 + len;
      }
      return null;
    }

    // WebP: RIFF container, VP8 (lossy), VP8L (lossless) or VP8X (extended).
    const riff = String.fromCharCode(...head.subarray(0, 4));
    const webp = String.fromCharCode(...head.subarray(8, 12));
    if (riff === "RIFF" && webp === "WEBP" && head.length >= 30) {
      const chunk = String.fromCharCode(...head.subarray(12, 16));
      if (chunk === "VP8 ") {
        return {
          width: view.getUint16(26, true) & 0x3fff,
          height: view.getUint16(28, true) & 0x3fff,
        };
      }
      if (chunk === "VP8L") {
        return {
          width: 1 + (((head[22] & 0x3f) << 8) | head[21]),
          height:
            1 +
            (((head[24] & 0x0f) << 10) |
              (head[23] << 2) |
              ((head[22] & 0xc0) >> 6)),
        };
      }
      if (chunk === "VP8X") {
        return {
          width: 1 + (head[24] | (head[25] << 8) | (head[26] << 16)),
          height: 1 + (head[27] | (head[28] << 8) | (head[29] << 16)),
        };
      }
      return null;
    }

    // AVIF: ISOBMFF — the `ispe` box carries width/height as 32-bit values
    // after its 4-byte version/flags field.
    const text = new TextDecoder("latin1").decode(head);
    const idx = text.indexOf("ispe");
    if (idx >= 0 && idx + 16 <= head.length) {
      return {
        width: view.getUint32(idx + 8),
        height: view.getUint32(idx + 12),
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function sampleCanvasLuma(
  source: CanvasImageSource,
  width: number,
  height: number,
): Promise<Float32Array> {
  const MAX_SIDE = 96;
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
  const sw = Math.max(1, Math.round(width * scale));
  const sh = Math.max(1, Math.round(height * scale));
  const small = makeCanvas(sw, sh);
  try {
    const ctx = get2D(small, "images");
    ctx.drawImage(source, 0, 0, sw, sh);
    const data = ctx.getImageData(0, 0, sw, sh).data;
    return sampleLuma(data, sw, sh, MAX_SIDE);
  } finally {
    small.width = 0;
    small.height = 0;
  }
}

function buildImageWarnings(params: {
  avifFellBack: boolean;
  webpFellBack: boolean;
  usedWasmFallback: boolean;
  avifErrorDetail?: string;
  guardCode: string | null;
  actualFormat: ImageFormat;
}): EngineWarning[] {
  const warnings: EngineWarning[] = [];
  if (
    params.avifFellBack &&
    (params.actualFormat === "image/webp" || params.actualFormat === "image/jpeg")
  ) {
    const targetName = params.actualFormat === "image/jpeg" ? "JPEG" : "WebP";
    warnings.push({
      code: "avif-wasm-fallback",
      engine: "image",
      severity: "warn",
      message: `AVIF WASM encoding failed; saved as ${targetName} instead.`,
      ...(params.avifErrorDetail ? { detail: params.avifErrorDetail } : {}),
    });
  }
  if (params.webpFellBack && !params.avifFellBack) {
    warnings.push({
      code: "webp-canvas-fallback",
      engine: "image",
      severity: "warn",
      message: "Browser lacks native WebP canvas encoding; saved as JPEG instead.",
    });
  }
  if (params.usedWasmFallback) {
    warnings.push({
      code: "canvas-wasm-fallback",
      engine: "image",
      severity: "warn",
      message: `Browser canvas encoding failed; used WASM fallback for ${params.actualFormat.replace("image/", "").toUpperCase()} output.`,
    });
  }
  if (params.guardCode) {
    warnings.push({
      code: params.guardCode,
      engine: "image",
      severity: "warn",
      message:
        params.guardCode === "resolution-lost"
          ? "Encoded image dimensions are smaller than planned."
          : params.guardCode === "target-size-quality"
            ? "Target byte size forced aggressive quality reduction (SSIM below 0.90)."
            : "Visual similarity (SSIM) fell below 0.90 at the requested quality.",
    });
  }
  return warnings;
}

function guardLabel(code: string): string {
  switch (code) {
    case "resolution-lost":
      return "⚠ output smaller than planned";
    case "target-size-quality":
      return "⚠ target size limits quality";
    default:
      return "⚠ low SSIM at requested quality";
  }
}

function fallbackNote(avifFellBack: boolean, webpFellBack: boolean): string {
  if (avifFellBack && webpFellBack) {
    return "⚠ AVIF WASM unavailable, saved as JPEG";
  }
  if (avifFellBack) {
    return "⚠ AVIF WASM unavailable, saved as WebP";
  }
  if (webpFellBack) {
    return "⚠ Browser lacks WebP encode, saved as JPEG";
  }
  return "";
}

// Browsers often leave File.type empty (e.g. some drag-and-drop sources, or
// unusual OS MIME mappings) even though the Images page accepts the file by
// extension — so don't trust `type` alone. Content wins over names: once the
// bytes have been read, the PNG magic number is authoritative (a mislabelled
// "photo.png" that is really a JPEG/WebP must NOT count as a PNG, or the
// no-upsize fallback would hand back non-PNG bytes under a .png name). The
// declared type / filename are only a last resort when the bytes can't be read.
async function isPngSource(file: File): Promise<boolean> {
  try {
    const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    if (head.length === 8) {
      const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
      return sig.every((b, i) => head[i] === b);
    }
  } catch {
    /* unreadable: fall back to the declared type / extension below */
  }
  return file.type === "image/png" || (!file.type && /\.png$/i.test(file.name));
}

interface EncodeAttemptResult {
  blob: Blob;
  actualFormat: ImageFormat;
  fellBack: boolean;
  webpFellBack: boolean;
  usedWasmFallback: boolean;
  avifErrorDetail?: string;
  extraWarnings?: EngineWarning[];
}

async function binarySearch(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  format: ImageFormat,
  targetBytes: number,
  onProgress?: (pct: number) => void,
  avifSpeed = 6,
  options: CompressOptions = {},
): Promise<EncodeAttemptResult> {
  if (
    format === "image/png" ||
    format === "image/qoi" ||
    format === "image/bmp" ||
    format === "image/tiff" ||
    format === "image/x-icon"
  ) {
    onProgress?.(90);
    return encodeWithFallback(canvas, format, 1, avifSpeed, options);
  }
  let lo = 0.01,
    hi = 0.99,
    best: EncodeAttemptResult | null = null;
  let activeFormat: ImageFormat = format;
  let fellBack = false;
  let webpFellBack = false;
  let avifErrorDetail: string | undefined;
  let extraWarnings: EngineWarning[] | undefined;
  // Use speed 8 for AVIF search probes to avoid freezing mobile tabs across
  // repeated WASM encodes, then encode the chosen quality at `avifSpeed`.
  const probeSpeed = Math.max(avifSpeed, 8);
  for (let i = 0; i < 10; i++) {
    const mid = (lo + hi) / 2;
    const res = await encodeWithFallback(canvas, activeFormat, mid, probeSpeed, options);
    activeFormat = res.actualFormat;
    fellBack = fellBack || res.fellBack;
    webpFellBack = webpFellBack || res.webpFellBack;
    avifErrorDetail = avifErrorDetail ?? res.avifErrorDetail;
    if (res.extraWarnings?.length) extraWarnings = res.extraWarnings;
    onProgress?.(32 + Math.round((i / 14) * 60));
    if (res.blob.size <= targetBytes) {
      best = res;
      lo = mid;
    } else hi = mid;
    if (hi - lo < 0.004) break;
  }
  const chosen = best ?? (await encodeWithFallback(canvas, activeFormat, lo, avifSpeed, options));
  return {
    blob: chosen.blob,
    actualFormat: chosen.actualFormat,
    fellBack:
      chosen.actualFormat === "image/avif"
        ? false
        : fellBack || chosen.fellBack,
    webpFellBack: webpFellBack || chosen.webpFellBack,
    usedWasmFallback: chosen.usedWasmFallback,
    avifErrorDetail: avifErrorDetail ?? chosen.avifErrorDetail,
    extraWarnings: chosen.extraWarnings ?? extraWarnings,
  };
}

async function encodeJpegWithWhiteBg(
  c: HTMLCanvasElement | OffscreenCanvas,
  q: number,
): Promise<CanvasEncodeResult> {
  const copy = makeCanvas(c.width, c.height);
  try {
    const ctx = get2D(copy, "images");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, copy.width, copy.height);
    ctx.drawImage(c, 0, 0);
    return await encode(copy, "image/jpeg", q);
  } finally {
    copy.width = 0;
    copy.height = 0;
  }
}

async function encodeIcoBlob(
  c: HTMLCanvasElement | OffscreenCanvas,
  requestedSizes?: number[],
): Promise<Blob> {
  const img = canvasToImageData(c);
  const maxSrc = Math.max(img.width, img.height);
  const baseSizes = requestedSizes?.length ? requestedSizes : [16, 32, 48, 64, 128, 256];
  const filtered = [...new Set(baseSizes.filter((s) => s >= 16 && s <= 256 && s <= maxSrc))].sort(
    (a, b) => a - b,
  );
  const sizes = filtered.length ? filtered : [Math.min(256, Math.max(16, maxSrc))];

  const entries: Array<{ width: number; height: number; png: Uint8Array }> = [];
  for (const size of sizes) {
    const resized = await resampleRgbaAsync(img.data, img.width, img.height, size, size, "lanczos3", true);
    const tile = makeCanvas(size, size);
    try {
      const tctx = get2D(tile, "images");
      tctx.putImageData(new ImageData(new Uint8ClampedArray(resized), size, size), 0, 0);
      const pngRes = await encode(tile, "image/png", 1);
      entries.push({
        width: size,
        height: size,
        png: new Uint8Array(await pngRes.blob.arrayBuffer()),
      });
    } finally {
      tile.width = 0;
      tile.height = 0;
    }
  }
  const ico = encodeIcoFromPngs(entries);
  return new Blob([ico as BlobPart], { type: "image/x-icon" });
}

async function encodeWithFallback(
  c: HTMLCanvasElement | OffscreenCanvas,
  fmt: ImageFormat,
  q: number,
  avifSpeed = 6,
  options: CompressOptions = {},
): Promise<EncodeAttemptResult> {
  if (fmt === "image/qoi") {
    const img = canvasToImageData(c);
    const bytes = await encodeQoiAsync(img.data, img.width, img.height);
    return {
      blob: new Blob([bytes as BlobPart], { type: "image/qoi" }),
      actualFormat: "image/qoi",
      fellBack: false,
      webpFellBack: false,
      usedWasmFallback: false,
    };
  }
  if (fmt === "image/bmp") {
    const img = canvasToImageData(c);
    const bytes = encodeBmp(img.data, img.width, img.height);
    return {
      blob: new Blob([bytes as BlobPart], { type: "image/bmp" }),
      actualFormat: "image/bmp",
      fellBack: false,
      webpFellBack: false,
      usedWasmFallback: false,
    };
  }
  if (fmt === "image/x-icon") {
    const blob = await encodeIcoBlob(c, options.icoSizes);
    return {
      blob,
      actualFormat: "image/x-icon",
      fellBack: false,
      webpFellBack: false,
      usedWasmFallback: false,
    };
  }
  if (fmt === "image/tiff") {
    try {
      const img = canvasToImageData(c);
      const tiff = await encodeTiffBytes(img.data, img.width, img.height);
      return {
        blob: new Blob([tiff as BlobPart], { type: "image/tiff" }),
        actualFormat: "image/tiff",
        fellBack: false,
        webpFellBack: false,
        usedWasmFallback: false,
      };
    } catch (err) {
      const pngEnc = await encode(c, "image/png", 1);
      return {
        blob: pngEnc.blob,
        actualFormat: "image/png",
        fellBack: false,
        webpFellBack: false,
        usedWasmFallback: pngEnc.usedWasmFallback,
        extraWarnings: [
          {
            code: "tiff-encoder-fallback",
            engine: "image",
            severity: "warn",
            message: "TIFF encoder unavailable; saved as PNG instead.",
            detail: toErrorMessage(err, "TIFF encode failed"),
          },
        ],
      };
    }
  }
  if (fmt === "image/jxl") {
    try {
      const jxlBlob = await encodeJxlWasm(canvasToImageData(c), q);
      if (jxlBlob.size > 0) {
        return {
          blob: jxlBlob,
          actualFormat: "image/jxl",
          fellBack: false,
          webpFellBack: false,
          usedWasmFallback: false,
        };
      }
      throw new Error("JXL WASM returned an empty buffer");
    } catch (err) {
      const jxlDetail = toErrorMessage(err, "JXL WASM failed");
      if (supportsWebpCanvasEncode()) {
        const webpEnc = await encode(c, "image/webp", q);
        if (webpEnc.blob.type === "image/webp") {
          return {
            blob: webpEnc.blob,
            actualFormat: "image/webp",
            fellBack: false,
            webpFellBack: false,
            usedWasmFallback: webpEnc.usedWasmFallback,
            extraWarnings: [
              {
                code: "jxl-wasm-fallback",
                engine: "image",
                severity: "warn",
                message: "JPEG XL WASM encoding failed; saved as WebP instead.",
                detail: jxlDetail,
              },
            ],
          };
        }
      }
      const jpegEnc = await encodeJpegWithWhiteBg(c, q);
      return {
        blob: jpegEnc.blob,
        actualFormat: "image/jpeg",
        fellBack: false,
        webpFellBack: true,
        usedWasmFallback: jpegEnc.usedWasmFallback,
        extraWarnings: [
          {
            code: "jxl-wasm-fallback",
            engine: "image",
            severity: "warn",
            message: "JPEG XL WASM encoding failed; saved as JPEG instead.",
            detail: jxlDetail,
          },
        ],
      };
    }
  }
  if (fmt === "image/jpeg" && options.imageEncoder === "mozjpeg") {
    try {
      const mozBlob = await encodeMozjpegWasm(canvasToImageData(c), q);
      return {
        blob: mozBlob,
        actualFormat: "image/jpeg",
        fellBack: false,
        webpFellBack: false,
        usedWasmFallback: false,
      };
    } catch (err) {
      const enc = await encode(c, "image/jpeg", q);
      return {
        blob: enc.blob,
        actualFormat: "image/jpeg",
        fellBack: false,
        webpFellBack: false,
        usedWasmFallback: enc.usedWasmFallback,
        extraWarnings: [
          {
            code: "mozjpeg-wasm-fallback",
            engine: "image",
            severity: "warn",
            message: "MozJPEG WASM unavailable; used standard browser JPEG encoder.",
            detail: toErrorMessage(err, "MozJPEG failed"),
          },
        ],
      };
    }
  }
  if (fmt === "image/png" && options.imageEncoder === "imagequant") {
    try {
      const img = canvasToImageData(c);
      const qPng = await encodeQuantizedPng(img.data, img.width, img.height, q);
      return {
        blob: new Blob([qPng as BlobPart], { type: "image/png" }),
        actualFormat: "image/png",
        fellBack: false,
        webpFellBack: false,
        usedWasmFallback: false,
      };
    } catch (err) {
      const enc = await encode(c, "image/png", 1);
      return {
        blob: enc.blob,
        actualFormat: "image/png",
        fellBack: false,
        webpFellBack: false,
        usedWasmFallback: enc.usedWasmFallback,
        extraWarnings: [
          {
            code: "imagequant-fallback",
            engine: "image",
            severity: "warn",
            message: "Palette PNG quantization unavailable; saved standard lossless PNG.",
            detail: toErrorMessage(err, "UPNG failed"),
          },
        ],
      };
    }
  }
  if (fmt === "image/png" && options.imageEncoder === "oxipng") {
    const enc = await encode(c, "image/png", 1);
    try {
      const rawBytes = new Uint8Array(await enc.blob.arrayBuffer());
      const optBytes = await optimizePngWasm(rawBytes, 3);
      const bestBlob =
        optBytes.byteLength > 0 && optBytes.byteLength < rawBytes.byteLength
          ? new Blob([optBytes as BlobPart], { type: "image/png" })
          : enc.blob;
      return {
        blob: bestBlob,
        actualFormat: "image/png",
        fellBack: false,
        webpFellBack: false,
        usedWasmFallback: enc.usedWasmFallback,
      };
    } catch (err) {
      return {
        blob: enc.blob,
        actualFormat: "image/png",
        fellBack: false,
        webpFellBack: false,
        usedWasmFallback: enc.usedWasmFallback,
        extraWarnings: [
          {
            code: "oxipng-wasm-fallback",
            engine: "image",
            severity: "warn",
            message: "OxiPNG optimization unavailable; saved standard PNG.",
            detail: toErrorMessage(err, "OxiPNG failed"),
          },
        ],
      };
    }
  }
  if (fmt === "image/avif" && !supportsAvifEncode()) {
    let avifError: unknown;
    try {
      const blob = await encodeAvifWasm(canvasToImageData(c), q, { speed: avifSpeed });
      if (blob.size > 0) {
        return {
          blob,
          actualFormat: "image/avif",
          fellBack: false,
          webpFellBack: false,
          usedWasmFallback: false,
        };
      }
      avifError = new Error("AVIF WASM returned an empty buffer");
    } catch (err) {
      avifError = err;
    }
    const avifErrorDetail = avifError ? toErrorMessage(avifError, "AVIF WASM failed") : undefined;
    if (supportsWebpCanvasEncode()) {
      const webpEnc = await encode(c, "image/webp", q);
      if (webpEnc.blob.type === "image/webp") {
        if (avifError) {
          console.warn("[compressImage] AVIF WASM unavailable, falling back to WebP:", avifError);
        }
        return {
          blob: webpEnc.blob,
          actualFormat: "image/webp",
          fellBack: true,
          webpFellBack: false,
          usedWasmFallback: webpEnc.usedWasmFallback,
          avifErrorDetail,
        };
      }
    }
    if (avifError) {
      console.warn("[compressImage] AVIF WASM unavailable, falling back to JPEG:", avifError);
    }
    const jpegEnc = await encodeJpegWithWhiteBg(c, q);
    return {
      blob: jpegEnc.blob,
      actualFormat: "image/jpeg",
      fellBack: true,
      webpFellBack: true,
      usedWasmFallback: jpegEnc.usedWasmFallback,
      avifErrorDetail,
    };
  }
  if (fmt === "image/webp" && (!supportsWebpCanvasEncode() || false)) {
    if (q >= 0.99) {
      const imgData = canvasToImageData(c);
      const webpBytes = await encodeWebpLosslessRustWasm(
        imgData.data,
        imgData.width,
        imgData.height,
      );
      if (webpBytes && webpBytes.length > 0) {
        return {
          blob: new Blob([new Uint8Array(webpBytes)], { type: "image/webp" }),
          actualFormat: "image/webp",
          fellBack: false,
          webpFellBack: false,
          usedWasmFallback: true,
        };
      }
    }
    const jpegEnc = await encodeJpegWithWhiteBg(c, q);
    return {
      blob: jpegEnc.blob,
      actualFormat: "image/jpeg",
      fellBack: false,
      webpFellBack: true,
      usedWasmFallback: jpegEnc.usedWasmFallback,
    };
  }
  const enc = await encode(c, fmt, q);
  if (fmt === "image/webp" && enc.blob.type !== "image/webp") {
    if (q >= 0.99) {
      const imgData = canvasToImageData(c);
      const webpBytes = await encodeWebpLosslessRustWasm(
        imgData.data,
        imgData.width,
        imgData.height,
      );
      if (webpBytes && webpBytes.length > 0) {
        return {
          blob: new Blob([new Uint8Array(webpBytes)], { type: "image/webp" }),
          actualFormat: "image/webp",
          fellBack: false,
          webpFellBack: false,
          usedWasmFallback: true,
        };
      }
    }
    // Older Safari/WebKit silently downgrades unsupported WebP to PNG.
    const jpegEnc = await encodeJpegWithWhiteBg(c, q);
    return {
      blob: jpegEnc.blob,
      actualFormat: "image/jpeg",
      fellBack: false,
      webpFellBack: true,
      usedWasmFallback: jpegEnc.usedWasmFallback,
    };
  }
  return {
    blob: enc.blob,
    actualFormat: fmt,
    fellBack: false,
    webpFellBack: false,
    usedWasmFallback: enc.usedWasmFallback,
  };
}

/**
 * Browsers can create a 2D context and record draws while being unable to
 * produce pixels from it. WebKit on a hosted/GPU-less macOS VM does exactly
 * that: `toBlob` hands back null, `toDataURL` returns `data:,`, and
 * `OffscreenCanvas.convertToBlob` rejects with `EncodingError`. None of those
 * messages say what happened, so a canvas that cannot encode surfaced as an
 * opaque "The object is in an invalid state." on the file card. Name the real
 * failure instead, and point at the one thing the person can change.
 */
function isCanvasReadbackFailure(cause: unknown, detail: string): boolean {
  const name =
    cause && typeof cause === "object" && "name" in cause
      ? String((cause as { name?: unknown }).name ?? "")
      : "";
  if (name === "InvalidStateError" || name === "SecurityError") return true;
  return /toBlob null|convertToBlob returned empty|getImageData|tainted|cannot read|pixel readback|EncodingError/i.test(
    detail,
  );
}

function canvasEncodeFailure(fmt: string, cause: unknown): EngineError {
  const detail = toErrorMessage(cause, "the browser returned no encoded bytes");
  if (isCanvasReadbackFailure(cause, detail)) {
    return new EngineError(
      `This browser could not encode the canvas as ${fmt} (${detail}). ` +
        `It can draw to a canvas but cannot read the pixels back, so no output file can be produced. ` +
        `Try a different browser, or disable accelerated/GPU-process 2D canvas rendering in this browser's settings.`,
      "other",
      { log: [detail] },
    );
  }
  return new EngineError(
    `Could not encode the image as ${fmt} (${detail}).`,
    "other",
    { log: [detail] },
  );
}

async function encode(
  c: HTMLCanvasElement | OffscreenCanvas,
  fmt: string,
  q: number,
): Promise<CanvasEncodeResult> {
  try {
    return await encodeCanvasBlob(c, fmt, q);
  } catch (err: unknown) {
    throw canvasEncodeFailure(fmt, err);
  }
}
