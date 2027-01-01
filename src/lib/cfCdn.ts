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
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

function isLocalDevHost(): boolean {
  if (typeof location === "undefined") return false;
  const h = location.hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]";
}

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

export interface ProbePagesProxyOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

/**
 * Probes whether `/cf-cdn/` is served by Cloudflare Pages Functions (`X-CZ-CDN-Proxy: 1`).
 */
export async function probePagesProxy(
  sampleCdnUrl: string,
  opts: ProbePagesProxyOptions = {},
): Promise<boolean> {
  if (_proxyAvailable !== null) return _proxyAvailable;
  const doFetch = opts.fetchImpl ?? (typeof fetch === "function" ? fetch : null);
  if (!doFetch || (!opts.fetchImpl && typeof location === "undefined")) {
    return false;
  }
  const pagesUrl = toPagesCdnUrl(sampleCdnUrl);
  if (!pagesUrl) return false;

  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const ac = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const onCallerAbort = () => {
    ac.abort();
  };
  if (opts.signal) {
    if (opts.signal.aborted) {
      throw new DOMException("Pages proxy probe aborted", "AbortError");
    }
    opts.signal.addEventListener("abort", onCallerAbort, { once: true });
  }

  try {
    const fetchPromise = doFetch(pagesUrl, {
      method: "HEAD",
      credentials: "same-origin",
      signal: ac.signal,
    });
    const res =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? await Promise.race([
            fetchPromise,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                timedOut = true;
                ac.abort();
                reject(new DOMException("Pages proxy probe timed out", "TimeoutError"));
              }, timeoutMs);
            }),
          ])
        : await fetchPromise;
    const active = res.headers.get("x-cz-cdn-proxy") === "1";
    _proxyAvailable = active;
    return active;
  } catch (err) {
    if (timedOut || opts.signal?.aborted) {
      throw err;
    }
    return false;
  } finally {
    if (timer !== null) clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onCallerAbort);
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
      await proxyRes.body?.cancel().catch(() => {});
    } catch (err) {
      if (isAbort(err, opts.init?.signal)) throw err;
    }
    return doFetch(url, opts.init);
  }

  try {
    const directRes = await doFetch(url, opts.init);
    if (directRes.ok || !isLocalDevHost() || _proxyAvailable === false) {
      return directRes;
    }
    try {
      const proxyRes = await doFetch(pagesUrl, sameOriginInit);
      if (proxyRes.headers.get("x-cz-cdn-proxy") === "1") {
        _proxyAvailable = true;
        if (proxyRes.ok) return proxyRes;
      } else {
        _proxyAvailable = false;
      }
    } catch (proxyErr) {
      if (isAbort(proxyErr, opts.init?.signal)) throw proxyErr;
    }
    return directRes;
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

/**
 * Dynamically imports an allowlisted CDN ES module, transparently routing via
 * Cloudflare Pages `/cf-cdn/` when active on Pages or falling back to `/cf-cdn/`
 * if the direct CDN import fails.
 */
export async function importCdnModule<T = Record<string, unknown>>(
  url: string,
  opts: { probeUrl?: string; retryCount?: number } = {},
): Promise<T> {
  const retryCount = opts.retryCount ?? 0;
  const targetUrl =
    retryCount > 0 ? `${url}${url.includes("?") ? "&" : "?"}retry=${retryCount}` : url;
  const proxyUrl = toPagesCdnUrl(targetUrl);

  if (proxyUrl && !isLocalDevHost() && _proxyAvailable === null) {
    await probePagesProxy(opts.probeUrl ?? url).catch(() => false);
  }

  if (proxyUrl && !isLocalDevHost() && isPagesProxyActive()) {
    try {
      return (await import(/* @vite-ignore */ proxyUrl)) as T;
    } catch {
      return (await import(/* @vite-ignore */ targetUrl)) as T;
    }
  }

  try {
    return (await import(/* @vite-ignore */ targetUrl)) as T;
  } catch (err) {
    if (proxyUrl && (await probePagesProxy(opts.probeUrl ?? url).catch(() => false))) {
      return (await import(/* @vite-ignore */ proxyUrl)) as T;
    }
    throw err;
  }
}
