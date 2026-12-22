// FFmpeg.wasm singleton — loaded once per session, reused for all compressions.
// Uses multithreaded core when SharedArrayBuffer is available (requires COOP/COEP headers).

import { EngineError, cleanLogLines, engineFailure, toErrorMessage } from "./engineError";
import { beginEngineWarmup, endEngineWarmup, updateEngineWarmup } from "./engineWarmup";
import { resolveExecutionProfile } from "./settings";
import { fetchViaPagesOrCdn, importCdnModule } from "./cfCdn";
import { createTrustedWorkerBlobUrl } from "./trustedTypesGuard";
import { clearDetectedFfmpegEncoders, setDetectedFfmpegEncoders } from "./hardwareProbe";
import { isAbortError, throwIfAborted } from "./types";

const FFMPEG_PKG = "https://esm.sh/@ffmpeg/ffmpeg@0.12.10";
const FFMPEG_UTIL = "https://esm.sh/@ffmpeg/util@0.12.2";
const CORE_ST = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/esm";
const CORE_MT = "https://cdn.jsdelivr.net/npm/@ffmpeg/core-mt@0.12.6/dist/esm";

// `@ffmpeg/ffmpeg` spawns its own module Worker from
// `new URL("./worker.js", import.meta.url)`. Inside the esm.sh bundle that
// resolves to `https://esm.sh/@ffmpeg/ffmpeg@0.12.10/es2022/worker.js`, a URL
// that (a) 404s and (b) is cross-origin, and browsers refuse to construct a
// Worker from another origin. `classWorkerURL` overrides that URL, but the
// worker is not self-contained: it imports `./const.js` and `./errors.js`
// relatively. Some browsers (notably WebKit) refuse to load cross-origin
// module specifiers inside a blob: Worker. Concurrently fetch the worker and
// its dependencies, inline them into a single self-contained script with no
// external imports, and hand the loader a same-origin blob URL.
const FFMPEG_CLASS_ESM =
  "https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.10/dist/esm";

async function fetchBlobUrlViaPagesOrCdn(
  url: string,
  mimeType: string,
  injectWorkerTrustedTypes = false,
): Promise<string> {
  const res = await fetchViaPagesOrCdn(url);
  if (!res.ok) {
    throw new EngineError(
      `Could not download FFmpeg asset "${url}" (HTTP ${res.status})`,
      "ffmpeg",
    );
  }
  const bytes = await res.arrayBuffer();
  if (injectWorkerTrustedTypes) {
    return createTrustedWorkerBlobUrl(bytes, mimeType);
  }
  return URL.createObjectURL(new Blob([bytes], { type: mimeType }));
}

async function classWorkerURL(): Promise<string> {
  const [workerRes, constRes, errorsRes] = await Promise.all([
    fetchViaPagesOrCdn(`${FFMPEG_CLASS_ESM}/worker.js`),
    fetchViaPagesOrCdn(`${FFMPEG_CLASS_ESM}/const.js`),
    fetchViaPagesOrCdn(`${FFMPEG_CLASS_ESM}/errors.js`),
  ]);

  const responses = [
    { name: "worker.js", res: workerRes, url: `${FFMPEG_CLASS_ESM}/worker.js` },
    { name: "const.js", res: constRes, url: `${FFMPEG_CLASS_ESM}/const.js` },
    { name: "errors.js", res: errorsRes, url: `${FFMPEG_CLASS_ESM}/errors.js` },
  ];
  const failed = responses.find((r) => !r.res.ok);
  if (failed) {
    throw new EngineError(
      `Could not download the FFmpeg worker runtime asset "${failed.name}" from ${failed.url} (HTTP ${failed.res.status})`,
      "ffmpeg",
    );
  }

  let source = await workerRes.text();
  const constCode = await constRes.text();
  const errorsCode = await errorsRes.text();

  const constImportRe = /import\s*\{[^}]*\}\s*from\s*['"][^'"]*const\.js['"];?/;
  const errorsImportRe = /import\s*\{[^}]*\}\s*from\s*['"][^'"]*errors\.js['"];?/;
  if (!constImportRe.test(source) || !errorsImportRe.test(source)) {
    throw new EngineError(
      "FFmpeg worker shim format changed upstream (expected const.js/errors.js imports).",
      "ffmpeg",
    );
  }
  source = source
    .replace(constImportRe, "")
    .replace(errorsImportRe, "");
  if (/\bfrom\s*['"]\.\/[^'"]+['"]/.test(source)) {
    throw new EngineError(
      "FFmpeg worker shim contains unexpected relative ESM imports after inlining.",
      "ffmpeg",
    );
  }

  const inlinedConst = constCode.replace(/export\s+/g, "");
  const inlinedErrors = errorsCode.replace(/export\s+/g, "");
  const inlinedWorker = `${inlinedConst}\n${inlinedErrors}\n${source}`;

  return URL.createObjectURL(
    new Blob([inlinedWorker], { type: "text/javascript" }),
  );
}

