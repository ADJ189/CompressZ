/**
 * Cloudflare Pages Function: `/cf-cdn/<host>/<path>`
 *
 * Delivers allowlisted third-party WASM, worker scripts, OCR traineddata,
 * Unicode fonts, and commit-pinned AI model weights same-origin through
 * Cloudflare Pages so COEP/CORS/redirect headers never break browser loads.
 */

import { cdnAssetPin } from "../../src/lib/cdnIntegrity.ts";
import { AI_MODEL_MANIFEST } from "../../src/lib/ai/modelManifest.ts";

export interface CfPagesContext {
  request: Request;
  params: { path?: string | string[] };
}

/**
 * Primary upstream hosts directly requestable through `/cf-cdn/`.
 * Hugging Face LFS/Xet storage hosts are allowed ONLY as redirect targets
 * initiated from an allowlisted commit-pinned `huggingface.co` manifest URL.
 */
const DIRECT_ALLOWED_HOSTS = new Set<string>([
  "cdn.jsdelivr.net",
  "esm.sh",
  "tessdata.projectnaptha.com",
  "huggingface.co",
]);

const REDIRECT_ONLY_HF_HOSTS = new Set<string>([
  "cdn-lfs.huggingface.co",
  "cdn-lfs-us-1.huggingface.co",
  "cdn-lfs-eu-1.huggingface.co",
  "cas-bridge.xethub.hf.co",
]);

/** Exact version-pinned jsDelivr package prefixes used by CompressZ. */
const ALLOWED_JSDELIVR_PREFIXES: readonly string[] = [
  "/npm/mammoth@1.11.0/",
  "/npm/html2canvas@1.4.1/",
  "/npm/tesseract.js@5.1.1/",
  "/npm/tesseract.js-core@5.1.0/",
  "/npm/7z-wasm@1.2.0/",
  "/npm/@neslinesli93/qpdf-wasm@0.3.0/",
  "/npm/pdfjs-dist@4.4.168/",
  "/npm/pdf-lib@1.17.1/",
  "/npm/@pdf-lib/fontkit@1.1.1/",
  "/npm/@pdf-lib/standard-fonts@1.0.0/",
  "/npm/@pdf-lib/upng@1.0.1/",
  "/npm/pako@1.0.11/",
  "/npm/tslib@1.14.1/",
  "/npm/@expo-google-fonts/noto-sans@0.4.2/",
  "/npm/@ffmpeg/ffmpeg@0.12.10/",
  "/npm/@ffmpeg/core@0.12.6/",
  "/npm/@ffmpeg/core-mt@0.12.6/",
  "/npm/zxing-wasm@2.2.2/",
];

/** Exact version-pinned esm.sh package prefixes used by CompressZ. */
const ALLOWED_ESM_SH_PREFIXES: readonly string[] = [
  "/@ffmpeg/ffmpeg@0.12.10",
  "/@ffmpeg/util@0.12.2",
  "/@jsquash/avif@1.3.0",
  "/@jsquash/jxl@1.3.0",
  "/@jsquash/jpeg@1.6.0",
  "/@jsquash/webp@1.5.0",
  "/@jsquash/oxipng@2.3.0",
  "/utif@3.1.0",
  "/upng-js@2.1.0",
  "/heic2any@0.0.4",
  "/mediabunny@1.62.1",
  // Runtime shims & exact transitive deps imported by the allowlisted esm.sh packages above
  // (`new URL(...).pathname` percent-encodes `^` to `%5E`).
  "/node/process.mjs",
  "/pako@%5E1.0.5",
  "/wasm-feature-detect@%5E1.2.11",
];

/** Concrete resolved esm.sh paths within the allowlisted major version 1 ranges. */
const ALLOWED_ESM_SH_PATTERNS: readonly RegExp[] = [
  /^\/pako@1\.\d+\.\d+(?:\/|$)/,
  /^\/wasm-feature-detect@1\.\d+\.\d+(?:\/|$)/,
];

