/**
 * coreWasm.ts — Self-hosted Rust/WASM (`public/wasm/compressz_core[_simd].wasm`)
 * bridge for GF(2^8) & GF(2^16) Reed-Solomon FEC, Slice-by-8 CRC-32, MD5, and
 * zero-string-copy PDF XRef salvage.
 */
import { supportsWasmSimd } from "../browserProfile";

export interface CompresszCoreExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  cz_alloc: (len: number) => number;
  cz_free: (ptr: number, len: number) => void;
  cz_gf8_mul_add_slice: (dstPtr: number, srcPtr: number, len: number, factor: number) => void;
  cz_gf16_mul_add_slice: (dstPtr: number, srcPtr: number, len: number, factor: number) => void;
  cz_gf16_mul_add_multi: (
    dstAllPtr: number,
    outCount: number,
    srcPtr: number,
    len: number,
    factorsPtr: number,
  ) => void;
  cz_crc32_step: (state: number, ptr: number, len: number) => number;
  cz_crc32: (ptr: number, len: number) => number;
  cz_md5: (ptr: number, len: number, out16Ptr: number) => void;
  cz_salvage_pdf_objects: (
    bytesPtr: number,
    len: number,
    maxObjects: number,
    outLenPtr: number,
  ) => number;
}

const CORE_WASM_URL = "/wasm/compressz_core.wasm";
const CORE_WASM_SIMD_URL = "/wasm/compressz_core_simd.wasm";

let _exportsPromise: Promise<CompresszCoreExports | null> | null = null;
let _exportsSync: CompresszCoreExports | null = null;