let _instance: unknown = null;
let _loading: Promise<unknown> | null = null;
let _hasMT = false;
let _mtFailed = false;
let _activeJobs = 0;
let _cachedEncoders: Set<string> | null = null;
const _terminated = new WeakSet<object>();

function terminateAndResetFFmpeg(ff: unknown): void {
  if (ff && typeof ff === "object") {
    if (_terminated.has(ff)) return;
    _terminated.add(ff);
  }
  try {
    (ff as { terminate?: () => void })?.terminate?.();
  } catch {
    // ignore termination errors
  }
  if (ff === _instance) {
    _instance = null;
    _hasMT = false;
    _cachedEncoders = null;
    clearDetectedFfmpegEncoders();
    _lastProgressHandler = null;
  }
}

export function isFFmpegInstanceLive(ff: unknown): boolean {
  return Boolean(ff) && typeof ff === "object" && !_terminated.has(ff as object) && ff === _instance;
}

function wantMultithreadedFFmpeg(): boolean {
  return (
    typeof crossOriginIsolated !== "undefined" &&
    crossOriginIsolated &&
    resolveExecutionProfile().ffmpegThreaded
  );
}

/**
 * Terminate a loaded FFmpeg worker when its threading mode no longer matches
 * the active settings and no job is running, so the next job reloads cleanly.
 * Returns true if an active worker was reset.
 */
export function resetFFmpegWorkerIfIdle(): boolean {
  if (!_instance || _loading || _activeJobs > 0) return false;
  const wantMT = wantMultithreadedFFmpeg();
  const mismatch = (_hasMT && !wantMT) || (!_hasMT && wantMT && !_mtFailed);
  if (!mismatch) return false;
  try {
    (_instance as { terminate?: () => void }).terminate?.();
  } catch {
    // ignore termination errors
  }
  _instance = null;
  _hasMT = false;
  _cachedEncoders = null;
  clearDetectedFfmpegEncoders();
  _lastProgressHandler = null;
  return true;
}

