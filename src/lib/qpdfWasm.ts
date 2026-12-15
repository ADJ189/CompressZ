/**
 * qpdfWasm.ts — Singleton loader for QPDF WebAssembly.
 *
 * Provides PDF 2.0 AES-256 (R=6) encryption, legacy PDF decryption,
 * xref reconstruction, linearization, and corruption repair.
 * Lazy loaded on demand using version-locked audited ESM and WASM assets.
 */

import { EngineError } from "./engineError";
import { importCdnModule } from "./cfCdn";
import { blobUrlFromVerifiedBytes, fetchVerifiedCdnBytes } from "./cdnIntegrity";

let _qpdfModule: any = null;
let _loadPromise: Promise<any> | null = null;

/**
 * Emscripten binds `print` / `printErr` when the module is created, so the
 * callbacks must exist up front and delegate through this mutable sink.
 * Reassigning `qpdf.print` after init never reaches the already-bound callers.
 */
const sink = {
  out: (_text: string) => {},
  err: (_text: string) => {},
};

export const QPDF_ESM_URL =
  "https://cdn.jsdelivr.net/npm/@neslinesli93/qpdf-wasm@0.3.0/+esm";
export const QPDF_WASM_URL =
  "https://cdn.jsdelivr.net/npm/@neslinesli93/qpdf-wasm@0.3.0/dist/qpdf.wasm";

export interface QpdfStatus {
  loaded: boolean;
  loading: boolean;
}

export function isQpdfLoaded(): boolean {
  return _qpdfModule !== null;
}

export function resetQpdfForTesting(): void {
  _qpdfModule = null;
  _loadPromise = null;
}

export function setQpdfInstance(instance: any): void {
  _qpdfModule = instance;
}

/**
 * Lazy load QPDF WebAssembly module with version-locked audited assets.
 */
