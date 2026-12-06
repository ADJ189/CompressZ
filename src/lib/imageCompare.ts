/**
 * imageCompare.ts — Quantitative pixel-by-pixel comparison metrics & diff heatmap.
 *
 * Reuses `computeSsim` and `sampleLuma` from `qualityGuard.ts` to compute SSIM,
 * PSNR, MAE, RMSE, and AE% plus an amplified pixel-difference heatmap buffer.
 */

import { computeSsim, sampleLuma } from "./qualityGuard";
import { compareMetricsWasm, renderPixelDiffWasm } from "./wasm/imagingWasm";

export interface CompareMetrics {
  ssim: number;
  psnr: number;
  mae: number;
  rmse: number;
  aePercent: number;
}

/**
 * Compute SSIM, PSNR (dB), MAE, RMSE, and percentage of differing pixels (`aePercent`)
 * across two same-sized RGBA buffers.
 */
export function computeComparisonMetrics(
  a: Uint8ClampedArray | Uint8Array,
  b: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): CompareMetrics {
  if (width <= 0 || height <= 0) {
    throw new Error(`Invalid comparison dimensions: ${width}x${height}`);
  }
  const pixelCount = width * height;
  const needed = pixelCount * 4;
  if (a.length < needed || b.length < needed) {
    throw new Error("RGBA buffers are smaller than declared dimensions");
  }

  let sumAbs = 0;
  let sumSq = 0;
  let changedPixels = 0;

  for (let i = 0; i < needed; i += 4) {
    const dr = Math.abs(a[i] - b[i]);
    const dg = Math.abs(a[i + 1] - b[i + 1]);
    const db = Math.abs(a[i + 2] - b[i + 2]);
    sumAbs += dr + dg + db;
    sumSq += dr * dr + dg * dg + db * db;
    if (dr > 0 || dg > 0 || db > 0) changedPixels++;
  }

  const channelCount = pixelCount * 3;
  const mae = sumAbs / channelCount;
  const mse = sumSq / channelCount;
  const rmse = Math.sqrt(mse);
  const psnr = mse === 0 ? Infinity : 20 * Math.log10(255 / rmse);
  const aePercent = (changedPixels / pixelCount) * 100;

  const lumaA = sampleLuma(a, width, height, 96);
  const lumaB = sampleLuma(b, width, height, 96);
  const ssim = computeSsim(lumaA, lumaB);

  return { ssim, psnr, mae, rmse, aePercent };
}

/**
 * Render an amplified false-color pixel difference heatmap between two RGBA buffers.
 */
export function renderPixelDiffRgba(
  a: Uint8ClampedArray | Uint8Array,
  b: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  amplification = 4,
): Uint8ClampedArray {
  const pixelCount = width * height;
  const needed = pixelCount * 4;
  if (a.length < needed || b.length < needed) {
    throw new Error("RGBA buffers are smaller than declared dimensions");
  }
  const gain = Number.isFinite(amplification) && amplification > 0 ? amplification : 4;
  const out = new Uint8ClampedArray(needed);

  for (let i = 0; i < needed; i += 4) {
    const dr = Math.abs(a[i] - b[i]);
    const dg = Math.abs(a[i + 1] - b[i + 1]);
    const db = Math.abs(a[i + 2] - b[i + 2]);
    const mag = Math.min(255, Math.round(((dr + dg + db) / 3) * gain));

    if (mag === 0) {
      out[i] = 12;
      out[i + 1] = 16;
      out[i + 2] = 22;
    } else if (mag < 128) {
      const t = mag / 128;
      out[i] = Math.round(t * 245);
      out[i + 1] = Math.round(110 + t * 120);
      out[i + 2] = Math.round((1 - t) * 200);
    } else {
      const t = (mag - 128) / 127;
      out[i] = 255;
      out[i + 1] = Math.round((1 - t) * 210);
      out[i + 2] = Math.round(t * 90);
    }
    out[i + 3] = 255;
  }

  return out;
}

/** Async Rust/WASM accelerated metrics with pure-TS fallback. */
export async function computeComparisonMetricsAsync(
  a: Uint8ClampedArray | Uint8Array,
  b: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): Promise<CompareMetrics> {
  if (width <= 0 || height <= 0) {
    throw new Error(`Invalid comparison dimensions: ${width}x${height}`);
  }
  const needed = width * height * 4;
  if (a.length < needed || b.length < needed) {
    throw new Error("RGBA buffers are smaller than declared dimensions");
  }
  const wasmRes = await compareMetricsWasm(a, b, width, height);
  if (wasmRes) return wasmRes;
  return computeComparisonMetrics(a, b, width, height);
}

/** Async Rust/WASM accelerated false-color pixel difference heatmap with pure-TS fallback. */
export async function renderPixelDiffRgbaAsync(
  a: Uint8ClampedArray | Uint8Array,
  b: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  amplification = 4,
): Promise<Uint8ClampedArray> {
  const needed = width * height * 4;
  if (a.length < needed || b.length < needed) {
    throw new Error("RGBA buffers are smaller than declared dimensions");
  }
  const wasmOut = await renderPixelDiffWasm(a, b, width, height, amplification);
  if (wasmOut) return wasmOut;
  return renderPixelDiffRgba(a, b, width, height, amplification);
}
