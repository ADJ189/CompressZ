/**
 * cfCdn.ts — Same-origin Cloudflare Pages CDN/WASM delivery helper.
 *
 * When running on Cloudflare Pages (`functions/cf-cdn/[[path]].ts` active),
 * allowlisted CDN assets (WASM binaries, Tesseract cores/traineddata,
 * FFmpeg cores, Hugging Face weights, Unicode fonts) are delivered via
 * `/cf-cdn/<host>/<path>` on `'self'` to eliminate cross-origin CORS/COEP
 * and redirect issues.
 *
 * On local dev/preview servers without Pages Functions (`localhost`/`127.0.0.1`),
 * requests go straight to the pinned CDN URLs so unit/E2E mocks and offline
 * tests behave identically, with automatic `/cf-cdn/` recovery if a local
 * `wrangler pages dev` proxy is active.
 */

const EXACT_PROXY_HOSTS = new Set<string>([
  "cdn.jsdelivr.net",
  "esm.sh",
  "tessdata.projectnaptha.com",
  "huggingface.co",
  "cdn-lfs.huggingface.co",
  "cdn-lfs-us-1.huggingface.co",
  "cdn-lfs-eu-1.huggingface.co",
  "cas-bridge.xethub.hf.co",
]);

function isProxyableHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (EXACT_PROXY_HOSTS.has(lower)) return true;
  return lower.endsWith(".cdn.hf.co") && lower.length > ".cdn.hf.co".length;
}

/**
 * Maps an allowlisted `https://` CDN URL to its same-origin Cloudflare Pages
 * `/cf-cdn/<host>/<path>` route, or `null` if the URL is not eligible.
 */
export function toPagesCdnUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return null;
    if (!isProxyableHost(parsed.hostname)) return null;
    return `/cf-cdn/${parsed.hostname}${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

let _proxyAvailable: boolean | null = null;

export function isPagesProxyActive(): boolean {
  return _proxyAvailable === true;
}

export function resetPagesProxyStateForTesting(): void {
  _proxyAvailable = null;
}

function isAbort(err: unknown, signal?: AbortSignal | null): boolean {
  if (signal?.aborted) return true;
  return err instanceof DOMException && err.name === "AbortError";
}

function isLocalDevHost(): boolean {
  if (typeof location === "undefined") return false;
  const h = location.hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]";
}

/**
 * Probes whether `/cf-cdn/` is served by Cloudflare Pages Functions (`X-CZ-CDN-Proxy: 1`).
 */
export async function probePagesProxy(sampleCdnUrl: string): Promise<boolean> {
  if (_proxyAvailable !== null) return _proxyAvailable;
  if (typeof fetch !== "function" || typeof location === "undefined") {
    return false;
  }
  const pagesUrl = toPagesCdnUrl(sampleCdnUrl);
  if (!pagesUrl) return false;
  try {
    const res = await fetch(pagesUrl, { method: "HEAD", credentials: "same-origin" });
    const active = res.headers.get("x-cz-cdn-proxy") === "1";
    _proxyAvailable = active;
    return active;
  } catch {
    return false;
  }
}

export interface PagesFetchOptions {
  init?: RequestInit;
  fetchImpl?: typeof fetch;
}

/**
 * Fetches an allowlisted CDN asset via Cloudflare Pages `/cf-cdn/` when
 * available, transparently falling back to the direct CDN URL (and vice versa).
 */
export async function fetchViaPagesOrCdn(
  url: string,
  opts: PagesFetchOptions = {},
): Promise<Response> {
  const doFetch = opts.fetchImpl ?? (typeof fetch === "function" ? fetch : null);
  if (!doFetch) {
    throw new Error("fetch is unavailable in this environment");
  }

  // Test seams receive the exact target URL without origin rewriting.
  if (opts.fetchImpl) {
    return doFetch(url, opts.init);
  }

  const pagesUrl = toPagesCdnUrl(url);
  if (!pagesUrl || typeof location === "undefined") {
    return doFetch(url, opts.init);
  }

  const sameOriginInit: RequestInit = {
    ...(opts.init ?? {}),
    mode: "same-origin",
    credentials: "same-origin",
  };

  if (!isLocalDevHost() && _proxyAvailable !== false) {
    try {
      const proxyRes = await doFetch(pagesUrl, sameOriginInit);
      if (proxyRes.headers.get("x-cz-cdn-proxy") === "1") {
        _proxyAvailable = true;
        if (proxyRes.ok) return proxyRes;
      } else {
        // Static host / SPA fallback returned non-proxy response (e.g. _redirects HTML).
        _proxyAvailable = false;
      }
    } catch (err) {
      if (isAbort(err, opts.init?.signal)) throw err;
    }
    return doFetch(url, opts.init);
  }

  try {
    return await doFetch(url, opts.init);
  } catch (directErr) {
    if (isAbort(directErr, opts.init?.signal) || _proxyAvailable === false) {
      throw directErr;
    }
    try {
      const proxyRes = await doFetch(pagesUrl, sameOriginInit);
      if (proxyRes.headers.get("x-cz-cdn-proxy") === "1") {
        _proxyAvailable = true;
        if (proxyRes.ok) return proxyRes;
      } else {
        _proxyAvailable = false;
      }
    } catch {
      /* throw original error below */
    }
    throw directErr;
  }
}