export async function getQpdf(customLoader?: () => Promise<any>): Promise<any> {
  if (_qpdfModule) return _qpdfModule;
  if (_loadPromise) return _loadPromise;

  _loadPromise = (async () => {
    try {
      if (customLoader) {
        _qpdfModule = await customLoader();
        return _qpdfModule;
      }

      // Check if pre-configured on window in development/test harnesses only
      if (
        (import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV &&
        typeof window !== "undefined" &&
        (window as any).qpdfModule
      ) {
        _qpdfModule = (window as any).qpdfModule;
        return _qpdfModule;
      }

      const verifiedWasmBytes = await fetchVerifiedCdnBytes(QPDF_WASM_URL);
      const wasmBlobUrl = blobUrlFromVerifiedBytes(verifiedWasmBytes, "application/wasm");
      try {
        // Load version-locked ESM module
        const mod = await importCdnModule<any>(QPDF_ESM_URL, { probeUrl: QPDF_WASM_URL });
        const initQpdf = mod.default || mod;
        if (typeof initQpdf !== "function") {
          throw new Error("QPDF module does not export an initializer function");
        }
        // This build captures `console.log.bind(console)` /
        // `console.error.bind(console)` when the factory runs, and never reads
        // the `print`/`printErr` options. Bridge console across init so the
        // bound references point at our sink for the rest of the session.
        // eslint-disable-next-line no-console -- deliberate: capture qpdf's bound stdout sink
        const originalConsoleLog = console.log;
        const originalConsoleError = console.error;
        // eslint-disable-next-line no-console -- deliberate: capture qpdf's bound stdout sink
        console.log = (...data: unknown[]) => sink.out(data.map(String).join(" "));
        console.error = (...data: unknown[]) => sink.err(data.map(String).join(" "));
        try {
          _qpdfModule = await initQpdf({
            locateFile: () => wasmBlobUrl,
            noInitialRun: true,
            print: (text: string) => sink.out(text),
            printErr: (text: string) => sink.err(text),
          });
        } finally {
          // eslint-disable-next-line no-console -- deliberate: restore the app's console
          console.log = originalConsoleLog;
          console.error = originalConsoleError;
        }
        return _qpdfModule;
      } finally {
        URL.revokeObjectURL(wasmBlobUrl);
      }
    } catch (err: any) {
      _loadPromise = null;
      throw new EngineError(
        `Failed to load QPDF module: ${err?.message || err}`,
        "qpdf",
      );
    }
  })();

  return _loadPromise;
}

let _qpdfQueue: Promise<unknown> = Promise.resolve();

/**
 * Serialized job queue for QPDF executions. Guarantees that concurrent
 * operations (repair, password protect, extract) never collide in the shared
 * WASM virtual filesystem or mutate global stdout sinks simultaneously.
 */
export function qpdfJob<T>(job: () => Promise<T>): Promise<T> {
  const run = _qpdfQueue.then(job);
  _qpdfQueue = run.catch(() => {});
  return run;
}

let _qpdfWorker: Worker | null = null;
let _qpdfWorkerJobId = 1;
const _qpdfPending = new Map<
  number,
  {
    resolve: (res: {
      outputFiles: { name: string; data: Uint8Array }[];
      stdout: string;
      exitCode: number;
    }) => void;
    reject: (err: Error) => void;
  }
>();

function getOrCreateQpdfWorker(): Worker {
  if (_qpdfWorker) return _qpdfWorker;
  const worker = new Worker(new URL("./qpdfWorker.ts", import.meta.url), {
    type: "module",
  });
  worker.onmessage = (
    ev: MessageEvent<
      | {
          id: number;
          ok: true;
          outputFiles: Array<{ name: string; data: ArrayBuffer }>;
          stdout: string;
          exitCode: number;
        }
      | { id: number; ok: false; error: string }
    >,
  ) => {
    const job = _qpdfPending.get(ev.data.id);
    if (!job) return;
    _qpdfPending.delete(ev.data.id);
    if (ev.data.ok) {
      job.resolve({
        outputFiles: ev.data.outputFiles.map((f) => ({
          name: f.name,
          data: new Uint8Array(f.data),
        })),
        stdout: ev.data.stdout,
        exitCode: ev.data.exitCode,
      });
    } else {
      job.reject(new EngineError(ev.data.error || "QPDF worker failed", "qpdf"));
    }
  };
  worker.onerror = (ev) => {
    const err = new EngineError(ev.message || "QPDF worker crashed", "qpdf");
    if (_qpdfWorker) {
      try { _qpdfWorker.terminate(); } catch { /* ignore */ }
      _qpdfWorker = null;
    }
    for (const job of _qpdfPending.values()) job.reject(err);
    _qpdfPending.clear();
  };
  _qpdfWorker = worker;
  return worker;
}

/**
 * Run QPDF command inside an off-thread Web Worker when available (falling
 * back to in-process WASM when injected for tests or when Worker is absent).
 */
export async function runQpdfCommand(
  args: string[],
  inputFiles: { name: string; data: Uint8Array }[],
): Promise<{
  outputFiles: { name: string; data: Uint8Array }[];
  stdout: string;
  exitCode: number;
}> {
  return qpdfJob(async () => {
    const hasPreloaded =
      Boolean(_qpdfModule) ||
      (typeof window !== "undefined" && Boolean((window as any).qpdfModule));

    if (!hasPreloaded && typeof Worker !== "undefined") {
      let worker: Worker | null = null;
      try {
        worker = getOrCreateQpdfWorker();
      } catch (initErr) {
        console.warn("[qpdf] Worker creation failed, falling back to main thread:", initErr);
      }
      if (worker) {
        const id = _qpdfWorkerJobId++;
        const cloned = inputFiles.map((f) => {
          const copy = new Uint8Array(f.data.byteLength);
          copy.set(f.data);
          return { name: f.name, data: copy.buffer };
        });
        const transfers = cloned.map((f) => f.data);
        try {
          return await new Promise((resolve, reject) => {
            _qpdfPending.set(id, { resolve, reject });
            worker.postMessage({ id, args, inputFiles: cloned }, transfers);
          });
        } catch (workerErr) {
          // Only fall back to the main thread if the worker crashed/failed to initialize,
          // never re-run deterministic QPDF errors (bad password, corrupt file, etc.) on UI thread.
          if (_qpdfWorker !== null) {
            throw workerErr;
          }
          console.warn("[qpdf] Worker crashed, retrying on main thread:", workerErr);
        }
      }
    }

    const qpdf = await getQpdf();

    // Write input files to WASM memory virtual FS
    for (const f of inputFiles) {
      qpdf.FS.writeFile(f.name, f.data);
    }

    let stdout = "";
    let stderr = "";
    sink.out = (text: string) => {
      stdout += text + "\n";
    };
    sink.err = (text: string) => {
      stderr += text + "\n";
    };

    // Modules created by getQpdf() are already bound to `sink`. Modules injected
    // via setQpdfInstance()/window never saw our init options, so patch the
    // instance properties too for the duration of this call.
    const previousOut = qpdf.print;
    const previousErr = qpdf.printErr;
    if (typeof previousOut === "function") qpdf.print = (text: string) => sink.out(text);
    if (typeof previousErr === "function") qpdf.printErr = (text: string) => sink.err(text);

    let exitCode: number;
    const originalConsoleError = console.error;
    // eslint-disable-next-line no-console -- deliberate: capture qpdf's stdout during callMain
    const originalConsoleLog = console.log;
    try {
      // qpdf-wasm 0.3.0 snapshots Emscripten's print/printErr before the init
      // options are read, so its diagnostics go straight to console.*. The call
      // is synchronous, so capturing here is race-free — and without it the
      // reason a repair failed is lost to a stray console entry.
      console.error = (...data: unknown[]) => {
        stderr += data.map((d) => String(d)).join(" ") + "\n";
      };
      // eslint-disable-next-line no-console -- deliberate: capture qpdf's stdout during callMain
      console.log = (...data: unknown[]) => {
        stdout += data.map((d) => String(d)).join(" ") + "\n";
      };
      exitCode = qpdf.callMain([...args]);
    } catch (err: any) {
      exitCode = err?.status ?? 1;
    } finally {
      console.error = originalConsoleError;
      // eslint-disable-next-line no-console -- deliberate: restore the app's console
      console.log = originalConsoleLog;
      sink.out = () => {};
      sink.err = () => {};
      if (typeof previousOut === "function") qpdf.print = previousOut;
      if (typeof previousErr === "function") qpdf.printErr = previousErr;
    }

    // Read output files
    const outputFiles: { name: string; data: Uint8Array }[] = [];
    const outTarget = args[args.length - 1];

    if (typeof outTarget === "string" && outTarget.length > 0 && !outTarget.startsWith("-")) {
      try {
        const data = qpdf.FS.readFile(outTarget);
        outputFiles.push({ name: outTarget, data });
      } catch {
        // Target might not have been written if error occurred
      }
    }

    // Cleanup virtual files
    for (const f of inputFiles) {
      try {
        qpdf.FS.unlink(f.name);
      } catch {
        // Ignore cleanup error
      }
    }
    try {
      qpdf.FS.unlink(outTarget);
    } catch {
      // Ignore cleanup error
    }

    return {
      outputFiles,
      stdout: stdout + stderr,
      exitCode,
    };
  });
}
