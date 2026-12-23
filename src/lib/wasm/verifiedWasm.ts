/**
 * verifiedWasm.ts — Integrity-verified loader for self-hosted CompressZ WASM modules.
 *
 * Every `.wasm` (or gzipped `.wasm.gz`) binary fetched from `'self'` `/wasm/*` or
 * injected in Node tests is validated for the WebAssembly magic/version header and
 * verified against the compile-time SHA-256 allowlist (`wasmChecksums.ts`) before
 * `WebAssembly.instantiate` is invoked.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { supportsWasmSimd } from "../browserProfile";
import { WASM_RAW_SHA256, WASM_SHA256, type TrustedWasmUrl } from "./wasmChecksums";

const ENGINE_CACHE_NAME = "compressz-engines-v1";

const DEFAULT_MAX_SELF_HOSTED_WASM_BYTES = 16 * 1024 * 1024;
const TRUSTED_WASM_DIGESTS = new Set<string>(Object.values(WASM_SHA256));

export function createWasmShimImports(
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
            return (arg0: number, arg1: number, arg2?: number) => {
              const mem = getMemory();
              if (!mem) return;
              const ptr = typeof arg2 === "number" ? arg1 : arg0;
              const len = typeof arg2 === "number" ? arg2 : arg1;
              if (len > 0 && ptr >= 0 && ptr + len <= mem.buffer.byteLength) {
                globalThis.crypto.getRandomValues(new Uint8Array(mem.buffer, ptr, len));
              }
            };
          }
          return () => 0;
        },
      },
    ),
  };
}

export interface VerifyWasmOptions {
  expectedSha256?: string;
  maxBytes?: number;
  imports?: WebAssembly.Imports | ((getMemory: () => WebAssembly.Memory | null) => WebAssembly.Imports);
  allowUnlistedDigest?: boolean;
}

function toUint8Array(bytes: BufferSource): Uint8Array {
  if (bytes instanceof ArrayBuffer) {
    return new Uint8Array(bytes);
  }
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function hasWasmHeader(view: Uint8Array, maxBytes: number): boolean {
  return (
    view.byteLength >= 8 &&
    view.byteLength <= maxBytes &&
    view[0] === 0x00 &&
    view[1] === 0x61 &&
    view[2] === 0x73 &&
    view[3] === 0x6d &&
    view[4] === 0x01 &&
    view[5] === 0x00 &&
    view[6] === 0x00 &&
    view[7] === 0x00
  );
}

function bytesToHex(digest: Uint8Array): string {
  let out = "";
  for (let i = 0; i < digest.length; i++) {
    out += digest[i].toString(16).padStart(2, "0");
  }
  return out;
}

function verifyWasmBytes(
  bytes: BufferSource,
  expectedSha256?: string,
  maxBytes: number = DEFAULT_MAX_SELF_HOSTED_WASM_BYTES,
  allowUnlistedDigest = false,
): Uint8Array<ArrayBuffer> | null {
  const view = toUint8Array(bytes);
  if (!hasWasmHeader(view, maxBytes)) return null;

  if (!allowUnlistedDigest) {
    const actualHex = bytesToHex(sha256(view));
    if (expectedSha256) {
      if (actualHex !== expectedSha256) return null;
    } else if (!TRUSTED_WASM_DIGESTS.has(actualHex)) {
      return null;
    }
  }

  // Copy verified bytes into an owned, isolated buffer before instantiation.
  const verified = new Uint8Array(new ArrayBuffer(view.byteLength));
  verified.set(view);
  return verified;
}

export async function gunzipBytes(
  compressed: Uint8Array,
  maxOutputBytes = 128 * 1024 * 1024,
): Promise<Uint8Array> {
  if (typeof DecompressionStream !== "undefined") {
    const stream = new Blob([compressed as Uint8Array<ArrayBuffer>])
      .stream()
      .pipeThrough(new DecompressionStream("gzip"));
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxOutputBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Decompressed WASM exceeded safety cap (${maxOutputBytes} bytes).`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }
  throw new Error("DecompressionStream('gzip') is unavailable in this runtime.");
}

export async function instantiateVerifiedWasm<T extends { cz_alloc: unknown; memory: unknown }>(
  bytes: BufferSource,
  expectedSha256OrOpts?: string | VerifyWasmOptions,
): Promise<T | null> {
  if (typeof WebAssembly === "undefined") return null;
  const opts: VerifyWasmOptions =
    typeof expectedSha256OrOpts === "string"
      ? { expectedSha256: expectedSha256OrOpts }
      : (expectedSha256OrOpts ?? {});
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_SELF_HOSTED_WASM_BYTES;

  const verified = verifyWasmBytes(
    bytes,
    opts.expectedSha256,
    maxBytes,
    opts.allowUnlistedDigest ?? false,
  );
  if (!verified) return null;

  try {
    let memRef: WebAssembly.Memory | null = null;
    const importObj =
      typeof opts.imports === "function"
        ? opts.imports(() => memRef)
        : (opts.imports ?? {});
    const mod = await WebAssembly.instantiate(verified, importObj);
    const exp = mod.instance.exports as unknown as T;
    if (exp.memory instanceof WebAssembly.Memory) {
      memRef = exp.memory;
    }
    if (typeof exp.cz_alloc === "function" && exp.memory instanceof WebAssembly.Memory) {
      return exp;
    }
  } catch {
    /* ignore */
  }
  return null;
}

