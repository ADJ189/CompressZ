#!/usr/bin/env node
/**
 * Pure Safari E2E & capability test runner for macOS (safaridriver) and
 * iOS / iPadOS Simulators (Appium XCUITest).
 *
 * Uses Node 24's built-in http server and fetch() W3C WebDriver client with
 * zero third-party npm dependencies.
 *
 * Usage:
 *   node scripts/safari-e2e.mjs --target=desktop --dist=dist
 *   node scripts/safari-e2e.mjs --target=mobile --webdriver=http://127.0.0.1:4723 --udid=<UDID> --dist=dist
 *   node scripts/safari-e2e.mjs --target=tablet --webdriver=http://127.0.0.1:4723 --udid=<UDID> --dist=dist
 */

import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 as zlibCrc32, deflateSync } from "node:zlib";
import { runAllSafariSuites } from "./safari/suites.mjs";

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
  };
  for (const arg of argv) {
    if (arg.startsWith("--target=")) opts.target = arg.slice(9);
    else if (arg.startsWith("--suite=")) opts.suite = arg.slice(8);
    else if (arg === "--media=1" || arg === "--media") opts.includeMedia = true;
    else if (arg === "--media=0") opts.includeMedia = false;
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

function registerDiscoveredAssets(discoveredAssets, currentPath, bodyText, upstreamOrigin) {
  const baseUrl = new URL(currentPath, upstreamOrigin);
  // Capture root-relative /assets/... and relative ./chunk.js or url(...) references from upstream HTML/JS/CSS.
  const patterns = [
    /["'`](\/assets\/[A-Za-z0-9._/@-]+)["'`]/g,
    /["'`](\.\.?\/[A-Za-z0-9._/@-]+)["'`]/g,
    /url\(([^)]+)\)/g,
  ];
  for (const rx of patterns) {
    for (const match of bodyText.matchAll(rx)) {
      const rawRef = (match[1] || "").trim().replace(/^["']|["']$/g, "");
      if (!rawRef || rawRef.startsWith("data:") || rawRef.startsWith("blob:")) continue;
      try {
        const resolved = new URL(rawRef, baseUrl);
        if (resolved.origin !== upstreamOrigin) continue;
        const p = resolved.pathname;
        if (SAFE_ASSET_PATH_RE.test(p) && !p.includes("..")) {
          discoveredAssets.set(p, p);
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
    if (reqUrl.pathname === HOOKS_PATH) {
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

    // Lookup exclusively against fixed SPA/public routes or upstream-discovered /assets/ entries.
    // Never propagate req.url path or query characters into the upstream fetch() URL.
    const mappedPath =
      FIXED_UPSTREAM_PATHS.get(reqUrl.pathname) ?? discoveredAssets.get(reqUrl.pathname) ?? null;
    if (mappedPath === null) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }

    const safeUpstreamUrl = new URL(mappedPath, upstream.origin);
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
        registerDiscoveredAssets(discoveredAssets, mappedPath, rawBuf.toString("utf8"), upstream.origin);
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
  const basePath = upstream.pathname === "/" ? "" : stripTrailingSlashes(upstream.pathname);
  return {
    url: `http://127.0.0.1:${actualPort}${basePath}`,
    close: () => new Promise((res) => server.close(() => res())),
  };
}

/** Minimal W3C WebDriver HTTP JSON client compatible with safaridriver & Appium. */
export class WebDriverClient {
  constructor(baseUrl, target) {
    this.baseUrl = stripTrailingSlashes(baseUrl);
    this.target = target;
    this.sessionId = null;
    this.capturedErrors = [];
    this.hasLoadedPage = false;
  }

  async req(method, path, body, timeoutMs = 150_000) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      throw new Error(`WebDriver non-JSON response (${res.status}) for ${method} ${path}: ${text.slice(0, 200)}`);
    }
    if (!res.ok || (json && json.value && json.value.error)) {
      const err = json?.value?.error || `HTTP_${res.status}`;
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
        const res = await fetch(`${this.baseUrl}/status`, {
          signal: AbortSignal.timeout(Math.max(1, Math.min(2_500, remaining))),
        });
        if (res.ok) return;
      } catch {
        // Retry until daemon is listening
      }
      const sleepMs = Math.min(400, Math.max(0, deadline - Date.now()));
      if (sleepMs > 0) await new Promise((r) => setTimeout(r, sleepMs));
    }
    throw new Error(`WebDriver endpoint ${this.baseUrl} not ready within ${timeoutMs}ms`);
  }

  async createSession({ udid, deviceName, platformVersion, initialUrl } = {}) {
    const defaultDevice = this.target === "tablet" ? "iPad" : "iPhone";
    let derivedDataPath = null;
    if (this.target !== "desktop") {
      derivedDataPath =
        process.env.WDA_DERIVED_DATA_PATH || join(homedir(), ".cache", "compressz-wda-derived-data");
      mkdirSync(derivedDataPath, { recursive: true, mode: 0o700 });
    }
    const alwaysMatch =
      this.target === "desktop"
        ? {
            browserName: "safari",
            "safari:automaticInspection": false,
          }
        : {
            platformName: "iOS",
            browserName: "Safari",
            "appium:automationName": "XCUITest",
            "appium:deviceName": deviceName || defaultDevice,
            ...(platformVersion ? { "appium:platformVersion": platformVersion } : {}),
            ...(udid ? { "appium:udid": udid } : {}),
            ...(initialUrl ? { "appium:safariInitialUrl": initialUrl } : {}),
            "appium:noReset": true,
            "appium:autoAcceptAlerts": true,
            "appium:safariAllowPopups": true,
            "appium:newCommandTimeout": 300,
            "appium:wdaLaunchTimeout": 240_000,
            "appium:wdaConnectionTimeout": 240_000,
            "appium:wdaStartupRetries": 3,
            "appium:wdaStartupRetryInterval": 10_000,
            "appium:derivedDataPath": derivedDataPath,
            "appium:showXcodeLog": true,
            "appium:webviewConnectTimeout": 60_000,
          };

    const sessionTimeoutMs = this.target === "desktop" ? 60_000 : 300_000;
    const val = await this.req(
      "POST",
      "/session",
      {
        capabilities: { alwaysMatch },
      },
      sessionTimeoutMs,
    );
    this.sessionId = val.sessionId;
    if (!this.sessionId) {
      throw new Error(`WebDriver session creation returned no sessionId: ${JSON.stringify(val)}`);
    }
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
    if (!this.sessionId) return;
    const sid = this.sessionId;
    this.sessionId = null;
    await this.req("DELETE", `/session/${sid}`, undefined, 10_000).catch(() => {});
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

  async execute(fnOrCode, ...args) {
    const script =
      typeof fnOrCode === "function"
        ? `return (${fnOrCode}).apply(null, arguments);`
        : fnOrCode;
    return this.req("POST", `/session/${this.sessionId}/execute/sync`, {
      script,
      args,
    });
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
    writeFileSync(outPath, Buffer.from(b64, "base64"));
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
  const finalShotPath = join(screenshotDir, `final-${opts.target}.png`);
  rmSync(reportPath, { force: true });
  rmSync(failureShotPath, { force: true });
  rmSync(finalShotPath, { force: true });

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

  const wd = new WebDriverClient(opts.webdriver, opts.target);
  const startedAt = Date.now();

  try {
    await wd.waitUntilReady(45_000);
    await wd.createSession({
      udid: opts.udid,
      deviceName: opts.deviceName,
      platformVersion: opts.platformVersion,
      initialUrl: baseUrl,
    });
    console.log(`[safari-e2e] Started ${opts.target} session (${wd.sessionId}) at ${opts.webdriver}`);

    const fixtures = buildNodeFixtures();
    const summary = await runAllSafariSuites({
      wd,
      baseUrl,
      target: opts.target,
      suite: opts.suite,
      includeMedia: opts.includeMedia,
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
    await wd.screenshot(failureShotPath).catch(() => {});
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
