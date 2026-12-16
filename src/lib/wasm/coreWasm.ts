/**
 * coreWasm.ts — Self-hosted Rust/WASM (`public/wasm/compressz_core[_simd].wasm`)
 * bridge for GF(2^8) & GF(2^16) Reed-Solomon FEC, Slice-by-8 CRC-32, MD5, and
 * zero-string-copy PDF XRef salvage.
 */
import { instantiateVerifiedWasm, loadTrustedWasmPair } from "./verifiedWasm";

export interface CompresszCoreExports {
  [key: string]: WebAssembly.ExportValue | undefined;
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
  cz_optimize_svg?: (svgPtr: number, svgLen: number, outLenPtr: number) => number;
  cz_inspect_pdf_summary?: (pdfPtr: number, len: number, outU32Ptr: number) => number;
  cz_diff_lines?: (
    aPtr: number,
    aLen: number,
    bPtr: number,
    bLen: number,
    outLenPtr: number,
  ) => number;
  cz_strip_container_metadata?: (
    bytesPtr: number,
    len: number,
    stripIcc: number,
    outMetaPtr: number,
  ) => number;
  cz_detect_magic_category?: (bytesPtr: number, len: number) => number;
  cz_scan_tar_entries?: (
    bytesPtr: number,
    len: number,
    maxEntries: number,
    maxTotalBytes: number,
    outMetaPtr: number,
  ) => number;
}

const CORE_WASM_URL = "/wasm/compressz_core.wasm";
const CORE_WASM_SIMD_URL = "/wasm/compressz_core_simd.wasm";

let _exportsPromise: Promise<CompresszCoreExports | null> | null = null;
let _exportsSync: CompresszCoreExports | null = null;

export async function initCoreWasmFromBytes(
  bytes: BufferSource,
): Promise<CompresszCoreExports | null> {
  const exp = await instantiateVerifiedWasm<CompresszCoreExports>(bytes);
  if (exp) {
    _exportsSync = exp;
    _exportsPromise = Promise.resolve(exp);
  }
  return exp;
}

export function getCoreWasmSync(): CompresszCoreExports | null {
  return _exportsSync;
}

