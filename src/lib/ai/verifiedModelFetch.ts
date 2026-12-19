/**
 * verifiedModelFetch.ts — Fail-closed, SHA-256-verified Hugging Face weight downloader & cache.
 *
 * Security guarantees:
 * 1. Only requests commit-pinned `https://huggingface.co/<org>/<repo>/resolve/<sha40>/<path>`.
 * 2. Verifies final redirect origin against strict Hugging Face LFS/CDN host allowlist.
 * 3. Streams body incrementally with `maxBytes` hard ceiling to abort oversized responses.
 * 4. Computes WebCrypto SHA-256 on both network downloads AND CacheStorage (`cz-ai-models-v1`) hits.
 * 5. Never writes unverified bytes to cache; evicts corrupted cache entries before throwing `EngineError`.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { EngineError } from "../engineError";
import { fetchViaPagesOrCdn } from "../cfCdn";
import { buildPinnedHfUrl, isPinnedHfAssetUrl, type VerifiedModelFileSpec } from "./modelManifest";

export async function computeSha256Hex(data: Uint8Array | ArrayBuffer): Promise<string> {
  const view = data instanceof Uint8Array ? data : new Uint8Array(data);
  let digestBytes: Uint8Array;
  if (typeof globalThis.crypto?.subtle?.digest === "function") {
    const ab = await globalThis.crypto.subtle.digest("SHA-256", new Uint8Array(view));
    digestBytes = new Uint8Array(ab);
  } else {
    digestBytes = sha256(view);
  }
  let hex = "";
  for (let i = 0; i < digestBytes.length; i++) {
    hex += digestBytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export const AI_MODEL_CACHE_NAME = "cz-ai-models-v1";
const LEGACY_TRANSFORMERS_CACHE_NAME = "transformers-cache";

const ALLOWED_REDIRECT_HOSTS = new Set<string>([
  "huggingface.co",
  "cdn-lfs.huggingface.co",
  "cdn-lfs-us-1.huggingface.co",
  "cdn-lfs-eu-1.huggingface.co",
  "cas-bridge.xethub.hf.co",
]);

function isAllowedModelHost(urlString: string): boolean {
  if (!urlString) return true;
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (ALLOWED_REDIRECT_HOSTS.has(parsed.hostname)) return true;
  if (parsed.hostname.endsWith(".cdn.hf.co")) return true;
  return false;
}

export interface FetchVerifiedModelOptions {
  signal?: AbortSignal;
  fetcher?: typeof fetch;
  onProgress?: (loadedBytes: number, totalBytes: number, filePath: string) => void;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

async function readStreamWithLimit(
  res: Response,
  maxBytes: number,
  expectedTotal: number,
  filePath: string,
  onProgress?: (loadedBytes: number, totalBytes: number, filePath: string) => void,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  throwIfAborted(signal);
  const contentLen = Number(res.headers.get("content-length") ?? 0);
  if (contentLen > 0 && contentLen > maxBytes) {
    throw new EngineError(
      `Model asset "${filePath}" size (${contentLen} B) exceeds limit (${maxBytes} B).`,
      "ai",
    );
  }
  if (!res.body) {
    if (!Number.isFinite(contentLen) || contentLen <= 0) {
      throw new EngineError(
        `Model asset "${filePath}" returned a null body without a valid Content-Length.`,
        "ai",
      );
    }
    const ab = await res.arrayBuffer();
    throwIfAborted(signal);
    if (ab.byteLength > maxBytes) {
      throw new EngineError(
        `Model asset "${filePath}" size (${ab.byteLength} B) exceeds limit (${maxBytes} B).`,
        "ai",
      );
    }
    return new Uint8Array(ab);
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let onAbort: (() => void) | null = null;
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        onAbort = () => {
          void reader.cancel().catch(() => {});
          reject(new DOMException("The operation was aborted.", "AbortError"));
        };
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      })
    : null;
  try {
    while (true) {
      throwIfAborted(signal);
      const { done, value } = abortPromise
        ? await Promise.race([reader.read(), abortPromise])
        : await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new EngineError(
            `Model asset "${filePath}" download exceeds limit (${maxBytes} B).`,
            "ai",
          );
        }
        chunks.push(value);
        onProgress?.(total, contentLen || expectedTotal, filePath);
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    reader.releaseLock();
  }

  throwIfAborted(signal);
  const merged = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

export async function fetchVerifiedModelFile(
  file: VerifiedModelFileSpec,
  opts: FetchVerifiedModelOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
  throwIfAborted(opts.signal);
  const url = buildPinnedHfUrl(file);
  if (!isPinnedHfAssetUrl(url)) {
    throw new EngineError(`Refusing unpinned AI model URL: ${url}`, "ai");
  }

  const expectedDigest = file.sha256.toLowerCase();
  const useCache = typeof caches !== "undefined" && !opts.fetcher;
  let cache: Cache | null = null;
  if (useCache) {
    try {
      cache = await caches.open(AI_MODEL_CACHE_NAME);
      throwIfAborted(opts.signal);
      const cached = await cache.match(url);
      if (cached) {
        throwIfAborted(opts.signal);
        try {
          const bytes = await readStreamWithLimit(
            cached,
            file.maxBytes,
            file.bytes,
            file.path,
            undefined,
            opts.signal,
          );
          const digest = await computeSha256Hex(bytes.buffer);
          throwIfAborted(opts.signal);
          if (digest === expectedDigest) {
            opts.onProgress?.(bytes.byteLength, file.bytes, file.path);
            throwIfAborted(opts.signal);
            return bytes;
          }
        } catch (err) {
          if (isAbortError(err)) throw err;
          // Oversized or unreadable cached response falls through to eviction + network retry
        }
        await cache.delete(url);
      }
    } catch (err) {
      if (isAbortError(err)) throw err;
      cache = null;
    }
  }

  const requestInit: RequestInit = {
    mode: "cors",
    credentials: "omit",
    cache: "no-store",
    redirect: "follow",
    signal: opts.signal,
  };
  const res = opts.fetcher
    ? await opts.fetcher(url, requestInit)
    : await fetchViaPagesOrCdn(url, { init: requestInit });

  const isProxied = res.headers.get("x-cz-cdn-proxy") === "1";
  const upstreamUrl = res.headers.get("x-cz-upstream-url");
  const redirectTargetToVerify = isProxied ? upstreamUrl : res.url;
  if (redirectTargetToVerify && !isAllowedModelHost(redirectTargetToVerify)) {
    throw new EngineError(
      `Blocked unexpected AI model redirect origin: ${new URL(redirectTargetToVerify).hostname}`,
      "ai",
    );
  }
  if (!res.ok) {
    throw new EngineError(
      `Failed to fetch verified AI model asset (${res.status}): ${file.path}`,
      "ai",
    );
  }

  const bytes = await readStreamWithLimit(
    res,
    file.maxBytes,
    file.bytes,
    file.path,
    opts.onProgress,
    opts.signal,
  );
  const actualDigest = await computeSha256Hex(bytes.buffer);
  throwIfAborted(opts.signal);
  if (actualDigest !== expectedDigest) {
    if (cache) {
      await cache.delete(url).catch(() => {});
    }
    throw new EngineError(
      `SHA-256 checksum mismatch for ${file.path} (expected ${expectedDigest}, got ${actualDigest}).`,
      "ai",
    );
  }

  throwIfAborted(opts.signal);
  if (cache) {
    await cache
      .put(
        url,
        new Response(bytes, {
          status: 200,
          headers: {
            "content-type": file.path.endsWith(".json") || file.path.endsWith(".txt")
              ? "application/json"
              : "application/octet-stream",
            "x-compressz-sha256": expectedDigest,
          },
        }),
      )
      .catch(() => {});
  }

  throwIfAborted(opts.signal);
  return bytes;
}

export async function inspectAiModelCache(): Promise<{
  available: boolean;
  entryCount: number;
  totalBytes: number;
}> {
  if (typeof caches === "undefined") {
    return { available: false, entryCount: 0, totalBytes: 0 };
  }
  let entryCount = 0;
  let totalBytes = 0;
  for (const name of [AI_MODEL_CACHE_NAME, LEGACY_TRANSFORMERS_CACHE_NAME]) {
    try {
      const has = await caches.has(name);
      if (!has) continue;
      const cache = await caches.open(name);
      const keys = await cache.keys();
      entryCount += keys.length;
      for (const req of keys) {
        const res = await cache.match(req);
        if (!res) continue;
        const len = Number(res.headers.get("content-length") ?? 0);
        if (len > 0) {
          totalBytes += len;
        } else {
          const blob = await res.blob();
          totalBytes += blob.size;
        }
      }
    } catch {
      /* ignore unavailable cache partition */
    }
  }
  return { available: true, entryCount, totalBytes };
}

export async function clearAiModelCache(): Promise<boolean> {
  if (typeof caches === "undefined") return false;
  let removed = false;
  let hadError = false;
  for (const name of [AI_MODEL_CACHE_NAME, LEGACY_TRANSFORMERS_CACHE_NAME]) {
    try {
      const has = await caches.has(name);
      if (!has) continue;
      const ok = await caches.delete(name);
      if (ok) removed = true;
      else hadError = true;
    } catch {
      hadError = true;
    }
  }
  return !hadError && removed;
}
