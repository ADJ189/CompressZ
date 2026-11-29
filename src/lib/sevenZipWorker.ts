/**
 * sevenZipWorker.ts — Same-origin ('self') module worker for CDN-hosted 7z-wasm.
 *
 * Zero binaries are hosted in the repository: `7zz.es6.js` and `7zz.wasm` are
 * fetched lazily from jsDelivr on first use, cached in CacheStorage
 * (`compressz-engines-v1`), and instantiated inside this same-origin module
 * worker using a `blob:` URL for the WASM binary.
 */

export const SEVENZIP_ESM_URL =
  "https://cdn.jsdelivr.net/npm/7z-wasm@1.2.0/7zz.es6.js";
export const SEVENZIP_WASM_URL =
  "https://cdn.jsdelivr.net/npm/7z-wasm@1.2.0/7zz.wasm";

export interface SevenZipFsLike {
  mkdir: (path: string) => void;
  writeFile: (path: string, data: Uint8Array) => void;
  readFile: (path: string) => Uint8Array;
  unlink: (path: string) => void;
  rmdir: (path: string) => void;
  readdir: (path: string) => string[];
  stat: (path: string) => { mode: number };
  isDir: (mode: number) => boolean;
  isFile: (mode: number) => boolean;
}

export interface SevenZipModuleLike {
  FS: SevenZipFsLike;
  callMain: (args: string[]) => number;
}

const ENGINE_CACHE_NAME = "compressz-engines-v1";
let _modulePromise: Promise<SevenZipModuleLike> | null = null;
const _logSink = {
  out: (_line: string) => {},
  err: (_line: string) => {},
};

async function fetchCachedWasmBlobUrl(): Promise<string> {
  let response: Response | undefined;
  if (typeof caches !== "undefined") {
    try {
      const cache = await caches.open(ENGINE_CACHE_NAME);
      response = (await cache.match(SEVENZIP_WASM_URL)) ?? undefined;
      if (!response) {
        const net = await fetch(SEVENZIP_WASM_URL);
        if (!net.ok) {
          throw new Error(`Failed to fetch 7zz.wasm (HTTP ${net.status})`);
        }
        await cache.put(SEVENZIP_WASM_URL, net.clone());
        response = net;
      }
    } catch {
      // Fall through to direct fetch when Cache API is blocked/unavailable
    }
  }

  if (!response) {
    const net = await fetch(SEVENZIP_WASM_URL);
    if (!net.ok) {
      throw new Error(`Failed to fetch 7zz.wasm (HTTP ${net.status})`);
    }
    response = net;
  }

  const bytes = await response.arrayBuffer();
  return URL.createObjectURL(new Blob([bytes], { type: "application/wasm" }));
}

export async function getSevenZipModule(): Promise<SevenZipModuleLike> {
  if (_modulePromise) return _modulePromise;
  _modulePromise = (async () => {
    const wasmBlobUrl = await fetchCachedWasmBlobUrl();
    try {
      const imported = (await import(/* @vite-ignore */ SEVENZIP_ESM_URL)) as {
        default?: (opts: Record<string, unknown>) => Promise<SevenZipModuleLike>;
      };
      const factory = imported?.default ?? (imported as unknown as (opts: Record<string, unknown>) => Promise<SevenZipModuleLike>);
      if (typeof factory !== "function") {
        throw new Error("7z-wasm ESM bundle did not export a factory function.");
      }
      return await factory({
        noInitialRun: true,
        locateFile: (path: string) => (path.endsWith(".wasm") ? wasmBlobUrl : path),
        print: (text: string) => _logSink.out(text),
        printErr: (text: string) => _logSink.err(text),
      });
    } catch (err) {
      _modulePromise = null;
      throw err;
    } finally {
      URL.revokeObjectURL(wasmBlobUrl);
    }
  })();
  return _modulePromise;
}

function sanitizePath(raw: string): string {
  let safe = raw.replace(/^[a-zA-Z]:[\\/]/, "").replace(/^[\\/]+/, "");
  safe = safe
    .split(/[\\/]/)
    .filter((part) => part !== ".." && part !== "." && part.length > 0)
    .join("/");
  return safe || "file";
}

function ensureDirTree(fs: SevenZipFsLike, dirPath: string): void {
  const parts = dirPath.split("/").filter(Boolean);
  let cur = "";
  for (const part of parts) {
    cur += `/${part}`;
    try {
      fs.mkdir(cur);
    } catch {
      // Directory already exists
    }
  }
}

function removeTree(fs: SevenZipFsLike, path: string): void {
  try {
    const st = fs.stat(path);
    if (fs.isDir(st.mode)) {
      for (const entry of fs.readdir(path)) {
        if (entry === "." || entry === "..") continue;
        removeTree(fs, `${path}/${entry}`);
      }
      fs.rmdir(path);
    } else {
      fs.unlink(path);
    }
  } catch {
    // Ignore cleanup errors
  }
}