const ALLOWED_HF_PATHS: ReadonlySet<string> = (() => {
  const paths = new Set<string>();
  for (const spec of Object.values(AI_MODEL_MANIFEST)) {
    for (const file of spec.files) {
      paths.add(`/${file.repo}/resolve/${file.revision}/${file.path}`);
    }
  }
  return paths;
})();

const TESSDATA_PATH_RE = /^\/4\.0\.0\/[a-z_]{3,8}\.traineddata(?:\.gz)?$/;

const MAX_REDIRECTS = 5;
const PREFIX = "/cf-cdn/";
const MAX_JS_REWRITE_BYTES = 2 * 1024 * 1024; // 2 MiB ceiling for in-memory JS rewriting
const MAX_RESPONSE_BYTES = 512 * 1024 * 1024; // 512 MiB sanity cap on Content-Length

const JS_REWRITE_HOSTS = new Set<string>(["esm.sh", "cdn.jsdelivr.net"]);

function isJsRewriteHost(host: string): boolean {
  return JS_REWRITE_HOSTS.has(host.trim().toLowerCase());
}

function isHfRedirectHost(host: string): boolean {
  const lower = host.trim().toLowerCase();
  if (REDIRECT_ONLY_HF_HOSTS.has(lower)) return true;
  if (lower.endsWith(".cdn.hf.co") && lower.length > ".cdn.hf.co".length) {
    return true;
  }
  return false;
}

export function isAllowedUpstreamHost(host: string): boolean {
  const lower = host.trim().toLowerCase();
  if (!lower || !/^[a-z0-9.-]+$/.test(lower)) return false;
  return DIRECT_ALLOWED_HOSTS.has(lower) || isHfRedirectHost(lower);
}

function matchesPrefixOrExact(pathname: string, prefix: string): boolean {
  if (prefix.endsWith("/")) return pathname.startsWith(prefix);
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export function isAllowedUpstreamPath(url: URL): boolean {
  if (url.protocol !== "https:") return false;
  const host = url.hostname.trim().toLowerCase();
  const pathname = url.pathname;
  if (!pathname || pathname === "/") return false;

  if (host === "cdn.jsdelivr.net") {
    return ALLOWED_JSDELIVR_PREFIXES.some((prefix) => pathname.startsWith(prefix));
  }
  if (host === "esm.sh") {
    return (
      ALLOWED_ESM_SH_PREFIXES.some((prefix) => matchesPrefixOrExact(pathname, prefix)) ||
      ALLOWED_ESM_SH_PATTERNS.some((pattern) => pattern.test(pathname))
    );
  }
  if (host === "tessdata.projectnaptha.com") {
    return TESSDATA_PATH_RE.test(pathname);
  }
  if (host === "huggingface.co") {
    return ALLOWED_HF_PATHS.has(pathname);
  }
  return false;
}

const DOCUMENT_EXTENSIONS = [
  ".html",
  ".htm",
  ".xhtml",
  ".xht",
  ".svg",
  ".svgz",
  ".xml",
  ".xsl",
  ".xslt",
  ".pdf",
  ".mhtml",
  ".mht",
];

function normalizeMimeType(contentType: string | null): string {
  if (!contentType) return "";
  return contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function isDocumentCapableMime(contentType: string | null): boolean {
  const mime = normalizeMimeType(contentType);
  if (!mime) return false;
  if (
    mime === "text/html" ||
    mime === "application/xhtml+xml" ||
    mime === "image/svg+xml" ||
    mime === "text/xml" ||
    mime === "application/xml" ||
    mime === "text/xsl" ||
    mime === "application/xslt+xml" ||
    mime === "application/pdf" ||
    mime === "multipart/x-mixed-replace"
  ) {
    return true;
  }
  return mime.endsWith("+xml") || mime.endsWith("+html");
}

function isDocumentCapablePath(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  return DOCUMENT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function isSafePassthroughMime(mime: string): boolean {
  return (
    mime === "application/wasm" ||
    mime === "application/javascript" ||
    mime === "text/javascript" ||
    mime === "application/json" ||
    mime === "application/octet-stream" ||
    mime === "binary/octet-stream" ||
    mime === "text/plain" ||
    mime.startsWith("font/") ||
    mime === "application/font-woff" ||
    mime === "application/font-woff2" ||
    mime === "application/font-sfnt"
  );
}

function inferContentType(pathname: string, upstreamType: string | null): string {
  const lower = pathname.toLowerCase();
  if (lower.endsWith(".wasm")) return "application/wasm";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) {
    return "application/javascript; charset=utf-8";
  }
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".txt")) return "text/plain; charset=utf-8";
  if (lower.endsWith(".ttf")) return "font/ttf";
  if (lower.endsWith(".otf")) return "font/otf";
  if (lower.endsWith(".woff")) return "font/woff";
  if (lower.endsWith(".woff2")) return "font/woff2";
  if (
    lower.endsWith(".wasm.gz") ||
    lower.endsWith(".traineddata") ||
    lower.endsWith(".traineddata.gz") ||
    lower.endsWith(".onnx") ||
    lower.endsWith(".safetensors") ||
    lower.endsWith(".bcmap") ||
    lower.endsWith(".pfb")
  ) {
    return "application/octet-stream";
  }
  const normalized = normalizeMimeType(upstreamType);
  if (normalized && !isDocumentCapableMime(normalized) && isSafePassthroughMime(normalized)) {
    return upstreamType!;
  }
  return "application/octet-stream";
}