export async function getFFmpeg(): Promise<unknown> {
  if (_loading) return _loading;
  if (_instance) {
    const wantMT = wantMultithreadedFFmpeg();
    const mismatch = (_hasMT && !wantMT) || (!_hasMT && wantMT && !_mtFailed);
    if (!mismatch || _activeJobs > 0) {
      return _instance;
    }
    resetFFmpegWorkerIfIdle();
  }

  _loading = (async () => {
    beginEngineWarmup("ffmpeg", "Fetching FFmpeg.wasm controller…", 10);
    try {
      const [{ FFmpeg }] = await Promise.all([
        importCdnModule<any>(FFMPEG_PKG, { probeUrl: `${FFMPEG_CLASS_ESM}/worker.js` }),
      ]);

      let ff = new FFmpeg();
      updateEngineWarmup("ffmpeg", 28, "Preparing FFmpeg worker script…");
      const workerBlob = await classWorkerURL();

      const tryLoadCore = async (
        targetFf: InstanceType<typeof FFmpeg>,
        multiThread: boolean,
      ): Promise<boolean> => {
        const coreURLs: string[] = [];
        try {
          updateEngineWarmup(
            "ffmpeg",
            52,
            multiThread ? "Fetching FFmpeg multi-threaded WASM core…" : "Fetching FFmpeg WASM core…",
          );
          const base = multiThread ? CORE_MT : CORE_ST;
          const fetches = [
            fetchBlobUrlViaPagesOrCdn(`${base}/ffmpeg-core.js`, "text/javascript"),
            fetchBlobUrlViaPagesOrCdn(`${base}/ffmpeg-core.wasm`, "application/wasm"),
            ...(multiThread
              ? [
                  // Do not pass injectWorkerTrustedTypes=true until ffmpeg-core.worker.js
                  // has a verified SHA-256 pin in CDN_ASSET_PINS and is loaded via
                  // fetchVerifiedCdnBytes() (createTrustedWorkerBlobUrl precondition).
                  fetchBlobUrlViaPagesOrCdn(`${base}/ffmpeg-core.worker.js`, "text/javascript", false),
                ]
              : []),
          ];
          const urls = await Promise.allSettled(fetches);
          for (const result of urls) {
            if (result.status === "fulfilled") coreURLs.push(result.value);
          }
          for (const result of urls) {
            if (result.status === "rejected") throw result.reason;
          }
          updateEngineWarmup("ffmpeg", 82, "Initializing FFmpeg WASM core…");
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              targetFf.load({
                classWorkerURL: workerBlob,
                coreURL: coreURLs[0],
                wasmURL: coreURLs[1],
                ...(multiThread && coreURLs[2] ? { workerURL: coreURLs[2] } : {}),
              }),
              new Promise<never>((_, reject) => {
                timer = setTimeout(
                  () => reject(new EngineError("FFmpeg initialization timed out", "ffmpeg")),
                  120_000,
                );
              }),
            ]);
          } finally {
            clearTimeout(timer);
          }
          return true;
        } finally {
          for (const url of coreURLs) URL.revokeObjectURL(url);
        }
      };

      const wantMT = wantMultithreadedFFmpeg();

      try {
        if (wantMT) {
          try {
            await tryLoadCore(ff, true);
            _hasMT = true;
            _mtFailed = false;
          } catch (mtErr) {
            console.warn("[ffmpeg] core-mt failed, falling back to single-threaded core:", mtErr);
            _mtFailed = true;
            try {
              ff.terminate();
            } catch {
              // ignore termination failure on timed-out instance
            }
            ff = new FFmpeg();
            await tryLoadCore(ff, false);
            _hasMT = false;
          }
        } else {
          await tryLoadCore(ff, false);
          _hasMT = false;
        }
      } catch (error) {
        ff.terminate();
        if (error instanceof EngineError) throw error;
        throw new EngineError(
          `FFmpeg could not be initialised: ${toErrorMessage(error, "core failed to start")}`,
          "ffmpeg",
        );
      } finally {
        URL.revokeObjectURL(workerBlob);
      }

      _instance = ff;
      return ff;
    } finally {
      endEngineWarmup("ffmpeg");
      _loading = null;
    }
  })();

  return _loading;
}

// ── Command execution with a real failure reason ───────────────
// `@ffmpeg/ffmpeg` resolves `exec()` with the process exit status; it does not
// reject on a non-zero status. Every caller used to ignore that number, so a
// failed command silently produced a missing or zero-byte output file and the
// UI reported an unrelated "file not found". This wrapper captures the
// command's log (bounded) and throws an EngineError that names the cause.
const FFMPEG_LOG_LIMIT = 200;

