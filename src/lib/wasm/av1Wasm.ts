/**
 * av1Wasm.ts — Self-hosted Rust/WASM (`public/wasm/compressz_av1[_simd].wasm.gz`)
 * bridge for pure-Rust `rav1e` AV1 video encoding and `ravif`-equivalent AVIF stills.
 *
 * Uses `compressz-ffi` allocator (zero `__wbindgen_*` imports) and verifies SHA-256
 * against `wasmChecksums.ts` before instantiation.
 */
import {
  createWasmShimImports,
  instantiateVerifiedWasm,
  loadTrustedWasmPair,
  verifyTrustedWasmPayloadBytes,
} from "./verifiedWasm";
import { WASM_RAW_SHA256, WASM_SHA256, type TrustedWasmUrl } from "./wasmChecksums";

export interface CompresszAv1Exports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  cz_alloc: (len: number) => number;
  cz_free: (ptr: number, len: number) => void;
  cz_encode_avif: (
    rgbaPtr: number,
    width: number,
    height: number,
    quality: number,
    speed: number,
    outLenPtr: number,
  ) => number;
  cz_av1_enc_new: (
    width: number,
    height: number,
    fpsNum: number,
    fpsDen: number,
    quantizer: number,
    speed: number,
    keyint: number,
  ) => number;
  cz_av1_enc_container_seq_hdr: (handle: number, outLenPtr: number) => number;
  cz_av1_enc_push_rgba: (handle: number, rgbaPtr: number, rgbaLen: number) => number;
  cz_av1_enc_flush: (handle: number) => void;
  cz_av1_enc_receive_packet: (handle: number, outLenPtr: number) => number;
  cz_av1_enc_free: (handle: number) => void;
}

const AV1_WASM_URL = "/wasm/compressz_av1.wasm.gz";
const AV1_WASM_SIMD_URL = "/wasm/compressz_av1_simd.wasm.gz";
const RETRY_COOLDOWN_MS = 30_000;

let _exportsSync: CompresszAv1Exports | null = null;
let _exportsPromise: Promise<CompresszAv1Exports | null> | null = null;
let _lastFailureAt = 0;

/** Returns true when `compressz_av1*.wasm.gz` checksums are registered in `wasmChecksums.ts`. */
export function isAv1WasmAvailable(): boolean {
  const map = WASM_SHA256 as Record<string, string>;
  return Boolean(map[AV1_WASM_SIMD_URL] || map[AV1_WASM_URL]);
}

export function resetAv1WasmForTesting(): void {
  _exportsSync = null;
  _exportsPromise = null;
  _lastFailureAt = 0;
}

export async function initAv1WasmFromBytes(
  bytes: BufferSource,
): Promise<CompresszAv1Exports | null> {
  const view =
    bytes instanceof ArrayBuffer
      ? new Uint8Array(bytes)
      : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const candidates: TrustedWasmUrl[] = [
    AV1_WASM_SIMD_URL as TrustedWasmUrl,
    AV1_WASM_URL as TrustedWasmUrl,
  ];
  const matchedUrl = candidates.find((url) =>
    verifyTrustedWasmPayloadBytes(view, url, true),
  );
  if (!matchedUrl) return null;
  const expectedRawSha = WASM_RAW_SHA256[matchedUrl];
  if (!expectedRawSha) return null;
  const exp = await instantiateVerifiedWasm<CompresszAv1Exports>(bytes, {
    expectedSha256: expectedRawSha,
    imports: createWasmShimImports,
  });
  if (exp) {
    _exportsSync = exp;
    _lastFailureAt = 0;
    _exportsPromise = Promise.resolve(exp);
  }
  return exp;
}