async function verifyAndInstantiateFetchedWasm<T extends { cz_alloc: unknown; memory: unknown }>(
  raw: Uint8Array<ArrayBuffer>,
  url: TrustedWasmUrl,
  expectedSha256: string,
  options: Omit<VerifyWasmOptions, "expectedSha256" | "allowUnlistedDigest"> & { gzip?: boolean },
): Promise<{ exports: T | null; digestMismatch: boolean }> {
  if (options.gzip || url.endsWith(".gz")) {
    const expectedRawSha = WASM_RAW_SHA256[url];
    // Static hosts/proxies (including Vite preview's sirv) may serve `.wasm.gz`
    // with `Content-Encoding: gzip`, causing `fetch()` to return already-decompressed
    // WASM bytes (`0x00 0x61 0x73 0x6d`). Verify whichever representation arrived.
    const isGzipStream = raw.byteLength >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;
    if (isGzipStream) {
      if (bytesToHex(sha256(raw)) !== expectedSha256) {
        return { exports: null, digestMismatch: true };
      }
      const decompressed = await gunzipBytes(
        raw,
        options.maxBytes ?? DEFAULT_MAX_SELF_HOSTED_WASM_BYTES,
      );
      if (expectedRawSha && bytesToHex(sha256(decompressed)) !== expectedRawSha) {
        return { exports: null, digestMismatch: true };
      }
      const exports = await instantiateVerifiedWasm<T>(
        decompressed as Uint8Array<ArrayBuffer>,
        {
          ...options,
          allowUnlistedDigest: true,
        },
      );
      return { exports, digestMismatch: false };
    }
    if (!expectedRawSha) return { exports: null, digestMismatch: false };
    if (bytesToHex(sha256(raw)) !== expectedRawSha) {
      return { exports: null, digestMismatch: true };
    }
    const exports = await instantiateVerifiedWasm<T>(raw, {
      ...options,
      expectedSha256: expectedRawSha,
    });
    return { exports, digestMismatch: false };
  }

  if (bytesToHex(sha256(raw)) !== expectedSha256) {
    return { exports: null, digestMismatch: true };
  }
  const exports = await instantiateVerifiedWasm<T>(raw, {
    ...options,
    expectedSha256,
  });
  return { exports, digestMismatch: false };
}

/**
 * Digest-versioned URL matching what `fetchAndInstantiateTrusted()` requests
 * and reads from CacheStorage (`compressz-engines-v1`).
 */
export function getTrustedWasmVersionedUrl(url: TrustedWasmUrl): string | null {
  const expectedSha256 = WASM_SHA256[url];
  if (!expectedSha256) return null;
  return `${url}?v=${expectedSha256.slice(0, 16)}`;
}

/**
 * Selects the SIMD or baseline self-hosted WASM asset URL for the current browser.
 */
