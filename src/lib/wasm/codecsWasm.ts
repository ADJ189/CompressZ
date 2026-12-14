/**
 * codecsWasm.ts — Self-hosted Rust/WASM (`public/wasm/compressz_codecs[_simd].wasm`)
 * bridge for lossless PNG optimization, quantized PNG/APNG encoding/splitting, and TIFF.
 */
import { instantiateVerifiedWasm, loadTrustedWasmPair } from "./verifiedWasm";

export interface CompresszCodecsExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  cz_alloc: (len: number) => number;
  cz_free: (ptr: number, len: number) => void;
  cz_optimize_png: (pngPtr: number, len: number, level: number, outLenPtr: number) => number;
  cz_encode_png_apng: (
    framesPtr: number,
    frameCount: number,
    w: number,
    h: number,
    cnum: number,
    delaysPtr: number,
    outLenPtr: number,
  ) => number;
  cz_split_apng: (bytesPtr: number, len: number, outLenPtr: number) => number;
  cz_encode_tiff: (rgbaPtr: number, w: number, h: number, outLenPtr: number) => number;
  cz_decode_tiff: (bytesPtr: number, len: number, outLenPtr: number) => number;
  cz_encode_webp_lossless: (rgbaPtr: number, w: number, h: number, outLenPtr: number) => number;
  cz_decode_webp: (bytesPtr: number, len: number, outLenPtr: number) => number;
  cz_decode_jpeg: (bytesPtr: number, len: number, outLenPtr: number) => number;
  cz_decode_gif: (bytesPtr: number, len: number, outLenPtr: number) => number;
}

const CODECS_WASM_URL = "/wasm/compressz_codecs.wasm";
const CODECS_WASM_SIMD_URL = "/wasm/compressz_codecs_simd.wasm";

let _exportsPromise: Promise<CompresszCodecsExports | null> | null = null;
let _exportsSync: CompresszCodecsExports | null = null;

export async function initCodecsWasmFromBytes(
  bytes: BufferSource,
): Promise<CompresszCodecsExports | null> {
  const exp = await instantiateVerifiedWasm<CompresszCodecsExports>(bytes);
  if (exp) {
    _exportsSync = exp;
    _exportsPromise = Promise.resolve(exp);
  }
  return exp;
}

export async function getCodecsWasm(): Promise<CompresszCodecsExports | null> {
  if (_exportsSync) return _exportsSync;
  if (_exportsPromise) return _exportsPromise;

  _exportsPromise = (async () => {
    const exp = await loadTrustedWasmPair<CompresszCodecsExports>(
      CODECS_WASM_SIMD_URL,
      CODECS_WASM_URL,
    );
    if (exp) _exportsSync = exp;
    return exp;
  })();
  return _exportsPromise;
}

function allocAndCopy(exp: CompresszCodecsExports, data: Uint8Array): number {
  const ptr = exp.cz_alloc(data.byteLength);
  if (!ptr) throw new Error("WASM cz_alloc failed");
  new Uint8Array(exp.memory.buffer, ptr, data.byteLength).set(data);
  return ptr;
}

export async function optimizePngRustWasm(
  pngBytes: Uint8Array,
  level = 3,
): Promise<Uint8Array | null> {
  const exp = await getCodecsWasm();
  if (!exp || pngBytes.length === 0) return null;
  let inPtr = 0;
  let lenPtr = 0;
  let outPtr = 0;
  let outLen = 0;
  try {
    inPtr = allocAndCopy(exp, pngBytes);
    lenPtr = exp.cz_alloc(4);
    if (!lenPtr) return null;
    outPtr = exp.cz_optimize_png(inPtr, pngBytes.length, level, lenPtr);
    if (!outPtr) return null;
    outLen = new DataView(exp.memory.buffer, lenPtr, 4).getUint32(0, true);
    if (outLen === 0) return null;
    const out = new Uint8Array(outLen);
    out.set(new Uint8Array(exp.memory.buffer, outPtr, outLen));
    return out;
  } catch {
    return null;
  } finally {
    if (inPtr) exp.cz_free(inPtr, pngBytes.length);
    if (lenPtr) exp.cz_free(lenPtr, 4);
    if (outPtr && outLen) exp.cz_free(outPtr, outLen);
  }
}

