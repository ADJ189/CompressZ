/**
 * imagingWasm.ts — Self-hosted Rust/WASM (`public/wasm/compressz_imaging[_simd].wasm`) fast path.
 *
 * Zero network/CDN fetches (`'self'` origin). If WebAssembly fails or is unavailable,
 * every caller transparently falls back to the pure-TypeScript reference engines.
 */
import type { ResampleKernel } from "../types";
import { instantiateVerifiedWasm, loadTrustedWasmPair } from "./verifiedWasm";

export interface CompresszImagingExports {
  memory: WebAssembly.Memory;
  cz_alloc: (len: number) => number;
  cz_free: (ptr: number, len: number) => void;
  cz_resample_lanczos3: (
    srcPtr: number,
    srcW: number,
    srcH: number,
    dstPtr: number,
    dstW: number,
    dstH: number,
  ) => void;
  cz_resample_rgba?: (
    srcPtr: number,
    srcW: number,
    srcH: number,
    dstPtr: number,
    dstW: number,
    dstH: number,
    kernelId: number,
    linearScaling: number,
  ) => void;
  cz_inpaint_harmonic: (
    rgbaPtr: number,
    maskPtr: number,
    w: number,
    h: number,
    iterations: number,
  ) => void;
  cz_dither_floyd_steinberg: (
    rgbaPtr: number,
    w: number,
    h: number,
    levels: number,
    grayscale: number,
  ) => void;
  cz_dither_rgba?: (
    rgbaPtr: number,
    w: number,
    h: number,
    algoId: number,
    levels: number,
    grayscale: number,
    serpentine: number,
  ) => void;
  cz_histogram_rgba: (rgbaPtr: number, byteLen: number, outBinsPtr: number) => void;
  cz_dhash64: (rgbaPtr: number, w: number, h: number, outWordsPtr: number) => void;
  cz_blur_rgba?: (
    srcPtr: number,
    dstPtr: number,
    w: number,
    h: number,
    radius: number,
    gaussian: number,
  ) => void;
  cz_kuwahara_rgba?: (
    srcPtr: number,
    dstPtr: number,
    w: number,
    h: number,
    radius: number,
    oilLevels: number,
  ) => void;
  cz_edge_emboss_rgba?: (
    srcPtr: number,
    dstPtr: number,
    w: number,
    h: number,
    mode: number,
    intensity: number,
  ) => void;
  cz_apply_cube_lut?: (
    rgbaPtr: number,
    byteLen: number,
    lutPtr: number,
    lutSize: number,
    domBoundsPtr: number,
    strength: number,
  ) => void;
  cz_compare_metrics?: (
    aPtr: number,
    bPtr: number,
    w: number,
    h: number,
    outF64Ptr: number,
  ) => void;
  cz_render_pixel_diff?: (
    aPtr: number,
    bPtr: number,
    outPtr: number,
    w: number,
    h: number,
    amplification: number,
  ) => void;
  cz_warp_perspective?: (
    srcPtr: number,
    srcW: number,
    srcH: number,
    dstPtr: number,
    dstW: number,
    dstH: number,
    hPtr: number,
  ) => void;
  cz_depth_bokeh?: (
    srcPtr: number,
    depthPtr: number,
    dstPtr: number,
    w: number,
    h: number,
    focalDepth: number,
    blurStrength: number,
  ) => void;
  cz_detect_doc_quad?: (
    srcPtr: number,
    w: number,
    h: number,
    outI32Ptr: number,
  ) => void;
  cz_detect_content_bounds?: (
    srcPtr: number,
    w: number,
    h: number,
    threshold: number,
    outRectPtr: number,
  ) => number;
  cz_sauvola_binarize?: (
    rgbaPtr: number,
    w: number,
    h: number,
    radius: number,
    kMilli: number,
  ) => void;
  cz_analyze_content_complexity?: (
    srcPtr: number,
    w: number,
    h: number,
    outF32Ptr: number,
  ) => number;
  cz_qoi_encode?: (
    rgbaPtr: number,
    w: number,
    h: number,
    channels: number,
    outPtr: number,
    outCap: number,
  ) => number;
  cz_qoi_decode?: (
    qoiPtr: number,
    len: number,
    outRgbaPtr: number,
    outCap: number,
    outMetaPtr: number,
  ) => number;
  cz_stego_embed?: (
    rgbaPtr: number,
    rgbaLen: number,
    packetPtr: number,
    packetLen: number,
  ) => void;
  cz_stego_extract?: (
    rgbaPtr: number,
    rgbaLen: number,
    outPtr: number,
    outLen: number,
  ) => void;
  cz_render_procedural?: (
    kindId: number,
    w: number,
    h: number,
    scale: number,
    iterations: number,
    seed: number,
    outPtr: number,
  ) => void;
  cz_trace_rgba_svg?: (
    srcPtr: number,
    w: number,
    h: number,
    colors: number,
    alphaMin: number,
    epsilon: number,
    smoothPasses: number,
    bgPtr: number,
    bgLen: number,
    outLenPtr: number,
  ) => number;
}