export async function getCoreWasm(): Promise<CompresszCoreExports | null> {
  if (_exportsSync) return _exportsSync;
  if (_exportsPromise) return _exportsPromise;

  _exportsPromise = (async () => {
    const exp = await loadTrustedWasmPair<CompresszCoreExports>(
      CORE_WASM_SIMD_URL,
      CORE_WASM_URL,
    );
    if (exp) _exportsSync = exp;
    return exp;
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

export interface CorePdfSummary {
  version: string;
  encrypted: boolean;
  estimatedPages: number;
  imageXObjects: number;
  streamRatioPct: number;
  hasFonts: boolean;
}

export interface CoreDiffOp {
  op: "eq" | "del" | "add";
  aLine: number;
  bLine: number;
}

/** Optimize sanitized SVG markup synchronously via Rust WASM if already loaded. */
export function optimizeSvgCoreWasmSync(svg: string): string | null {
  const exp = _exportsSync;
  if (!exp?.cz_optimize_svg || !svg) return null;
  const encoded = new TextEncoder().encode(svg);
  if (encoded.length === 0) return svg;
  let inPtr = 0;
  let lenPtr = 0;
  let outPtr = 0;
  let outLen = 0;
  try {
    inPtr = allocAndCopy(exp, encoded);
    lenPtr = exp.cz_alloc(4);
    if (!lenPtr) return null;
    outPtr = exp.cz_optimize_svg(inPtr, encoded.length, lenPtr);
    if (!outPtr) return null;
    outLen = new DataView(exp.memory.buffer, lenPtr, 4).getUint32(0, true);
    const outBytes = new Uint8Array(exp.memory.buffer, outPtr, outLen);
    return new TextDecoder().decode(outBytes.slice());
  } catch {
    return null;
  } finally {
    if (inPtr) exp.cz_free(inPtr, encoded.length);
    if (lenPtr) exp.cz_free(lenPtr, 4);
    if (outPtr && outLen) exp.cz_free(outPtr, outLen);
  }
}

export async function optimizeSvgCoreWasm(svg: string): Promise<string | null> {
  await getCoreWasm();
  return optimizeSvgCoreWasmSync(svg);
}

/** Fast structural single-pass PDF inspector for AI Organizer hints. */
export async function inspectPdfSummaryWasm(bytes: Uint8Array): Promise<CorePdfSummary | null> {
  const exp = await getCoreWasm();
  if (!exp?.cz_inspect_pdf_summary || bytes.length < 8) return null;
  let inPtr = 0;
  let outPtr = 0;
  try {
    inPtr = allocAndCopy(exp, bytes);
    outPtr = exp.cz_alloc(28);
    if (!outPtr) return null;
    const ok = exp.cz_inspect_pdf_summary(inPtr, bytes.length, outPtr);
    if (!ok) return null;
    const out = new Uint32Array(exp.memory.buffer, outPtr, 7);
    return {
      version: `${out[0]}.${out[1]}`,
      encrypted: out[2] !== 0,
      estimatedPages: out[3],
      imageXObjects: out[4],
      streamRatioPct: out[5],
      hasFonts: out[6] !== 0,
    };
  } catch {
    return null;
  } finally {
    if (inPtr) exp.cz_free(inPtr, bytes.length);
    if (outPtr) exp.cz_free(outPtr, 28);
  }
}

/** Myers/LCS line diff executed in Rust WASM linear memory. */
export async function diffLinesCoreWasm(aText: string, bText: string): Promise<CoreDiffOp[] | null> {
  const exp = await getCoreWasm();
  if (!exp?.cz_diff_lines) return null;
  const enc = new TextEncoder();
  const aBytes = enc.encode(aText);
  const bBytes = enc.encode(bText);
  let aPtr = 0;
  let bPtr = 0;
  let lenPtr = 0;
  let outPtr = 0;
  let outLen = 0;
  try {
    if (aBytes.length > 0) aPtr = allocAndCopy(exp, aBytes);
    if (bBytes.length > 0) bPtr = allocAndCopy(exp, bBytes);
    lenPtr = exp.cz_alloc(4);
    if (!lenPtr) return null;
    outPtr = exp.cz_diff_lines(aPtr, aBytes.length, bPtr, bBytes.length, lenPtr);
    if (!outPtr) return null;
    outLen = new DataView(exp.memory.buffer, lenPtr, 4).getUint32(0, true);
    if (outLen < 4) return null;
    const dv = new DataView(exp.memory.buffer, outPtr, outLen);
    const count = dv.getUint32(0, true);
    const ops: CoreDiffOp[] = [];
    for (let i = 0; i < count; i++) {
      const base = 4 + i * 12;
      const code = dv.getUint32(base, true);
      ops.push({
        op: code === 0 ? "eq" : code === 1 ? "del" : "add",
        aLine: dv.getUint32(base + 4, true),
        bLine: dv.getUint32(base + 8, true),
      });
    }
    return ops;
  } catch {
    return null;
  } finally {
    if (aPtr) exp.cz_free(aPtr, aBytes.length);
    if (bPtr) exp.cz_free(bPtr, bBytes.length);
    if (lenPtr) exp.cz_free(lenPtr, 4);
    if (outPtr && outLen) exp.cz_free(outPtr, outLen);
  }
}

const STRIP_MASK_LABELS: ReadonlyArray<readonly [bit: number, label: string]> = [
  [1 << 0, "APP1 (EXIF)"],
  [1 << 1, "APP1 (XMP)"],
  [1 << 2, "APP13 (IPTC)"],
  [1 << 3, "COM"],
  [1 << 4, "APP12"],
  [1 << 5, "APP2 (ICC)"],
  [1 << 6, "eXIf"],
  [1 << 7, "tEXt"],
  [1 << 8, "iTXt"],
  [1 << 9, "zTXt"],
  [1 << 10, "tIME"],
  [1 << 11, "iCCP"],
  [1 << 12, "EXIF"],
  [1 << 13, "XMP"],
  [1 << 14, "ICCP"],
];

/** Lossless JPEG/PNG/WebP container metadata strip via Rust WASM if already loaded. */
export function stripContainerMetadataCoreWasmSync(
  bytes: Uint8Array,
  stripIcc: boolean,
): { bytes: Uint8Array; strippedSegments: string[] } | null {
  const exp = _exportsSync;
  if (!exp?.cz_strip_container_metadata || bytes.length < 4) return null;
  let inPtr = 0;
  let metaPtr = 0;
  let outPtr = 0;
  let outLen = 0;
  try {
    inPtr = allocAndCopy(exp, bytes);
    metaPtr = exp.cz_alloc(8);
    if (!metaPtr) return null;
    outPtr = exp.cz_strip_container_metadata(inPtr, bytes.length, stripIcc ? 1 : 0, metaPtr);
    if (!outPtr) return null;
    const meta = new DataView(exp.memory.buffer, metaPtr, 8);
    outLen = meta.getUint32(0, true);
    const mask = meta.getUint32(4, true);
    const outBytes = new Uint8Array(exp.memory.buffer, outPtr, outLen).slice();
    const strippedSegments: string[] = [];
    for (const [bit, label] of STRIP_MASK_LABELS) {
      if ((mask & bit) !== 0) strippedSegments.push(label);
    }
    return { bytes: outBytes, strippedSegments };
  } catch {
    return null;
  } finally {
    if (inPtr) exp.cz_free(inPtr, bytes.length);
    if (metaPtr) exp.cz_free(metaPtr, 8);
    if (outPtr && outLen) exp.cz_free(outPtr, outLen);
  }
}

const MAGIC_CATEGORY_MAP = [
  "unknown",
  "pdf",
  "docx",
  "odt",
  "ods",
  "odp",
  "rtf",
  "epub",
  "image",
  "video",
  "audio",
  "archive",
  "vault",
] as const;

export type CoreMagicCategory = (typeof MAGIC_CATEGORY_MAP)[number];

/** Fast magic-header classifier via Rust WASM if already loaded. */
export function detectMagicCategoryCoreWasmSync(bytes: Uint8Array): CoreMagicCategory | null {
  const exp = _exportsSync;
  if (!exp?.cz_detect_magic_category || bytes.length < 4) return null;
  const probeLen = Math.min(bytes.length, 256);
  let inPtr = 0;
  try {
    inPtr = allocAndCopy(exp, bytes.subarray(0, probeLen));
    const code = exp.cz_detect_magic_category(inPtr, probeLen);
    return MAGIC_CATEGORY_MAP[code] ?? "unknown";
  } catch {
    return null;
  } finally {
    if (inPtr) exp.cz_free(inPtr, probeLen);
  }
}

export interface CoreTarRecord {
  nameOff: number;
  nameLen: number;
  prefixOff: number;
  prefixLen: number;
  dataOff: number;
  dataLen: number;
  useLongName: boolean;
  paxMode: boolean;
}

export type CoreTarScanResult =
  | { ok: true; records: CoreTarRecord[] }
  | { ok: false; status: number };

const MAX_WASM_TAR_SCAN_BYTES = 64 * 1024 * 1024;

/** Fast POSIX UStar TAR scanner via Rust WASM if already loaded. */
export function scanTarEntriesCoreWasmSync(
  tarBytes: Uint8Array,
  maxEntries: number,
  maxTotalBytes: number,
): CoreTarScanResult | null {
  if (
    !Number.isFinite(maxEntries) ||
    maxEntries < 0 ||
    !Number.isFinite(maxTotalBytes) ||
    maxTotalBytes < 0 ||
    maxEntries > 0xffff_ffff ||
    maxTotalBytes > 0xffff_ffff
  ) {
    return null;
  }
  const exp = _exportsSync;
  if (
    !exp?.cz_scan_tar_entries ||
    tarBytes.length < 512 ||
    tarBytes.length > MAX_WASM_TAR_SCAN_BYTES
  ) {
    return null;
  }
  let inPtr = 0;
  let metaPtr = 0;
  let outPtr = 0;
  let outLen = 0;
  try {
    inPtr = allocAndCopy(exp, tarBytes);
    metaPtr = exp.cz_alloc(8);
    if (!metaPtr) return null;
    outPtr = exp.cz_scan_tar_entries(
      inPtr,
      tarBytes.length,
      maxEntries >>> 0,
      maxTotalBytes >>> 0,
      metaPtr,
    );
    const meta = new DataView(exp.memory.buffer, metaPtr, 8);
    const status = meta.getUint32(0, true);
    outLen = meta.getUint32(4, true);
    if (status !== 0 || !outPtr || outLen < 4) {
      return { ok: false, status };
    }
    const dv = new DataView(exp.memory.buffer, outPtr, outLen);
    const count = dv.getUint32(0, true);
    const records: CoreTarRecord[] = [];
    for (let i = 0; i < count; i++) {
      const base = 4 + i * 28;
      const flags = dv.getUint32(base + 24, true);
      records.push({
        nameOff: dv.getUint32(base, true),
        nameLen: dv.getUint32(base + 4, true),
        prefixOff: dv.getUint32(base + 8, true),
        prefixLen: dv.getUint32(base + 12, true),
        dataOff: dv.getUint32(base + 16, true),
        dataLen: dv.getUint32(base + 20, true),
        useLongName: (flags & 1) !== 0,
        paxMode: (flags & 2) !== 0,
      });
    }
    return { ok: true, records };
  } catch {
    return null;
  } finally {
    if (inPtr) exp.cz_free(inPtr, tarBytes.length);
    if (metaPtr) exp.cz_free(metaPtr, 8);
    if (outPtr && outLen) exp.cz_free(outPtr, outLen);
  }
}
