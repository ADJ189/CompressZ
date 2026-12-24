/**
 * cdnIntegrity.ts — Subresource Integrity pinning for third-party CDN assets.
 *
 * CompressZ loads heavyweight engines (mammoth.js, Tesseract.js, 7z-wasm,
 * QPDF WASM, FFmpeg.wasm, …) from `cdn.jsdelivr.net` and `esm.sh` at first use.
 * Those origins are trusted by CSP `script-src`, so a compromised CDN response
 * would run attacker code in the app origin and could read the user's files
 * while they are still in memory. Version pinning alone only guarantees *which*
 * URL is requested, not that the bytes served from it are the bytes we audited.
 *
 * Two enforcement paths live here:
 *
 * 1. `applyScriptSri()` — for classic `<script src>` UMD bundles. The browser
 *    itself refuses to execute the file when the digest does not match, because
 *    jsDelivr serves `Access-Control-Allow-Origin: *` and npm versions are
 *    immutable (`cache-control: immutable`), so SRI is meaningful there.
 *
 * 2. `fetchVerifiedCdnBytes()` — for WASM binaries, which have no `integrity`
 *    attribute. Bytes are fetched, SHA-256 compared against the pin in
 *    `CDN_ASSET_PINS`, and only verified bytes are cached (`compressz-engines-v1`)
 *    and turned into a `blob:` URL. Mismatch throws instead of executing.
 *
 * LIMITS (kept explicit on purpose):
 * - ESM modules pulled from `esm.sh` / jsDelivr `+esm` cannot be pinned with
 *   SRI, and their transitive imports are resolved by the CDN, not by us.
 *   Closing that fully requires bundling those engines at build time; see
 *   `SECURITY_AUDIT.md` (finding H-1) for the staged plan.
 * - Assets loaded *inside* a third-party worker (Tesseract's `corePath`,
 *   `langPath`, `workerPath`; onnxruntime's `wasmPaths`) are fetched by that
 *   library, not by this module, so they are listed in the audit, not pinned.
 *
 * Pure TypeScript, no Svelte/DOM imports: the module only touches `fetch`,
 * `caches`, `crypto.subtle` and `Blob` behind `typeof` guards so it can be
 * unit-tested headlessly (`tests/cdnIntegrity.test.ts`).
 */

import { EngineError } from "./engineError";
import { fetchViaPagesOrCdn } from "./cfCdn";

export interface CdnAssetPin {
  /** Base64 SHA-256 of the exact bytes served at this URL. */
  readonly sha256: string;
  /** Expected byte length. Diagnostics only — the digest is the gate. */
  readonly bytes: number;
  /** Human label used in error messages. */
  readonly label: string;
}

/**
 * Digest allowlist. Every entry is a published npm version, so the bytes are
 * immutable; regenerate a pin only when the version in the loader changes.
 *
 * Regenerate with:
 *   node -e "fetch(u).then(r=>r.arrayBuffer()).then(b=>console.log(require('crypto').createHash('sha256').update(Buffer.from(b)).digest('base64')))"
 */