export async function ffExec(
  ff: any,
  args: string[],
  task = "finish the media operation",
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const lines: string[] = [];
  const onLog = ({ message }: { message: string }) => {
    lines.push(message);
    if (lines.length > FFMPEG_LOG_LIMIT) {
      lines.splice(0, lines.length - FFMPEG_LOG_LIMIT);
    }
  };
  ff.on("log", onLog);

  let exitCode: number | undefined;
  let aborted = false;
  let rejectAbort: ((reason: unknown) => void) | null = null;
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        rejectAbort = reject;
      })
    : null;
  const onAbort = () => {
    aborted = true;
    terminateAndResetFFmpeg(ff);
    rejectAbort?.(new DOMException("Operation cancelled", "AbortError"));
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const execPromise = Promise.resolve().then(() =>
      signal ? ff.exec(args, -1, { signal }) : ff.exec(args),
    );
    if (abortPromise) {
      // Prevent unhandled rejection if the underlying exec rejects after terminate/abort wins the race.
      execPromise.catch(() => {});
      exitCode = await Promise.race([execPromise, abortPromise]);
    } else {
      exitCode = await execPromise;
    }
  } catch (err) {
    if (aborted || isAbortError(err) || signal?.aborted) {
      throwIfAborted(signal);
      throw err;
    }
    throw new EngineError(
      `FFmpeg could not ${task}: ${toErrorMessage(err, "the FFmpeg worker stopped unexpectedly")}`,
      "ffmpeg",
      { log: cleanLogLines(lines.join("\n")) },
    );
  } finally {
    signal?.removeEventListener("abort", onAbort);
    ff.off("log", onLog);
  }

  throwIfAborted(signal);
  if (typeof exitCode === "number" && exitCode !== 0) {
    throw engineFailure("ffmpeg", task, {
      exitCode,
      output: lines.join("\n"),
      fallback: "FFmpeg exited without a diagnostic",
    });
  }
}

// ── Serialised jobs + guaranteed temp-file cleanup ──────────────// Every FFmpeg-backed tool writes fixed names ("input.gif", "vin.mp4", ...)
// into the one shared in-memory filesystem. The page-level "Compress all"
// loops are sequential, but a per-card Compress button (or Compress-all
// while a card job is running) could still start two jobs at once — they'd
// overwrite each other's files and progress handler. Also, any exception
// mid-job skipped the deleteFile() calls at the end of each function, so the
// input (potentially hundreds of MB) stayed in wasm memory until reload.
// ffJob() queues jobs one at a time and, in `finally`, removes whatever files
// the job left behind in the FS root.
let _jobQueue: Promise<unknown> = Promise.resolve();

export function ffJob<T>(job: () => Promise<T>): Promise<T> {
  const run = _jobQueue.then(async () => {
    const ff = (await getFFmpeg()) as any;
    const listFiles = async (): Promise<string[]> => {
      try {
        const nodes: { name: string; isDir: boolean }[] = await ff.listDir("/");
        return nodes.filter((n) => !n.isDir).map((n) => n.name);
      } catch {
        return [];
      }
    };
    const before = new Set(await listFiles());
    _activeJobs++;
    try {
      return await job();
    } finally {
      _activeJobs = Math.max(0, _activeJobs - 1);
      if (!_terminated.has(ff)) {
        for (const name of await listFiles()) {
          if (!before.has(name)) await ff.deleteFile(name).catch(() => {});
        }
      }
    }
  });
  _jobQueue = run.catch(() => {});
  return run;
}

export async function ffFetch(file: File | Blob | string): Promise<Uint8Array> {
  if (typeof Blob !== "undefined" && file instanceof Blob) {
    return new Uint8Array(await file.arrayBuffer());
  }
  const { fetchFile } = await importCdnModule<any>(FFMPEG_UTIL);
  return fetchFile(file);
}

/**
 * Mount a File via FFmpeg WORKERFS when available so inputs are read directly
 * via `File.slice()` without duplicating the whole file into Emscripten MEMFS.
 * Falls back transparently to `ffFetch` + `writeFile` when `mount` is absent.
 */
