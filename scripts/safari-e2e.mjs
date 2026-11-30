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
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { crc32 as zlibCrc32 } from "node:zlib";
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

export async function startDistServer(distDir, port, repoRoot = process.cwd()) {
  const root = resolve(distDir);
  const indexPath = join(root, "index.html");
  if (!existsSync(indexPath)) {
    throw new Error(`Built dist/index.html not found at ${indexPath}. Run "npm run build" first.`);
  }
  const routeMap = buildStaticRouteMap(root);
  const securityHeaders = loadSecurityHeaders(repoRoot);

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

    // Lookup only against pre-indexed files under dist/ (prevents path traversal & fs oracle)
    const filePath = routeMap.get(reqPath) ?? indexPath;
    const ext = extname(filePath).toLowerCase();
    const mime = MIME_TYPES[ext] || "application/octet-stream";
    const body = readFileSync(filePath);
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

/** Minimal W3C WebDriver HTTP JSON client compatible with safaridriver & Appium. */
export class WebDriverClient {
  constructor(baseUrl, target) {
    let trimmed = baseUrl;
    while (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
    this.baseUrl = trimmed;
    this.target = target;
    this.sessionId = null;
  }

  async req(method, path, body) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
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
      try {
        const res = await fetch(`${this.baseUrl}/status`);
        if (res.ok) return;
      } catch {
        // Retry until daemon is listening
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error(`WebDriver endpoint ${this.baseUrl} not ready within ${timeoutMs}ms`);
  }

  async createSession(udid) {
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
            "appium:deviceName": this.target === "tablet" ? "iPad" : "iPhone",
            ...(udid ? { "appium:udid": udid } : {}),
            "appium:noReset": true,
            "appium:autoAcceptAlerts": true,
            "appium:safariAllowPopups": true,
            "appium:webviewConnectTimeout": 30_000,
          };

    const val = await this.req("POST", "/session", {
      capabilities: { alwaysMatch },
    });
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
    await this.req("DELETE", `/session/${sid}`).catch(() => {});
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

  async goto(url) {
    await this.req("POST", `/session/${this.sessionId}/url`, { url });
    await this.installPageHooks();
  }

  async reload() {
    await this.req("POST", `/session/${this.sessionId}/refresh`, {});
    await this.installPageHooks();
  }

  async back() {
    await this.req("POST", `/session/${this.sessionId}/back`, {});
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
    await this.execute(() => {
      if (window.__czHooksInstalled) return;
      window.__czHooksInstalled = true;
      window.__czErrors = [];
      window.addEventListener("error", (e) => {
        window.__czErrors.push(`error: ${e.message || e.type}`);
      });
      window.addEventListener("unhandledrejection", (e) => {
        const msg = e.reason && e.reason.message ? e.reason.message : String(e.reason);
        window.__czErrors.push(`unhandledrejection: ${msg}`);
      });

      const blobMap = new Map();
      const origCreateObjectURL = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (obj) => {
        const url = origCreateObjectURL(obj);
        if (obj instanceof Blob) blobMap.set(url, obj);
        return url;
      };

      const origClick = HTMLAnchorElement.prototype.click;
      window.__czDownloads = [];
      window.__czSuppressDownloadNav = true;
      HTMLAnchorElement.prototype.click = function (...args) {
        if (this.hasAttribute("download") || this.download) {
          const blob = blobMap.get(this.href) || null;
          window.__czDownloads.push({
            filename: this.download || "",
            href: this.href,
            blob,
            size: blob ? blob.size : 0,
            type: blob ? blob.type : "",
          });
          if (window.__czSuppressDownloadNav) {
            return;
          }
        }
        return origClick.apply(this, args);
      };
    });
  }

  async collectPageErrors() {
    return (await this.execute(() => window.__czErrors || [])) || [];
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

/** Generate synthetic test fixtures in pure Node (no checked-in binary blobs). */
export function buildNodeFixtures() {
  const makePdf = (texts, author) => {
    const count = texts.length;
    const fontObjNum = 3 + count * 2;
    const kids = texts.map((_, i) => `${3 + i} 0 R`).join(" ");
    const pageObjs = texts.map(
      (_, i) =>
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] ` +
        `/Resources << /Font << /F1 ${fontObjNum} 0 R >> >> /Contents ${3 + count + i} 0 R >>`,
    );
    const contentObjs = texts.map((t) => {
      const c = `BT /F1 24 Tf 72 720 Td (${t}) Tj ET`;
      return `<< /Length ${c.length} >>\nstream\n${c}\nendstream`;
    });
    const objects = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      `<< /Type /Pages /Kids [${kids}] /Count ${count} >>`,
      ...pageObjs,
      ...contentObjs,
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ];
    let infoRef = "";
    if (author) {
      objects.push(`<< /Author (${author}) >>`);
      infoRef = ` /Info ${objects.length} 0 R`;
    }
    let out = "%PDF-1.4\n";
    const offsets = [];
    objects.forEach((b, i) => {
      offsets.push(out.length);
      out += `${i + 1} 0 obj\n${b}\nendobj\n`;
    });
    const startxref = out.length;
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
    out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${infoRef} >>\nstartxref\n${startxref}\n%%EOF\n`;
    return Buffer.from(out, "latin1");
  };

  const makeTruncatedPdf = () => {
    const c = `BT /F1 18 Tf 50 100 Td (Salvaged Object) Tj ET`;
    return Buffer.from(
      `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n` +
        `2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n` +
        `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>\nendobj\n` +
        `4 0 obj\n<< /Length ${c.length} >>\nstream\n${c}\nendstream\nendobj\n`,
      "latin1",
    );
  };

  const makeZip = (files) => {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const [name, text] of Object.entries(files)) {
      const nameBytes = Buffer.from(name, "utf8");
      const data = Buffer.from(text, "utf8");
      const crc = zlibCrc32(data);
      const local = Buffer.alloc(30 + nameBytes.length);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(data.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(nameBytes.length, 26);
      nameBytes.copy(local, 30);

      const central = Buffer.alloc(46 + nameBytes.length);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt32LE(crc, 16);
      central.writeUInt32LE(data.length, 20);
      central.writeUInt32LE(data.length, 24);
      central.writeUInt16LE(nameBytes.length, 28);
      central.writeUInt32LE(offset, 42);
      nameBytes.copy(central, 46);

      locals.push(local, data);
      centrals.push(central);
      offset += local.length + data.length;
    }
    const centralSize = centrals.reduce((n, b) => n + b.length, 0);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(centrals.length, 8);
    end.writeUInt16LE(centrals.length, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, ...centrals, end]);
  };

  const xmlHead = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const docx = makeZip({
    "[Content_Types].xml":
      xmlHead +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      "</Types>",
    "_rels/.rels":
      xmlHead +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      "</Relationships>",
    "word/document.xml":
      xmlHead +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      "<w:p><w:r><w:t>CompressZ document text</w:t></w:r></w:p></w:body></w:document>",
  });

  const makeWav = (seconds = 1, rate = 44_100) => {
    const samples = Math.round(seconds * rate);
    const data = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i++) {
      data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 12_000), i * 2);
    }
    const header = Buffer.alloc(44);
    header.write("RIFF", 0, "latin1");
    header.writeUInt32LE(36 + data.length, 4);
    header.write("WAVEfmt ", 8, "latin1");
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(rate, 24);
    header.writeUInt32LE(rate * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36, "latin1");
    header.writeUInt32LE(data.length, 40);
    return Buffer.concat([header, data]);
  };

  const pages28 = Array.from({ length: 28 }, (_, i) => `Page ${i + 1} Content`);
  return {
    pdf: makePdf(["CompressZ sample page"]),
    pdfB: makePdf(["Second sample page"]),
    pdfWithAuthor: makePdf(["PDF Metadata Test"], "ConfidentialAuthorXYZ"),
    twoPagePdf: makePdf(["Page One", "Page Two"]),
    threePagePdf: makePdf(["Keep Alpha Page 1", "Delete Secret Page 2", "Keep Omega Page 3"]),
    manyPagePdf: makePdf(pages28),
    truncatedPdf: makeTruncatedPdf(),
    markdownPdf: makePdf(["CompressZ Markdown Heading"]),
    docx,
    wav: makeWav(),
    gif: Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"),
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

  // Allow CI / local quick check of static server only via --serve-check
  if (process.argv.includes("--serve-check")) {
    const srv = await startDistServer(opts.dist, opts.port);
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
  let baseUrl = opts.url;
  if (!baseUrl) {
    serverHandle = await startDistServer(opts.dist, opts.port);
    baseUrl = serverHandle.url;
    console.log(`[safari-e2e] Serving ${opts.dist} at ${baseUrl}`);
  }

  const wd = new WebDriverClient(opts.webdriver, opts.target);
  const startedAt = Date.now();

  try {
    await wd.waitUntilReady(45_000);
    await wd.createSession(opts.udid);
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

    const reportPath = join(screenshotDir, `report-${opts.target}.json`);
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
    await wd.screenshot(join(screenshotDir, `failure-${opts.target}.png`)).catch(() => {});
    throw err;
  } finally {
    await wd.deleteSession();
    if (serverHandle) await serverHandle.close();
  }
}

const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

if (isEntrypoint) {
  main().catch((err) => {
    console.error("[safari-e2e] FAILED:", err);
    process.exit(1);
  });
}