export const CDN_ASSET_PINS: Readonly<Record<string, CdnAssetPin>> = Object.freeze({
  "https://cdn.jsdelivr.net/npm/mammoth@1.11.0/mammoth.browser.min.js": {
    sha256: "Ync9OyHHEwNCFI54q/e5fb0xA0Y9P/xaaGAaKgB+HPE=",
    bytes: 635562,
    label: "mammoth.js (DOCX reader)",
  },
  "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js": {
    sha256: "qOKZGNCYsrBuEBK9rv+0rsBEXF1WVHCQI+C9H0QqgOg=",
    bytes: 66695,
    label: "Tesseract.js runtime",
  },
  "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js": {
    sha256: "rKEiljn8mQfYb5boJZVaK3xXFtF/O8Os1x+cerZhgfw=",
    bytes: 123724,
    label: "Tesseract.js worker script",
  },
  "https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0/tesseract-core-simd-lstm.wasm.js": {
    sha256: "GHl+75a6t4djbEC1PvqkRc9cocl6vXNcT9jcPQNlKVk=",
    bytes: 3938656,
    label: "Tesseract.js SIMD LSTM WASM core",
  },
  "https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0/tesseract-core-lstm.wasm.js": {
    sha256: "UOwzCIyT5pE1sJkXBywbLIy3frJWlG8Wcjz2qDx/jkk=",
    bytes: 3938276,
    label: "Tesseract.js LSTM WASM core",
  },
  "https://cdn.jsdelivr.net/npm/7z-wasm@1.2.0/7zz.wasm": {
    sha256: "4Wxpl+LqqJV1wN0fMFB0vmKcP02HJGJE03/RnevIooU=",
    bytes: 1651931,
    label: "7z-wasm binary",
  },
  "https://cdn.jsdelivr.net/npm/@neslinesli93/qpdf-wasm@0.3.0/dist/qpdf.wasm": {
    sha256: "q9kz9Mys5PcymZOBshrsi343JvGKWxZ/r9V/iN1ECHY=",
    bytes: 1334286,
    label: "QPDF WebAssembly binary",
  },
  "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.4.168/build/pdf.worker.mjs": {
    sha256: "t48bevlfOE8bX5ZXNtXSGreNJHu+/4nTXzyVx8mcd0c=",
    bytes: 2187066,
    label: "PDF.js module worker",
  },
  "https://cdn.jsdelivr.net/npm/zxing-wasm@2.2.2/dist/full/zxing_full.wasm": {
    sha256: "O3zhfvt1LFO1Agf55PTToRioaWlYLhCVVpILhIlYiG4=",
    bytes: 1380485,
    label: "ZXing barcode WASM binary",
  },
  "https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js": {
    sha256: "6H5VB5QyLldKH9oMFUmjxw2uWpPZETQXpCkBaDjquMs=",
    bytes: 198689,
    label: "html2canvas UMD renderer",
  },
});

/** CacheStorage bucket shared with the other engine loaders. */
export const ENGINE_CACHE_NAME = "compressz-engines-v1";

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Base64-encode bytes without `btoa` (Aug 2026: workers + Node parity). */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += BASE64_ALPHABET[b0 >> 2];
    out += BASE64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? BASE64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : "=";
    out += i + 2 < bytes.length ? BASE64_ALPHABET[b2 & 0x3f] : "=";
  }
  return out;
}

export function cdnAssetPin(url: string): CdnAssetPin | undefined {
  return Object.prototype.hasOwnProperty.call(CDN_ASSET_PINS, url)
    ? CDN_ASSET_PINS[url]
    : undefined;
}

/** `sha256-…` token for a `<script integrity>` attribute, or `null` if unpinned. */
export function cdnSri(url: string): string | null {
  const pin = cdnAssetPin(url);
  return pin ? `sha256-${pin.sha256}` : null;
}

/**
 * Normalise an arbitrary `Uint8Array`/`ArrayBuffer` into something the DOM
 * typings accept as `BufferSource`/`BlobPart`. Views over a `SharedArrayBuffer`
 * are copied, because Web Crypto, `Response` and `Blob` only accept
 * `ArrayBuffer`-backed views.
 */
function asView(
  bytes: ArrayBuffer | Uint8Array,
): ArrayBuffer | Uint8Array<ArrayBuffer> {
  if (bytes instanceof ArrayBuffer) return bytes;
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

/** SHA-256 → base64. Throws when Web Crypto is unavailable (fail closed). */
export async function sha256Base64(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new EngineError(
      "Web Crypto (crypto.subtle) is unavailable, so the integrity of the downloaded engine could not be verified.",
      "other",
    );
  }
  const digest = await subtle.digest("SHA-256", asView(bytes));
  return bytesToBase64(new Uint8Array(digest));
}

export interface SriScriptLike {
  integrity: string;
  crossOrigin: string | null;
}

/**
 * Pin a classic `<script>` to the digest in `CDN_ASSET_PINS`. Throws for an
 * unpinned URL so a newly added CDN script cannot silently skip the check —
 * `tests/cdnIntegrity.test.ts` also fails CI in that case.
 */
export function applyScriptSri(element: SriScriptLike, url: string): void {
  const pin = cdnAssetPin(url);
  if (!pin) {
    throw new EngineError(
      `Refusing to execute "${url}": no SHA-256 pin is registered for this CDN script.`,
      "other",
    );
  }
  element.integrity = `sha256-${pin.sha256}`;
  // SRI requires CORS; jsDelivr answers `Access-Control-Allow-Origin: *`.
  element.crossOrigin = "anonymous";
}

