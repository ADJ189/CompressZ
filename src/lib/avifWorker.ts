/**
 * avifWorker.ts — Same-origin ('self') module worker for single-threaded AVIF WASM encoding.
 *
 * Loading `@jsquash/avif/codec/enc/avif_enc.js` inside our own same-origin module
 * worker avoids cross-origin pthread worker instantiation (`avif_enc_mt.worker.js`
 * on esm.sh), which fails Same-Origin Policy and CSP `worker-src` under COOP/COEP.
 */

import { probePagesProxy, toPagesCdnUrl } from "./cfCdn";
import { encodeAvifRustWasm, isAv1WasmAvailable } from "./wasm/av1Wasm";

export const JSQUASH_AVIF_ST_URL =
  "https://esm.sh/@jsquash/avif@1.3.0/codec/enc/avif_enc.js";

export const AVIF_DEFAULT_OPTIONS = {
  cqLevel: 33,
  cqAlphaLevel: -1,
  denoiseLevel: 0,
  tileColsLog2: 0,
  tileRowsLog2: 0,
  speed: 6,
  subsample: 1,
  chromaDeltaQ: false,
  sharpness: 0,
  tune: 0,
  enableSharpYUV: false,
} as const;

export interface AvifEncodeOptions {
  cqLevel?: number;
  speed?: number;
}

interface AvifWasmModule {
  encode: (
    data: Uint8Array | Uint8ClampedArray,
    width: number,
    height: number,
    options: Record<string, unknown>,
  ) => Uint8Array | ArrayBuffer | Promise<Uint8Array | ArrayBuffer>;
}

interface WorkerEncodeRequest {
  id: number;
  data: ArrayBuffer;
  width: number;
  height: number;
  cqLevel: number;
  speed: number;
  qualityUnit?: number;
  preferRust?: boolean;
}

let _modulePromise: Promise<AvifWasmModule> | null = null;

async function importAvifModule(): Promise<Record<string, unknown>> {
  try {
    return (await import(/* @vite-ignore */ JSQUASH_AVIF_ST_URL)) as Record<string, unknown>;
  } catch (err) {
    const proxyUrl = toPagesCdnUrl(JSQUASH_AVIF_ST_URL);
    if (proxyUrl && (await probePagesProxy(JSQUASH_AVIF_ST_URL))) {
      return (await import(/* @vite-ignore */ proxyUrl)) as Record<string, unknown>;
    }
    throw err;
  }
}

async function getAvifModule(): Promise<AvifWasmModule> {
  if (!_modulePromise) {
    _modulePromise = importAvifModule()
      .then(async (imported: Record<string, unknown>) => {
        const factory = imported?.default ?? imported;
        if (typeof factory === "function") {
          const mod = await (factory as (opts: { noInitialRun: boolean }) => Promise<AvifWasmModule>)({
            noInitialRun: true,
          });
          if (mod && typeof mod.encode === "function") {
            return mod;
          }
        }
        if (imported && typeof (imported as unknown as AvifWasmModule).encode === "function") {
          return imported as unknown as AvifWasmModule;
        }
        throw new Error("Single-threaded AVIF WASM module did not export encode()");
      })
      .catch((err) => {
        _modulePromise = null;
        throw err;
      });
  }
  return _modulePromise;
}

/** Encode raw RGBA pixels using the single-threaded AVIF WASM module and copy out of the WASM heap. */
export async function encodeAvifBuffer(
  pixels: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  options: AvifEncodeOptions = {},
): Promise<ArrayBuffer> {
  const mod = await getAvifModule();
  const raw = await mod.encode(pixels, width, height, {
    ...AVIF_DEFAULT_OPTIONS,
    cqLevel: options.cqLevel ?? AVIF_DEFAULT_OPTIONS.cqLevel,
    speed: options.speed ?? AVIF_DEFAULT_OPTIONS.speed,
  });
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  // Copy out of the WASM heap before transferring or wrapping in a Blob.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

if (
  typeof self !== "undefined" &&
  typeof (self as unknown as { document?: unknown }).document === "undefined"
) {
  self.onmessage = async (event: MessageEvent<WorkerEncodeRequest>) => {
    if (event.origin === "null") return;
    if (event.origin !== "") {
      if (event.origin !== self.location?.origin) return;
    }
    const { id, data, width, height, cqLevel, speed, qualityUnit, preferRust } = event.data;
    try {
      const pixels = new Uint8ClampedArray(data);
      let buffer: ArrayBuffer | null = null;
      if (preferRust) {
        if (!isAv1WasmAvailable()) {
          self.postMessage({ id, ok: false, error: "Rust AVIF encoder unavailable" });
          return;
        }
        const rustAvif = await encodeAvifRustWasm(pixels, width, height, qualityUnit ?? 0.7, speed);
        if (rustAvif && rustAvif.byteLength > 0) {
          if (
            rustAvif.byteOffset === 0 &&
            rustAvif.byteLength === rustAvif.buffer.byteLength &&
            rustAvif.buffer instanceof ArrayBuffer
          ) {
            buffer = rustAvif.buffer;
          } else {
            const copy = new Uint8Array(rustAvif.byteLength);
            copy.set(rustAvif);
            buffer = copy.buffer;
          }
        } else {
          // Reject instead of running @jsquash/avif inside the single-worker Rust slot,
          // so the caller dispatches `preferRust: false` to the concurrent worker pool.
          self.postMessage({ id, ok: false, error: "Rust AVIF encoder failed or returned empty output" });
          return;
        }
      }
      if (!buffer) {
        buffer = await encodeAvifBuffer(pixels, width, height, {
          cqLevel,
          speed,
        });
      }
      self.postMessage(
        { id, ok: true, buffer },
        { transfer: [buffer] } as StructuredSerializeOptions,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      self.postMessage({ id, ok: false, error: message });
    }
  };
}
