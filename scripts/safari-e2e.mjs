#!/usr/bin/env node
/**
 * Pure Safari E2E & capability test runner for macOS (safaridriver) and
 * iOS / iPadOS Simulators (Appium XCUITest).
 *
 * Uses Node 26's built-in http server and fetch() W3C WebDriver client with
 * zero third-party npm dependencies.
 *
 * Usage:
 *   node scripts/safari-e2e.mjs --target=desktop --dist=dist
 *   node scripts/safari-e2e.mjs --target=mobile --webdriver=http://127.0.0.1:4723 --udid=<UDID> --dist=dist
 *   node scripts/safari-e2e.mjs --target=tablet --webdriver=http://127.0.0.1:4723 --udid=<UDID> --dist=dist
 */

import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 as zlibCrc32, deflateSync } from "node:zlib";
import { runAllSafariSuites } from "./safari/suites.mjs";
import { decodeValidatedPngBase64, sanitizeDiagnosticText } from "./safari/sanitize.mjs";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

function parseArgs(argv) {
  const opts = {
    target: process.env.SAFARI_TARGET || "desktop",
    suite: process.env.SAFARI_SUITE || "full",
    includeMedia: process.env.SAFARI_MEDIA === "1",
    url: process.env.SAFARI_URL || "",
    dist: process.env.SAFARI_DIST || "dist",
    port: Number(process.env.SAFARI_PORT || 4173),
    webdriver: process.env.WEBDRIVER_URL || "",
    udid: process.env.SIM_UDID || "",
    deviceName: process.env.SIM_DEVICE_NAME || "",
    platformVersion: process.env.SIM_PLATFORM_VERSION || "",
    screenshotDir: process.env.SAFARI_SCREENSHOT_DIR || "test-results/safari",
    allowVmCanvasSkip: process.env.SAFARI_ALLOW_VM_CANVAS_SKIP === "1",
    exclusiveWebdriver: process.env.SAFARI_WEBDRIVER_OWNED === "1",
    prebuiltWdaPath: process.env.PREBUILT_WDA_PATH || "",
    headless:
      process.env.SAFARI_SIM_HEADLESS === "1" ||
      (process.env.CI === "true" && process.env.SAFARI_SIM_HEADLESS !== "0"),
  };
  for (const arg of argv) {
    if (arg.startsWith("--target=")) opts.target = arg.slice(9);
    else if (arg.startsWith("--suite=")) opts.suite = arg.slice(8);
    else if (arg === "--media=1" || arg === "--media") opts.includeMedia = true;
    else if (arg === "--media=0") opts.includeMedia = false;
    else if (arg === "--allow-vm-canvas-skip") opts.allowVmCanvasSkip = true;
    else if (arg === "--exclusive-webdriver") opts.exclusiveWebdriver = true;
    else if (arg === "--headless") opts.headless = true;
    else if (arg === "--no-headless") opts.headless = false;
    else if (arg.startsWith("--prebuilt-wda=")) opts.prebuiltWdaPath = arg.slice(15);
    else if (arg.startsWith("--url=")) opts.url = arg.slice(6);
    else if (arg.startsWith("--dist=")) opts.dist = arg.slice(7);
    else if (arg.startsWith("--port=")) opts.port = Number(arg.slice(7));
    else if (arg.startsWith("--webdriver=")) opts.webdriver = arg.slice(12);
    else if (arg.startsWith("--udid=")) opts.udid = arg.slice(7);
    else if (arg.startsWith("--device-name=")) opts.deviceName = arg.slice(14);
    else if (arg.startsWith("--platform-version=")) opts.platformVersion = arg.slice(19);
    else if (arg.startsWith("--screenshot-dir=")) opts.screenshotDir = arg.slice(17);
  }
  if (!opts.webdriver) {
    opts.webdriver = opts.target === "desktop" ? "http://127.0.0.1:4444" : "http://127.0.0.1:4723";
  }
  if (!["desktop", "mobile", "tablet"].includes(opts.target)) {
    throw new Error(`Invalid --target "${opts.target}". Expected desktop, mobile, or tablet.`);
  }
  if (!["quick", "full"].includes(opts.suite)) {
    throw new Error(`Invalid --suite "${opts.suite}". Expected quick or full.`);
  }
  return opts;
}

/**
 * Parse security headers from public/_headers (`/*` global block) so our
 * lightweight static server serves the exact COOP/COEP/CSP headers used in
 * production and Vite preview.
 */
function loadSecurityHeaders(repoRoot) {
  const headersPath = join(repoRoot, "public", "_headers");
  const result = {
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "credentialless",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
  };
  if (!existsSync(headersPath)) return result;
  const lines = readFileSync(headersPath, "utf8").split(/\r?\n/);
  let inGlobal = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      if (inGlobal) break;
      continue;
    }
    if (line === "/*") {
      inGlobal = true;
      continue;
    }
    if (inGlobal && line.includes(":")) {
      const idx = line.indexOf(":");
      result[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  return result;
}

function buildStaticRouteMap(rootDir) {
  const routes = new Map();
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      const urlPath = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(fullPath, urlPath);
      } else if (entry.isFile()) {
        routes.set(urlPath, fullPath);
      }
    }
  };
  walk(rootDir, "");
  return routes;
}

const HOOKS_PATH = "/__cz_test_hooks.js";

/** Shared early-bootstrap hook script injected pre-startup and idempotently via WebDriver. */
function getPageHooksSource() {
  return `(function(){
if(window.__czHooksInstalled)return;
window.__czHooksInstalled=true;
window.__czErrors=window.__czErrors||[];
window.addEventListener("error",function(e){window.__czErrors.push("error: "+(e.message||e.type));});
window.addEventListener("unhandledrejection",function(e){var m=e.reason&&e.reason.message?e.reason.message:String(e.reason);window.__czErrors.push("unhandledrejection: "+m);});
var blobMap=new Map();
var origCreate=URL.createObjectURL.bind(URL);
URL.createObjectURL=function(obj){var u=origCreate(obj);if(obj instanceof Blob)blobMap.set(u,obj);return u;};
var origClick=HTMLAnchorElement.prototype.click;
window.__czDownloads=window.__czDownloads||[];
window.__czSuppressDownloadNav=true;
HTMLAnchorElement.prototype.click=function(){
if(this.hasAttribute("download")||this.download){
var b=blobMap.get(this.href)||null;
window.__czDownloads.push({filename:this.download||"",href:this.href,blob:b,size:b?b.size:0,type:b?b.type:""});
if(window.__czSuppressDownloadNav)return;
}
return origClick.apply(this,arguments);
};
})();`;
}

function injectTestHooksBootstrap(html) {
  if (html.includes(HOOKS_PATH)) return html;
  const tag = `<script src="${HOOKS_PATH}"></script>`;
  const scriptIdx = html.search(/<script\b/i);
  if (scriptIdx >= 0) {
    return `${html.slice(0, scriptIdx)}${tag}\n${html.slice(scriptIdx)}`;
  }
  const headCloseIdx = html.search(/<\/head>/i);
  if (headCloseIdx >= 0) {
    return `${html.slice(0, headCloseIdx)}${tag}\n${html.slice(headCloseIdx)}`;
  }
  return `${tag}\n${html}`;
}