const WASM_URL = "/wasm/compressz_imaging.wasm";
const WASM_SIMD_URL = "/wasm/compressz_imaging_simd.wasm";

let _exportsPromise: Promise<CompresszImagingExports | null> | null = null;
let _exportsSync: CompresszImagingExports | null = null;

/** Inject raw WASM bytes directly (used by Node tests or custom bundles without fetch). */
export async function initImagingWasmFromBytes(
  bytes: BufferSource,
): Promise<CompresszImagingExports | null> {
  const exp = await instantiateVerifiedWasm<CompresszImagingExports>(bytes);
  if (exp) {
    _exportsSync = exp;
    _exportsPromise = Promise.resolve(exp);
  }
  return exp;
}

export function getImagingWasmSync(): CompresszImagingExports | null {
  return _exportsSync;
}

export async function getImagingWasm(): Promise<CompresszImagingExports | null> {
  if (_exportsSync) return _exportsSync;
  if (_exportsPromise) return _exportsPromise;

  _exportsPromise = (async () => {
    const exp = await loadTrustedWasmPair<CompresszImagingExports>(
      WASM_SIMD_URL,
      WASM_URL,
    );
    if (exp) _exportsSync = exp;
    return exp;
  })();
  return _exportsPromise;
}

function allocAndCopy(exp: CompresszImagingExports, data: Uint8Array): number {
  const ptr = exp.cz_alloc(data.byteLength);
  if (!ptr) throw new Error("WASM cz_alloc failed");
  new Uint8Array(exp.memory.buffer, ptr, data.byteLength).set(data);
  return ptr;
}

const KERNEL_IDS: Record<Exclude<ResampleKernel, "auto">, number> = {
  nearest: 0,
  bilinear: 1,
  "catmull-rom": 2,
  mitchell: 3,
  lanczos2: 4,
  lanczos3: 5,
};

export async function resampleRgbaWasm(
  src: Uint8ClampedArray | Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  kernel: ResampleKernel = "lanczos3",
  linearScaling = false,
): Promise<Uint8ClampedArray | null> {
  const exp = await getImagingWasm();
  if (!exp) return null;
  const effKernel: Exclude<ResampleKernel, "auto"> = kernel === "auto" ? "bilinear" : kernel;
  if (!exp.cz_resample_rgba) {
    if (effKernel === "lanczos3" && !linearScaling && src instanceof Uint8ClampedArray) {
      return resampleLanczos3Wasm(src, srcW, srcH, dstW, dstH);
    }
    return null;
  }
  const srcLen = srcW * srcH * 4;
  const dstLen = dstW * dstH * 4;
  if (src.byteLength < srcLen || srcLen === 0 || dstLen === 0) return null;

  let srcPtr = 0;
  let dstPtr = 0;
  try {
    srcPtr = allocAndCopy(exp, new Uint8Array(src.buffer, src.byteOffset, srcLen));
    dstPtr = exp.cz_alloc(dstLen);
    if (!dstPtr) return null;
    exp.cz_resample_rgba(
      srcPtr,
      srcW,
      srcH,
      dstPtr,
      dstW,
      dstH,
      KERNEL_IDS[effKernel],
      linearScaling ? 1 : 0,
    );
    const out = new Uint8ClampedArray(dstLen);
    out.set(new Uint8Array(exp.memory.buffer, dstPtr, dstLen));
    return out;
  } catch {
    return null;
  } finally {
    if (srcPtr) exp.cz_free(srcPtr, srcLen);
    if (dstPtr) exp.cz_free(dstPtr, dstLen);
  }
}