export async function getAv1Wasm(): Promise<CompresszAv1Exports | null> {
  if (_exportsSync) return _exportsSync;
  if (_exportsPromise) return _exportsPromise;
  if (!isAv1WasmAvailable()) return null;
  if (_lastFailureAt > 0 && Date.now() - _lastFailureAt < RETRY_COOLDOWN_MS) {
    return null;
  }

  _exportsPromise = (async () => {
    try {
      const exp = await loadTrustedWasmPair<CompresszAv1Exports>(
        AV1_WASM_SIMD_URL as TrustedWasmUrl,
        AV1_WASM_URL as TrustedWasmUrl,
        { imports: createWasmShimImports, gzip: true },
      );
      if (exp) {
        _exportsSync = exp;
        _lastFailureAt = 0;
      } else {
        _lastFailureAt = Date.now();
        _exportsPromise = null;
      }
      return exp;
    } catch {
      _lastFailureAt = Date.now();
      _exportsPromise = null;
      return null;
    }
  })();
  return _exportsPromise;
}

/**
 * Encode RGBA8 pixels into an `image/avif` byte array via self-hosted Rust `rav1e` + `avif-serialize`.
 * Returns null if the WASM module is not built/available or fails.
 */
export async function encodeAvifRustWasm(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  qualityUnit = 0.7,
  speed = 8,
): Promise<Uint8Array | null> {
  if (width <= 0 || height <= 0) return null;
  const rgbaLen = width * height * 4;
  if (rgba.byteLength < rgbaLen) return null;

  const exp = await getAv1Wasm();
  if (!exp || typeof exp.cz_encode_avif !== "function") return null;

  const clampedQuality = Number.isFinite(qualityUnit)
    ? Math.max(0.01, Math.min(0.99, qualityUnit))
    : 0.7;
  const q = Math.max(1, Math.min(100, Math.round(clampedQuality * 100)));
  const sp = Math.max(0, Math.min(10, Math.round(speed)));
  let inPtr = 0;
  let lenPtr = 0;
  let outPtr = 0;
  let outLen = 0;
  try {
    inPtr = exp.cz_alloc(rgbaLen);
    lenPtr = exp.cz_alloc(4);
    if (!inPtr || !lenPtr) return null;
    new Uint8Array(exp.memory.buffer, inPtr, rgbaLen).set(
      new Uint8Array(rgba.buffer, rgba.byteOffset, rgbaLen),
    );
    outPtr = exp.cz_encode_avif(inPtr, width, height, q, sp, lenPtr);
    if (!outPtr) return null;
    outLen = new DataView(exp.memory.buffer, lenPtr, 4).getUint32(0, true);
    if (outLen < 2) return null;
    const raw = new Uint8Array(exp.memory.buffer, outPtr, outLen);
    const status = raw[0];
    if (status !== 0) return null;
    const avif = new Uint8Array(outLen - 1);
    avif.set(raw.subarray(1));
    return avif;
  } catch {
    return null;
  } finally {
    if (inPtr) exp.cz_free(inPtr, rgbaLen);
    if (lenPtr) exp.cz_free(lenPtr, 4);
    if (outPtr && outLen) exp.cz_free(outPtr, outLen);
  }
}

export interface Av1EncodedPacket {
  isKey: boolean;
  frameNo: number;
  data: Uint8Array;
}

export interface Av1EncoderHandle {
  readonly seqHeader: Uint8Array;
  pushRgba(rgba: Uint8ClampedArray | Uint8Array): number;
  receivePacket(): Av1EncodedPacket | "need-more" | "eof" | null;
  flush(): void;
  dispose(): void;
}

/**
 * Create a streaming pure-Rust `rav1e` AV1 encoder session emitting low-overhead
 * OBU packets (AV1 Spec §5) ready for Mediabunny `EncodedVideoPacketSource('av1')`.
 */