export async function initCoreWasmFromBytes(
  bytes: BufferSource,
): Promise<CompresszCoreExports | null> {
  if (typeof WebAssembly === "undefined") return null;
  try {
    const mod = await WebAssembly.instantiate(bytes, {});
    const exp = mod.instance.exports as CompresszCoreExports;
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

export function getCoreWasmSync(): CompresszCoreExports | null {
  return _exportsSync;
}

export async function getCoreWasm(): Promise<CompresszCoreExports | null> {
  if (_exportsSync) return _exportsSync;
  if (_exportsPromise) return _exportsPromise;
  if (typeof WebAssembly === "undefined" || typeof fetch !== "function") {
    return null;
  }

  _exportsPromise = (async () => {
    const url = supportsWasmSimd() ? CORE_WASM_SIMD_URL : CORE_WASM_URL;
    try {
      const resp = await fetch(url);
      if (resp.ok) {
        return await initCoreWasmFromBytes(await resp.arrayBuffer());
      }
    } catch {
      /* fallback to baseline if simd URL missing */
    }
    if (url !== CORE_WASM_URL) {
      try {
        const resp = await fetch(CORE_WASM_URL);
        if (resp.ok) {
          return await initCoreWasmFromBytes(await resp.arrayBuffer());
        }
      } catch {
        /* ignore */
      }
    }
    return null;
  })();
  return _exportsPromise;
}

function allocAndCopy(exp: CompresszCoreExports, data: Uint8Array): number {
  const ptr = exp.cz_alloc(data.byteLength);
  if (!ptr) throw new Error("WASM cz_alloc failed");
  new Uint8Array(exp.memory.buffer, ptr, data.byteLength).set(data);
  return ptr;
}

/** Synchronous GF(2^8) mul-add when `compressz_core.wasm` is already loaded. */
export function gf8MulAddWasmSync(dst: Uint8Array, src: Uint8Array, factor: number): boolean {
  const exp = _exportsSync;
  if (!exp || dst.length === 0 || dst.length !== src.length) return false;
  const len = dst.length;
  let dstPtr = 0;
  let srcPtr = 0;
  try {
    dstPtr = allocAndCopy(exp, dst);
    srcPtr = allocAndCopy(exp, src);
    exp.cz_gf8_mul_add_slice(dstPtr, srcPtr, len, factor & 0xff);
    dst.set(new Uint8Array(exp.memory.buffer, dstPtr, len));
    return true;
  } catch {
    return false;
  } finally {
    if (dstPtr) exp.cz_free(dstPtr, len);
    if (srcPtr) exp.cz_free(srcPtr, len);
  }
}

/** Synchronous GF(2^16) mul-add when `compressz_core.wasm` is already loaded. */
export function gf16MulAddWasmSync(dst: Uint8Array, src: Uint8Array, factor: number): boolean {
  const exp = _exportsSync;
  if (!exp || dst.length === 0 || dst.length !== src.length || (dst.length & 1) !== 0) {
    return false;
  }
  const len = dst.length;
  let dstPtr = 0;
  let srcPtr = 0;
  try {
    dstPtr = allocAndCopy(exp, dst);
    srcPtr = allocAndCopy(exp, src);
    exp.cz_gf16_mul_add_slice(dstPtr, srcPtr, len, factor & 0xffff);
    dst.set(new Uint8Array(exp.memory.buffer, dstPtr, len));
    return true;
  } catch {
    return false;
  } finally {
    if (dstPtr) exp.cz_free(dstPtr, len);
    if (srcPtr) exp.cz_free(srcPtr, len);
  }
}

/**
 * Batch PAR2 GF(2^16) accumulation across `dataSlices` -> `recoverySlices` in a single
 * WASM linear-memory allocation (avoids per-slice JS<->WASM marshaling).
 */
export async function par2AccumulateRecoveryWasm(
  dataSlices: readonly Uint8Array[],
  bases: Uint16Array,
  recoverySlices: Uint8Array[],
  recoveryExponents: readonly number[],
  gf16PowFn: (base: number, exp: number) => number,
  onSliceProgress?: (done: number, total: number) => void,
): Promise<boolean> {
  const exp = await getCoreWasm();
  if (!exp || dataSlices.length === 0 || recoverySlices.length === 0) return false;
  const sliceSize = dataSlices[0].length;
  const recCount = recoverySlices.length;
  if (sliceSize === 0 || (sliceSize & 1) !== 0) return false;

  let dstAllPtr = 0;
  let srcPtr = 0;
  let factorsPtr = 0;
  const dstAllBytes = recCount * sliceSize;
  const factorsBytes = recCount * 2;
  try {
    dstAllPtr = exp.cz_alloc(dstAllBytes);
    srcPtr = exp.cz_alloc(sliceSize);
    factorsPtr = exp.cz_alloc(factorsBytes);
    if (!dstAllPtr || !srcPtr || !factorsPtr) return false;

    // Copy initial recovery slice buffers (zeroed) into WASM heap
    new Uint8Array(exp.memory.buffer, dstAllPtr, dstAllBytes).fill(0);
    const factors = new Uint16Array(recCount);

    for (let d = 0; d < dataSlices.length; d++) {
      const base = bases[d];
      for (let r = 0; r < recCount; r++) {
        factors[r] = gf16PowFn(base, recoveryExponents[r]);
      }
      new Uint8Array(exp.memory.buffer, srcPtr, sliceSize).set(dataSlices[d]);
      new Uint16Array(exp.memory.buffer, factorsPtr, recCount).set(factors);
      exp.cz_gf16_mul_add_multi(dstAllPtr, recCount, srcPtr, sliceSize, factorsPtr);
      onSliceProgress?.(d + 1, dataSlices.length);
    }

    const memView = new Uint8Array(exp.memory.buffer, dstAllPtr, dstAllBytes);
    for (let r = 0; r < recCount; r++) {
      recoverySlices[r].set(memView.subarray(r * sliceSize, (r + 1) * sliceSize));
    }
    return true;
  } catch {
    return false;
  } finally {
    if (dstAllPtr) exp.cz_free(dstAllPtr, dstAllBytes);
    if (srcPtr) exp.cz_free(srcPtr, sliceSize);
    if (factorsPtr) exp.cz_free(factorsPtr, factorsBytes);
  }
}

/** Chunked IEEE CRC-32 via `compressz_core.wasm` (handles arbitrarily large buffers). */
export function crc32CoreWasmSync(data: Uint8Array): number | null {
  const exp = _exportsSync;
  if (!exp) return null;
  if (data.length === 0) return 0;
  const chunkLen = Math.min(data.length, 1024 * 1024);
  let ptr = 0;
  try {
    ptr = exp.cz_alloc(chunkLen);
    if (!ptr) return null;
    let state = 0xffffffff;
    for (let off = 0; off < data.length; off += chunkLen) {
      const slice = data.subarray(off, Math.min(data.length, off + chunkLen));
      new Uint8Array(exp.memory.buffer, ptr, slice.length).set(slice);
      state = exp.cz_crc32_step(state, ptr, slice.length) >>> 0;
    }
    return ((state ^ 0xffffffff) >>> 0);
  } catch {
    return null;
  } finally {
    if (ptr) exp.cz_free(ptr, chunkLen);
  }
}

export function md5CoreWasmSync(data: Uint8Array): Uint8Array | null {
  const exp = _exportsSync;
  if (!exp) return null;
  let inPtr = 0;
  let outPtr = 0;
  try {
    if (data.length > 0) {
      inPtr = allocAndCopy(exp, data);
    }
    outPtr = exp.cz_alloc(16);
    if (!outPtr) return null;
    exp.cz_md5(inPtr, data.length, outPtr);
    const out = new Uint8Array(16);
    out.set(new Uint8Array(exp.memory.buffer, outPtr, 16));
    return out;
  } catch {
    return null;
  } finally {
    if (inPtr) exp.cz_free(inPtr, data.length);
    if (outPtr) exp.cz_free(outPtr, 16);
  }
}

export async function md5CoreWasm(data: Uint8Array): Promise<Uint8Array | null> {
  await getCoreWasm();
  return md5CoreWasmSync(data);
}

export interface CoreSalvagedPdf {
  objectOffsets: Map<number, number>;
  hasHeader: boolean;
  hasEof: boolean;
  rootObject: number | null;
}

export async function salvagePdfObjectsWasm(
  bytes: Uint8Array,
  maxObjects: number,
): Promise<CoreSalvagedPdf | null> {
  const exp = await getCoreWasm();
  if (!exp || bytes.length === 0) return null;
  let inPtr = 0;
  let lenPtr = 0;
  let outPtr = 0;
  let outLen = 0;
  try {
    inPtr = allocAndCopy(exp, bytes);
    lenPtr = exp.cz_alloc(4);
    if (!lenPtr) return null;
    outPtr = exp.cz_salvage_pdf_objects(inPtr, bytes.length, maxObjects, lenPtr);
    if (!outPtr) return null;
    outLen = new DataView(exp.memory.buffer, lenPtr, 4).getUint32(0, true);
    if (outLen < 12) return null;

    const dv = new DataView(exp.memory.buffer, outPtr, outLen);
    const status = dv.getUint8(0);
    const hasHeader = dv.getUint8(1) !== 0;
    const hasEof = dv.getUint8(2) !== 0;
    const rootRaw = dv.getInt32(4, true);
    const countOrOverflow = dv.getUint32(8, true);

    if (status === 1) {
      throw new Error(
        `Object number ${countOrOverflow} exceeds safety limit of ${maxObjects}.`,
      );
    }

    const objectOffsets = new Map<number, number>();
    for (let i = 0; i < countOrOverflow; i++) {
      const base = 12 + i * 8;
      const objNum = dv.getUint32(base, true);
      const offset = dv.getUint32(base + 4, true);
      objectOffsets.set(objNum, offset);
    }
    return {
      objectOffsets,
      hasHeader,
      hasEof,
      rootObject: rootRaw >= 0 ? rootRaw : null,
    };
  } catch (err) {
    if (err instanceof Error && err.message.includes("exceeds safety limit")) {
      throw err;
    }
    return null;
  } finally {
    if (inPtr) exp.cz_free(inPtr, bytes.length);
    if (lenPtr) exp.cz_free(lenPtr, 4);
    if (outPtr && outLen) exp.cz_free(outPtr, outLen);
  }
}
