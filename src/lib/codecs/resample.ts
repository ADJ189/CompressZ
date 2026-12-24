/**
 * resample.ts — Separable multi-kernel RGBA image resampler with optional linear-light blending.
 *
 * Supports Nearest, Bilinear, Catmull-Rom, Mitchell-Netravali, Lanczos-2, and Lanczos-3.
 * Pure TypeScript with zero DOM/Svelte dependencies.
 */

import { isAbortError, throwIfAborted, type ResampleKernel } from "../types";
import { canUseImageCodecWorker, getImageCodecPool } from "./imageCodecPool";
import { resampleRgbaWasm } from "../wasm/imagingWasm";

export const MAX_RESAMPLE_PIXELS = 64_000_000;

const SRGB_TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LINEAR[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

const LINEAR_LUT_SIZE = 4096;
const LINEAR_TO_SRGB = new Uint8Array(LINEAR_LUT_SIZE + 1);
for (let i = 0; i <= LINEAR_LUT_SIZE; i++) {
  const l = i / LINEAR_LUT_SIZE;
  const s = l <= 0.0031308 ? 12.92 * l : 1.055 * Math.pow(l, 1 / 2.4) - 0.055;
  LINEAR_TO_SRGB[i] = Math.max(0, Math.min(255, Math.round(s * 255)));
}

function linearToByte(v: number): number {
  const clamped = v <= 0 ? 0 : v >= 1 ? 1 : v;
  return LINEAR_TO_SRGB[Math.round(clamped * LINEAR_LUT_SIZE)];
}

function sinc(x: number): number {
  if (x === 0) return 1;
  const px = Math.PI * x;
  return Math.sin(px) / px;
}

function cubicMitchell(x: number, b: number, c: number): number {
  const ax = Math.abs(x);
  if (ax < 1) {
    return (
      ((12 - 9 * b - 6 * c) * ax * ax * ax +
        (-18 + 12 * b + 6 * c) * ax * ax +
        (6 - 2 * b)) /
      6
    );
  }
  if (ax < 2) {
    return (
      ((-b - 6 * c) * ax * ax * ax +
        (6 * b + 30 * c) * ax * ax +
        (-12 * b - 48 * c) * ax +
        (8 * b + 24 * c)) /
      6
    );
  }
  return 0;
}

interface KernelSpec {
  radius: number;
  weight: (x: number) => number;
}

function getKernelSpec(kernel: Exclude<ResampleKernel, "auto">): KernelSpec {
  switch (kernel) {
    case "nearest":
      return { radius: 0.5, weight: (x) => (Math.abs(x) <= 0.5 ? 1 : 0) };
    case "bilinear":
      return {
        radius: 1,
        weight: (x) => {
          const ax = Math.abs(x);
          return ax < 1 ? 1 - ax : 0;
        },
      };
    case "catmull-rom":
      return { radius: 2, weight: (x) => cubicMitchell(x, 0, 0.5) };
    case "mitchell":
      return { radius: 2, weight: (x) => cubicMitchell(x, 1 / 3, 1 / 3) };
    case "lanczos2":
      return {
        radius: 2,
        weight: (x) => {
          const ax = Math.abs(x);
          return ax < 2 ? sinc(ax) * sinc(ax / 2) : 0;
        },
      };
    case "lanczos3":
      return {
        radius: 3,
        weight: (x) => {
          const ax = Math.abs(x);
          return ax < 3 ? sinc(ax) * sinc(ax / 3) : 0;
        },
      };
  }
}

interface AxisPlan {
  starts: Int32Array;
  counts: Int32Array;
  weights: Float32Array;
  maxTaps: number;
}

function buildAxisPlan(
  srcLen: number,
  dstLen: number,
  spec: KernelSpec,
): AxisPlan {
  const ratio = srcLen / dstLen;
  const scale = ratio > 1 ? ratio : 1; // widen filter support when downscaling
  const support = spec.radius * scale;
  const maxTaps = Math.max(1, Math.ceil(support * 2) + 2);

  const starts = new Int32Array(dstLen);
  const counts = new Int32Array(dstLen);
  const weights = new Float32Array(dstLen * maxTaps);

  for (let i = 0; i < dstLen; i++) {
    const center = (i + 0.5) * ratio - 0.5;
    const left = Math.max(0, Math.floor(center - support));
    const right = Math.min(srcLen - 1, Math.ceil(center + support));
    starts[i] = left;
    const count = Math.max(1, right - left + 1);
    counts[i] = count;

    let sum = 0;
    const base = i * maxTaps;
    for (let j = 0; j < count; j++) {
      const w = spec.weight((left + j - center) / scale);
      weights[base + j] = w;
      sum += w;
    }
    if (sum !== 0) {
      const inv = 1 / sum;
      for (let j = 0; j < count; j++) {
        weights[base + j] *= inv;
      }
    } else {
      weights[base] = 1;
      counts[i] = 1;
    }
  }

  return { starts, counts, weights, maxTaps };
}

/**
 * Resample RGBA pixels from `srcW x srcH` to `dstW x dstH` using a separable filter kernel.
 */
export function resampleRgba(
  src: Uint8ClampedArray | Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  kernel: ResampleKernel = "lanczos3",
  linearScaling = false,
): Uint8ClampedArray {
  if (
    !Number.isInteger(srcW) ||
    !Number.isInteger(srcH) ||
    !Number.isInteger(dstW) ||
    !Number.isInteger(dstH) ||
    srcW <= 0 ||
    srcH <= 0 ||
    dstW <= 0 ||
    dstH <= 0
  ) {
    throw new Error(`Invalid resample dimensions: ${srcW}x${srcH} -> ${dstW}x${dstH}`);
  }
  const srcPixels = srcW * srcH;
  const dstPixels = dstW * dstH;
  if (srcPixels > MAX_RESAMPLE_PIXELS || dstPixels > MAX_RESAMPLE_PIXELS) {
    throw new Error("Image dimensions exceed resampler safety limit");
  }
  if (src.length < srcPixels * 4) {
    throw new Error("Source RGBA buffer is smaller than declared dimensions");
  }

  if (srcW === dstW && srcH === dstH) {
    return new Uint8ClampedArray(src.subarray(0, srcPixels * 4));
  }

  const effectiveKernel: Exclude<ResampleKernel, "auto"> =
    kernel === "auto" ? "bilinear" : kernel;

  if (effectiveKernel !== "nearest" && dstW * srcH > MAX_RESAMPLE_PIXELS) {
    throw new Error("Intermediate resample buffer exceeds safety limit");
  }

  if (effectiveKernel === "nearest") {
    const out = new Uint8ClampedArray(dstPixels * 4);
    for (let y = 0; y < dstH; y++) {
      const sy = Math.min(srcH - 1, Math.floor(((y + 0.5) * srcH) / dstH));
      for (let x = 0; x < dstW; x++) {
        const sx = Math.min(srcW - 1, Math.floor(((x + 0.5) * srcW) / dstW));
        const sOff = (sy * srcW + sx) * 4;
        const dOff = (y * dstW + x) * 4;
        out[dOff] = src[sOff];
        out[dOff + 1] = src[sOff + 1];
        out[dOff + 2] = src[sOff + 2];
        out[dOff + 3] = src[sOff + 3];
      }
    }
    return out;
  }

  const spec = getKernelSpec(effectiveKernel);
  const xPlan = buildAxisPlan(srcW, dstW, spec);
  const yPlan = buildAxisPlan(srcH, dstH, spec);

  // Horizontal pass into Float32 intermediate buffer (premultiplied alpha to avoid dark halos)
  const tmp = new Float32Array(dstW * srcH * 4);
  for (let y = 0; y < srcH; y++) {
    const srcRow = y * srcW * 4;
    const dstRow = y * dstW * 4;
    for (let x = 0; x < dstW; x++) {
      const start = xPlan.starts[x];
      const count = xPlan.counts[x];
      const wBase = x * xPlan.maxTaps;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      for (let j = 0; j < count; j++) {
        const w = xPlan.weights[wBase + j];
        const sOff = srcRow + (start + j) * 4;
        const alpha = src[sOff + 3] / 255;
        if (linearScaling) {
          r += SRGB_TO_LINEAR[src[sOff]] * alpha * w;
          g += SRGB_TO_LINEAR[src[sOff + 1]] * alpha * w;
          b += SRGB_TO_LINEAR[src[sOff + 2]] * alpha * w;
        } else {
          r += (src[sOff] / 255) * alpha * w;
          g += (src[sOff + 1] / 255) * alpha * w;
          b += (src[sOff + 2] / 255) * alpha * w;
        }
        a += alpha * w;
      }

      const dOff = dstRow + x * 4;
      tmp[dOff] = r;
      tmp[dOff + 1] = g;
      tmp[dOff + 2] = b;
      tmp[dOff + 3] = a;
    }
  }

  // Vertical pass into final RGBA Uint8ClampedArray
  const out = new Uint8ClampedArray(dstPixels * 4);
  for (let y = 0; y < dstH; y++) {
    const start = yPlan.starts[y];
    const count = yPlan.counts[y];
    const wBase = y * yPlan.maxTaps;
    const outRow = y * dstW * 4;

    for (let x = 0; x < dstW; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      for (let j = 0; j < count; j++) {
        const w = yPlan.weights[wBase + j];
        const tOff = ((start + j) * dstW + x) * 4;
        r += tmp[tOff] * w;
        g += tmp[tOff + 1] * w;
        b += tmp[tOff + 2] * w;
        a += tmp[tOff + 3] * w;
      }

      const dOff = outRow + x * 4;
      const clampedA = a <= 0 ? 0 : a >= 1 ? 1 : a;
      if (clampedA > 1e-5) {
        const invA = 1 / clampedA;
        if (linearScaling) {
          out[dOff] = linearToByte(r * invA);
          out[dOff + 1] = linearToByte(g * invA);
          out[dOff + 2] = linearToByte(b * invA);
        } else {
          out[dOff] = Math.max(0, Math.min(255, Math.round(r * invA * 255)));
          out[dOff + 1] = Math.max(0, Math.min(255, Math.round(g * invA * 255)));
          out[dOff + 2] = Math.max(0, Math.min(255, Math.round(b * invA * 255)));
        }
        out[dOff + 3] = Math.round(clampedA * 255);
      } else {
        out[dOff] = 0;
        out[dOff + 1] = 0;
        out[dOff + 2] = 0;
        out[dOff + 3] = 0;
      }
    }
  }

  return out;
}

export async function resampleRgbaAsyncDirect(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  kernel: ResampleKernel = "lanczos3",
  linearScaling = false,
): Promise<Uint8ClampedArray> {
  if (kernel !== "nearest" && dstW * srcH > MAX_RESAMPLE_PIXELS) {
    throw new Error("Intermediate resample buffer exceeds safety limit");
  }
  if (srcW !== dstW || srcH !== dstH) {
    const wasmOut = await resampleRgbaWasm(src, srcW, srcH, dstW, dstH, kernel, linearScaling);
    if (wasmOut) return wasmOut;
  }
  return resampleRgba(src, srcW, srcH, dstW, dstH, kernel, linearScaling);
}

/** Async entry point that accelerates all separable resample kernels & linear light via pooled Rust WASM workers. */
export async function resampleRgbaAsync(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  kernel: ResampleKernel = "lanczos3",
  linearScaling = false,
  signal?: AbortSignal,
): Promise<Uint8ClampedArray> {
  throwIfAborted(signal);
  if ((srcW !== dstW || srcH !== dstH) && canUseImageCodecWorker()) {
    try {
      const copy = new Uint8ClampedArray(src.byteLength);
      copy.set(src);
      const res = await getImageCodecPool()(
        {
          op: "resample",
          data: copy.buffer,
          srcW,
          srcH,
          dstW,
          dstH,
          kernel,
          linearScaling,
        },
        [copy.buffer],
        signal,
      );
      return new Uint8ClampedArray(res.buffer);
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err;
    }
  }
  throwIfAborted(signal);
  return resampleRgbaAsyncDirect(src, srcW, srcH, dstW, dstH, kernel, linearScaling);
}
