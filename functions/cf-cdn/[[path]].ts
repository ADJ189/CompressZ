/**
 * Cloudflare Pages Function: `/cf-cdn/<host>/<path>`
 *
 * Delivers allowlisted third-party WASM, worker scripts, OCR traineddata,
 * Unicode fonts, and commit-pinned AI model weights same-origin through
 * Cloudflare Pages so COEP/CORS/redirect headers never break browser loads.
 */

export interface CfPagesContext {
  request: Request;
  params: { path?: string | string[] };
}

const EXACT_ALLOWED_HOSTS = new Set<string>([
  "cdn.jsdelivr.net",
  "esm.sh",
  "tessdata.projectnaptha.com",
  "huggingface.co",
  "cdn-lfs.huggingface.co",
  "cdn-lfs-us-1.huggingface.co",
  "cdn-lfs-eu-1.huggingface.co",
  "cas-bridge.xethub.hf.co",
]);

const MAX_REDIRECTS = 5;
const PREFIX = "/cf-cdn/";

export function isAllowedUpstreamHost(host: string): boolean {
  const lower = host.trim().toLowerCase();
  if (!lower || !/^[a-z0-9.-]+$/.test(lower)) return false;
  if (EXACT_ALLOWED_HOSTS.has(lower)) return true;
  if (lower.endsWith(".cdn.hf.co") && lower.length > ".cdn.hf.co".length) {
    return true;
  }
  return false;
}

function inferContentType(pathname: string, upstreamType: string | null): string {
  const lower = pathname.toLowerCase();
  if (lower.endsWith(".wasm")) return "application/wasm";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) {
    return "application/javascript; charset=utf-8";
  }
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".ttf")) return "font/ttf";
  if (
    lower.endsWith(".wasm.gz") ||
    lower.endsWith(".traineddata") ||
    lower.endsWith(".onnx") ||
    lower.endsWith(".safetensors")
  ) {
    return "application/octet-stream";
  }
  return upstreamType || "application/octet-stream";
}

function isVersionPinnedPath(pathname: string): boolean {
  return (
    /@\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\//.test(pathname) ||
    /\/resolve\/[0-9a-f]{40}\//.test(pathname)
  );
}

function corsHeaders(extra?: Record<string, string>): Headers {
  const headers = new Headers(extra);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-CZ-CDN-Proxy", "1");
  return headers;
}

function parseUpstreamUrl(requestUrl: string, pathParam?: string | string[]): URL | null {
  const reqUrl = new URL(requestUrl);
  let segments: string[];
  if (Array.isArray(pathParam)) {
    segments = pathParam.filter(Boolean);
  } else if (typeof pathParam === "string" && pathParam.length > 0) {
    segments = pathParam.split("/").filter(Boolean);
  } else {
    if (!reqUrl.pathname.startsWith(PREFIX)) return null;
    segments = reqUrl.pathname.slice(PREFIX.length).split("/").filter(Boolean);
  }

  if (segments.length < 2) return null;
  const host = segments[0];
  if (!isAllowedUpstreamHost(host)) return null;

  const restPath = segments.slice(1).join("/");
  if (/(?:^|\/)\.\.(?:\/|$)|%2e%2e/i.test(restPath)) {
    return null;
  }

  try {
    const upstream = new URL(`https://${host}/${restPath}${reqUrl.search}`);
    if (upstream.protocol !== "https:" || !isAllowedUpstreamHost(upstream.hostname)) {
      return null;
    }
    return upstream;
  } catch {
    return null;
  }
}

export async function handleCfCdnRequest(
  request: Request,
  pathParam?: string | string[],
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: corsHeaders({ "Access-Control-Max-Age": "86400" }),
    });
  }
  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method not allowed", {
      status: 405,
      headers: corsHeaders({ Allow: "GET, HEAD, OPTIONS" }),
    });
  }

  let currentUrl = parseUpstreamUrl(request.url, pathParam);
  if (!currentUrl) {
    return new Response("Forbidden or invalid CDN target", {
      status: 403,
      headers: corsHeaders(),
    });
  }

  let upstreamResp: Response | null = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const init: RequestInit & { cf?: { cacheEverything?: boolean; cacheTtl?: number } } = {
      method,
      redirect: "manual",
      headers: {
        Accept: request.headers.get("Accept") || "*/*",
      },
      cf: {
        cacheEverything: true,
        cacheTtl: isVersionPinnedPath(currentUrl.pathname) ? 31_536_000 : 86_400,
      },
    };
    const res = await fetchImpl(currentUrl.toString(), init);

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("Location");
      if (!loc || hop === MAX_REDIRECTS) {
        return new Response("Upstream redirect limit exceeded", {
          status: 502,
          headers: corsHeaders(),
        });
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(loc, currentUrl);
      } catch {
        return new Response("Invalid upstream redirect", {
          status: 502,
          headers: corsHeaders(),
        });
      }
      if (nextUrl.protocol !== "https:" || !isAllowedUpstreamHost(nextUrl.hostname)) {
        return new Response("Blocked upstream redirect host", {
          status: 403,
          headers: corsHeaders(),
        });
      }
      currentUrl = nextUrl;
      continue;
    }

    upstreamResp = res;
    break;
  }

  if (!upstreamResp) {
    return new Response("Upstream fetch failed", {
      status: 502,
      headers: corsHeaders(),
    });
  }

  const outHeaders = corsHeaders();
  outHeaders.set(
    "Content-Type",
    inferContentType(currentUrl.pathname, upstreamResp.headers.get("Content-Type")),
  );
  const contentLength = upstreamResp.headers.get("Content-Length");
  if (contentLength) outHeaders.set("Content-Length", contentLength);
  const etag = upstreamResp.headers.get("ETag");
  if (etag) outHeaders.set("ETag", etag);

  outHeaders.set("X-CZ-Upstream-Url", currentUrl.toString());
  outHeaders.set(
    "Cache-Control",
    upstreamResp.ok
      ? isVersionPinnedPath(currentUrl.pathname)
        ? "public, max-age=31536000, immutable"
        : "public, max-age=86400, s-maxage=604800"
      : "no-store",
  );

  return new Response(method === "HEAD" ? null : upstreamResp.body, {
    status: upstreamResp.status,
    statusText: upstreamResp.statusText,
    headers: outHeaders,
  });
}

export async function onRequest(context: CfPagesContext): Promise<Response> {
  return handleCfCdnRequest(context.request, context.params?.path);
}