function stripTrailingSlashes(val) {
  let out = val;
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

export async function startDistServer(distDir, port, repoRoot = process.cwd(), { injectHooks = true } = {}) {
  const root = resolve(distDir);
  const indexPath = join(root, "index.html");
  if (!existsSync(indexPath)) {
    throw new Error(`Built dist/index.html not found at ${indexPath}. Run "npm run build" first.`);
  }
  const routeMap = buildStaticRouteMap(root);
  const securityHeaders = loadSecurityHeaders(repoRoot);
  const hooksBody = Buffer.from(getPageHooksSource(), "utf8");

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    let reqPath = "/index.html";
    try {
      const decoded = decodeURIComponent(reqUrl.pathname);
      reqPath = decoded === "/" ? "/index.html" : decoded;
    } catch {
      res.writeHead(400);
      res.end("Bad Request");
      return;
    }

    if (injectHooks && reqPath === HOOKS_PATH) {
      res.writeHead(200, {
        ...securityHeaders,
        "Content-Type": "text/javascript; charset=utf-8",
        "Content-Length": String(hooksBody.length),
        "Cache-Control": "no-store",
      });
      res.end(hooksBody);
      return;
    }

    // Lookup only against pre-indexed files under dist/ (prevents path traversal & fs oracle)
    const filePath = routeMap.get(reqPath) ?? indexPath;
    const ext = extname(filePath).toLowerCase();
    const mime = MIME_TYPES[ext] || "application/octet-stream";
    const body =
      injectHooks && ext === ".html"
        ? Buffer.from(injectTestHooksBootstrap(readFileSync(filePath, "utf8")), "utf8")
        : readFileSync(filePath);
    res.writeHead(200, {
      ...securityHeaders,
      "Content-Type": mime,
      "Content-Length": String(body.length),
      "Cache-Control": ext === ".html" ? "no-store" : "public, max-age=3600",
    });
    res.end(body);
  });

  await new Promise((resolveReady, rejectReady) => {
    server.once("error", rejectReady);
    server.listen(port, "127.0.0.1", () => resolveReady());
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    url: `http://127.0.0.1:${actualPort}`,
    close: () => new Promise((res) => server.close(() => res())),
  };
}

const FIXED_UPSTREAM_PATHS = new Map(
  [
    "/",
    "/index.html",
    "/home",
    "/compress/images",
    "/compress/pdf",
    "/compress/video",
    "/compress/audio",
    "/compress/gif",
    "/compress/ocr",
    "/compress/merge-pdf",
    "/compress/images-to-pdf",
    "/convert",
    "/convert/pdf-markdown",
    "/tools/archives",
    "/archives",
    "/tools/vault",
    "/vault",
    "/pdf",
    "/pdf/split",
    "/pdf/organize",
    "/pdf/remove-pages",
    "/pdf/page-numbers",
    "/pdf/nup",
    "/pdf/metadata",
    "/pdf/watermark",
    "/pdf/crop",
    "/pdf/forms",
    "/pdf/protect",
    "/pdf/repair",
    "/pdf/redact",
    "/pdf/studio",
    "/pdf-suite",
    "/about",
    "/docs",
    "/privacy",
    "/settings",
    "/earlyTheme.js",
    "/favicon.ico",
    "/favicon.png",
    "/favicon.svg",
    "/manifest.webmanifest",
    "/robots.txt",
    "/sitemap.xml",
  ].map((p) => [p, p]),
);

