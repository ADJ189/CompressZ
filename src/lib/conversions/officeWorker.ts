/**
 * officeWorker.ts — Same-origin `'self'` module Web Worker for `compressz_office.wasm.gz`.
 *
 * Runs pure-Rust Typst/office2pdf OOXML → vector PDF conversions off the main thread
 * with SHA-256 verified WASM loading and explicit linear-memory cleanup.
 */
import {
  fetchAndInstantiateTrusted,
  gunzipBytes,
  instantiateVerifiedWasm,
} from "../wasm/verifiedWasm";
import type { WorkerReply } from "../codecs/workerBridge";

export type OfficeFormatCode = 1 | 2 | 3; // 1=docx, 2=xlsx, 3=pptx

export interface CompresszOfficeExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  cz_alloc: (len: number) => number;
  cz_free: (ptr: number, len: number) => void;
  cz_office_register_font: (fontPtr: number, fontLen: number) => number;
  cz_office_clear_fonts: () => void;
  cz_office_to_pdf: (
    formatCode: number,
    inPtr: number,
    inLen: number,
    outLenPtr: number,
  ) => number;
}

const OFFICE_WASM_URL = "/wasm/compressz_office.wasm.gz" as const;
const MAX_OFFICE_WASM_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;

let _exportsSync: CompresszOfficeExports | null = null;
let _exportsPromise: Promise<CompresszOfficeExports | null> | null = null;

export function createOfficeWasmImports(
  getMemory: () => WebAssembly.Memory | null,
): WebAssembly.Imports {
  const objs: unknown[] = [undefined, null, true, false];
  const addObj = (v: unknown): number => {
    objs.push(v);
    return objs.length - 1;
  };
  const decodeStr = (ptr: number, len: number): string => {
    const mem = getMemory();
    if (!mem) return "WASM error";
    return new TextDecoder().decode(new Uint8Array(mem.buffer, ptr, len));
  };

  return {
    __wbindgen_externref_xform__: {
      __wbindgen_externref_statics_end: () => 0,
      __wbindgen_externref_table_grow: () => 0,
      __wbindgen_externref_table_set_null: () => {},
    },
    __wbindgen_placeholder__: new Proxy(
      {},
      {
        get(_target, prop) {
          const key = String(prop);
          if (key === "__wbindgen_object_drop_ref") {
            return (idx: number) => {
              objs[idx] = undefined;
            };
          }
          if (key === "__wbindgen_object_clone_ref") {
            return (idx: number) => addObj(objs[idx]);
          }
          if (key === "__wbindgen_describe") {
            return () => {};
          }
          if (key.startsWith("__wbg___wbindgen_is_undefined")) {
            return (idx: number) => (objs[idx] === undefined ? 1 : 0);
          }
          if (key.startsWith("__wbg___wbindgen_throw")) {
            return (ptr: number, len: number) => {
              throw new Error(decodeStr(ptr, len));
            };
          }
          if (key.startsWith("__wbg_static_accessor_")) {
            return () => addObj(globalThis);
          }
          if (key.startsWith("__wbg_performance_")) {
            return () => addObj(globalThis.performance);
          }
          if (key.startsWith("__wbg_now_")) {
            return (objIdx: number) => {
              const target = objs[objIdx] as { now?: () => number } | undefined;
              if (target && typeof target.now === "function") {
                return target.now();
              }
              return Date.now();
            };
          }
          if (key.startsWith("__wbg_getRandomValues_")) {
            return (_ctx: number, ptr: number, len: number) => {
              const mem = getMemory();
              if (!mem) return;
              const view = new Uint8Array(mem.buffer, ptr, len);
              globalThis.crypto.getRandomValues(view);
            };
          }
          return () => 0;
        },
      },
    ),
  };
}

export async function initOfficeWasmFromBytes(
  bytes: BufferSource,
  gzipped = false,
): Promise<CompresszOfficeExports | null> {
  const raw =
    bytes instanceof ArrayBuffer
      ? new Uint8Array(bytes)
      : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const wasmBytes =
    gzipped || (raw[0] === 0x1f && raw[1] === 0x8b)
      ? await gunzipBytes(raw)
      : raw;

  const exp = await instantiateVerifiedWasm<CompresszOfficeExports>(
    wasmBytes as Uint8Array<ArrayBuffer>,
    {
      maxBytes: MAX_OFFICE_WASM_UNCOMPRESSED_BYTES,
      allowUnlistedDigest: true,
      imports: createOfficeWasmImports,
    },
  );
  if (exp) {
    _exportsSync = exp;
    _exportsPromise = Promise.resolve(exp);
  }
  return exp;
}

export function getOfficeWasmSync(): CompresszOfficeExports | null {
  return _exportsSync;
}

export function resetOfficeWasmModuleForTesting(): void {
  _exportsSync = null;
  _exportsPromise = null;
}