async function readEngineCache(url: string): Promise<ArrayBuffer | null> {
  if (typeof caches === "undefined") return null;
  try {
    const cache = await caches.open(ENGINE_CACHE_NAME);
    const hit = await cache.match(url);
    return hit ? await hit.arrayBuffer() : null;
  } catch {
    return null;
  }
}

async function writeEngineCache(url: string, bytes: Uint8Array): Promise<void> {
  if (typeof caches === "undefined") return;
  try {
    const cache = await caches.open(ENGINE_CACHE_NAME);
    await cache.put(
      url,
      new Response(asView(bytes), {
        headers: { "content-type": "application/octet-stream" },
      }),
    );
  } catch {
    // CacheStorage is best-effort (private mode, quota); verification already
    // happened, so failing to persist is not a security regression.
  }
}

async function dropEngineCacheEntry(url: string): Promise<void> {
  if (typeof caches === "undefined") return;
  try {
    const cache = await caches.open(ENGINE_CACHE_NAME);
    await cache.delete(url);
  } catch {
    // ignore
  }
}

export interface FetchVerifiedOptions {
  /** Test seam; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Set false to skip the `compressz-engines-v1` CacheStorage read-through. */
  useCache?: boolean;
  /**
   * Test seam: verify against this pin instead of `CDN_ASSET_PINS[url]`.
   * Production callers must never pass this.
   */
  pin?: CdnAssetPin;
}

/**
 * Fetch a pinned CDN asset and return its bytes only after the SHA-256 matches.
 * A mismatching CacheStorage entry is dropped and the asset re-fetched with
 * `cache: "reload"` before giving up, so a stale/pre-poisoned cache entry does
 * not produce a false positive.
 */
export async function fetchVerifiedCdnBytes(
  url: string,
  opts: FetchVerifiedOptions = {},
): Promise<Uint8Array> {
  const pin = opts.pin ?? cdnAssetPin(url);
  if (!pin) {
    throw new EngineError(
      `Refusing to load "${url}": no SHA-256 pin is registered for this CDN asset.`,
      "other",
    );
  }

  const doFetch: typeof fetch | null = opts.fetchImpl
    ? opts.fetchImpl
    : typeof fetch === "function"
      ? (input, init) =>
          typeof input === "string"
            ? fetchViaPagesOrCdn(input, { init })
            : fetch(input, init)
      : null;
  if (!doFetch) {
    throw new EngineError(
      `Cannot download ${pin.label}: network access (fetch) is unavailable in this context.`,
      "other",
    );
  }

  const useCache = opts.useCache !== false;

  if (useCache) {
    const cached = await readEngineCache(url);
    if (cached) {
      if ((await sha256Base64(cached)) === pin.sha256) {
        return new Uint8Array(cached);
      }
      await dropEngineCacheEntry(url);
    }
  }

  let observed = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const init: RequestInit | undefined =
      attempt === 0 ? undefined : { cache: "reload" };
    const res = await doFetch(url, init);
    if (!res.ok) {
      throw new EngineError(
        `${pin.label} could not be downloaded from the CDN (HTTP ${res.status}).`,
        "other",
      );
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    observed = await sha256Base64(bytes);
    if (observed === pin.sha256) {
      if (useCache) await writeEngineCache(url, bytes);
      return bytes;
    }
  }

  throw new EngineError(
    `${pin.label} failed its SHA-256 integrity check and was not loaded. ` +
      `Expected ${pin.sha256.slice(0, 12)}…, received ${observed.slice(0, 12)}…. ` +
      `This can indicate a tampered or unexpected CDN response.`,
    "other",
    {
      log: [
        `url: ${url}`,
        `expected_sha256: ${pin.sha256}`,
        `observed_sha256: ${observed}`,
      ],
    },
  );
}

/** `blob:` URL for verified bytes; the caller owns revocation. */
export function blobUrlFromVerifiedBytes(
  bytes: Uint8Array,
  type = "application/wasm",
): string {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    throw new EngineError(
      "This browser cannot create a blob URL for the verified engine asset.",
      "other",
    );
  }
  return URL.createObjectURL(new Blob([asView(bytes)], { type }));
}

/** Fetches and SHA-256-verifies a CDN asset, returning a same-origin `blob:` URL. */
export async function fetchVerifiedBlobUrl(
  url: string,
  type = "application/wasm",
): Promise<string> {
  const bytes = await fetchVerifiedCdnBytes(url);
  return blobUrlFromVerifiedBytes(bytes, type);
}
