/**
 * officeWasm.ts — Self-hosted Rust/Typst WASM Office → PDF engine bridge.
 *
 * Replaces the unbacked LibreOffice WASM stub with CompressZ's pure-Rust
 * `compressz-office` (`office2pdf` + Typst) module (`/wasm/compressz_office.wasm.gz`),
 * executed inside a same-origin `'self'` module Web Worker (`officeWorker.ts`)
 * with SHA-256 verification and automatic fallback support.
 */

import { createWorkerBridge } from "../codecs/workerBridge";
import {
  convertOfficeBytesViaWasm,
  getOfficeWasmSync,
  initOfficeWasmFromBytes,
  resetOfficeWasmModuleForTesting,
  type OfficeFormatCode,
} from "./officeWorker";

export { initOfficeWasmFromBytes };

export interface OfficeWasmStatus {
  loaded: boolean;
  loading: boolean;
  error: string | null;
  downloadProgress: number;
  stage: string;
}

const _status: OfficeWasmStatus = {
  loaded: false,
  loading: false,
  error: null,
  downloadProgress: 0,
  stage: "Idle",
};

const runOfficeWorkerJob = createWorkerBridge(
  () => new Worker(new URL("./officeWorker.ts", import.meta.url), { type: "module" }),
  "Office WASM",
);

export function isOfficeWasmLoaded(): boolean {
  return _status.loaded || getOfficeWasmSync() !== null;
}

export function getOfficeWasmStatus(): OfficeWasmStatus {
  return {
    ..._status,
    loaded: isOfficeWasmLoaded(),
  };
}

export function resetOfficeWasmForTesting(): void {
  resetOfficeWasmModuleForTesting();
  _status.loaded = false;
  _status.loading = false;
  _status.error = null;
  _status.downloadProgress = 0;
  _status.stage = "Idle";
}

/**
 * Returns whether the self-hosted Rust/Typst Office WASM engine can run in this runtime.
 */
export function isOfficeWasmAvailable(): boolean {
  return typeof WebAssembly !== "undefined";
}

function resolveOfficeFormatCode(
  inputExt: string,
  targetExt: string,
): OfficeFormatCode {
  const cleanIn = inputExt.replace(/^\./, "").toLowerCase();
  const cleanOut = targetExt.replace(/^\./, "").toLowerCase();
  if (cleanOut !== "pdf") {
    throw new Error(`Office WASM only supports PDF output (requested: .${cleanOut}).`);
  }
  if (cleanIn === "docx") return 1;
  if (cleanIn === "xlsx") return 2;
  if (cleanIn === "pptx") return 3;
  throw new Error(`Unsupported Office WASM input format: .${cleanIn}`);
}

/**
 * Convert an OOXML document (`.docx`, `.xlsx`, `.pptx`) to a vector PDF
 * using `compressz_office.wasm.gz` off the main thread.
 */
export async function convertWithOfficeWasm(
  fileOrBytes: File | Uint8Array,
  inputExt: string,
  targetExt: string,
  onProgress?: (pct: number, stage: string) => void,
): Promise<Uint8Array> {
  const formatCode = resolveOfficeFormatCode(inputExt, targetExt);

  _status.loading = true;
  _status.error = null;
  _status.downloadProgress = 10;
  _status.stage = "Loading Rust/Typst Office WASM...";
  onProgress?.(10, _status.stage);

  try {
    const inputBytes =
      fileOrBytes instanceof Uint8Array
        ? fileOrBytes
        : new Uint8Array(await fileOrBytes.arrayBuffer());

    _status.downloadProgress = 35;
    _status.stage = "Converting document to vector PDF...";
    onProgress?.(35, _status.stage);

    let pdfBuffer: ArrayBuffer;
    if (typeof Worker !== "undefined") {
      try {
        const copy = new Uint8Array(inputBytes.byteLength);
        copy.set(inputBytes);
        const res = await runOfficeWorkerJob(
          { buffer: copy.buffer, formatCode },
          [copy.buffer],
        );
        pdfBuffer = res.buffer;
      } catch {
        // Fallback to in-thread verified WASM if module Workers are blocked
        pdfBuffer = await convertOfficeBytesViaWasm(inputBytes, formatCode);
      }
    } else {
      pdfBuffer = await convertOfficeBytesViaWasm(inputBytes, formatCode);
    }

    _status.loaded = true;
    _status.loading = false;
    _status.downloadProgress = 100;
    _status.stage = "Ready";
    onProgress?.(100, "Done");
    return new Uint8Array(pdfBuffer);
  } catch (err: unknown) {
    _status.loading = false;
    _status.error = err instanceof Error ? err.message : "Office WASM conversion failed";
    _status.stage = "Error";
    throw new Error(`[Office WASM] ${_status.error}`, { cause: err });
  }
}