export async function encodePngOrApngRustWasm(
  frames: Array<Uint8ClampedArray | Uint8Array>,
  width: number,
  height: number,
  cnum: number,
  delaysMs: number[] = [],
): Promise<Uint8Array | null> {
  const exp = await getCodecsWasm();
  if (!exp || frames.length === 0 || width <= 0 || height <= 0) return null;
  const frameLen = width * height * 4;
  const totalBytes = frames.length * frameLen;
  let framesPtr = 0;
  let delaysPtr = 0;
  let lenPtr = 0;
  let outPtr = 0;
  let outLen = 0;
  try {
    framesPtr = exp.cz_alloc(totalBytes);
    lenPtr = exp.cz_alloc(4);
    if (!framesPtr || !lenPtr) return null;
    const heap = new Uint8Array(exp.memory.buffer, framesPtr, totalBytes);
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      heap.set(new Uint8Array(f.buffer, f.byteOffset, frameLen), i * frameLen);
    }
    if (delaysMs.length > 0) {
      delaysPtr = exp.cz_alloc(frames.length * 4);
      if (delaysPtr) {
        const dView = new Uint32Array(exp.memory.buffer, delaysPtr, frames.length);
        for (let i = 0; i < frames.length; i++) {
          dView[i] = Math.max(1, Math.round(delaysMs[i] ?? 100));
        }
      }
    }
    outPtr = exp.cz_encode_png_apng(
      framesPtr,
      frames.length,
      width,
      height,
      cnum,
      delaysPtr,
      lenPtr,
    );
    if (!outPtr) return null;
    outLen = new DataView(exp.memory.buffer, lenPtr, 4).getUint32(0, true);
    if (outLen === 0) return null;
    const out = new Uint8Array(outLen);
    out.set(new Uint8Array(exp.memory.buffer, outPtr, outLen));
    return out;
  } catch {
    return null;
  } finally {
    if (framesPtr) exp.cz_free(framesPtr, totalBytes);
    if (delaysPtr) exp.cz_free(delaysPtr, frames.length * 4);
    if (lenPtr) exp.cz_free(lenPtr, 4);
    if (outPtr && outLen) exp.cz_free(outPtr, outLen);
  }
}

export async function splitApngFramesRustWasm(
  bytes: Uint8Array,
): Promise<{ width: number; height: number; frames: Uint8ClampedArray[] } | null> {
  const exp = await getCodecsWasm();
  if (!exp || bytes.length === 0) return null;
  let inPtr = 0;
  let lenPtr = 0;
  let outPtr = 0;
  let outLen = 0;
  try {
    inPtr = allocAndCopy(exp, bytes);
    lenPtr = exp.cz_alloc(4);
    if (!lenPtr) return null;
    outPtr = exp.cz_split_apng(inPtr, bytes.length, lenPtr);
    if (!outPtr) return null;
    outLen = new DataView(exp.memory.buffer, lenPtr, 4).getUint32(0, true);
    if (outLen < 12) return null;
    const dv = new DataView(exp.memory.buffer, outPtr, outLen);
    const width = dv.getUint32(0, true);
    const height = dv.getUint32(4, true);
    const count = dv.getUint32(8, true);
    const frameBytes = width * height * 4;
    const frames: Uint8ClampedArray[] = [];
    for (let i = 0; i < count; i++) {
      const f = new Uint8ClampedArray(frameBytes);
      f.set(new Uint8Array(exp.memory.buffer, outPtr + 12 + i * frameBytes, frameBytes));
      frames.push(f);
    }
    return { width, height, frames };
  } catch {
    return null;
  } finally {
    if (inPtr) exp.cz_free(inPtr, bytes.length);
    if (lenPtr) exp.cz_free(lenPtr, 4);
    if (outPtr && outLen) exp.cz_free(outPtr, outLen);
  }
}

