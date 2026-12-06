/**
 * mozjpegCodec.ts — Lazy-loaded MozJPEG encoder (`@jsquash/jpeg`) for progressive/trellis JPEG output.
 */

export const JSQUASH_MOZJPEG_URL = "https://esm.sh/@jsquash/jpeg@1.6.0";

interface MozjpegModule {
  encode: (
    data: ImageData,
    options?: Record<string, unknown>,
  ) => Promise<ArrayBuffer>;
}

let _modPromise: Promise<MozjpegModule> | null = null;
let _retryCount = 0;

async function getMozjpegModule(): Promise<MozjpegModule> {
  if (!_modPromise) {
    const url = _retryCount === 0 ? JSQUASH_MOZJPEG_URL : `${JSQUASH_MOZJPEG_URL}?retry=${_retryCount}`;
    _modPromise = (import(/* @vite-ignore */ url) as Promise<MozjpegModule>).catch((err) => {
      _modPromise = null;
      _retryCount += 1;
      throw err;
    });
  }
  return _modPromise;
}

/** Encode RGBA ImageData to progressive trellis-quantized JPEG via MozJPEG WASM. */
export async function encodeMozjpegWasm(
  imageData: ImageData,
  qualityUnit: number,
): Promise<Blob> {
  const mod = await getMozjpegModule();
  if (typeof mod.encode !== "function") {
    throw new Error("@jsquash/jpeg did not export encode()");
  }
  const quality = Math.max(1, Math.min(100, Math.round(qualityUnit * 100)));
  const buf = await mod.encode(imageData, {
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
  return new Blob([buf], { type: "image/jpeg" });
}