export async function ffMountInput(
  ff: any,
  file: File,
  fallbackPrefix = "in",
  minWorkerFsBytes = 0,
): Promise<{ inputPath: string; cleanup: () => Promise<void> }> {
  if (
    file.size >= minWorkerFsBytes &&
    typeof ff?.createDir === "function" &&
    typeof ff?.mount === "function" &&
    typeof ff?.unmount === "function"
  ) {
    const mountDir = `/work_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    try {
      await ff.createDir(mountDir);
      await ff.mount("WORKERFS", { files: [file] }, mountDir);
      return {
        inputPath: `${mountDir}/${file.name}`,
        cleanup: async () => {
          if (_terminated.has(ff)) return;
          await ff.unmount(mountDir).catch(() => {});
          if (typeof ff.deleteDir === "function") {
            await ff.deleteDir(mountDir).catch(() => {});
          }
        },
      };
    } catch {
      await ff.unmount(mountDir).catch(() => {});
      if (typeof ff.deleteDir === "function") {
        await ff.deleteDir(mountDir).catch(() => {});
      }
    }
  }

  const ext = file.name.match(/\.[^.]+$/)?.[0] ?? ".bin";
  const fallbackName = `${fallbackPrefix}${ext}`;
  await ff.writeFile(fallbackName, await ffFetch(file));
  return {
    inputPath: fallbackName,
    cleanup: async () => {
      if (_terminated.has(ff)) return;
      await ff.deleteFile(fallbackName).catch(() => {});
    },
  };
}

export function ffHasMT(): boolean {
  return _hasMT;
}

/**
 * Parse FFmpeg `-hide_banner -encoders` log output into a set of encoder names.
 * Pure helper so unit tests can verify parsing without loading FFmpeg.wasm.
 */
export function parseFfmpegEncoders(lines: readonly string[]): Set<string> {
  const encoders = new Set<string>();
  const re = /^\s*[VASFXBD.]{6}\s+([a-zA-Z0-9_.-]+)\s+/;
  for (const line of lines) {
    const m = line.match(re);
    if (m && m[1] && m[1] !== "=") encoders.add(m[1]);
  }
  return encoders;
}

export interface FFmpegCommandLike {
  exec(args: string[]): Promise<number>;
  on?(event: "log", listener: (e: { message: string }) => void): void;
  off?(event: "log", listener: (e: { message: string }) => void): void;
}

/**
 * Probe and cache the set of compiled encoders in the loaded FFmpeg.wasm core.
 * Uses the single-log-listener swap pattern so listeners never leak.
 * Only caches successful probes so transient failures are retried next call.
 */
export async function getFFmpegEncoders(ff: FFmpegCommandLike): Promise<Set<string>> {
  if (_cachedEncoders) return _cachedEncoders;
  const lines: string[] = [];
  const onLog = ({ message }: { message: string }) => {
    lines.push(message);
  };
  ff.on?.("log", onLog);
  let exitCode = -1;
  let threw = false;
  try {
    exitCode = await ff.exec(["-hide_banner", "-encoders"]);
  } catch {
    threw = true;
  } finally {
    ff.off?.("log", onLog);
  }
  const parsed = parseFfmpegEncoders(lines);
  if (!threw && exitCode === 0 && parsed.size > 0) {
    _cachedEncoders = parsed;
    setDetectedFfmpegEncoders(_cachedEncoders);
  }
  return parsed;
}

/** Check whether the loaded FFmpeg.wasm core includes a specific encoder name. */
export async function hasFFmpegEncoder(
  ff: FFmpegCommandLike,
  encoderName: string,
): Promise<boolean> {
  const encoders = await getFFmpegEncoders(ff);
  return encoders.has(encoderName);
}

/** Choose the best available AV1 encoder compiled into FFmpeg.wasm, or null if none. */
export async function pickFfmpegAv1Encoder(
  ff: FFmpegCommandLike,
): Promise<"libsvtav1" | "libaom-av1" | "librav1e" | null> {
  const encoders = await getFFmpegEncoders(ff);
  if (encoders.has("libsvtav1")) return "libsvtav1";
  if (encoders.has("libaom-av1")) return "libaom-av1";
  if (encoders.has("librav1e")) return "librav1e";
  return null;
}

// ── Progress handler management ────────────────────────────────
// The FFmpeg instance is a session-wide singleton reused across every
// compress call. Each call used to attach a fresh 'progress' listener via
// ff.on(...) without ever removing the previous one, so listeners piled up
// over a session — later files' progress events fired the callbacks of
// every prior (already-finished) file too, and the handler count grew
// without bound. setProgressHandler swaps out the single active listener.
let _lastProgressHandler: ((e: { progress: number }) => void) | null = null;

export function setProgressHandler(
  ff: any,
  handler: (e: { progress: number }) => void,
) {
  if (_lastProgressHandler) ff.off("progress", _lastProgressHandler);
  _lastProgressHandler = handler;
  ff.on("progress", handler);
}