const SAFE_ASSET_PATH_RE = /^\/assets\/[A-Za-z0-9._/@-]+$/;

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function registerDiscoveredAssets(discoveredAssets, currentPath, bodyText, upstreamOrigin, basePath = "") {
  const baseUrl = new URL(currentPath, upstreamOrigin);
  const appRootUrl = new URL(basePath ? `${basePath}/` : "/", upstreamOrigin);
  // Capture base-prefixed/root-relative /assets/..., relative ./chunk.js, bare assets/..., and url(...) references.
  const rootAssetRx = basePath
    ? new RegExp(`["'\`](${escapeRegExp(basePath)}\\/assets\\/[A-Za-z0-9._/@-]+)["'\`]`, "g")
    : /["'`](\/assets\/[A-Za-z0-9._/@-]+)["'`]/g;
  const patterns = [
    rootAssetRx,
    /["'`](\.\.?\/[A-Za-z0-9._/@-]+)["'`]/g,
    /["'`](assets\/[A-Za-z0-9._/@-]+)["'`]/g,
    /url\(([^)]+)\)/g,
  ];
  for (const rx of patterns) {
    for (const match of bodyText.matchAll(rx)) {
      const rawRef = (match[1] || "").trim().replace(/^["']|["']$/g, "");
      if (!rawRef || rawRef.startsWith("data:") || rawRef.startsWith("blob:")) continue;
      try {
        const resolveFrom = rawRef.startsWith("assets/") ? appRootUrl : baseUrl;
        const resolved = new URL(rawRef, resolveFrom);
        if (resolved.origin !== upstreamOrigin) continue;
        let relPath = resolved.pathname;
        if (basePath) {
          if (relPath !== basePath && !relPath.startsWith(`${basePath}/`)) continue;
          relPath = relPath.slice(basePath.length) || "/";
        }
        if (SAFE_ASSET_PATH_RE.test(relPath) && !relPath.includes("..")) {
          discoveredAssets.set(relPath, relPath);
        }
      } catch {
        // Ignore unparseable asset strings inside bundled code
      }
    }
  }
}

/** Local pass-through HTTP proxy adding the same pre-startup bootstrap to external --url HTML responses. */
export async function startExternalBootstrapProxy(upstreamUrlStr, port) {
  const upstream = new URL(upstreamUrlStr);
  if ((upstream.protocol !== "http:" && upstream.protocol !== "https:") || !upstream.hostname) {
    throw new Error(`Unsupported --url "${upstreamUrlStr}". Expected http: or https: URL with hostname.`);
  }
  const basePath = upstream.pathname === "/" ? "" : stripTrailingSlashes(upstream.pathname);
  const hooksBody = Buffer.from(getPageHooksSource(), "utf8");
  const discoveredAssets = new Map();

  const server = createServer(async (req, res) => {
    const rawPath = req.url || "/";
    if (!rawPath.startsWith("/") || rawPath.startsWith("//")) {
      res.writeHead(400);
      res.end("Bad Request");
      return;
    }
    let reqUrl;
    try {
      reqUrl = new URL(rawPath, "http://127.0.0.1");
    } catch {
      res.writeHead(400);
      res.end("Bad Request");
      return;
    }
    if (reqUrl.pathname === HOOKS_PATH || (basePath && reqUrl.pathname === `${basePath}${HOOKS_PATH}`)) {
      res.writeHead(200, {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cross-Origin-Resource-Policy": "same-origin",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
        "Content-Length": String(hooksBody.length),
      });
      res.end(hooksBody);
      return;
    }

    // Resolve request path relative to configured basePath, then lookup exclusively against
    // fixed SPA/public routes or upstream-discovered /assets/ entries.
    let relPath = reqUrl.pathname;
    if (basePath) {
      if (reqUrl.pathname === basePath) {
        relPath = "/";
      } else if (reqUrl.pathname.startsWith(`${basePath}/`)) {
        relPath = reqUrl.pathname.slice(basePath.length);
      } else {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
    }

    const mappedPath =
      FIXED_UPSTREAM_PATHS.get(relPath) ?? discoveredAssets.get(relPath) ?? null;
    if (mappedPath === null) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }

    const upstreamPath = basePath ? `${basePath}${mappedPath}` : mappedPath;
    const safeUpstreamUrl = new URL(upstreamPath, upstream.origin);
    if (safeUpstreamUrl.origin !== upstream.origin) {
      res.writeHead(400);
      res.end("Bad Request");
      return;
    }
    try {
      const method = req.method === "HEAD" ? "HEAD" : "GET";
      const upRes = await fetch(safeUpstreamUrl, {
        method,
        headers: {
          accept: typeof req.headers.accept === "string" ? req.headers.accept : "*/*",
          "accept-encoding": "identity",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });

      const outHeaders = {};
      const addrInfo = server.address();
      const proxyPort = typeof addrInfo === "object" && addrInfo ? addrInfo.port : port;
      const proxyOrigin = `http://127.0.0.1:${proxyPort}`;
      for (const [k, v] of upRes.headers.entries()) {
        const lower = k.toLowerCase();
        if (
          lower === "content-encoding" ||
          lower === "content-length" ||
          lower === "transfer-encoding" ||
          lower === "strict-transport-security"
        ) {
          continue;
        }
        outHeaders[k] = lower === "location" && v.startsWith(upstream.origin) ? proxyOrigin + v.slice(upstream.origin.length) : v;
      }

      const contentType = (upRes.headers.get("content-type") || "").toLowerCase();
      if (method === "HEAD") {
        res.writeHead(upRes.status, outHeaders);
        res.end();
        return;
      }
      const rawBuf = Buffer.from(await upRes.arrayBuffer());
      const isTextAsset =
        contentType.includes("text/html") ||
        contentType.includes("javascript") ||
        contentType.includes("text/css");
      if (isTextAsset) {
        registerDiscoveredAssets(discoveredAssets, safeUpstreamUrl.pathname, rawBuf.toString("utf8"), upstream.origin, basePath);
      }
      const body = contentType.includes("text/html")
        ? Buffer.from(injectTestHooksBootstrap(rawBuf.toString("utf8")), "utf8")
        : rawBuf;
      outHeaders["content-length"] = String(body.length);
      res.writeHead(upRes.status, outHeaders);
      res.end(body);
    } catch (err) {
      res.writeHead(502);
      res.end(`Upstream proxy error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  await new Promise((resolveReady, rejectReady) => {
    server.once("error", rejectReady);
    server.listen(port, "127.0.0.1", () => resolveReady());
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    url: `http://127.0.0.1:${actualPort}${basePath}`,
    close: () => new Promise((res) => server.close(() => res())),
  };
}

export function computeSimulatorSessionTimeoutMs(
  wdaLaunchTimeout,
  wdaStartupRetries,
  wdaStartupRetryInterval = 5_000,
) {
  return Math.max(240_000, wdaLaunchTimeout * wdaStartupRetries + wdaStartupRetryInterval + 150_000);
}

export function formatDiagnosticError(err) {
  const parts = [];
  const seen = new Set();
  let cur = err;
  let depth = 0;
  while (cur != null && depth < 5) {
    if (typeof cur === "object") {
      if (seen.has(cur)) break;
      seen.add(cur);
    }
    const text = cur instanceof Error ? cur.stack || `${cur.name}: ${cur.message}` : String(cur);
    const code = typeof cur === "object" && cur !== null && "code" in cur && cur.code ? ` [code=${cur.code}]` : "";
    parts.push(depth === 0 ? `${text}${code}` : `Caused by: ${text}${code}`);
    cur = typeof cur === "object" && cur !== null && "cause" in cur ? cur.cause : null;
    depth++;
  }
  return parts.join("\n");
}

export function buildSimulatorCapabilities({
  target,
  udid = "",
  deviceName = "",
  platformVersion = "",
  initialUrl = "",
  derivedDataPath = "",
  prebuiltWdaPath = "",
  wdaLocalPort = 0,
  headless = false,
  usePreinstalledWda = false,
  usePrebuiltWda = false,
  wdaLaunchTimeout = 180_000,
  wdaStartupRetries = 2,
  wdaStartupRetryInterval = 5_000,
} = {}) {
  const defaultDevice = target === "tablet" ? "iPad" : "iPhone";
  const usePreinstalled = Boolean(usePreinstalledWda && prebuiltWdaPath);
  const caps = {
    platformName: "iOS",
    browserName: "Safari",
    "appium:automationName": "XCUITest",
    "appium:deviceName": deviceName || defaultDevice,
    ...(platformVersion ? { "appium:platformVersion": platformVersion } : {}),
    ...(udid ? { "appium:udid": udid } : {}),
    ...(initialUrl ? { "appium:safariInitialUrl": initialUrl } : {}),
    ...(headless ? { "appium:isHeadless": true } : {}),
    ...(wdaLocalPort > 0 ? { "appium:wdaLocalPort": wdaLocalPort } : {}),
    "appium:reduceMotion": true,
    "appium:noReset": true,
    "appium:autoAcceptAlerts": true,
    "appium:safariAllowPopups": true,
    "appium:includeSafariInWebviews": true,
    "appium:newCommandTimeout": 300,
    "appium:wdaLaunchTimeout": wdaLaunchTimeout,
    "appium:wdaConnectionTimeout": 240_000,
    "appium:wdaStartupRetries": wdaStartupRetries,
    "appium:wdaStartupRetryInterval": wdaStartupRetryInterval,
    ...(derivedDataPath && !usePreinstalled ? { "appium:derivedDataPath": derivedDataPath } : {}),
    "appium:showXcodeLog": true,
    "appium:webviewConnectTimeout": 60_000,
  };
  if (usePreinstalled) {
    caps["appium:usePreinstalledWDA"] = true;
    caps["appium:prebuiltWDAPath"] = prebuiltWdaPath;
  } else if (usePrebuiltWda) {
    caps["appium:usePrebuiltWDA"] = true;
  }
  return caps;
}

const RETRYABLE_TRANSIENT_CODES = new Set([
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
]);

const CONNECT_ONLY_TRANSIENT_CODES = new Set([
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "ENOTFOUND",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function collectErrorMetadata(err) {
  const codes = new Set();
  const names = new Set();
  const messages = [];
  const queue = [err];
  const seen = new Set();
  while (queue.length > 0 && seen.size < 16) {
    const cur = queue.shift();
    if (cur == null) continue;
    if (typeof cur === "object") {
      if (seen.has(cur)) continue;
      seen.add(cur);
      if (typeof cur.code === "string" && cur.code) {
        codes.add(cur.code.toUpperCase());
      }
      if (typeof cur.name === "string" && cur.name) {
        names.add(cur.name);
      }
      if (typeof cur.message === "string" && cur.message) {
        messages.push(cur.message);
      }
      if ("cause" in cur && cur.cause) queue.push(cur.cause);
      if (Array.isArray(cur.errors)) {
        for (const inner of cur.errors) queue.push(inner);
      }
    } else {
      messages.push(String(cur));
    }
  }
  return { codes, names, message: messages.join(" | ") };
}

export function classifySessionCreateError(err) {
  const { codes, names, message } = collectErrorMetadata(err);
  const hasExplicitRequestSent = Boolean(
    err && typeof err === "object" && "requestSent" in err && typeof err.requestSent === "boolean",
  );
  const isClientTimeout =
    Boolean(err && typeof err === "object" && err.isClientTimeout) || names.has("TimeoutError");
  if (isClientTimeout) {
    if (hasExplicitRequestSent && err.requestSent === false) {
      return { kind: "retryable-transient", reason: "client-timeout", message };
    }
    return { kind: "ambiguous", reason: "client-timeout", message };
  }

  const requestSent = Boolean(err && typeof err === "object" && err.requestSent);
  if (requestSent && (codes.has("ECONNRESET") || codes.has("EPIPE"))) {
    return { kind: "ambiguous", reason: "post-send-reset", message };
  }
  if (requestSent && codes.has("ETIMEDOUT")) {
    return { kind: "ambiguous", reason: "post-send-timeout", message };
  }

  for (const code of codes) {
    if (CONNECT_ONLY_TRANSIENT_CODES.has(code) || (!requestSent && RETRYABLE_TRANSIENT_CODES.has(code))) {
      return { kind: "retryable-transient", reason: code, message };
    }
  }

  if (/session not created|RWIApplication/i.test(message)) {
    return { kind: "retryable-server", reason: "session-not-created", message };
  }

  if (requestSent && /\b(ECONNRESET|EPIPE)\b/i.test(message)) {
    return { kind: "ambiguous", reason: "post-send-reset", message };
  }
  if (requestSent && /\bETIMEDOUT\b/i.test(message)) {
    return { kind: "ambiguous", reason: "post-send-timeout", message };
  }

  if (/\b(ETIMEDOUT|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOTFOUND)\b/i.test(message)) {
    return { kind: "retryable-transient", reason: "network-message", message };
  }

  return { kind: "fatal", reason: "non-retryable", message };
}

/**
 * Minimal W3C WebDriver HTTP JSON client compatible with safaridriver & Appium.
 * Uses node:http / node:https instead of global fetch() so requests exceeding
 * undici's 300s default headersTimeout (such as cold simulator WDA builds)
 * are not aborted prematurely with `TypeError: fetch failed`.
 */
export class WebDriverClient {
  constructor(baseUrl, target, { exclusiveEndpoint = false } = {}) {
    this.baseUrl = stripTrailingSlashes(baseUrl);
    this.target = target;
    this.exclusiveEndpoint = Boolean(exclusiveEndpoint);
    this.sessionId = null;
    this.capturedErrors = [];
    this.hasLoadedPage = false;
    this.ownedSessionIds = new Set();
    this.baselineSessionIds = new Set();
    this.baselineKnown = false;
    this.attemptCorrelationIds = new Set();
  }

  trackAttemptCorrelation(correlationId) {
    if (typeof correlationId === "string" && correlationId) {
      this.attemptCorrelationIds.add(correlationId);
    }
  }

  trackOwnedSession(sessionId) {
    if (typeof sessionId === "string" && sessionId) {
      this.ownedSessionIds.add(sessionId);
    }
  }

  _httpRequest(method, path, body, timeoutMs = 150_000, { graceMs = 0, onSoftTimeout = null } = {}) {
    const url = new URL(`${this.baseUrl}${path}`);
    const requester = url.protocol === "https:" ? httpsRequest : httpRequest;
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = { "Content-Type": "application/json" };
    if (payload !== null) {
      headers["Content-Length"] = String(Buffer.byteLength(payload, "utf8"));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let requestSent = false;
      let softTimer = null;
      let hardTimer = null;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        if (softTimer) clearTimeout(softTimer);
        clearTimeout(hardTimer);
        fn(val);
      };

      const req = requester(
        url,
        { method, headers, agent: false },
        (res) => {
          requestSent = true;
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("error", (err) => {
            if (err && typeof err === "object") {
              try {
                err.requestSent = requestSent;
              } catch {}
            }
            done(reject, err);
          });
          res.on("end", () => {
            done(resolve, {
              status: res.statusCode ?? 0,
              text: Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );

      req.on("socket", (socket) => {
        if (!socket.connecting) {
          requestSent = true;
        } else {
          socket.once("connect", () => {
            requestSent = true;
          });
        }
      });

      const hardTimeoutMs = timeoutMs + Math.max(0, graceMs);
      if (graceMs > 0) {
        softTimer = setTimeout(() => {
          if (settled) return;
          try {
            onSoftTimeout?.();
          } catch {}
        }, timeoutMs);
        softTimer.unref?.();
      }

      hardTimer = setTimeout(() => {
        const timeoutErr = new Error(
          graceMs > 0
            ? `WebDriver ${method} ${path} timed out after ${timeoutMs}ms (+${graceMs}ms grace)`
            : `WebDriver ${method} ${path} timed out after ${timeoutMs}ms`,
        );
        timeoutErr.name = "TimeoutError";
        timeoutErr.isClientTimeout = true;
        timeoutErr.requestSent = requestSent;
        req.destroy(timeoutErr);
        done(reject, timeoutErr);
      }, hardTimeoutMs);
      hardTimer.unref?.();

      req.on("error", (err) => {
        if (err && typeof err === "object") {
          try {
            if (!("requestSent" in err)) err.requestSent = requestSent;
          } catch {}
        }
        done(reject, err);
      });
      if (payload !== null) req.write(payload);
      req.end();
    });
  }

  async req(method, path, body, timeoutMs = 150_000, httpOptions = undefined) {
    const { status, text } = await this._httpRequest(method, path, body, timeoutMs, httpOptions);
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      throw new Error(`WebDriver non-JSON response (${status}) for ${method} ${path}: ${text.slice(0, 200)}`);
    }
    const ok = status >= 200 && status < 300;
    if (!ok || (json && json.value && json.value.error)) {
      const err = json?.value?.error || `HTTP_${status}`;
      const msg = json?.value?.message || text.slice(0, 300);
      throw new Error(`WebDriver ${method} ${path} failed [${err}]: ${msg}`);
    }
    return json?.value;
  }

  async waitUntilReady(timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        const { status } = await this._httpRequest("GET", "/status", undefined, Math.max(1, Math.min(2_500, remaining)));
        if (status >= 200 && status < 300) return;
      } catch {
        // Retry until daemon is listening
      }
      const sleepMs = Math.min(400, Math.max(0, deadline - Date.now()));
      if (sleepMs > 0) await new Promise((r) => setTimeout(r, sleepMs));
    }
    throw new Error(`WebDriver endpoint ${this.baseUrl} not ready within ${timeoutMs}ms`);
  }

  _sessionListPath() {
    return this.target === "desktop" ? "/sessions" : "/appium/sessions";
  }

  async _listSessions(timeoutMs = 5_000) {
    const path = this._sessionListPath();
    const sessions = await this.req("GET", path, undefined, timeoutMs);
    if (!Array.isArray(sessions)) {
      throw new Error(`WebDriver GET ${path} returned non-array payload: ${JSON.stringify(sessions)}`);
    }
    return sessions;
  }

  async _snapshotBaselineSessions() {
    this.baselineSessionIds.clear();
    this.baselineKnown = false;
    try {
      const sessions = await this._listSessions(5_000);
      this.baselineKnown = true;
      for (const s of sessions) {
        const sid = s?.id || s?.sessionId;
        if (sid) this.baselineSessionIds.add(sid);
      }
    } catch {
      // Some minimal WebDriver endpoints may not implement GET /sessions.
      // Leaving baselineKnown=false prevents deleting unowned sessions.
      this.baselineKnown = false;
    }
  }

  _isOwnedOrCreatedCandidate(sessionEntry, udid = "") {
    const sid = sessionEntry?.id || sessionEntry?.sessionId;
    if (!sid) return false;
    if (this.ownedSessionIds.has(sid)) return true;
    if (!this.baselineKnown || this.baselineSessionIds.has(sid)) return false;
    const capUdid = sessionEntry?.capabilities?.udid || sessionEntry?.capabilities?.["appium:udid"] || "";
    if (udid && capUdid && capUdid !== udid) return false;
    const corrId =
      sessionEntry?.correlationId ||
      sessionEntry?.capabilities?.["compressz:attemptId"] ||
      sessionEntry?.capabilities?.["appium:compresszAttemptId"] ||
      "";
    if (corrId && this.attemptCorrelationIds.has(corrId)) {
      return true;
    }
    return this.exclusiveEndpoint;
  }

  async cleanupOrphanedSessions(udid = "", { throwOnError = false, settleDelayMs = 1_500 } = {}) {
    if (this.ownedSessionIds.size === 0 && !this.baselineKnown) {
      return [];
    }
    try {
      const targets = new Set();
      if (this.baselineKnown) {
        const sessions = await this._listSessions(5_000);
        for (const s of sessions) {
          const sid = s?.id || s?.sessionId;
          if (!sid) continue;
          if (this._isOwnedOrCreatedCandidate(s, udid)) {
            this.ownedSessionIds.add(sid);
            targets.add(sid);
          }
        }
      }
      for (const sid of this.ownedSessionIds) {
        if (!this.baselineSessionIds.has(sid)) {
          targets.add(sid);
        }
      }
      const deletedIds = [];
      for (const sid of targets) {
        try {
          await this.req("DELETE", `/session/${sid}`, undefined, 10_000);
          this.ownedSessionIds.delete(sid);
          deletedIds.push(sid);
        } catch (err) {
          if (throwOnError) {
            throw new Error(
              `Failed to delete owned WebDriver session "${sid}": ${err instanceof Error ? err.message : String(err)}`,
              { cause: err },
            );
          }
        }
      }
      if (deletedIds.length > 0 && settleDelayMs > 0) {
        await new Promise((r) => setTimeout(r, settleDelayMs));
      }
      return deletedIds;
    } catch (err) {
      if (throwOnError) throw err;
      return [];
    }
  }

  async _recoverAmbiguousSessionCreation({
    udid = "",
    recoveryPollMs = 0,
    settleDelayMs = 1_500,
    originalErr,
    reason,
  }) {
    if (!this.baselineKnown && this.ownedSessionIds.size === 0) {
      throw new Error(
        `Session creation failed ambiguously (${originalErr instanceof Error ? originalErr.message : String(originalErr)}) and session baseline is unavailable; refusing to retry without verifying active sessions.`,
        { cause: originalErr },
      );
    }

    const pollMs = Math.max(0, recoveryPollMs);
    const deadline = Date.now() + pollMs;
    const stepMs =
      pollMs <= 500
        ? Math.max(20, Math.min(200, Math.floor(pollMs / 4) || 20))
        : Math.max(500, Math.min(1_000, Math.floor(pollMs / 4)));
    let candidateIds = [];

    while (true) {
      let sessions;
      try {
        sessions = await this._listSessions(5_000);
      } catch (listErr) {
        throw new Error(
          `Session creation failed ambiguously (${originalErr instanceof Error ? originalErr.message : String(originalErr)}) and GET ${this._sessionListPath()} failed during recovery (${listErr instanceof Error ? listErr.message : String(listErr)}); refusing to create a duplicate session.`,
          { cause: listErr },
        );
      }

      const found = [];
      for (const s of sessions) {
        const sid = s?.id || s?.sessionId;
        if (!sid) continue;
        if (this._isOwnedOrCreatedCandidate(s, udid)) {
          this.ownedSessionIds.add(sid);
          found.push(sid);
        }
      }
      if (found.length > 0) {
        candidateIds = found;
        break;
      }
      if (Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, Math.min(stepMs, Math.max(1, deadline - Date.now()))));
    }

    if (candidateIds.length > 0) {
      for (const sid of candidateIds) {
        try {
          await this.req("DELETE", `/session/${sid}`, undefined, 10_000);
          this.ownedSessionIds.delete(sid);
        } catch (delErr) {
          throw new Error(
            `Recovered timed-out session "${sid}" could not be deleted (${delErr instanceof Error ? delErr.message : String(delErr)}); refusing to create a duplicate session.`,
            { cause: delErr },
          );
        }
      }
      if (settleDelayMs > 0) {
        await new Promise((r) => setTimeout(r, settleDelayMs));
      }
      return { recoveredAndCleaned: true, cleanedIds: candidateIds };
    }

    if (reason === "client-timeout" || reason === "post-send-reset" || reason === "post-send-timeout") {
      throw new Error(
        `${originalErr instanceof Error ? originalErr.message : String(originalErr)}; refusing to retry POST /session while the original request may still be active.`,
        { cause: originalErr },
      );
    }

    return { recoveredAndCleaned: false, cleanedIds: [] };
  }

  async createSession({
    udid,
    deviceName,
    platformVersion,
    initialUrl,
    prebuiltWdaPath = "",
    headless = false,
    desktopRetries = 3,
    retryDelayMs = 2_000,
    desktopTimeoutMs = 90_000,
    timeoutGraceMs,
    recoveryPollMs,
    correlationId = "",
  } = {}) {
    if (correlationId) {
      this.trackAttemptCorrelation(correlationId);
    }
    await this._snapshotBaselineSessions();
    let val = null;
    if (this.target === "desktop") {
      const attempts = Math.max(1, Number(desktopRetries) || 1);
      const timeoutMs = Math.max(1, Number(desktopTimeoutMs) || 90_000);
      const graceMs =
        timeoutGraceMs !== undefined ? Math.max(0, Number(timeoutGraceMs) || 0) : Math.min(5_000, timeoutMs);
      const pollMs =
        recoveryPollMs !== undefined
          ? Math.max(0, Number(recoveryPollMs) || 0)
          : Math.min(2_000, Math.max(250, timeoutMs * 4));
      const settleDelayMs = retryDelayMs > 0 ? Math.min(1_500, retryDelayMs) : 0;
      let lastErr = null;
      for (let i = 0; i < attempts; i++) {
        if (i > 0 && this.ownedSessionIds.size > 0) {
          await this.cleanupOrphanedSessions("", { throwOnError: true, settleDelayMs });
        }
        const attemptStart = Date.now();
        console.log(
          `[safari:desktop] Starting Safari session attempt ${i + 1}/${attempts} (timeout ${Math.round(timeoutMs / 1000)}s)...`,
        );
        try {
          val = await this.req(
            "POST",
            "/session",
            {
              capabilities: {
                alwaysMatch: {
                  browserName: "safari",
                  "safari:automaticInspection": false,
                  ...(correlationId ? { "compressz:attemptId": correlationId } : {}),
                },
              },
            },
            timeoutMs,
            {
              graceMs,
              onSoftTimeout: () => {
                console.warn(
                  `[safari:desktop] Session attempt ${i + 1} exceeded ${timeoutMs}ms; waiting up to ${graceMs}ms for in-flight request to settle...`,
                );
              },
            },
          );
          if (val?.sessionId) {
            this.trackOwnedSession(val.sessionId);
          }
          console.log(
            `[safari:desktop] Session attempt ${i + 1} ready in ${((Date.now() - attemptStart) / 1000).toFixed(1)}s`,
          );
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          const classification = classifySessionCreateError(err);
          console.warn(`[safari:desktop] Session attempt ${i + 1} failed (${classification.reason}): ${classification.message}`);
          if (classification.kind === "ambiguous") {
            await this._recoverAmbiguousSessionCreation({
              recoveryPollMs: pollMs,
              settleDelayMs,
              originalErr: err,
              reason: classification.reason,
            });
            if (i + 1 >= attempts) {
              throw err;
            }
          } else if (classification.kind === "fatal" || i + 1 >= attempts) {
            throw err;
          }
          if (retryDelayMs > 0) {
            await new Promise((r) => setTimeout(r, retryDelayMs));
          }
        }
      }
      if (lastErr) throw lastErr;
    } else {
      const derivedDataPath =
        process.env.WDA_DERIVED_DATA_PATH || join(homedir(), ".cache", "compressz-wda-derived-data");
      const cleanDerivedDataPath = `${resolve(derivedDataPath)}-fresh`;
      mkdirSync(derivedDataPath, { recursive: true, mode: 0o700 });

      const hasPrebuilt = Boolean(prebuiltWdaPath && existsSync(prebuiltWdaPath));
      if (prebuiltWdaPath && !hasPrebuilt) {
        console.warn(`[safari:${this.target}] Prebuilt WDA not found at ${prebuiltWdaPath}; using Xcode build.`);
      }
      const derivedAppPath = join(
        derivedDataPath,
        "Build",
        "Products",
        "Debug-iphonesimulator",
        "WebDriverAgentRunner-Runner.app",
      );
      const hasDerivedApp = existsSync(derivedAppPath);

      const attempts = [];
      if (hasPrebuilt) {
        attempts.push({
          label: "preinstalled WDA",
          usePreinstalledWda: true,
          usePrebuiltWda: false,
          derivedDataPath,
          cleanDerivedData: false,
          wdaLaunchTimeout: 180_000,
          wdaStartupRetries: 1,
          wdaStartupRetryInterval: 5_000,
        });
      }
      if (hasDerivedApp) {
        attempts.push({
          label: "prebuilt DerivedData WDA",
          usePreinstalledWda: false,
          usePrebuiltWda: true,
          derivedDataPath,
          cleanDerivedData: false,
          wdaLaunchTimeout: 180_000,
          wdaStartupRetries: 2,
          wdaStartupRetryInterval: 5_000,
        });
      }
      attempts.push({
        label: "xcodebuild WDA",
        usePreinstalledWda: false,
        usePrebuiltWda: false,
        derivedDataPath: cleanDerivedDataPath,
        cleanDerivedData: true,
        wdaLaunchTimeout: 180_000,
        wdaStartupRetries: 2,
        wdaStartupRetryInterval: 5_000,
      });

      const settleDelayMs = retryDelayMs > 0 ? Math.min(1_500, retryDelayMs) : 0;
      let lastErr = null;
      for (let i = 0; i < attempts.length; i++) {
        const a = attempts[i];
        if (i > 0 && this.ownedSessionIds.size > 0) {
          await this.cleanupOrphanedSessions(udid, { throwOnError: true, settleDelayMs });
        }
        if (a.cleanDerivedData) {
          rmSync(a.derivedDataPath, { recursive: true, force: true });
          mkdirSync(a.derivedDataPath, { recursive: true, mode: 0o700 });
        }
        const alwaysMatch = buildSimulatorCapabilities({
          target: this.target,
          udid,
          deviceName,
          platformVersion,
          initialUrl,
          derivedDataPath: a.derivedDataPath,
          prebuiltWdaPath: hasPrebuilt ? prebuiltWdaPath : "",
          wdaLocalPort: this.target === "tablet" ? 8101 : 8100,
          headless,
          usePreinstalledWda: a.usePreinstalledWda,
          usePrebuiltWda: a.usePrebuiltWda,
          wdaLaunchTimeout: a.wdaLaunchTimeout,
          wdaStartupRetries: a.wdaStartupRetries,
          wdaStartupRetryInterval: a.wdaStartupRetryInterval,
        });
        const sessionTimeoutMs = computeSimulatorSessionTimeoutMs(
          a.wdaLaunchTimeout,
          a.wdaStartupRetries,
          a.wdaStartupRetryInterval,
        );
        const graceMs =
          timeoutGraceMs !== undefined ? Math.max(0, Number(timeoutGraceMs) || 0) : Math.min(5_000, sessionTimeoutMs);
        const pollMs =
          recoveryPollMs !== undefined
            ? Math.max(0, Number(recoveryPollMs) || 0)
            : Math.min(10_000, Math.max(250, sessionTimeoutMs * 4));
        const attemptStart = Date.now();
        console.log(
          `[safari:${this.target}] Starting session attempt ${i + 1}/${attempts.length} (${a.label}, timeout ${Math.round(sessionTimeoutMs / 1000)}s)...`,
        );
        try {
          val = await this.req(
            "POST",
            "/session",
            {
              capabilities: {
                alwaysMatch: {
                  ...alwaysMatch,
                  ...(correlationId ? { "appium:compresszAttemptId": correlationId } : {}),
                },
              },
            },
            sessionTimeoutMs,
            {
              graceMs,
              onSoftTimeout: () => {
                console.warn(
                  `[safari:${this.target}] Session start (${a.label}) exceeded ${sessionTimeoutMs}ms; waiting up to ${graceMs}ms for in-flight request to settle...`,
                );
              },
            },
          );
          if (val?.sessionId) {
            this.trackOwnedSession(val.sessionId);
          }
          console.log(
            `[safari:${this.target}] Session attempt ${i + 1} (${a.label}) ready in ${((Date.now() - attemptStart) / 1000).toFixed(1)}s`,
          );
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          const classification = classifySessionCreateError(err);
          if (classification.kind === "ambiguous") {
            await this._recoverAmbiguousSessionCreation({
              udid,
              recoveryPollMs: pollMs,
              settleDelayMs,
              originalErr: err,
              reason: classification.reason,
            });
          }
          if (i + 1 < attempts.length) {
            const msg = err instanceof Error ? err.message : String(err);
            console.warn(
              `[safari:${this.target}] Session start (${a.label}) failed after ${((Date.now() - attemptStart) / 1000).toFixed(1)}s: ${msg}; retrying fallback...`,
            );
          }
        }
      }
      if (lastErr) throw lastErr;
    }

    this.sessionId = val?.sessionId;
    if (!this.sessionId) {
      throw new Error(`WebDriver session creation returned no sessionId: ${JSON.stringify(val)}`);
    }
    this.trackOwnedSession(this.sessionId);
    await this.req("POST", `/session/${this.sessionId}/timeouts`, {
      script: 120_000,
      pageLoad: 60_000,
      implicit: 0,
    });
    if (this.target === "desktop") {
      await this.setWindowRect(1280, 820);
    }
  }

  async deleteSession() {
    const toDelete = new Set(this.ownedSessionIds);
    if (this.sessionId) toDelete.add(this.sessionId);
    this.sessionId = null;
    for (const sid of toDelete) {
      await this.req("DELETE", `/session/${sid}`, undefined, 10_000)
        .then(() => {
          this.ownedSessionIds.delete(sid);
        })
        .catch(() => {});
    }
  }

  async setWindowRect(width, height) {
    await this.req("POST", `/session/${this.sessionId}/window/rect`, {
      x: 0,
      y: 0,
      width,
      height,
    });
  }

  async getWindowRect() {
    return this.req("GET", `/session/${this.sessionId}/window/rect`);
  }

  async harvestPageErrors(drain = true) {
    if (!this.sessionId || !this.hasLoadedPage) return [...this.capturedErrors];
    try {
      const harvested = await this.execute((shouldDrain) => {
        const route = `${location.pathname}${location.search}` || "/";
        const raw = Array.isArray(window.__czErrors) ? window.__czErrors : [];
        const tagged = raw.map((msg) => `[${route}] ${msg}`);
        if (shouldDrain && Array.isArray(window.__czErrors)) {
          window.__czErrors.length = 0;
        }
        return tagged;
      }, drain);
      if (Array.isArray(harvested) && harvested.length > 0) {
        this.capturedErrors.push(...harvested);
      }
    } catch {
      // Ignore if current page context is unavailable during transition
    }
    return [...this.capturedErrors];
  }

  async goto(url) {
    if (this.hasLoadedPage) {
      await this.harvestPageErrors(true);
    }
    await this.req("POST", `/session/${this.sessionId}/url`, { url });
    this.hasLoadedPage = true;
    await this.installPageHooks();
  }

  async reload() {
    if (this.hasLoadedPage) {
      await this.harvestPageErrors(true);
    }
    await this.req("POST", `/session/${this.sessionId}/refresh`, {});
    this.hasLoadedPage = true;
    await this.installPageHooks();
  }

  async back() {
    if (this.hasLoadedPage) {
      await this.harvestPageErrors(true);
    }
    await this.req("POST", `/session/${this.sessionId}/back`, {});
    this.hasLoadedPage = true;
    await this.installPageHooks();
  }

  async getUrl() {
    return this.req("GET", `/session/${this.sessionId}/url`);
  }

  async getTitle() {
    return this.req("GET", `/session/${this.sessionId}/title`);
  }

  async executeWithTimeout(timeoutMs, fnOrCode, ...args) {
    const script =
      typeof fnOrCode === "function"
        ? `return (${fnOrCode}).apply(null, arguments);`
        : fnOrCode;
    return this.req(
      "POST",
      `/session/${this.sessionId}/execute/sync`,
      {
        script,
        args,
      },
      timeoutMs,
    );
  }

  async execute(fnOrCode, ...args) {
    return this.executeWithTimeout(150_000, fnOrCode, ...args);
  }

  async executeAsync(fnOrCode, ...args) {
    const script =
      typeof fnOrCode === "function"
        ? `const __cb = arguments[arguments.length - 1]; const __args = Array.prototype.slice.call(arguments, 0, -1); Promise.resolve((${fnOrCode}).apply(null, __args)).then((v) => __cb({ ok: true, value: v }), (e) => __cb({ ok: false, error: String(e && e.message ? e.message : e) }));`
        : fnOrCode;
    const res = await this.req("POST", `/session/${this.sessionId}/execute/async`, {
      script,
      args,
    });
    if (res && typeof res === "object" && "ok" in res) {
      if (!res.ok) throw new Error(res.error || "executeAsync error");
      return res.value;
    }
    return res;
  }

  async installPageHooks() {
    await this.execute(getPageHooksSource());
  }

  async collectPageErrors() {
    return this.harvestPageErrors(true);
  }

  async clearDownloads() {
    await this.execute(() => {
      window.__czDownloads = [];
    });
  }

  async readLastDownload(timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await this.executeAsync(async () => {
        const list = window.__czDownloads || [];
        if (!list.length) return null;
        const item = list[list.length - 1];
        let base64 = "";
        if (item.blob) {
          const bytes = new Uint8Array(await item.blob.arrayBuffer());
          let bin = "";
          for (let i = 0; i < bytes.length; i += 0x8000) {
            bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          }
          base64 = btoa(bin);
        }
        return {
          filename: item.filename,
          size: item.size,
          type: item.type,
          base64,
        };
      });
      if (res) {
        return {
          filename: res.filename,
          size: res.size,
          type: res.type,
          bytes: Buffer.from(res.base64, "base64"),
        };
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for captured Blob download`);
  }

  async screenshot(outPath) {
    const b64 = await this.req("GET", `/session/${this.sessionId}/screenshot`);
    writeFileSync(outPath, decodeValidatedPngBase64(b64));
  }
}

/** Write sequential [widthBytes, value] little-endian integers into a Buffer. */
function packLE(size, fields) {
  const buf = Buffer.alloc(size);
  for (const [offset, width, val] of fields) {
    if (width === 2) buf.writeUInt16LE(val, offset);
    else if (width === 4) buf.writeUInt32LE(val >>> 0, offset);
  }
  return buf;
}

/** Generate synthetic test fixtures in pure Node (no checked-in binary blobs). */
export function buildNodeFixtures() {
  const buildPdf = (pages, author) => {
    const fontId = 3 + pages.length * 2;
    const refs = pages.map((_, i) => `${3 + i} 0 R`).join(" ");
    const objs = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      `<< /Type /Pages /Kids [${refs}] /Count ${pages.length} >>`,
      ...pages.map(
        (_, i) =>
          `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${3 + pages.length + i} 0 R >>`,
      ),
      ...pages.map((txt) => {
        const stream = `BT /F1 24 Tf 72 720 Td (${txt}) Tj ET`;
        return `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
      }),
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
      ...(author ? [`<< /Author (${author}) >>`] : []),
    ];
    const info = author ? ` /Info ${objs.length} 0 R` : "";
    const parts = ["%PDF-1.4\n"];
    const xref = ["0000000000 65535 f \n"];
    let pos = parts[0].length;
    for (let i = 0; i < objs.length; i++) {
      xref.push(`${String(pos).padStart(10, "0")} 00000 n \n`);
      const chunk = `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
      parts.push(chunk);
      pos += chunk.length;
    }
    parts.push(`xref\n0 ${objs.length + 1}\n`, ...xref, `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R${info} >>\nstartxref\n${pos}\n%%EOF\n`);
    return Buffer.from(parts.join(""), "latin1");
  };

  const buildStoreZip = (entries) => {
    const chunks = [];
    const directory = [];
    let offset = 0;
    for (const [name, content] of Object.entries(entries)) {
      const nameBuf = Buffer.from(name, "utf8");
      const dataBuf = Buffer.from(content, "utf8");
      const crc = zlibCrc32(dataBuf);
      const localHdr = packLE(30, [
        [0, 4, 0x04034b50], [4, 2, 20], [14, 4, crc],
        [18, 4, dataBuf.length], [22, 4, dataBuf.length], [26, 2, nameBuf.length],
      ]);
      const centralHdr = packLE(46, [
        [0, 4, 0x02014b50], [4, 2, 20], [6, 2, 20], [16, 4, crc],
        [20, 4, dataBuf.length], [24, 4, dataBuf.length], [28, 2, nameBuf.length], [42, 4, offset],
      ]);
      chunks.push(localHdr, nameBuf, dataBuf);
      directory.push(centralHdr, nameBuf);
      offset += 30 + nameBuf.length + dataBuf.length;
    }
    const dirBytes = directory.reduce((sum, b) => sum + b.length, 0);
    const eocd = packLE(22, [
      [0, 4, 0x06054b50], [8, 2, Object.keys(entries).length],
      [10, 2, Object.keys(entries).length], [12, 4, dirBytes], [16, 4, offset],
    ]);
    return Buffer.concat([...chunks, ...directory, eocd]);
  };

  const xmlHead = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const docx = buildStoreZip({
    "[Content_Types].xml":
      `${xmlHead}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    "_rels/.rels":
      `${xmlHead}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    "word/document.xml":
      `${xmlHead}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>CompressZ document text</w:t></w:r></w:p></w:body></w:document>`,
  });

  const buildToneWav = () => {
    const rate = 44_100;
    const pcm = Buffer.alloc(rate * 2);
    for (let i = 0; i < rate; i++) {
      pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 12_000), i * 2);
    }
    const hdr = packLE(44, [
      [4, 4, 36 + pcm.length], [16, 4, 16], [20, 2, 1], [22, 2, 1],
      [24, 4, rate], [28, 4, rate * 2], [32, 2, 2], [34, 2, 16], [40, 4, pcm.length],
    ]);
    hdr.write("RIFF", 0, "latin1");
    hdr.write("WAVEfmt ", 8, "latin1");
    hdr.write("data", 36, "latin1");
    return Buffer.concat([hdr, pcm]);
  };

  const truncatedPdf = Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n` +
      `2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n` +
      `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>\nendobj\n` +
      `4 0 obj\n<< /Length 44 >>\nstream\nBT /F1 18 Tf 50 100 Td (Salvaged Object) Tj ET\nendstream\nendobj\n`,
    "latin1",
  );

  const buildSamplePng = (width = 160, height = 120) => {
    const stride = 1 + width * 3;
    const raw = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y++) {
      const rowOff = y * stride;
      raw[rowOff] = 0; // filter None
      for (let x = 0; x < width; x++) {
        const px = rowOff + 1 + x * 3;
        const block = ((x >> 4) + (y >> 4)) % 3;
        raw[px] = block === 0 ? Math.round((x / width) * 240) : 28;
        raw[px + 1] = block === 1 ? Math.round((y / height) * 220) : 135;
        raw[px + 2] = block === 2 ? 210 : 85;
      }
    }
    const pngChunk = (type, data) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(zlibCrc32(body) >>> 0, 0);
      return Buffer.concat([len, body, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", ihdr),
      pngChunk("IDAT", deflateSync(raw)),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);
  };

  /** Encode a genuine 160x120 baseline YCbCr 4:4:4 JPEG in pure Node (ITU-T T.81 Annex K). */
  const buildSampleJpeg = (width = 160, height = 120) => {
    const qY = [
      16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55,
      14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
      18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92,
      49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
    ];
    const qC = [
      17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99,
      24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99,
      99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
      99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
    ];
    const zigzag = [
      0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5,
      12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
      35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51,
      58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
    ];
    const dcLumBits = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
    const dcLumVals = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    const dcChrBits = [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
    const dcChrVals = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    const acLumBits = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125];
    const acLumVals = [
      0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
      0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
      0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
      0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
      0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
      0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
      0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
      0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
      0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
      0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
      0xf9, 0xfa,
    ];
    const acChrBits = [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 119];
    const acChrVals = [
      0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
      0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
      0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
      0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
      0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
      0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
      0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
      0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
      0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
      0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
      0xf9, 0xfa,
    ];
    const buildHuffTable = (bits, vals) => {
      const table = new Array(256);
      let code = 0;
      let k = 0;
      for (let len = 1; len <= 16; len++) {
        for (let j = 0; j < bits[len - 1]; j++) {
          table[vals[k++]] = [code, len];
          code++;
        }
        code <<= 1;
      }
      return table;
    };
    const dcLumHT = buildHuffTable(dcLumBits, dcLumVals);
    const dcChrHT = buildHuffTable(dcChrBits, dcChrVals);
    const acLumHT = buildHuffTable(acLumBits, acLumVals);
    const acChrHT = buildHuffTable(acChrBits, acChrVals);
    const cosTab = Array.from({ length: 8 }, (_, u) =>
      Array.from({ length: 8 }, (_, x) => (u === 0 ? 1 / Math.SQRT2 : 1) * Math.cos(((2 * x + 1) * u * Math.PI) / 16)),
    );
    const bitLen = (v) => {
      let n = Math.abs(v);
      let b = 0;
      while (n > 0) {
        n >>= 1;
        b++;
      }
      return b;
    };
    const out = [
      0xff, 0xd8,
      0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
      0xff, 0xdb, 0x00, 0x43, 0x00, ...zigzag.map((i) => qY[i]),
      0xff, 0xdb, 0x00, 0x43, 0x01, ...zigzag.map((i) => qC[i]),
      0xff, 0xc0, 0x00, 0x11, 0x08, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff,
      0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
      0xff, 0xc4, 0x00, 19 + dcLumVals.length, 0x00, ...dcLumBits, ...dcLumVals,
      0xff, 0xc4, 0x00, 19 + acLumVals.length, 0x10, ...acLumBits, ...acLumVals,
      0xff, 0xc4, 0x00, 19 + dcChrVals.length, 0x01, ...dcChrBits, ...dcChrVals,
      0xff, 0xc4, 0x00, 19 + acChrVals.length, 0x11, ...acChrBits, ...acChrVals,
      0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3f, 0x00,
    ];
    let bitBuf = 0;
    let bitCount = 0;
    const writeBits = (code, len) => {
      bitBuf = (bitBuf << len) | (code & ((1 << len) - 1));
      bitCount += len;
      while (bitCount >= 8) {
        bitCount -= 8;
        const byte = (bitBuf >> bitCount) & 0xff;
        out.push(byte);
        if (byte === 0xff) out.push(0x00);
      }
    };
    const encodeBlock = (block, prevDc, qTab, dcHT, acHT) => {
      const tmp = new Float64Array(64);
      for (let y = 0; y < 8; y++) {
        for (let u = 0; u < 8; u++) {
          let sum = 0;
          for (let x = 0; x < 8; x++) sum += block[y * 8 + x] * cosTab[u][x];
          tmp[y * 8 + u] = sum * 0.5;
        }
      }
      const zz = new Int32Array(64);
      for (let k = 0; k < 64; k++) {
        const idx = zigzag[k];
        const v = Math.floor(idx / 8);
        const u = idx % 8;
        let sum = 0;
        for (let y = 0; y < 8; y++) sum += tmp[y * 8 + u] * cosTab[v][y];
        zz[k] = Math.round((sum * 0.5) / qTab[idx]);
      }
      const diff = zz[0] - prevDc;
      const dcSize = bitLen(diff);
      writeBits(...dcHT[dcSize]);
      if (dcSize > 0) writeBits(diff < 0 ? diff + (1 << dcSize) - 1 : diff, dcSize);
      let lastNz = 63;
      while (lastNz > 0 && zz[lastNz] === 0) lastNz--;
      let zeroRun = 0;
      for (let k = 1; k <= lastNz; k++) {
        if (zz[k] === 0) {
          zeroRun++;
          if (zeroRun === 16) {
            writeBits(...acHT[0xf0]);
            zeroRun = 0;
          }
        } else {
          const val = zz[k];
          const sz = bitLen(val);
          writeBits(...acHT[(zeroRun << 4) | sz]);
          writeBits(val < 0 ? val + (1 << sz) - 1 : val, sz);
          zeroRun = 0;
        }
      }
      if (lastNz < 63) writeBits(...acHT[0x00]);
      return zz[0];
    };
    let prevY = 0;
    let prevCb = 0;
    let prevCr = 0;
    const bY = new Float64Array(64);
    const bCb = new Float64Array(64);
    const bCr = new Float64Array(64);
    for (let by = 0; by < height; by += 8) {
      for (let bx = 0; bx < width; bx += 8) {
        for (let py = 0; py < 8; py++) {
          const sy = Math.min(by + py, height - 1);
          for (let px = 0; px < 8; px++) {
            const sx = Math.min(bx + px, width - 1);
            const t = (sx / width + sy / height) * 0.5;
            const block = ((sx >> 4) + (sy >> 4)) % 3;
            const r = block === 0 ? Math.round(t * 240) : 28;
            const g = block === 1 ? Math.round((sy / height) * 220) : 135;
            const b = block === 2 ? 210 : 85;
            const idx = py * 8 + px;
            bY[idx] = 0.299 * r + 0.587 * g + 0.114 * b - 128;
            bCb[idx] = -0.168736 * r - 0.331264 * g + 0.5 * b;
            bCr[idx] = 0.5 * r - 0.418688 * g - 0.081312 * b;
          }
        }
        prevY = encodeBlock(bY, prevY, qY, dcLumHT, acLumHT);
        prevCb = encodeBlock(bCb, prevCb, qC, dcChrHT, acChrHT);
        prevCr = encodeBlock(bCr, prevCr, qC, dcChrHT, acChrHT);
      }
    }
    if (bitCount > 0) writeBits((1 << (8 - bitCount)) - 1, 8 - bitCount);
    out.push(0xff, 0xd9);
    return Buffer.from(out);
  };

  return {
    pdf: buildPdf(["CompressZ sample page"]),
    pdfB: buildPdf(["Second sample page"]),
    pdfWithAuthor: buildPdf(["PDF Metadata Test"], "ConfidentialAuthorXYZ"),
    twoPagePdf: buildPdf(["Page One", "Page Two"]),
    threePagePdf: buildPdf(["Keep Alpha Page 1", "Delete Secret Page 2", "Keep Omega Page 3"]),
    manyPagePdf: buildPdf(Array.from({ length: 28 }, (_, i) => `Page ${i + 1} Content`)),
    truncatedPdf,
    markdownPdf: buildPdf(["CompressZ Markdown Heading"]),
    docx,
    wav: buildToneWav(),
    gif: Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"),
    pngPhoto: buildSamplePng(160, 120),
    jpgPhoto: buildSampleJpeg(160, 120),
    png1x1: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    ),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const screenshotDir = resolve(opts.screenshotDir);
  mkdirSync(screenshotDir, { recursive: true });
  const reportPath = join(screenshotDir, `report-${opts.target}.json`);
  const failureShotPath = join(screenshotDir, `failure-${opts.target}.png`);
  const failureLogPath = join(screenshotDir, `error-${opts.target}.txt`);
  const finalShotPath = join(screenshotDir, `final-${opts.target}.png`);

  // Allow CI / local quick check of static server only via --serve-check
  if (process.argv.includes("--serve-check")) {
    const srv = await startDistServer(opts.dist, opts.port, process.cwd(), { injectHooks: false });
    try {
      const r = await fetch(`${srv.url}/`);
      const coop = r.headers.get("cross-origin-opener-policy");
      const coep = r.headers.get("cross-origin-embedder-policy");
      console.log(`[safari-e2e] serve-check ${srv.url} status=${r.status} coop=${coop} coep=${coep}`);
      if (r.status !== 200 || coop !== "same-origin" || coep !== "credentialless") {
        throw new Error(`Unexpected headers or status from dist server`);
      }
    } finally {
      await srv.close();
    }
    return;
  }

  rmSync(reportPath, { force: true });
  rmSync(failureShotPath, { force: true });
  rmSync(failureLogPath, { force: true });
  rmSync(finalShotPath, { force: true });

  let serverHandle = null;
  let baseUrl = "";
  if (opts.url) {
    serverHandle = await startExternalBootstrapProxy(opts.url, opts.port);
    baseUrl = serverHandle.url;
    console.log(`[safari-e2e] Proxying ${opts.url} with test bootstrap at ${baseUrl}`);
  } else {
    serverHandle = await startDistServer(opts.dist, opts.port, process.cwd(), { injectHooks: true });
    baseUrl = serverHandle.url;
    console.log(`[safari-e2e] Serving ${opts.dist} at ${baseUrl}`);
  }

  const wd = new WebDriverClient(opts.webdriver, opts.target, {
    exclusiveEndpoint: opts.exclusiveWebdriver,
  });
  const startedAt = Date.now();

  try {
    await wd.waitUntilReady(45_000);
    await wd.createSession({
      udid: opts.udid,
      deviceName: opts.deviceName,
      platformVersion: opts.platformVersion,
      initialUrl: baseUrl,
      prebuiltWdaPath: opts.prebuiltWdaPath,
      headless: opts.headless,
    });
    console.log(`[safari-e2e] Started ${opts.target} session (${wd.sessionId}) at ${opts.webdriver}`);

    const fixtures = buildNodeFixtures();
    const summary = await runAllSafariSuites({
      wd,
      baseUrl,
      target: opts.target,
      suite: opts.suite,
      includeMedia: opts.includeMedia,
      allowVmCanvasSkip: opts.allowVmCanvasSkip,
      fixtures,
      screenshotDir,
    });

    writeFileSync(
      reportPath,
      JSON.stringify(
        {
          target: opts.target,
          suite: opts.suite,
          includeMedia: opts.includeMedia,
          allowVmCanvasSkip: opts.allowVmCanvasSkip,
          durationMs: Date.now() - startedAt,
          ...summary,
        },
        null,
        2,
      ),
    );
    console.log(
      `[safari-e2e] PASS (${summary.passed} checks in ${((Date.now() - startedAt) / 1000).toFixed(1)}s) -> ${reportPath}`,
    );
  } catch (err) {
    const detail = formatDiagnosticError(err);
    writeFileSync(failureLogPath, `${sanitizeDiagnosticText(detail, 16384, true)}\n`, "utf8");
    if (wd.sessionId) {
      await wd.screenshot(failureShotPath).catch(() => {});
    }
    throw err;
  } finally {
    await wd.deleteSession();
    if (serverHandle) await serverHandle.close();
  }
}

const isEntrypoint = Boolean(
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url)),
);

if (isEntrypoint) {
  main().catch((err) => {
    console.error("[safari-e2e] FAILED:", err);
    process.exit(1);
  });
}