export async function encodeTiffRustWasm(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): Promise<Uint8Array | null> {
  const exp = await getCodecsWasm();
  if (!exp || width <= 0 || height <= 0) return null;
  const rgbaLen = width * height * 4;
  if (rgba.byteLength < rgbaLen) return null;
  let inPtr = 0;
  let lenPtr = 0;
  let outPtr = 0;
  let outLen = 0;
  try {
    inPtr = allocAndCopy(exp, new Uint8Array(rgba.buffer, rgba.byteOffset, rgbaLen));
    lenPtr = exp.cz_alloc(4);
    if (!lenPtr) return null;
    outPtr = exp.cz_encode_tiff(inPtr, width, height, lenPtr);
    if (!outPtr) return null;
    outLen = new DataView(exp.memory.buffer, lenPtr, 4).getUint32(0, true);
    if (outLen === 0) return null;
    const out = new Uint8Array(outLen);
    out.set(new Uint8Array(exp.memory.buffer, outPtr, outLen));
    return out;
  } catch {
    return null;
  } finally {
    if (inPtr) exp.cz_free(inPtr, rgbaLen);
    if (lenPtr) exp.cz_free(lenPtr, 4);
    if (outPtr && outLen) exp.cz_free(outPtr, outLen);
  }
}

export async function decodeTiffRustWasm(
  bytes: Uint8Array,
): Promise<{ data: Uint8ClampedArray; width: number; height: number } | null> {
  const exp = await getCodecsWasm();
  if (!exp || bytes.length === 0) return null;
  let inPtr = 0;
  let lenPtr = 0;
  let outPtr = 0;
  let outLen = 0;
  try {
    inPtr = allocAndCopy(exp, bytes);
    lenPtr = exp.cz_alloc(4);
    if (!lenPtr) return null;
    outPtr = exp.cz_decode_tiff(inPtr, bytes.length, lenPtr);
    if (!outPtr) return null;
    outLen = new DataView(exp.memory.buffer, lenPtr, 4).getUint32(0, true);
    if (outLen < 8) return null;
    const dv = new DataView(exp.memory.buffer, outPtr, outLen);
    const width = dv.getUint32(0, true);
    const height = dv.getUint32(4, true);
    const rgbaLen = width * height * 4;
    if (outLen < 8 + rgbaLen) return null;
    const data = new Uint8ClampedArray(rgbaLen);
    data.set(new Uint8Array(exp.memory.buffer, outPtr + 8, rgbaLen));
    return { data, width, height };
  } catch {
    return null;
  } finally {
    if (inPtr) exp.cz_free(inPtr, bytes.length);
    if (lenPtr) exp.cz_free(lenPtr, 4);
    if (outPtr && outLen) exp.cz_free(outPtr, outLen);
  }
}

async function decodeImageHeaderedRustWasm(
  bytes: Uint8Array,
  fnName: "cz_decode_tiff" | "cz_decode_webp" | "cz_decode_jpeg",
): Promise<{ data: Uint8ClampedArray; width: number; height: number } | null> {
  const exp = await getCodecsWasm();
  if (!exp || bytes.length === 0) return null;
  const fn = exp[fnName];
  if (typeof fn !== "function") return null;
  let inPtr = 0;
  let lenPtr = 0;
  let outPtr = 0;
  let outLen = 0;
  try {
    inPtr = allocAndCopy(exp, bytes);
    lenPtr = exp.cz_alloc(4);
    if (!lenPtr) return null;
    outPtr = fn(inPtr, bytes.length, lenPtr);
    if (!outPtr) return null;
    outLen = new DataView(exp.memory.buffer, lenPtr, 4).getUint32(0, true);
    if (outLen < 8) return null;
    const dv = new DataView(exp.memory.buffer, outPtr, outLen);
    const width = dv.getUint32(0, true);
    const height = dv.getUint32(4, true);
    const rgbaLen = width * height * 4;
    if (outLen < 8 + rgbaLen) return null;
    const data = new Uint8ClampedArray(rgbaLen);
    data.set(new Uint8Array(exp.memory.buffer, outPtr + 8, rgbaLen));
    return { data, width, height };
  } catch {
    return null;
  } finally {
    if (inPtr) exp.cz_free(inPtr, bytes.length);
    if (lenPtr) exp.cz_free(lenPtr, 4);
    if (outPtr && outLen) exp.cz_free(outPtr, outLen);
  }
}