export async function createRav1eEncoderSession(params: {
  width: number;
  height: number;
  fpsNum: number;
  fpsDen?: number;
  quantizer?: number;
  speed?: number;
  keyint?: number;
}): Promise<Av1EncoderHandle | null> {
  const exp = await getAv1Wasm();
  if (
    !exp ||
    typeof exp.cz_av1_enc_new !== "function" ||
    typeof exp.cz_av1_enc_container_seq_hdr !== "function" ||
    typeof exp.cz_av1_enc_push_rgba !== "function" ||
    typeof exp.cz_av1_enc_flush !== "function" ||
    typeof exp.cz_av1_enc_receive_packet !== "function" ||
    typeof exp.cz_av1_enc_free !== "function"
  ) {
    return null;
  }

  const fpsNum = Math.max(1, Math.round(params.fpsNum));
  const fpsDen = Math.max(1, Math.round(params.fpsDen ?? 1));
  const quantizer = Math.max(1, Math.min(255, Math.round(params.quantizer ?? 110)));
  const speed = Math.max(0, Math.min(10, Math.round(params.speed ?? 9)));
  const keyint = Math.max(1, Math.min(240, Math.round(params.keyint ?? fpsNum * 2)));

  const handle = exp.cz_av1_enc_new(
    params.width,
    params.height,
    fpsNum,
    fpsDen,
    quantizer,
    speed,
    keyint,
  );
  if (!handle) return null;

  let seqHeader = new Uint8Array(0);
  const lenPtr = exp.cz_alloc(4);
  if (lenPtr) {
    const hdrPtr = exp.cz_av1_enc_container_seq_hdr(handle, lenPtr);
    if (hdrPtr) {
      const hdrLen = new DataView(exp.memory.buffer, lenPtr, 4).getUint32(0, true);
      if (hdrLen > 0) {
        seqHeader = new Uint8Array(hdrLen);
        seqHeader.set(new Uint8Array(exp.memory.buffer, hdrPtr, hdrLen));
        exp.cz_free(hdrPtr, hdrLen);
      }
    }
    exp.cz_free(lenPtr, 4);
  }

  const frameBytes = params.width * params.height * 4;
  let disposed = false;

  return {
    seqHeader,
    pushRgba(rgba) {
      if (disposed || rgba.byteLength < frameBytes) return -1;
      const ptr = exp.cz_alloc(frameBytes);
      if (!ptr) return -1;
      try {
        new Uint8Array(exp.memory.buffer, ptr, frameBytes).set(
          new Uint8Array(rgba.buffer, rgba.byteOffset, frameBytes),
        );
        return exp.cz_av1_enc_push_rgba!(handle, ptr, frameBytes);
      } finally {
        exp.cz_free(ptr, frameBytes);
      }
    },
    receivePacket() {
      if (disposed) return "eof";
      const outLenPtr = exp.cz_alloc(4);
      if (!outLenPtr) return null;
      let pktPtr = 0;
      let pktLen = 0;
      try {
        pktPtr = exp.cz_av1_enc_receive_packet!(handle, outLenPtr);
        if (!pktPtr) return null;
        pktLen = new DataView(exp.memory.buffer, outLenPtr, 4).getUint32(0, true);
        if (pktLen < 1) return null;
        const view = new Uint8Array(exp.memory.buffer, pktPtr, pktLen);
        const status = view[0];
        if (status === 1) return "need-more";
        if (status === 2) return "eof";
        if (status !== 0 || pktLen <= 10) return null;
        const isKey = view[1] === 1;
        const dv = new DataView(exp.memory.buffer, pktPtr + 2, 8);
        const frameNo = Number(dv.getBigUint64(0, true));
        const data = new Uint8Array(pktLen - 10);
        data.set(view.subarray(10));
        return { isKey, frameNo, data };
      } finally {
        exp.cz_free(outLenPtr, 4);
        if (pktPtr && pktLen) exp.cz_free(pktPtr, pktLen);
      }
    },
    flush() {
      if (!disposed) exp.cz_av1_enc_flush!(handle);
    },
    dispose() {
      if (!disposed) {
        disposed = true;
        exp.cz_av1_enc_free!(handle);
      }
    },
  };
}
