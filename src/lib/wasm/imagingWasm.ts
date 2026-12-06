/**
 * imagingWasm.ts — Optional Rust/WASM (`public/wasm/compressz_imaging.wasm`) fast path.
 *
 * Self-hosted under `'self'` (same origin, ~35 KiB, zero network/CDN fetches).
 * If WebAssembly fails or is unavailable, every caller transparently falls back to
 * the pure-TypeScript reference engines.
 */

export interface CompresszImagingExports extends WebAssembly.Exports {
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
  cz_histogram_rgba: (rgbaPtr: number, byteLen: number, outBinsPtr: number) => void;
  cz_dhash64: (rgbaPtr: number, w: number, h: number, outWordsPtr: number) => void;
}

const WASM_URL = "/wasm/compressz_imaging.wasm";

let _exportsPromise: Promise<CompresszImagingExports | null> | null = null;
let _exportsSync: CompresszImagingExports | null = null;

/** Inject raw WASM bytes directly (used by Node tests or custom bundles without fetch). */
export async function initImagingWasmFromBytes(
  bytes: BufferSource,
): Promise<CompresszImagingExports | null> {
  if (typeof WebAssembly === "undefined") return null;
  try {
    const mod = await WebAssembly.instantiate(bytes, {});
    const exp = mod.instance.exports as CompresszImagingExports;
    if (typeof exp.cz_alloc === "function" && exp.memory instanceof WebAssembly.Memory) {
      _exportsSync = exp;
      _exportsPromise = Promise.resolve(exp);
      return exp;
    }
  } catch {
    /* ignore */
  }
  return null;
}

export async function getImagingWasm(): Promise<CompresszImagingExports | null> {
  if (_exportsSync) return _exportsSync;
  if (_exportsPromise) return _exportsPromise;
  if (typeof WebAssembly === "undefined" || typeof fetch !== "function") {
    return null;
  }

  _exportsPromise = (async () => {
    try {
      const resp = await fetch(WASM_URL);
      if (!resp.ok) return null;
      const buf = await resp.arrayBuffer();
      return await initImagingWasmFromBytes(buf);
    } catch {
      return null;
    }
  })();
  return _exportsPromise;
}

function allocAndCopy(exp: CompresszImagingExports, data: Uint8Array): number {
  const ptr = exp.cz_alloc(data.byteLength);
  if (!ptr) throw new Error("WASM cz_alloc failed");
  new Uint8Array(exp.memory.buffer, ptr, data.byteLength).set(data);
  return ptr;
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