/** Pure-Rust lossless WebP (VP8L) encoder via `image-webp` in `compressz_codecs.wasm`. */
export async function encodeWebpLosslessRustWasm(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): Promise<Uint8Array | null> {
  const exp = await getCodecsWasm();
  if (!exp || width <= 0 || height <= 0 || typeof exp.cz_encode_webp_lossless !== "function") {
    return null;
  }
  const rgbaLen = width * height * 4;
  if (rgba.byteLength < rgbaLen) return null;
  let inPtr = 0;
  let lenPtr = 0;
  let outPtr = 0;
  let outLen = 0;
  try {
    inPtr = allocAndCopy(exp, new Uint8Array(rgba.buffer, rgba.byteOffset, rgbaLen));
    lenPtr = exp.cz_alloc(4);
    if (!lenPtr) return null;
    outPtr = exp.cz_encode_webp_lossless(inPtr, width, height, lenPtr);
    if (!outPtr) return null;
    outLen = new DataView(exp.memory.buffer, lenPtr, 4).getUint32(0, true);
    if (outLen === 0) return null;
    const out = new Uint8Array(outLen);
    out.set(new Uint8Array(exp.memory.buffer, outPtr, outLen));
    return out;
  } catch {
    return null;
  } finally {
    if (inPtr) exp.cz_free(inPtr, rgbaLen);
    if (lenPtr) exp.cz_free(lenPtr, 4);
    if (outPtr && outLen) exp.cz_free(outPtr, outLen);
  }
}

/** Pure-Rust WebP (VP8/VP8L/VP8X) decoder returning RGBA pixels. */
export function decodeWebpRustWasm(
  bytes: Uint8Array,
): Promise<{ data: Uint8ClampedArray; width: number; height: number } | null> {
  return decodeImageHeaderedRustWasm(bytes, "cz_decode_webp");
}

/** Pure-Rust JPEG decoder via `zune-jpeg` returning RGBA pixels. */
export function decodeJpegRustWasm(
  bytes: Uint8Array,
): Promise<{ data: Uint8ClampedArray; width: number; height: number } | null> {
  return decodeImageHeaderedRustWasm(bytes, "cz_decode_jpeg");
}

/** Pure-Rust animated GIF decoder returning RGBA frames + delays in milliseconds. */
export async function decodeGifRustWasm(
  bytes: Uint8Array,
): Promise<{ width: number; height: number; delaysMs: number[]; frames: Uint8ClampedArray[] } | null> {
  const exp = await getCodecsWasm();
  if (!exp || bytes.length === 0 || typeof exp.cz_decode_gif !== "function") return null;
  let inPtr = 0;
  let lenPtr = 0;
  let outPtr = 0;
  let outLen = 0;
  try {
    inPtr = allocAndCopy(exp, bytes);
    lenPtr = exp.cz_alloc(4);
    if (!lenPtr) return null;
    outPtr = exp.cz_decode_gif(inPtr, bytes.length, lenPtr);
    if (!outPtr) return null;
    outLen = new DataView(exp.memory.buffer, lenPtr, 4).getUint32(0, true);
    if (outLen < 12) return null;
    const dv = new DataView(exp.memory.buffer, outPtr, outLen);
    const width = dv.getUint32(0, true);
    const height = dv.getUint32(4, true);
    const count = dv.getUint32(8, true);
    const delaysEnd = 12 + count * 4;
    const frameBytes = width * height * 4;
    if (outLen < delaysEnd + count * frameBytes) return null;
    const delaysMs: number[] = [];
    for (let i = 0; i < count; i++) {
      delaysMs.push(dv.getUint32(12 + i * 4, true));
    }
    const frames: Uint8ClampedArray[] = [];
    for (let i = 0; i < count; i++) {
      const f = new Uint8ClampedArray(frameBytes);
      f.set(new Uint8Array(exp.memory.buffer, outPtr + delaysEnd + i * frameBytes, frameBytes));
      frames.push(f);
    }
    return { width, height, delaysMs, frames };
  } catch {
    return null;
  } finally {
    if (inPtr) exp.cz_free(inPtr, bytes.length);
    if (lenPtr) exp.cz_free(lenPtr, 4);
    if (outPtr && outLen) exp.cz_free(outPtr, outLen);
  }
}