export async function resampleLanczos3Wasm(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Promise<Uint8ClampedArray | null> {
  const exp = await getImagingWasm();
  if (!exp) return null;
  const srcLen = srcW * srcH * 4;
  const dstLen = dstW * dstH * 4;
  if (src.byteLength < srcLen || srcLen === 0 || dstLen === 0) return null;

  let srcPtr = 0;
  let dstPtr = 0;
  try {
    srcPtr = allocAndCopy(exp, new Uint8Array(src.buffer, src.byteOffset, srcLen));
    dstPtr = exp.cz_alloc(dstLen);
    if (!dstPtr) return null;
    exp.cz_resample_lanczos3(srcPtr, srcW, srcH, dstPtr, dstW, dstH);
    const out = new Uint8ClampedArray(dstLen);
    out.set(new Uint8Array(exp.memory.buffer, dstPtr, dstLen));
    return out;
  } catch {
    return null;
  } finally {
    if (srcPtr) exp.cz_free(srcPtr, srcLen);
    if (dstPtr) exp.cz_free(dstPtr, dstLen);
  }
}

export async function inpaintHarmonicWasm(
  src: Uint8ClampedArray,
  mask: Uint8Array,
  w: number,
  h: number,
  iterations = 18,
): Promise<Uint8ClampedArray | null> {
  const exp = await getImagingWasm();
  if (!exp) return null;
  const rgbaLen = w * h * 4;
  const maskLen = w * h;
  if (src.byteLength < rgbaLen || mask.byteLength < maskLen || rgbaLen === 0) return null;

  let rgbaPtr = 0;
  let maskPtr = 0;
  try {
    rgbaPtr = allocAndCopy(exp, new Uint8Array(src.buffer, src.byteOffset, rgbaLen));
    maskPtr = allocAndCopy(exp, new Uint8Array(mask.buffer, mask.byteOffset, maskLen));
    exp.cz_inpaint_harmonic(rgbaPtr, maskPtr, w, h, iterations);
    const out = new Uint8ClampedArray(rgbaLen);
    out.set(new Uint8Array(exp.memory.buffer, rgbaPtr, rgbaLen));
    return out;
  } catch {
    return null;
  } finally {
    if (rgbaPtr) exp.cz_free(rgbaPtr, rgbaLen);
    if (maskPtr) exp.cz_free(maskPtr, maskLen);
  }
}

const DITHER_ALGO_IDS: Record<string, number> = {
  "bayer-2x2": 0,
  "bayer-4x4": 1,
  "bayer-8x8": 2,
  "bayer-16x16": 3,
  "clustered-dot-4x4": 4,
  ign: 5,
  "floyd-steinberg": 6,
  atkinson: 7,
  "jarvis-judice-ninke": 8,
  stucki: 9,
  burkes: 10,
  sierra: 11,
  "sierra-lite": 12,
  ostromoukhov: 13,
};

export async function ditherRgbaWasm(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  algorithm: string,
  levels = 2,
  grayscale = true,
  serpentine = true,
): Promise<Uint8ClampedArray | null> {
  const exp = await getImagingWasm();
  if (!exp) return null;
  const algoId = DITHER_ALGO_IDS[algorithm];
  if (algoId === undefined) return null;
  if (!exp.cz_dither_rgba) {
    if (algorithm === "floyd-steinberg" && serpentine) {
      return ditherFloydSteinbergWasm(src, w, h, levels, grayscale);
    }
    return null;
  }
  const rgbaLen = w * h * 4;
  if (src.byteLength < rgbaLen || rgbaLen === 0) return null;

  let rgbaPtr = 0;
  try {
    rgbaPtr = allocAndCopy(exp, new Uint8Array(src.buffer, src.byteOffset, rgbaLen));
    exp.cz_dither_rgba(rgbaPtr, w, h, algoId, levels, grayscale ? 1 : 0, serpentine ? 1 : 0);
    const out = new Uint8ClampedArray(rgbaLen);
    out.set(new Uint8Array(exp.memory.buffer, rgbaPtr, rgbaLen));
    return out;
  } catch {
    return null;
  } finally {
    if (rgbaPtr) exp.cz_free(rgbaPtr, rgbaLen);
  }
}

export async function ditherFloydSteinbergWasm(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  levels = 2,
  grayscale = true,
): Promise<Uint8ClampedArray | null> {
  const exp = await getImagingWasm();
  if (!exp) return null;
  const rgbaLen = w * h * 4;
  if (src.byteLength < rgbaLen || rgbaLen === 0) return null;

  let rgbaPtr = 0;
  try {
    rgbaPtr = allocAndCopy(exp, new Uint8Array(src.buffer, src.byteOffset, rgbaLen));
    exp.cz_dither_floyd_steinberg(rgbaPtr, w, h, levels, grayscale ? 1 : 0);
    const out = new Uint8ClampedArray(rgbaLen);
    out.set(new Uint8Array(exp.memory.buffer, rgbaPtr, rgbaLen));
    return out;
  } catch {
    return null;
  } finally {
    if (rgbaPtr) exp.cz_free(rgbaPtr, rgbaLen);
  }
}

export interface WasmHistogramResult {
  histR: Uint32Array;
  histG: Uint32Array;
  histB: Uint32Array;
  histLuma: Uint32Array;
}

export async function histogramRgbaWasm(
  src: Uint8ClampedArray,
): Promise<WasmHistogramResult | null> {
  const exp = await getImagingWasm();
  if (!exp || src.byteLength === 0) return null;

  let rgbaPtr = 0;
  let binsPtr = 0;
  const binsByteLen = 1024 * 4;
  try {
    rgbaPtr = allocAndCopy(exp, new Uint8Array(src.buffer, src.byteOffset, src.byteLength));
    binsPtr = exp.cz_alloc(binsByteLen);
    if (!binsPtr) return null;
    exp.cz_histogram_rgba(rgbaPtr, src.byteLength, binsPtr);
    const flat = new Uint32Array(1024);
    flat.set(new Uint32Array(exp.memory.buffer, binsPtr, 1024));
    return {
      histR: flat.slice(0, 256),
      histG: flat.slice(256, 512),
      histB: flat.slice(512, 768),
      histLuma: flat.slice(768, 1024),
    };
  } catch {
    return null;
  } finally {
    if (rgbaPtr) exp.cz_free(rgbaPtr, src.byteLength);
    if (binsPtr) exp.cz_free(binsPtr, binsByteLen);
  }
}

export async function dhash64Wasm(
  src: Uint8ClampedArray,
  w: number,
  h: number,
): Promise<bigint | null> {
  const exp = await getImagingWasm();
  if (!exp) return null;
  const rgbaLen = w * h * 4;
  if (src.byteLength < rgbaLen || rgbaLen === 0) return null;

  let rgbaPtr = 0;
  let outPtr = 0;
  try {
    rgbaPtr = allocAndCopy(exp, new Uint8Array(src.buffer, src.byteOffset, rgbaLen));
    outPtr = exp.cz_alloc(8);
    if (!outPtr) return null;
    exp.cz_dhash64(rgbaPtr, w, h, outPtr);
    const words = new Uint32Array(exp.memory.buffer, outPtr, 2);
    return (BigInt(words[1]) << 32n) | BigInt(words[0]);
  } catch {
    return null;
  } finally {
    if (rgbaPtr) exp.cz_free(rgbaPtr, rgbaLen);
    if (outPtr) exp.cz_free(outPtr, 8);
  }
}

export function blurRgbaWasmSync(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  radius: number,
  gaussian: boolean,
): Uint8ClampedArray | null {
  const exp = _exportsSync;
  if (!exp?.cz_blur_rgba) return null;
  const len = w * h * 4;
  if (len === 0 || src.byteLength < len) return null;
  let srcPtr = 0;
  let dstPtr = 0;
  try {
    srcPtr = allocAndCopy(exp, new Uint8Array(src.buffer, src.byteOffset, len));
    dstPtr = exp.cz_alloc(len);
    if (!dstPtr) return null;
    exp.cz_blur_rgba(srcPtr, dstPtr, w, h, radius, gaussian ? 1 : 0);
    const out = new Uint8ClampedArray(len);
    out.set(new Uint8Array(exp.memory.buffer, dstPtr, len));
    return out;
  } catch {
    return null;
  } finally {
    if (srcPtr) exp.cz_free(srcPtr, len);
    if (dstPtr) exp.cz_free(dstPtr, len);
  }
}

export function kuwaharaRgbaWasmSync(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  radius: number,
  oilLevels = 0,
): Uint8ClampedArray | null {
  const exp = _exportsSync;
  if (!exp?.cz_kuwahara_rgba) return null;
  const len = w * h * 4;
  if (len === 0 || src.byteLength < len) return null;
  let srcPtr = 0;
  let dstPtr = 0;
  try {
    srcPtr = allocAndCopy(exp, new Uint8Array(src.buffer, src.byteOffset, len));
    dstPtr = exp.cz_alloc(len);
    if (!dstPtr) return null;
    exp.cz_kuwahara_rgba(srcPtr, dstPtr, w, h, radius, oilLevels);
    const out = new Uint8ClampedArray(len);
    out.set(new Uint8Array(exp.memory.buffer, dstPtr, len));
    return out;
  } catch {
    return null;
  } finally {
    if (srcPtr) exp.cz_free(srcPtr, len);
    if (dstPtr) exp.cz_free(dstPtr, len);
  }
}

export function edgeEmbossRgbaWasmSync(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  mode: 0 | 1 | 2,
  intensity: number,
): Uint8ClampedArray | null {
  const exp = _exportsSync;
  if (!exp?.cz_edge_emboss_rgba) return null;
  const len = w * h * 4;
  if (len === 0 || src.byteLength < len) return null;
  let srcPtr = 0;
  let dstPtr = 0;
  try {
    srcPtr = allocAndCopy(exp, new Uint8Array(src.buffer, src.byteOffset, len));
    dstPtr = exp.cz_alloc(len);
    if (!dstPtr) return null;
    exp.cz_edge_emboss_rgba(srcPtr, dstPtr, w, h, mode, intensity);
    const out = new Uint8ClampedArray(len);
    out.set(new Uint8Array(exp.memory.buffer, dstPtr, len));
    return out;
  } catch {
    return null;
  } finally {
    if (srcPtr) exp.cz_free(srcPtr, len);
    if (dstPtr) exp.cz_free(dstPtr, len);
  }
}

export function applyCubeLutWasmSync(
  src: Uint8ClampedArray,
  table: Float32Array,
  size: number,
  domainMin: [number, number, number],
  domainMax: [number, number, number],
  strength: number,
): Uint8ClampedArray | null {
  const exp = _exportsSync;
  if (!exp?.cz_apply_cube_lut || src.byteLength === 0) return null;
  let rgbaPtr = 0;
  let lutPtr = 0;
  let boundsPtr = 0;
  try {
    rgbaPtr = allocAndCopy(exp, new Uint8Array(src.buffer, src.byteOffset, src.byteLength));
    lutPtr = allocAndCopy(exp, new Uint8Array(table.buffer, table.byteOffset, table.byteLength));
    boundsPtr = exp.cz_alloc(24);
    if (!boundsPtr) return null;
    new Float32Array(exp.memory.buffer, boundsPtr, 6).set([...domainMin, ...domainMax]);
    exp.cz_apply_cube_lut(rgbaPtr, src.byteLength, lutPtr, size, boundsPtr, strength);
    const out = new Uint8ClampedArray(src.byteLength);
    out.set(new Uint8Array(exp.memory.buffer, rgbaPtr, src.byteLength));
    return out;
  } catch {
    return null;
  } finally {
    if (rgbaPtr) exp.cz_free(rgbaPtr, src.byteLength);
    if (lutPtr) exp.cz_free(lutPtr, table.byteLength);
    if (boundsPtr) exp.cz_free(boundsPtr, 24);
  }
}

export async function compareMetricsWasm(
  a: Uint8ClampedArray | Uint8Array,
  b: Uint8ClampedArray | Uint8Array,
  w: number,
  h: number,
): Promise<{ ssim: number; psnr: number; mae: number; rmse: number; aePercent: number } | null> {
  const exp = await getImagingWasm();
  if (!exp?.cz_compare_metrics) return null;
  const len = w * h * 4;
  if (len === 0 || a.byteLength < len || b.byteLength < len) return null;
  let aPtr = 0;
  let bPtr = 0;
  let outPtr = 0;
  try {
    aPtr = allocAndCopy(exp, new Uint8Array(a.buffer, a.byteOffset, len));
    bPtr = allocAndCopy(exp, new Uint8Array(b.buffer, b.byteOffset, len));
    outPtr = exp.cz_alloc(40);
    if (!outPtr) return null;
    exp.cz_compare_metrics(aPtr, bPtr, w, h, outPtr);
    const f = new Float64Array(exp.memory.buffer, outPtr, 5);
    return { ssim: f[0], psnr: f[1], mae: f[2], rmse: f[3], aePercent: f[4] };
  } catch {
    return null;
  } finally {
    if (aPtr) exp.cz_free(aPtr, len);
    if (bPtr) exp.cz_free(bPtr, len);
    if (outPtr) exp.cz_free(outPtr, 40);
  }
}

export async function renderPixelDiffWasm(
  a: Uint8ClampedArray | Uint8Array,
  b: Uint8ClampedArray | Uint8Array,
  w: number,
  h: number,
  amplification = 4,
): Promise<Uint8ClampedArray | null> {
  const exp = await getImagingWasm();
  if (!exp?.cz_render_pixel_diff) return null;
  const len = w * h * 4;
  if (len === 0 || a.byteLength < len || b.byteLength < len) return null;
  let aPtr = 0;
  let bPtr = 0;
  let outPtr = 0;
  try {
    aPtr = allocAndCopy(exp, new Uint8Array(a.buffer, a.byteOffset, len));
    bPtr = allocAndCopy(exp, new Uint8Array(b.buffer, b.byteOffset, len));
    outPtr = exp.cz_alloc(len);
    if (!outPtr) return null;
    exp.cz_render_pixel_diff(aPtr, bPtr, outPtr, w, h, amplification);
    const out = new Uint8ClampedArray(len);
    out.set(new Uint8Array(exp.memory.buffer, outPtr, len));
    return out;
  } catch {
    return null;
  } finally {
    if (aPtr) exp.cz_free(aPtr, len);
    if (bPtr) exp.cz_free(bPtr, len);
    if (outPtr) exp.cz_free(outPtr, len);
  }
}

export async function warpPerspectiveWasm(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  H: Float64Array,
): Promise<Uint8ClampedArray | null> {
  const exp = await getImagingWasm();
  if (!exp?.cz_warp_perspective) return null;
  const srcLen = srcW * srcH * 4;
  const dstLen = dstW * dstH * 4;
  if (srcLen === 0 || dstLen === 0 || src.byteLength < srcLen || H.length < 9) return null;
  let srcPtr = 0;
  let dstPtr = 0;
  let hPtr = 0;
  try {
    srcPtr = allocAndCopy(exp, new Uint8Array(src.buffer, src.byteOffset, srcLen));
    dstPtr = exp.cz_alloc(dstLen);
    hPtr = allocAndCopy(exp, new Uint8Array(H.buffer, H.byteOffset, 72));
    if (!dstPtr) return null;
    exp.cz_warp_perspective(srcPtr, srcW, srcH, dstPtr, dstW, dstH, hPtr);
    const out = new Uint8ClampedArray(dstLen);
    out.set(new Uint8Array(exp.memory.buffer, dstPtr, dstLen));
    return out;
  } catch {
    return null;
  } finally {
    if (srcPtr) exp.cz_free(srcPtr, srcLen);
    if (dstPtr) exp.cz_free(dstPtr, dstLen);
    if (hPtr) exp.cz_free(hPtr, 72);
  }
}

export async function depthBokehWasm(
  src: Uint8ClampedArray,
  depthGray: Uint8Array,
  w: number,
  h: number,
  focalDepth: number,
  blurStrength: number,
): Promise<Uint8ClampedArray | null> {
  const exp = await getImagingWasm();
  if (!exp?.cz_depth_bokeh) return null;
  const rgbaLen = w * h * 4;
  const depthLen = w * h;
  if (rgbaLen === 0 || src.byteLength < rgbaLen || depthGray.byteLength < depthLen) return null;
  let srcPtr = 0;
  let depthPtr = 0;
  let dstPtr = 0;
  try {
    srcPtr = allocAndCopy(exp, new Uint8Array(src.buffer, src.byteOffset, rgbaLen));
    depthPtr = allocAndCopy(exp, new Uint8Array(depthGray.buffer, depthGray.byteOffset, depthLen));
    dstPtr = exp.cz_alloc(rgbaLen);
    if (!dstPtr) return null;
    exp.cz_depth_bokeh(srcPtr, depthPtr, dstPtr, w, h, focalDepth, blurStrength);
    const out = new Uint8ClampedArray(rgbaLen);
    out.set(new Uint8Array(exp.memory.buffer, dstPtr, rgbaLen));
    return out;
  } catch {
    return null;
  } finally {
    if (srcPtr) exp.cz_free(srcPtr, rgbaLen);
    if (depthPtr) exp.cz_free(depthPtr, depthLen);
    if (dstPtr) exp.cz_free(dstPtr, rgbaLen);
  }
}

export async function detectDocQuadWasm(
  src: Uint8ClampedArray,
  w: number,
  h: number,
): Promise<{
  corners: [{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }, { x: number; y: number }];
  confidence: number;
} | null> {
  const exp = await getImagingWasm();
  if (!exp?.cz_detect_doc_quad) return null;
  const len = w * h * 4;
  if (len === 0 || src.byteLength < len) return null;
  let srcPtr = 0;
  let outPtr = 0;
  try {
    srcPtr = allocAndCopy(exp, new Uint8Array(src.buffer, src.byteOffset, len));
    outPtr = exp.cz_alloc(36);
    if (!outPtr) return null;
    exp.cz_detect_doc_quad(srcPtr, w, h, outPtr);
    const arr = new Int32Array(exp.memory.buffer, outPtr, 9);
    return {
      corners: [
        { x: arr[0], y: arr[1] },
        { x: arr[2], y: arr[3] },
        { x: arr[4], y: arr[5] },
        { x: arr[6], y: arr[7] },
      ],
      confidence: arr[8] / 1000,
    };
  } catch {
    return null;
  } finally {
    if (srcPtr) exp.cz_free(srcPtr, len);
    if (outPtr) exp.cz_free(outPtr, 36);
  }
}

export function encodeQoiWasmSync(
  rgba: Uint8ClampedArray | Uint8Array,
  w: number,
  h: number,
  channels: 3 | 4 = 4,
): Uint8Array | null {
  const exp = _exportsSync;
  if (!exp?.cz_qoi_encode) return null;
  const pixelCount = w * h;
  const srcLen = pixelCount * 4;
  const cap = 14 + pixelCount * (channels + 1) + 8;
  if (pixelCount === 0 || rgba.byteLength < srcLen) return null;
  let srcPtr = 0;
  let outPtr = 0;
  try {
    srcPtr = allocAndCopy(exp, new Uint8Array(rgba.buffer, rgba.byteOffset, srcLen));
    outPtr = exp.cz_alloc(cap);
    if (!outPtr) return null;
    const written = exp.cz_qoi_encode(srcPtr, w, h, channels, outPtr, cap);
    if (!written) return null;
    const out = new Uint8Array(written);
    out.set(new Uint8Array(exp.memory.buffer, outPtr, written));
    return out;
  } catch {
    return null;
  } finally {
    if (srcPtr) exp.cz_free(srcPtr, srcLen);
    if (outPtr) exp.cz_free(outPtr, cap);
  }
}

export function decodeQoiWasmSync(
  bytes: Uint8Array,
): { data: Uint8ClampedArray; width: number; height: number; channels: 3 | 4 } | null {
  const exp = _exportsSync;
  if (!exp?.cz_qoi_decode || bytes.length < 22) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const w = dv.getUint32(4, false);
  const h = dv.getUint32(8, false);
  const pixels = w * h;
  if (w === 0 || h === 0 || !Number.isSafeInteger(pixels) || pixels > 64_000_000) return null;
  const outLen = pixels * 4;
  let inPtr = 0;
  let outPtr = 0;
  let metaPtr = 0;
  try {
    inPtr = allocAndCopy(exp, bytes);
    outPtr = exp.cz_alloc(outLen);
    metaPtr = exp.cz_alloc(12);
    if (!outPtr || !metaPtr) return null;
    const rc = exp.cz_qoi_decode(inPtr, bytes.length, outPtr, outLen, metaPtr);
    if (rc !== 0) return null;
    const meta = new Uint32Array(exp.memory.buffer, metaPtr, 3);
    const data = new Uint8ClampedArray(outLen);
    data.set(new Uint8Array(exp.memory.buffer, outPtr, outLen));
    return { data, width: meta[0], height: meta[1], channels: meta[2] === 3 ? 3 : 4 };
  } catch {
    return null;
  } finally {
    if (inPtr) exp.cz_free(inPtr, bytes.length);
    if (outPtr) exp.cz_free(outPtr, outLen);
    if (metaPtr) exp.cz_free(metaPtr, 12);
  }
}

const PROCEDURAL_IDS: Record<string, number> = {
  mandelbrot: 0,
  julia: 1,
  "burning-ship": 2,
  "perlin-fbm": 3,
  voronoi: 4,
  plasma: 5,
};

export async function renderProceduralWasm(
  kind: string,
  w: number,
  h: number,
  scale: number,
  iterations: number,
  seed: number,
): Promise<Uint8ClampedArray | null> {
  const exp = await getImagingWasm();
  const kindId = PROCEDURAL_IDS[kind];
  if (!exp?.cz_render_procedural || kindId === undefined) return null;
  const len = w * h * 4;
  if (w < 4 || h < 4) return null;
  let outPtr = 0;
  try {
    outPtr = exp.cz_alloc(len);
    if (!outPtr) return null;
    exp.cz_render_procedural(kindId, w, h, scale, iterations, seed, outPtr);
    const out = new Uint8ClampedArray(len);
    out.set(new Uint8Array(exp.memory.buffer, outPtr, len));
    return out;
  } catch {
    return null;
  } finally {
    if (outPtr) exp.cz_free(outPtr, len);
  }
}

export async function traceRgbaToSvgWasm(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  colors: number,
  alphaMin: number,
  epsilon: number,
  smoothPasses: number,
  background?: string | null,
): Promise<{ svg: string; pathCount: number; palette: string[]; width: number; height: number } | null> {
  const exp = await getImagingWasm();
  if (!exp?.cz_trace_rgba_svg) return null;
  const srcLen = w * h * 4;
  if (srcLen === 0 || src.byteLength < srcLen) return null;

  let srcPtr = 0;
  let bgPtr = 0;
  let bgLen = 0;
  let lenPtr = 0;
  let outPtr = 0;
  let outLen = 0;
  try {
    srcPtr = allocAndCopy(exp, new Uint8Array(src.buffer, src.byteOffset, srcLen));
    if (background) {
      const bgBytes = new TextEncoder().encode(background);
      bgLen = bgBytes.length;
      bgPtr = allocAndCopy(exp, bgBytes);
    }
    lenPtr = exp.cz_alloc(4);
    if (!lenPtr) return null;
    outPtr = exp.cz_trace_rgba_svg(
      srcPtr,
      w,
      h,
      colors,
      alphaMin,
      epsilon,
      smoothPasses,
      bgPtr,
      bgLen,
      lenPtr,
    );
    if (!outPtr) return null;
    outLen = new DataView(exp.memory.buffer, lenPtr, 4).getUint32(0, true);
    if (outLen < 12) return null;

    const dv = new DataView(exp.memory.buffer, outPtr, outLen);
    const pathCount = dv.getUint32(0, true);
    const palCount = dv.getUint32(4, true);
    const palStart = 8;
    const svgLenOffset = palStart + palCount * 3;
    if (palCount > outLen || svgLenOffset + 4 > outLen) return null;
    const palette: string[] = [];
    const mem = new Uint8Array(exp.memory.buffer);
    for (let i = 0; i < palCount; i++) {
      const o = outPtr + palStart + i * 3;
      const hex = `#${mem[o].toString(16).padStart(2, "0")}${mem[o + 1].toString(16).padStart(2, "0")}${mem[o + 2].toString(16).padStart(2, "0")}`;
      palette.push(hex);
    }
    const svgLen = dv.getUint32(svgLenOffset, true);
    if (svgLenOffset + 4 + svgLen > outLen) return null;
    const svgBytes = mem.subarray(outPtr + svgLenOffset + 4, outPtr + svgLenOffset + 4 + svgLen);
    const svg = new TextDecoder().decode(svgBytes);
    return { svg, pathCount, palette, width: w, height: h };
  } catch {
    return null;
  } finally {
    if (srcPtr) exp.cz_free(srcPtr, srcLen);
    if (bgPtr) exp.cz_free(bgPtr, bgLen);
    if (lenPtr) exp.cz_free(lenPtr, 4);
    if (outPtr && outLen) exp.cz_free(outPtr, outLen);
  }
}

export interface ContentBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ContentComplexityMetrics {
  edgeDensity: number;
  alphaRatio: number;
  colorDiversity: number;
  flatUiScore: number;
}

/** Detect tight non-background bounding box via Rust/WASM (`cz_detect_content_bounds`). */
export async function detectContentBoundsWasm(
  src: Uint8ClampedArray | Uint8Array,
  w: number,
  h: number,
  threshold = 14,
): Promise<ContentBounds | null> {
  const exp = await getImagingWasm();
  const len = w * h * 4;
  if (!exp?.cz_detect_content_bounds || w <= 0 || h <= 0 || src.byteLength < len) return null;
  let srcPtr = 0;
  let outPtr = 0;
  try {
    srcPtr = allocAndCopy(exp, new Uint8Array(src.buffer, src.byteOffset, len));
    outPtr = exp.cz_alloc(16);
    if (!outPtr) return null;
    const found = exp.cz_detect_content_bounds(srcPtr, w, h, threshold & 0xff, outPtr);
    if (!found) return null;
    const rect = new Uint32Array(exp.memory.buffer, outPtr, 4);
    return { x: rect[0], y: rect[1], width: rect[2], height: rect[3] };
  } catch {
    return null;
  } finally {
    if (srcPtr) exp.cz_free(srcPtr, len);
    if (outPtr) exp.cz_free(outPtr, 16);
  }
}

/** Adaptive Sauvola binarization via Rust/WASM (`cz_sauvola_binarize`) for OCR preprocessing. */
export async function sauvolaBinarizeWasm(
  src: Uint8ClampedArray | Uint8Array,
  w: number,
  h: number,
  radius = 12,
  k = 0.2,
): Promise<Uint8ClampedArray | null> {
  const exp = await getImagingWasm();
  const len = w * h * 4;
  if (!exp?.cz_sauvola_binarize || w <= 0 || h <= 0 || src.byteLength < len) return null;
  let ptr = 0;
  try {
    ptr = allocAndCopy(exp, new Uint8Array(src.buffer, src.byteOffset, len));
    exp.cz_sauvola_binarize(ptr, w, h, radius, Math.round(k * 1000));
    const out = new Uint8ClampedArray(len);
    out.set(new Uint8Array(exp.memory.buffer, ptr, len));
    return out;
  } catch {
    return null;
  } finally {
    if (ptr) exp.cz_free(ptr, len);
  }
}

/** Fast visual complexity analyzer via Rust/WASM (`cz_analyze_content_complexity`). */
export async function analyzeContentComplexityWasm(
  src: Uint8ClampedArray | Uint8Array,
  w: number,
  h: number,
): Promise<ContentComplexityMetrics | null> {
  const exp = await getImagingWasm();
  const len = w * h * 4;
  if (!exp?.cz_analyze_content_complexity || w <= 0 || h <= 0 || src.byteLength < len) return null;
  let srcPtr = 0;
  let outPtr = 0;
  try {
    srcPtr = allocAndCopy(exp, new Uint8Array(src.buffer, src.byteOffset, len));
    outPtr = exp.cz_alloc(16);
    if (!outPtr) return null;
    const ok = exp.cz_analyze_content_complexity(srcPtr, w, h, outPtr);
    if (!ok) return null;
    const m = new Float32Array(exp.memory.buffer, outPtr, 4);
    return {
      edgeDensity: m[0],
      alphaRatio: m[1],
      colorDiversity: m[2],
      flatUiScore: m[3],
    };
  } catch {
    return null;
  } finally {
    if (srcPtr) exp.cz_free(srcPtr, len);
    if (outPtr) exp.cz_free(outPtr, 16);
  }
}
