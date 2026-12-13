/**
 * jxlWorker.ts — Same-origin ('self') module worker for single-threaded JPEG XL WASM encoding/decoding.
 *
 * Loading `@jsquash/jxl` single-threaded codec scripts inside a same-origin module worker
 * avoids cross-origin pthread worker failures under COOP/COEP and CSP `worker-src`.
 */

import { probePagesProxy, toPagesCdnUrl } from "../cfCdn";

export const JSQUASH_JXL_ENC_URL =
  "https://esm.sh/@jsquash/jxl@1.3.0/codec/enc/jxl_enc.js";
export const JSQUASH_JXL_DEC_URL =
  "https://esm.sh/@jsquash/jxl@1.3.0/codec/dec/jxl_dec.js";

export interface JxlEncodeOptions {
  quality?: number; // 0..100
  effort?: number; // 1..9 (default 7)
  lossless?: boolean;
}

interface JxlEncModule {
  encode: (
    data: Uint8Array | Uint8ClampedArray,
    width: number,
    height: number,
    options: Record<string, unknown>,
  ) => Uint8Array | ArrayBuffer | Promise<Uint8Array | ArrayBuffer>;
}

interface JxlDecModule {
  decode: (data: Uint8Array) => ImageData | Promise<ImageData>;
}

interface WorkerRequest {
  id: number;
  op: "encode" | "decode";
  data: ArrayBuffer;
  width?: number;
  height?: number;
  quality?: number;
  effort?: number;
  lossless?: boolean;
}

let _encPromise: Promise<JxlEncModule> | null = null;
let _decPromise: Promise<JxlDecModule> | null = null;
let _encRetry = 0;
let _decRetry = 0;

async function importWithPagesFallback(url: string): Promise<Record<string, unknown>> {
  try {
    return (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
  } catch (err) {
    const proxyUrl = toPagesCdnUrl(url);
    if (proxyUrl && (await probePagesProxy(url))) {
      return (await import(/* @vite-ignore */ proxyUrl)) as Record<string, unknown>;
    }
    throw err;
  }
}

async function getEncModule(): Promise<JxlEncModule> {
  if (!_encPromise) {
    const url = _encRetry === 0 ? JSQUASH_JXL_ENC_URL : `${JSQUASH_JXL_ENC_URL}?retry=${_encRetry}`;
    _encPromise = importWithPagesFallback(url)
      .then(async (imported: Record<string, unknown>) => {
        const factory = imported?.default ?? imported;
        if (typeof factory === "function") {
          const mod = await (factory as (opts: { noInitialRun: boolean }) => Promise<JxlEncModule>)({
            noInitialRun: true,
          });
          if (mod && typeof mod.encode === "function") return mod;
        }
        if (imported && typeof (imported as unknown as JxlEncModule).encode === "function") {
          return imported as unknown as JxlEncModule;
        }
        throw new Error("JXL WASM encoder did not export encode()");
      })
      .catch((err) => {
        _encPromise = null;
        _encRetry += 1;
        throw err;
      });
  }
  return _encPromise;
}

async function getDecModule(): Promise<JxlDecModule> {
  if (!_decPromise) {
    const url = _decRetry === 0 ? JSQUASH_JXL_DEC_URL : `${JSQUASH_JXL_DEC_URL}?retry=${_decRetry}`;
    _decPromise = importWithPagesFallback(url)
      .then(async (imported: Record<string, unknown>) => {
        const factory = imported?.default ?? imported;
        if (typeof factory === "function") {
          const mod = await (factory as (opts: { noInitialRun: boolean }) => Promise<JxlDecModule>)({
            noInitialRun: true,
          });
          if (mod && typeof mod.decode === "function") return mod;
        }
        if (imported && typeof (imported as unknown as JxlDecModule).decode === "function") {
          return imported as unknown as JxlDecModule;
        }
        throw new Error("JXL WASM decoder did not export decode()");
      })
      .catch((err) => {
        _decPromise = null;
        _decRetry += 1;
        throw err;
      });
  }
  return _decPromise;
}

export async function encodeJxlBuffer(
  pixels: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  options: JxlEncodeOptions = {},
): Promise<ArrayBuffer> {
  const mod = await getEncModule();
  const quality = Math.max(1, Math.min(100, Math.round(options.quality ?? 75)));
  const effort = Math.max(1, Math.min(9, Math.round(options.effort ?? 7)));
  const raw = await mod.encode(pixels, width, height, {
    effort,
    quality,
    progressive: false,
    epf: -1,
    lossyPalette: false,
    decodingSpeedTier: 0,
    photonNoiseIso: 0,
    lossyModular: false,
    lossless: Boolean(options.lossless),
  });
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export async function decodeJxlBuffer(
  jxlBytes: Uint8Array,
): Promise<{ data: ArrayBuffer; width: number; height: number }> {
  const mod = await getDecModule();
  const img = await mod.decode(jxlBytes);
  const copy = new Uint8ClampedArray(img.data.byteLength);
  copy.set(img.data);
  return { data: copy.buffer, width: img.width, height: img.height };
}

if (
  typeof self !== "undefined" &&
  typeof (self as unknown as { document?: unknown }).document === "undefined"
) {
  self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
    if (event.origin === "null") return;
    if (event.origin !== "") {
      if (event.origin !== self.location?.origin) return;
    }
    const req = event.data;
    try {
      if (req.op === "encode") {
        const buffer = await encodeJxlBuffer(
          new Uint8ClampedArray(req.data),
          req.width ?? 0,
          req.height ?? 0,
          {
            quality: req.quality,
            effort: req.effort,
            lossless: req.lossless,
          },
        );
        self.postMessage(
          { id: req.id, ok: true, buffer },
          { transfer: [buffer] } as StructuredSerializeOptions,
        );
      } else {
        const decoded = await decodeJxlBuffer(new Uint8Array(req.data));
        self.postMessage(
          {
            id: req.id,
            ok: true,
            buffer: decoded.data,
            width: decoded.width,
            height: decoded.height,
          },
          { transfer: [decoded.data] } as StructuredSerializeOptions,
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      self.postMessage({ id: req.id, ok: false, error: message });
    }
  };
}