function toProxyPath(rawUrl: string, defaultHost: string): string | null {
  if (rawUrl.startsWith("/cf-cdn/")) return null;
  if (rawUrl.startsWith("/") && !rawUrl.startsWith("//")) {
    return `/cf-cdn/${defaultHost}${rawUrl}`;
  }
  if (rawUrl.startsWith("https://")) {
    try {
      const parsed = new URL(rawUrl);
      if (
        parsed.protocol === "https:" &&
        isAllowedUpstreamHost(parsed.hostname) &&
        parsed.pathname.length > 1
      ) {
        return `/cf-cdn/${parsed.hostname}${parsed.pathname}${parsed.search}${parsed.hash}`;
      }
    } catch {
      return null;
    }
  }
  return null;
}

const ROOT_RELATIVE_ASSET_PREFIXES = /^\/(?:@|v\d+\/|npm\/|gh\/|node\/|[a-z0-9._-]+@\d+\.\d+\.\d+)/;
const ROOT_RELATIVE_SCRIPT_OR_WASM_EXT = /\.(?:wasm|mjs|js)(?:[?#].*)?$/;

function isRootRelativeCdnAssetPath(path: string): boolean {
  if (!path.startsWith("/") || path.startsWith("//") || path.startsWith("/cf-cdn/")) {
    return false;
  }
  return ROOT_RELATIVE_ASSET_PREFIXES.test(path) || ROOT_RELATIVE_SCRIPT_OR_WASM_EXT.test(path);
}

function rewriteJsCodeSegment(code: string, host: string): string {
  return code
    .replace(
      /(\b(?:from|import)\s*|import\s*\(\s*)(['"])(\/(?!\/|cf-cdn\/)[^'"\s]+)\2/g,
      (_m, prefix: string, quote: string, path: string) =>
        `${prefix}${quote}/cf-cdn/${host}${path}${quote}`,
    )
    .replace(
      /(\b(?:new\s+URL|fetch|new\s+Worker|importScripts)\s*\(\s*)(['"])(\/(?!\/|cf-cdn\/)[^'"\s]+)\2/g,
      (_m, prefix: string, quote: string, path: string) =>
        `${prefix}${quote}/cf-cdn/${host}${path}${quote}`,
    )
    .replace(
      /(['"])(\/[^'"\s]+)\1/g,
      (full, quote: string, path: string) =>
        isRootRelativeCdnAssetPath(path) ? `${quote}/cf-cdn/${host}${path}${quote}` : full,
    )
    .replace(
      /(['"])(https:\/\/[a-z0-9.-]+\/[^'"\s]+)\1/g,
      (full, quote: string, urlStr: string) => {
        const rewritten = toProxyPath(urlStr, host);
        return rewritten ? `${quote}${rewritten}${quote}` : full;
      },
    );
}

function rewriteProxiedJsBody(code: string, upstreamUrl: URL): string {
  const host = upstreamUrl.hostname;
  // Walk comments separately so `// ...` and `/* ... */` are never rewritten,
  // while preserving `//# sourceMappingURL=/...` rewriting and keeping code intact.
  let out = "";
  let i = 0;
  let segStart = 0;
  const len = code.length;
  let quote: '"' | "'" | "`" | null = null;

  const flushCode = (end: number) => {
    if (end > segStart) {
      out += rewriteJsCodeSegment(code.slice(segStart, end), host);
    }
  };

  while (i < len) {
    const ch = code[i];
    if (quote) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "/" && code[i + 1] === "/") {
      flushCode(i);
      const nl = code.indexOf("\n", i + 2);
      const end = nl === -1 ? len : nl;
      const line = code.slice(i, end);
      out += line.replace(
        /^(\/\/#\s*sourceMappingURL=)(\/(?!\/|cf-cdn\/)\S+)/,
        (_m, prefix: string, path: string) => `${prefix}/cf-cdn/${host}${path}`,
      );
      i = end;
      segStart = i;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      flushCode(i);
      const close = code.indexOf("*/", i + 2);
      const end = close === -1 ? len : close + 2;
      out += code.slice(i, end);
      i = end;
      segStart = i;
      continue;
    }
    i++;
  }
  flushCode(len);
  return out;
}

async function readUpToLimit(
  body: ReadableStream<Uint8Array>,
  limitBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; stream: ReadableStream<Uint8Array> }> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { ok: true, text: new TextDecoder("utf-8").decode(merged) };
    }
    if (!value || value.byteLength === 0) continue;
    chunks.push(value);
    total += value.byteLength;
    if (total > limitBytes) {
      const passthrough = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
        },
        async pull(controller) {
          const next = await reader.read();
          if (next.done) {
            controller.close();
            return;
          }
          controller.enqueue(next.value);
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      });
      return { ok: false, stream: passthrough };
    }
  }
}

function isVersionPinnedPath(pathname: string): boolean {
  return (
    /@\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\//.test(pathname) ||
    /\/resolve\/[0-9a-f]{40}\//.test(pathname)
  );
}

const NON_JS_PROXY_CSP = "sandbox; default-src 'none'; frame-ancestors 'none'";
const JS_PROXY_CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; connect-src 'self' blob: data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

function proxyHeaders(extra?: Record<string, string>, isJs = false): Headers {
  const headers = new Headers(extra);
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-CZ-CDN-Proxy", "1");
  if (!headers.has("Content-Security-Policy")) {
    headers.set("Content-Security-Policy", isJs ? JS_PROXY_CSP : NON_JS_PROXY_CSP);
  }
  return headers;
}

function hasUnsafePathTraversal(rawPath: string): boolean {
  if (/[\\]|%5c|%255c|%252f|%252e|%2e%2e/i.test(rawPath)) return true;
  let current = rawPath;
  for (let round = 0; round < 3; round += 1) {
    if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(current)) return true;
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return true;
    }
    if (decoded === current) return false;
    current = decoded;
  }
  // Reject paths that still mutate or contain traversal after multiple decodes
  return /(?:^|[\\/])\.\.(?:[\\/]|$)|\\|%25/i.test(current);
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
  if (hasUnsafePathTraversal(restPath)) {
    return null;
  }

  try {
    const upstream = new URL(`https://${host}/${restPath}${reqUrl.search}`);
    if (
      upstream.protocol !== "https:" ||
      !DIRECT_ALLOWED_HOSTS.has(upstream.hostname.toLowerCase()) ||
      !isAllowedUpstreamPath(upstream)
    ) {
      return null;
    }
    return upstream;
  } catch {
    return null;
  }
}

function isAllowedHfResolveCacheRedirect(initialUrl: URL, nextUrl: URL): boolean {
  if (nextUrl.protocol !== "https:") return false;
  if (nextUrl.hostname.trim().toLowerCase() !== "huggingface.co") return false;
  // initialUrl.pathname is guaranteed to be in ALLOWED_HF_PATHS:
  // `/${owner}/${repo}/resolve/${revision}/${filePath}`
  const match = /^\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/resolve\/([0-9a-f]{40})\/(.+)$/.exec(
    initialUrl.pathname,
  );
  if (!match) return false;
  const [, repo, rev] = match;
  const expectedPrefix = `/api/resolve-cache/models/${repo}/${rev}/`;
  const nextPath = nextUrl.pathname;
  if (!nextPath.startsWith(expectedPrefix) || nextPath.length <= expectedPrefix.length) {
    return false;
  }
  const rest = nextPath.slice(expectedPrefix.length);
  // Reject traversal / double-encoded separators in the cached path segment.
  if (/(?:^|\/)\.\.(?:\/|$)|%2e%2e|%252e|%5c|%255c|%252f/i.test(rest)) {
    return false;
  }
  return true;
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
      headers: proxyHeaders({
        Allow: "GET, HEAD, OPTIONS",
        "Access-Control-Max-Age": "86400",
      }),
    });
  }
  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method not allowed", {
      status: 405,
      headers: proxyHeaders({ Allow: "GET, HEAD, OPTIONS" }),
    });
  }

  const initialUrl = parseUpstreamUrl(request.url, pathParam);
  if (!initialUrl) {
    return new Response("Forbidden or invalid CDN target", {
      status: 403,
      headers: proxyHeaders(),
    });
  }
  let currentUrl: URL = initialUrl;

  const originatedFromHf = currentUrl.hostname.toLowerCase() === "huggingface.co";
  let upstreamResp: Response | null = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const okTtl = isVersionPinnedPath(currentUrl.pathname) ? 31_536_000 : 86_400;
    const isHfRedirectOrigin =
      currentUrl.hostname.toLowerCase() === "huggingface.co" &&
      /\/resolve\//.test(currentUrl.pathname);
    const init: RequestInit & {
      cf?: {
        cacheEverything?: boolean;
        cacheTtl?: number;
        cacheTtlByStatus?: Record<string, number>;
      };
    } = {
      method,
      redirect: "manual",
      headers: {
        Accept: request.headers.get("Accept") || "*/*",
      },
      // Never cache Hugging Face `/resolve/` 302 redirects (they carry expiring signed LFS URLs)
      // or non-2xx error responses at Cloudflare's edge.
      cf: isHfRedirectOrigin
        ? {
            cacheEverything: false,
            cacheTtlByStatus: { "200-299": okTtl, "300-399": 0, "400-599": 0 },
          }
        : {
            cacheEverything: true,
            cacheTtl: okTtl,
            cacheTtlByStatus: { "200-299": okTtl, "300-399": 0, "400-599": 0 },
          },
    };
    const res = await fetchImpl(currentUrl.toString(), init);

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      const loc = res.headers.get("Location");
      if (!loc || hop === MAX_REDIRECTS) {
        return new Response("Upstream redirect limit exceeded", {
          status: 502,
          headers: proxyHeaders(),
        });
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(loc, currentUrl);
      } catch {
        return new Response("Invalid upstream redirect", {
          status: 502,
          headers: proxyHeaders(),
        });
      }
      const nextHost = nextUrl.hostname.toLowerCase();
      const allowedResolveCache =
        originatedFromHf &&
        nextHost === "huggingface.co" &&
        isAllowedHfResolveCacheRedirect(initialUrl, nextUrl);
      const allowedRedirect =
        nextUrl.protocol === "https:" &&
        (isAllowedUpstreamPath(nextUrl) ||
          allowedResolveCache ||
          (originatedFromHf && isHfRedirectHost(nextHost)));
      if (!allowedRedirect) {
        return new Response("Blocked upstream redirect host", {
          status: 403,
          headers: proxyHeaders(),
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
      headers: proxyHeaders(),
    });
  }

  const upstreamContentType = upstreamResp.headers.get("Content-Type");
  const resolvedContentType = inferContentType(currentUrl.pathname, upstreamContentType);
  if (
    isDocumentCapablePath(currentUrl.pathname) ||
    isDocumentCapableMime(upstreamContentType) ||
    isDocumentCapableMime(resolvedContentType)
  ) {
    await upstreamResp.body?.cancel().catch(() => {});
    return new Response("Unsupported document-capable media type", {
      status: 415,
      headers: proxyHeaders({
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Security-Policy": NON_JS_PROXY_CSP,
        "Cache-Control": "no-store",
      }),
    });
  }

  const resolvedMime = normalizeMimeType(resolvedContentType);
  const isJavaScript =
    resolvedMime === "application/javascript" || resolvedMime === "text/javascript";
  const outHeaders = proxyHeaders(undefined, isJavaScript);
  outHeaders.set("Content-Type", resolvedContentType);
  const contentLength = upstreamResp.headers.get("Content-Length");
  const parsedContentLength = contentLength ? Number.parseInt(contentLength, 10) : 0;
  if (
    method !== "HEAD" &&
    Number.isFinite(parsedContentLength) &&
    parsedContentLength > MAX_RESPONSE_BYTES
  ) {
    await upstreamResp.body?.cancel().catch(() => {});
    return new Response("Upstream response exceeds maximum allowed size", {
      status: 413,
      headers: proxyHeaders({ "Cache-Control": "no-store" }),
    });
  }
  const contentEncoding = upstreamResp.headers.get("Content-Encoding");
  if (contentLength && !contentEncoding) outHeaders.set("Content-Length", contentLength);
  const etag = upstreamResp.headers.get("ETag");
  if (etag) outHeaders.set("ETag", etag);

  // Never echo query strings or fragments (e.g. signed HF LFS/Xet tokens) in response headers.
  outHeaders.set("X-CZ-Upstream-Url", `${currentUrl.origin}${currentUrl.pathname}`);
  outHeaders.set(
    "Cache-Control",
    upstreamResp.ok
      ? isVersionPinnedPath(currentUrl.pathname)
        ? "public, max-age=31536000, immutable"
        : "public, max-age=86400, s-maxage=604800"
      : "no-store",
  );

  const isDigestPinned = Boolean(
    cdnAssetPin(currentUrl.toString()) ||
      (initialUrl && cdnAssetPin(initialUrl.toString())),
  );
  const withinJsRewriteCap =
    !Number.isFinite(parsedContentLength) || parsedContentLength <= MAX_JS_REWRITE_BYTES;

  if (
    method !== "HEAD" &&
    upstreamResp.ok &&
    upstreamResp.body &&
    isJavaScript &&
    !isDigestPinned &&
    isJsRewriteHost(currentUrl.hostname) &&
    withinJsRewriteCap
  ) {
    const readResult = await readUpToLimit(upstreamResp.body, MAX_JS_REWRITE_BYTES);
    if (!readResult.ok) {
      return new Response(readResult.stream, {
        status: upstreamResp.status,
        statusText: upstreamResp.statusText,
        headers: outHeaders,
      });
    }
    const rewrittenText = rewriteProxiedJsBody(readResult.text, currentUrl);
    const encoded = new TextEncoder().encode(rewrittenText);
    outHeaders.set("Content-Length", String(encoded.byteLength));
    return new Response(encoded, {
      status: upstreamResp.status,
      statusText: upstreamResp.statusText,
      headers: outHeaders,
    });
  }

  return new Response(method === "HEAD" ? null : upstreamResp.body, {
    status: upstreamResp.status,
    statusText: upstreamResp.statusText,
    headers: outHeaders,
  });
}

export async function onRequest(context: CfPagesContext): Promise<Response> {
  return handleCfCdnRequest(context.request, context.params?.path);
}
