/**
 * mozjpegCodec.ts — Lazy-loaded MozJPEG encoder (`@jsquash/jpeg`) for progressive/trellis JPEG output.
 */

import { isAbortError, throwIfAborted } from "../types";
import { canUseImageCodecWorker, getImageCodecPool } from "./imageCodecPool";
import { createCdnModuleLoader } from "./workerBridge";

export const JSQUASH_MOZJPEG_URL = "https://esm.sh/@jsquash/jpeg@1.6.0";

interface MozjpegModule {
  encode: (
    data: ImageData,
    options?: Record<string, unknown>,
  ) => Promise<ArrayBuffer>;
}

const getMozjpegModule = createCdnModuleLoader<MozjpegModule>(JSQUASH_MOZJPEG_URL);

export async function encodeMozjpegDirect(
  imageData: ImageData,
  qualityUnit: number,
): Promise<ArrayBuffer> {
  const mod = await getMozjpegModule();
  if (typeof mod.encode !== "function") {
    throw new Error("@jsquash/jpeg did not export encode()");
  }
  const quality = Math.max(1, Math.min(100, Math.round(qualityUnit * 100)));
  return await mod.encode(imageData, {
    quality,
    baseline: false,
    arithmetic: false,
    progressive: true,
    optimize_coding: true,
    smoothing: 0,
    color_space: 3, // YCbCr
    quant_table: 3, // ImageMagick / MozJPEG default
    trellis_multipass: true,
    trellis_opt_zero: true,
    trellis_opt_table: true,
    trellis_loops: 1,
    auto_subsample: true,
    chroma_subsample: 2,
    separate_chroma_quality: false,
  });
}

/** Encode RGBA ImageData to progressive trellis-quantized JPEG via MozJPEG WASM (pooled worker + fallback). */
export async function encodeMozjpegWasm(
  imageData: ImageData,
  qualityUnit: number,
  signal?: AbortSignal,
): Promise<Blob> {
  throwIfAborted(signal);
  if (canUseImageCodecWorker()) {
    try {
      const pixels = new Uint8ClampedArray(imageData.data.byteLength);
      pixels.set(imageData.data);
      const res = await getImageCodecPool()(
        {
          op: "mozjpeg",
          data: pixels.buffer,
          width: imageData.width,
          height: imageData.height,
          qualityUnit,
        },
        [pixels.buffer],
        signal,
      );
      return new Blob([res.buffer], { type: "image/jpeg" });
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err;
    }
  }
  throwIfAborted(signal);
  const buf = await encodeMozjpegDirect(imageData, qualityUnit);
  return new Blob([buf], { type: "image/jpeg" });
}
