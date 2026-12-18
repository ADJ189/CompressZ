/**
 * officeWasm.ts — Self-hosted Rust/Typst WASM Office → PDF engine bridge.
 *
 * Replaces the unbacked LibreOffice WASM stub with CompressZ's pure-Rust
 * `compressz-office` (`office2pdf` + Typst) module (`/wasm/compressz_office.wasm.gz`),
 * executed inside a same-origin `'self'` module Web Worker (`officeWorker.ts`)
 * with SHA-256 verification and automatic fallback support.
 */

import { createWorkerBridge, WorkerUnavailableError } from "../codecs/workerBridge";
import type { EngineWarning } from "../types";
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
let _activeOfficeJobs = 0;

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
  _activeOfficeJobs = 0;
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
  if (cleanIn === "odt") return 4;
  if (cleanIn === "ods") return 5;
  if (cleanIn === "odp") return 6;
  if (cleanIn === "rtf") return 7;
  if (cleanIn === "epub") return 8;
  throw new Error(`Unsupported Office WASM input format: .${cleanIn}`);
}

export interface OfficeWasmDetailedResult {
  pdf: Uint8Array;
  warnings: EngineWarning[];
}

function buildOfficeWasmWarnings(rawWarnings: string[]): EngineWarning[] {
  if (rawWarnings.length === 0) return [];
  return [
    {
      code: "office-wasm-partial",
      engine: "office-wasm",
      severity: "warn",
      message: `Typst Office WASM converted the document with ${rawWarnings.length} compatibility notice${rawWarnings.length === 1 ? "" : "s"}.`,
      detail: rawWarnings.join("\n"),
    },
  ];
}

/**
 * Convert an OOXML document (`.docx`, `.xlsx`, `.pptx`) to a vector PDF
 * using `compressz_office.wasm.gz` off the main thread when Workers can run,
 * returning both the PDF bytes and any non-fatal conversion notices.
 */
export async function convertWithOfficeWasmDetailed(
  fileOrBytes: File | Uint8Array,
  inputExt: string,
  targetExt: string,
  onProgress?: (pct: number, stage: string) => void,
): Promise<OfficeWasmDetailedResult> {
  const formatCode = resolveOfficeFormatCode(inputExt, targetExt);

  _activeOfficeJobs += 1;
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
    let rawWarnings: string[] = [];
    if (typeof Worker !== "undefined") {
      try {
        const copy = new Uint8Array(inputBytes.byteLength);
        copy.set(inputBytes);
        const res = await runOfficeWorkerJob(
          { buffer: copy.buffer, formatCode },
          [copy.buffer],
        );
        pdfBuffer = res.buffer;
        rawWarnings = res.warnings ?? [];
      } catch (workerErr) {
        if (!(workerErr instanceof WorkerUnavailableError)) {
          throw workerErr;
        }
        // Fallback to in-thread verified WASM only when the Worker cannot start or run
        const direct = await convertOfficeBytesViaWasm(inputBytes, formatCode);
        pdfBuffer = direct.buffer;
        rawWarnings = direct.warnings;
      }
    } else {
      const direct = await convertOfficeBytesViaWasm(inputBytes, formatCode);
      pdfBuffer = direct.buffer;
      rawWarnings = direct.warnings;
    }

    _status.loaded = true;
    _status.downloadProgress = 100;
    _status.stage = "Ready";
    onProgress?.(100, "Done");
    return {
      pdf: new Uint8Array(pdfBuffer),
      warnings: buildOfficeWasmWarnings(rawWarnings),
    };
  } catch (err: unknown) {
    _status.error = err instanceof Error ? err.message : "Office WASM conversion failed";
    _status.stage = "Error";
    throw new Error(`[Office WASM] ${_status.error}`, { cause: err });
  } finally {
    _activeOfficeJobs = Math.max(0, _activeOfficeJobs - 1);
    _status.loading = _activeOfficeJobs > 0;
  }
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
  const { pdf } = await convertWithOfficeWasmDetailed(
    fileOrBytes,
    inputExt,
    targetExt,
    onProgress,
  );
  return pdf;
}