export async function getOfficeWasm(): Promise<CompresszOfficeExports | null> {
  if (_exportsSync) return _exportsSync;
  if (_exportsPromise) return _exportsPromise;
  if (typeof WebAssembly === "undefined" || typeof fetch !== "function") {
    return null;
  }

  _exportsPromise = (async () => {
    const exp = await fetchAndInstantiateTrusted<CompresszOfficeExports>(
      OFFICE_WASM_URL,
      {
        gzip: true,
        maxBytes: MAX_OFFICE_WASM_UNCOMPRESSED_BYTES,
        imports: createOfficeWasmImports,
      },
    );
    if (exp) {
      _exportsSync = exp;
    } else {
      _exportsPromise = null;
    }
    return exp;
  })();
  return _exportsPromise;
}

export interface OfficeWasmConversionOutput {
  buffer: ArrayBuffer;
  warnings: string[];
}

function decodeOfficeSuccessPayload(payload: Uint8Array): OfficeWasmConversionOutput {
  if (payload.byteLength < 8) {
    throw new Error("Office WASM returned a truncated output header.");
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const pdfLen = view.getUint32(0, true);
  const pdfEnd = 4 + pdfLen;
  if (pdfEnd + 4 > payload.byteLength) {
    throw new Error("Office WASM returned a truncated PDF payload.");
  }
  const pdfCopy = new Uint8Array(pdfLen);
  pdfCopy.set(payload.subarray(4, pdfEnd));

  const warningCount = view.getUint32(pdfEnd, true);
  let pos = pdfEnd + 4;
  const decoder = new TextDecoder();
  const warnings: string[] = [];
  for (let i = 0; i < warningCount; i++) {
    if (pos + 4 > payload.byteLength) {
      throw new Error("Office WASM returned a truncated warning header.");
    }
    const wLen = view.getUint32(pos, true);
    pos += 4;
    if (pos + wLen > payload.byteLength) {
      throw new Error("Office WASM returned a truncated warning message.");
    }
    warnings.push(decoder.decode(payload.subarray(pos, pos + wLen)));
    pos += wLen;
  }

  return { buffer: pdfCopy.buffer, warnings };
}

export async function convertOfficeBytesViaWasm(
  inputBytes: Uint8Array,
  formatCode: OfficeFormatCode,
): Promise<OfficeWasmConversionOutput> {
  const exp = await getOfficeWasm();
  if (!exp) {
    throw new Error("Self-hosted Rust/Typst Office WASM failed integrity check or could not be loaded.");
  }
  if (inputBytes.byteLength === 0) {
    throw new Error("Input office document is empty.");
  }

  let inPtr = 0;
  let outLenPtr = 0;
  let outPtr = 0;
  let outLen = 0;

  try {
    inPtr = exp.cz_alloc(inputBytes.byteLength);
    outLenPtr = exp.cz_alloc(4);
    if (!inPtr || !outLenPtr) {
      throw new Error("Office WASM linear-memory allocation failed.");
    }
    new Uint8Array(exp.memory.buffer, inPtr, inputBytes.byteLength).set(inputBytes);

    outPtr = exp.cz_office_to_pdf(
      formatCode,
      inPtr,
      inputBytes.byteLength,
      outLenPtr,
    );
    if (!outPtr) {
      throw new Error("Office WASM returned null buffer.");
    }

    outLen = new DataView(exp.memory.buffer, outLenPtr, 4).getUint32(0, true);
    if (outLen < 1) {
      throw new Error("Office WASM returned an empty status buffer.");
    }

    const view = new Uint8Array(exp.memory.buffer, outPtr, outLen);
    const status = view[0];
    const payload = view.subarray(1);
    if (status !== 0) {
      const msg = new TextDecoder().decode(payload) || "Office WASM conversion error";
      throw new Error(msg);
    }

    return decodeOfficeSuccessPayload(payload);
  } finally {
    if (inPtr) exp.cz_free(inPtr, inputBytes.byteLength);
    if (outLenPtr) exp.cz_free(outLenPtr, 4);
    if (outPtr && outLen) exp.cz_free(outPtr, outLen);
  }
}

interface OfficeWorkerRequest {
  id: number;
  buffer: ArrayBuffer;
  formatCode: OfficeFormatCode;
}

const isDedicatedWorker =
  typeof document === "undefined" &&
  typeof self !== "undefined" &&
  typeof (self as unknown as { postMessage?: unknown }).postMessage === "function";

if (isDedicatedWorker) {
  const workerScope = self as unknown as {
    onmessage: ((event: MessageEvent<OfficeWorkerRequest>) => void) | null;
    postMessage: (message: WorkerReply, transfer?: Transferable[]) => void;
  };
  workerScope.onmessage = (event: MessageEvent<OfficeWorkerRequest>) => {
    void (async () => {
      const { id, buffer, formatCode } = event.data;
      try {
        const result = await convertOfficeBytesViaWasm(
          new Uint8Array(buffer),
          formatCode,
        );
        workerScope.postMessage(
          {
            id,
            ok: true,
            buffer: result.buffer,
            ...(result.warnings.length > 0 ? { warnings: result.warnings } : {}),
          },
          [result.buffer],
        );
      } catch (err) {
        workerScope.postMessage({
          id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
  };
}