function collectFiles(
  fs: SevenZipFsLike,
  rootDir: string,
  relPrefix = "",
  maxEntries = 10_000,
  maxTotalBytes = 256 * 1024 * 1024,
  state?: { count: number; bytes: number },
): Array<{ name: string; data: Uint8Array }> {
  const tracker = state ?? { count: 0, bytes: 0 };
  const out: Array<{ name: string; data: Uint8Array }> = [];
  for (const entry of fs.readdir(rootDir)) {
    if (entry === "." || entry === "..") continue;
    const full = `${rootDir}/${entry}`;
    const rel = relPrefix ? `${relPrefix}/${entry}` : entry;
    const st = fs.stat(full);
    if (fs.isDir(st.mode)) {
      out.push(...collectFiles(fs, full, rel, maxEntries, maxTotalBytes, tracker));
    } else if (fs.isFile(st.mode)) {
      tracker.count++;
      if (tracker.count > maxEntries) {
        throw new Error(`Archive exceeds maximum entry limit (${maxEntries}).`);
      }
      const raw = fs.readFile(full);
      tracker.bytes += raw.byteLength;
      if (tracker.bytes > maxTotalBytes) {
        throw new Error(
          `Extracted archive exceeds ${Math.round(maxTotalBytes / (1024 * 1024))} MB browser safety limit.`,
        );
      }
      const copy = new Uint8Array(raw.byteLength);
      copy.set(raw);
      out.push({ name: sanitizePath(rel), data: copy });
    }
  }
  return out;
}

export interface SevenZipPackRequest {
  op: "pack";
  args: string[];
  archivePath: string;
  files: Array<{ name: string; data: ArrayBuffer }>;
}

export interface SevenZipExtractRequest {
  op: "extract";
  archiveName: string;
  archiveBytes: ArrayBuffer;
  password?: string;
  maxTotalBytes?: number;
}

export async function executeSevenZipRequest(
  mod: SevenZipModuleLike,
  req: SevenZipPackRequest | SevenZipExtractRequest,
): Promise<{
  ok: true;
  archiveBytes?: ArrayBuffer;
  files?: Array<{ name: string; data: ArrayBuffer }>;
  logs: string[];
}> {
  const logs: string[] = [];
  _logSink.out = (s) => {
    if (logs.length < 150) logs.push(s);
  };
  _logSink.err = (s) => {
    if (logs.length < 150) logs.push(s);
  };

  const fs = mod.FS;
  if (req.op === "pack") {
    const inRoot = "/in";
    ensureDirTree(fs, inRoot);
    try {
      for (const f of req.files) {
        const clean = sanitizePath(f.name);
        const full = `${inRoot}/${clean}`;
        const slash = full.lastIndexOf("/");
        if (slash > 0) ensureDirTree(fs, full.slice(0, slash));
        fs.writeFile(full, new Uint8Array(f.data));
      }
      const exitCode = mod.callMain(req.args);
      if (exitCode !== 0) {
        throw new Error(`7-Zip pack exited with code ${exitCode}.`);
      }
      const outRaw = fs.readFile(req.archivePath);
      const copy = new Uint8Array(outRaw.byteLength);
      copy.set(outRaw);
      return { ok: true, archiveBytes: copy.buffer, logs };
    } finally {
      _logSink.out = () => {};
      _logSink.err = () => {};
      removeTree(fs, inRoot);
      try {
        fs.unlink(req.archivePath);
      } catch {
        // ignore
      }
    }
  } else {
    const archivePath = `/${sanitizePath(req.archiveName)}`;
    const outRoot = "/out";
    ensureDirTree(fs, outRoot);
    try {
      fs.writeFile(archivePath, new Uint8Array(req.archiveBytes));
      const args = [
        "x",
        archivePath,
        `-o${outRoot}`,
        "-y",
        ...(req.password ? [`-p${req.password}`] : ["-p"]),
      ];
      const exitCode = mod.callMain(args);
      if (exitCode !== 0) {
        throw new Error(`7-Zip extraction exited with code ${exitCode}.`);
      }
      const extracted = collectFiles(
        fs,
        outRoot,
        "",
        10_000,
        req.maxTotalBytes ?? 256 * 1024 * 1024,
      );
      return {
        ok: true,
        files: extracted.map((f) => ({ name: f.name, data: f.data.buffer as ArrayBuffer })),
        logs,
      };
    } finally {
      _logSink.out = () => {};
      _logSink.err = () => {};
      removeTree(fs, outRoot);
      try {
        fs.unlink(archivePath);
      } catch {
        // ignore
      }
    }
  }
}

if (
  typeof self !== "undefined" &&
  typeof (self as unknown as { document?: unknown }).document === "undefined"
) {
  self.onmessage = async (
    event: MessageEvent<{ id: number; payload: SevenZipPackRequest | SevenZipExtractRequest }>,
  ) => {
    const { id, payload } = event.data;
    try {
      const mod = await getSevenZipModule();
      const result = await executeSevenZipRequest(mod, payload);
      const transfers: Transferable[] = [];
      if (result.archiveBytes) transfers.push(result.archiveBytes);
      if (result.files) {
        for (const f of result.files) transfers.push(f.data);
      }
      self.postMessage({ id, ...result }, { transfer: transfers });
    } catch (err) {
      self.postMessage({
        id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}
