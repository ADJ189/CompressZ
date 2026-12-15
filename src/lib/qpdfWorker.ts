/**
 * qpdfWorker.ts — Same-origin ('self') module worker for QPDF WebAssembly.
 *
 * Keeps CPU-heavy AES-256 PDF encryption and XREF repair off the main UI
 * thread. Loads version-locked QPDF assets lazily from jsDelivr with Cache API
 * persistence (`compressz-engines-v1`).
 */

import { blobUrlFromVerifiedBytes, fetchVerifiedCdnBytes } from "./cdnIntegrity";
import { importCdnModule } from "./cfCdn";

export const QPDF_ESM_URL =
  "https://cdn.jsdelivr.net/npm/@neslinesli93/qpdf-wasm@0.3.0/+esm";
export const QPDF_WASM_URL =
  "https://cdn.jsdelivr.net/npm/@neslinesli93/qpdf-wasm@0.3.0/dist/qpdf.wasm";

interface QpdfModuleLike {
  FS: {
    writeFile: (name: string, data: Uint8Array) => void;
    readFile: (name: string) => Uint8Array;
    unlink: (name: string) => void;
  };
  callMain: (args: string[]) => number;
  print?: (text: string) => void;
  printErr?: (text: string) => void;
}

const sink = {
  out: (_text: string) => {},
  err: (_text: string) => {},
};

let _qpdfPromise: Promise<QpdfModuleLike> | null = null;

async function getWorkerQpdf(): Promise<QpdfModuleLike> {
  if (_qpdfPromise) return _qpdfPromise;
  _qpdfPromise = (async () => {
    let blobUrlToRevoke: string | null = null;
    try {
      const bytes = await fetchVerifiedCdnBytes(QPDF_WASM_URL);
      blobUrlToRevoke = blobUrlFromVerifiedBytes(bytes, "application/wasm");
      const wasmUrl = blobUrlToRevoke;

      const mod = await importCdnModule<{
        default?: (opts: Record<string, unknown>) => Promise<QpdfModuleLike>;
      }>(QPDF_ESM_URL, { probeUrl: QPDF_WASM_URL });
      const initQpdf = mod.default ?? (mod as unknown as (opts: Record<string, unknown>) => Promise<QpdfModuleLike>);
      if (typeof initQpdf !== "function") {
        throw new Error("QPDF module does not export an initializer function");
      }

      // eslint-disable-next-line no-console -- capture bound stdout/stderr during init
      const origLog = console.log;
      const origErr = console.error;
      // eslint-disable-next-line no-console -- capture bound stdout/stderr during init
      console.log = (...d: unknown[]) => sink.out(d.map(String).join(" "));
      console.error = (...d: unknown[]) => sink.err(d.map(String).join(" "));
      try {
        return await initQpdf({
          locateFile: () => wasmUrl,
          noInitialRun: true,
          print: (t: string) => sink.out(t),
          printErr: (t: string) => sink.err(t),
        });
      } finally {
        // eslint-disable-next-line no-console -- restore console
        console.log = origLog;
        console.error = origErr;
      }
    } catch (err) {
      _qpdfPromise = null;
      throw err;
    } finally {
      if (blobUrlToRevoke) URL.revokeObjectURL(blobUrlToRevoke);
    }
  })();
  return _qpdfPromise;
}

if (
  typeof self !== "undefined" &&
  typeof (self as unknown as { document?: unknown }).document === "undefined"
) {
  self.onmessage = async (
    ev: MessageEvent<{
      id: number;
      args: string[];
      inputFiles: Array<{ name: string; data: ArrayBuffer }>;
    }>,
  ) => {
    if (ev.origin === "null") return;
    if (ev.origin !== "") {
      if (ev.origin !== self.location?.origin) return;
    }
    const { id, args, inputFiles } = ev.data;
    try {
      const qpdf = await getWorkerQpdf();
      for (const f of inputFiles) {
        qpdf.FS.writeFile(f.name, new Uint8Array(f.data));
      }

      let stdout = "";
      let stderr = "";
      sink.out = (t) => { stdout += `${t}\n`; };
      sink.err = (t) => { stderr += `${t}\n`; };

      const prevOut = qpdf.print;
      const prevErr = qpdf.printErr;
      if (typeof prevOut === "function") qpdf.print = (t) => sink.out(t);
      if (typeof prevErr === "function") qpdf.printErr = (t) => sink.err(t);

      let exitCode: number;
      // eslint-disable-next-line no-console -- capture qpdf diagnostics
      const origLog = console.log;
      const origErr = console.error;
      try {
        // eslint-disable-next-line no-console -- capture qpdf diagnostics
        console.log = (...d: unknown[]) => { stdout += `${d.map(String).join(" ")}\n`; };
        console.error = (...d: unknown[]) => { stderr += `${d.map(String).join(" ")}\n`; };
        exitCode = qpdf.callMain([...args]);
      } catch (err) {
        exitCode = (err as { status?: number })?.status ?? 1;
      } finally {
        // eslint-disable-next-line no-console -- restore console
        console.log = origLog;
        console.error = origErr;
        sink.out = () => {};
        sink.err = () => {};
        if (typeof prevOut === "function") qpdf.print = prevOut;
        if (typeof prevErr === "function") qpdf.printErr = prevErr;
      }

      const outputFiles: Array<{ name: string; data: ArrayBuffer }> = [];
      const outTarget = args[args.length - 1];
      if (typeof outTarget === "string" && outTarget.length > 0 && !outTarget.startsWith("-")) {
        try {
          const raw = qpdf.FS.readFile(outTarget);
          const copy = new Uint8Array(raw.byteLength);
          copy.set(raw);
          outputFiles.push({ name: outTarget, data: copy.buffer });
        } catch {
          // output not written
        }
      }

      for (const f of inputFiles) {
        try { qpdf.FS.unlink(f.name); } catch { /* ignore */ }
      }
      try { qpdf.FS.unlink(outTarget); } catch { /* ignore */ }

      const transfers = outputFiles.map((f) => f.data);
      self.postMessage(
        { id, ok: true, outputFiles, stdout: stdout + stderr, exitCode },
        { transfer: transfers },
      );
    } catch (err) {
      self.postMessage({
        id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}
