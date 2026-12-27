/**
 * officeWorker.ts — Same-origin `'self'` module Web Worker for `compressz_office.wasm.gz`.
 *
 * Runs pure-Rust Typst/office2pdf OOXML → vector PDF conversions off the main thread
 * with SHA-256 verified WASM loading and explicit linear-memory cleanup.
 */
import { WASM_RAW_SHA256 } from "../wasm/wasmChecksums";
import {
  createWasmShimImports,
  fetchAndInstantiateTrusted,
  gunzipBytes,
  instantiateVerifiedWasm,
} from "../wasm/verifiedWasm";
import type { WorkerReply } from "../codecs/workerBridge";

export type OfficeFormatCode = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8; // 1=docx, 2=xlsx, 3=pptx, 4=odt, 5=ods, 6=odp, 7=rtf, 8=epub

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

export const createOfficeWasmImports = createWasmShimImports;

export async function initOfficeWasmFromBytes(
  bytes: BufferSource,
  gzipped = false,
  expectedSha256: string | undefined = WASM_RAW_SHA256[OFFICE_WASM_URL],
): Promise<CompresszOfficeExports | null> {
  const raw =
    bytes instanceof ArrayBuffer
      ? new Uint8Array(bytes)
      : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const wasmBytes =
    gzipped || (raw[0] === 0x1f && raw[1] === 0x8b)
      ? await gunzipBytes(raw, MAX_OFFICE_WASM_UNCOMPRESSED_BYTES)
      : raw;

  const exp = await instantiateVerifiedWasm<CompresszOfficeExports>(
    wasmBytes as Uint8Array<ArrayBuffer>,
    {
      maxBytes: MAX_OFFICE_WASM_UNCOMPRESSED_BYTES,
      expectedSha256,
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
    if (event.origin === "null") return;
    if (event.origin !== "") {
      if (event.origin !== self.location?.origin) return;
    }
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