export function selectTrustedWasmUrl(
  simdUrl: TrustedWasmUrl,
  baselineUrl: TrustedWasmUrl,
): TrustedWasmUrl {
  return supportsWasmSimd() ? simdUrl : baselineUrl;
}

/**
 * Verifies raw fetched bytes (compressed `.wasm.gz` or host-decompressed `.wasm`)
 * against `WASM_SHA256` / `WASM_RAW_SHA256`.
 */
export function verifyTrustedWasmPayloadBytes(
  raw: Uint8Array,
  url: TrustedWasmUrl,
  gzip?: boolean,
): boolean {
  const expectedSha256 = WASM_SHA256[url];
  if (!expectedSha256) return false;
  if (gzip || url.endsWith(".gz")) {
    const isGzipStream = raw.byteLength >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;
    if (isGzipStream) {
      return bytesToHex(sha256(raw)) === expectedSha256;
    }
    const expectedRawSha = WASM_RAW_SHA256[url];
    if (!expectedRawSha) return false;
    return bytesToHex(sha256(raw)) === expectedRawSha;
  }
  return bytesToHex(sha256(raw)) === expectedSha256;
}

export async function fetchAndInstantiateTrusted<T extends { cz_alloc: unknown; memory: unknown }>(
  url: TrustedWasmUrl,
  options: Omit<VerifyWasmOptions, "expectedSha256" | "allowUnlistedDigest"> & { gzip?: boolean } = {},
): Promise<T | null> {
  const expectedSha256 = WASM_SHA256[url];
  if (!expectedSha256) return null;
  // Version request URLs with the expected digest so immutable HTTP/CDN caches
  // cannot serve stale `.wasm` binaries after a digest change.
  const versionedUrl = getTrustedWasmVersionedUrl(url);
  if (!versionedUrl) return null;

  // Read-through CacheStorage (`compressz-engines-v1`) so pre-cached packs work offline.
  if (typeof caches !== "undefined") {
    try {
      const cache = await caches.open(ENGINE_CACHE_NAME);
      const hit = await cache.match(versionedUrl);
      if (hit) {
        const cachedRaw = new Uint8Array(await hit.arrayBuffer());
        const cachedRes = await verifyAndInstantiateFetchedWasm<T>(
          cachedRaw,
          url,
          expectedSha256,
          options,
        );
        if (cachedRes.exports) return cachedRes.exports;
        if (cachedRes.digestMismatch) {
          await cache.delete(versionedUrl).catch(() => {});
        }
      }
    } catch {
      /* CacheStorage unavailable or unreadable; fall through to network */
    }
  }

  try {
    const resp = await fetch(versionedUrl, { credentials: "same-origin" });
    if (!resp.ok) return null;
    const raw = new Uint8Array(await resp.arrayBuffer());
    const first = await verifyAndInstantiateFetchedWasm<T>(raw, url, expectedSha256, options);
    if (first.exports || !first.digestMismatch) {
      return first.exports;
    }

    // Retry once with explicit cache revalidation if a stale response bypassed URL versioning.
    const revalidated = await fetch(versionedUrl, {
      credentials: "same-origin",
      cache: "reload",
    });
    if (!revalidated.ok) return null;
    const freshRaw = new Uint8Array(await revalidated.arrayBuffer());
    const retry = await verifyAndInstantiateFetchedWasm<T>(freshRaw, url, expectedSha256, options);
    return retry.exports;
  } catch {
    return null;
  }
}

export async function loadTrustedWasmPair<T extends { cz_alloc: unknown; memory: unknown }>(
  simdUrl: TrustedWasmUrl,
  baselineUrl: TrustedWasmUrl,
  options: Omit<VerifyWasmOptions, "expectedSha256" | "allowUnlistedDigest"> & { gzip?: boolean } = {},
): Promise<T | null> {
  if (typeof WebAssembly === "undefined" || typeof fetch !== "function") {
    return null;
  }
  if (supportsWasmSimd()) {
    const simd = await fetchAndInstantiateTrusted<T>(simdUrl, options);
    if (simd) return simd;
  }
  return await fetchAndInstantiateTrusted<T>(baselineUrl, options);
}
