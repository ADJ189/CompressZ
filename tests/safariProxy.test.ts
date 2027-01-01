import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import assert from "node:assert/strict";
import { createStagedFileQueue, type UniversalStagedItem } from "../src/lib/stagedQueue.ts";

interface CreateSessionOptions {
  udid?: string;
  deviceName?: string;
  platformVersion?: string;
  initialUrl?: string;
  prebuiltWdaPath?: string;
  headless?: boolean;
  desktopRetries?: number;
  retryDelayMs?: number;
  desktopTimeoutMs?: number;
  timeoutGraceMs?: number;
  recoveryPollMs?: number;
  correlationId?: string;
}

interface WebDriverClientInstance {
  sessionId: string | null;
  ownedSessionIds: Set<string>;
  exclusiveEndpoint: boolean;
  _httpRequest: (
    method: string,
    path: string,
    body?: unknown,
    timeoutMs?: number,
    httpOptions?: unknown,
  ) => Promise<{ status: number; text: string }>;
  req: (
    method: string,
    path: string,
    body?: unknown,
    timeoutMs?: number,
    httpOptions?: unknown,
  ) => Promise<unknown>;
  trackOwnedSession: (sessionId: string) => void;
  trackAttemptCorrelation: (correlationId: string) => void;
  cleanupOrphanedSessions: (
    udid?: string,
    opts?: { throwOnError?: boolean; settleDelayMs?: number },
  ) => Promise<string[]>;
  createSession: (opts?: CreateSessionOptions) => Promise<void>;
  deleteSession: () => Promise<void>;
  executeWithTimeout: (timeoutMs: number, fnOrCode: unknown, ...args: unknown[]) => Promise<unknown>;
  execute: (fnOrCode: unknown, ...args: unknown[]) => Promise<unknown>;
}

interface SafariE2EExports {
  startExternalBootstrapProxy: (
    upstreamUrlStr: string,
    port: number,
  ) => Promise<{ url: string; close: () => Promise<void> }>;
  buildNodeFixtures: () => {
    threePagePdf: Buffer;
    [key: string]: Buffer;
  };
  buildSimulatorCapabilities: (opts: {
    target: string;
    udid?: string;
    deviceName?: string;
    platformVersion?: string;
    initialUrl?: string;
    derivedDataPath?: string;
    prebuiltWdaPath?: string;
    wdaLocalPort?: number;
    headless?: boolean;
    usePreinstalledWda?: boolean;
    usePrebuiltWda?: boolean;
    wdaLaunchTimeout?: number;
    wdaStartupRetries?: number;
    wdaStartupRetryInterval?: number;
  }) => Record<string, unknown>;
  computeSimulatorSessionTimeoutMs: (
    wdaLaunchTimeout: number,
    wdaStartupRetries: number,
    wdaStartupRetryInterval?: number,
  ) => number;
  formatDiagnosticError: (err: unknown) => string;
  classifySessionCreateError: (err: unknown) => {
    kind: "ambiguous" | "retryable-transient" | "retryable-server" | "fatal";
    reason: string;
    message: string;
  };
  WebDriverClient: new (
    baseUrl: string,
    target: "desktop" | "mobile" | "tablet",
    opts?: { exclusiveEndpoint?: boolean },
  ) => WebDriverClientInstance;
}

interface PdfInspectExports {
  extractPdfPageTexts: (bytes: Uint8Array) => string[];
  extractPdfStreamText: (bytes: Uint8Array) => string;
}

interface SanitizeExports {
  decodeValidatedPngBase64: (b64: string) => Buffer;
  sanitizeDiagnosticText: (value: unknown, maxLen?: number, allowNewlines?: boolean) => string;
  sanitizeCapabilities: (raw: Record<string, unknown>) => {
    userAgent: string;
    platform: string;
    maxTouchPoints: number;
    cores: number;
    innerWidth: number;
    innerHeight: number;
    devicePixelRatio: number;
    browserProfile: string;
    browserEngine: string;
    deviceForm: string;
    canvas2d: boolean;
    getImageDataOk: boolean;
    getImageDataError: string | null;
    toBlobError: string | null;
    [key: string]: unknown;
  };
}

interface ScriptExportsMap {
  "scripts/safari-e2e.mjs": SafariE2EExports;
  "scripts/safari/pdf-inspect.mjs": PdfInspectExports;
  "scripts/safari/sanitize.mjs": SanitizeExports;
}

const scriptModuleCache = new Map<keyof ScriptExportsMap, Promise<ScriptExportsMap[keyof ScriptExportsMap]>>();

function loadScript<K extends keyof ScriptExportsMap>(relPath: K): Promise<ScriptExportsMap[K]> {
  let mod = scriptModuleCache.get(relPath);
  if (!mod) {
    mod = import(pathToFileURL(resolve(process.cwd(), relPath)).href) as Promise<ScriptExportsMap[K]>;
    scriptModuleCache.set(relPath, mod);
  }
  return mod as Promise<ScriptExportsMap[K]>;
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ value }));
}

function assertThrowsSync(fn: () => void, message: string): void {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  assert.ok(threw, message);
}

async function withHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse, pending: ServerResponse[]) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const pending: ServerResponse[] = [];
  const server = createServer((req, res) => handler(req, res, pending));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    for (const r of pending) r.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

interface MockWdOptions {
  sessions?: () => Array<{ id: string; capabilities: Record<string, unknown>; correlationId?: string }>;
  onGetSessions?: (res: ServerResponse, url: string) => void;
  onDeleteSession?: (sid: string, res: ServerResponse) => void;
  onPostSession?: (res: ServerResponse, pending: ServerResponse[]) => void;
  onCustom?: (req: IncomingMessage, res: ServerResponse, pending: ServerResponse[]) => boolean;
}

async function withMockWebDriver(opts: MockWdOptions, run: (baseUrl: string) => Promise<void>): Promise<void> {
  return withHttpServer((req, res, pending) => {
    if (opts.onCustom?.(req, res, pending)) return;
    const url = req.url || "";
    if (req.method === "GET" && (url === "/sessions" || url === "/appium/sessions")) {
      if (opts.onGetSessions) return opts.onGetSessions(res, url);
      return sendJson(res, 200, opts.sessions ? opts.sessions() : []);
    }
    if (req.method === "DELETE" && url.startsWith("/session/")) {
      const sid = url.slice("/session/".length);
      if (opts.onDeleteSession) return opts.onDeleteSession(sid, res);
      return sendJson(res, 200, null);
    }
    if (req.method === "POST" && url === "/session" && opts.onPostSession) {
      return opts.onPostSession(res, pending);
    }
    if (req.method === "POST" && /^\/session\/[^/]+\/timeouts$/.test(url)) {
      return sendJson(res, 200, null);
    }
    if (req.method === "POST" && /^\/session\/[^/]+\/window\/rect$/.test(url)) {
      return sendJson(res, 200, { x: 0, y: 0, width: 1280, height: 820 });
    }
    res.writeHead(404);
    res.end("Not found");
  }, run);
}

async function expectCreateSessionThrows(
  client: { createSession: (opts?: CreateSessionOptions) => Promise<void> },
  opts: CreateSessionOptions,
  verify: (message: string, err: unknown) => void,
): Promise<void> {
  let caughtErr: unknown = null;
  try {
    await client.createSession(opts);
  } catch (err) {
    caughtErr = err;
  }
  assert.ok(caughtErr !== null, "Expected createSession to throw");
  verify(caughtErr instanceof Error ? caughtErr.message : String(caughtErr), caughtErr);
}

function installMockHttpPost(
  client: { _httpRequest: (method: string, path: string) => Promise<{ status: number; text: string }> },
  onPost: () => Promise<{ status: number; text: string }> | { status: number; text: string },
): void {
  client._httpRequest = async (method: string, path: string) => {
    if (method === "GET" && (path === "/sessions" || path === "/appium/sessions")) {
      return { status: 200, text: JSON.stringify({ value: [] }) };
    }
    if (method === "POST" && path === "/session") return onPost();
    return { status: 200, text: JSON.stringify({ value: null }) };
  };
}

test("safari-e2e proxy: supports root & subpath deployments and discovers bare and base-prefixed assets", async () => {
  const { startExternalBootstrapProxy } = await loadScript("scripts/safari-e2e.mjs");
  await withHttpServer(
    (req, res) => {
      const url = req.url || "/";
      if (url === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          '<!doctype html><html><head></head><body><script type="module" src="assets/app-123.js"></script></body></html>',
        );
        return;
      }
      if (url === "/sub/" || url === "/sub/compress/images") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          '<!doctype html><html><head></head><body><script type="module" src="/sub/assets/app-123.js"></script><script type="module" src="/assets/outside-999.js"></script></body></html>',
        );
        return;
      }
      if (url === "/assets/app-123.js" || url === "/sub/assets/app-123.js") {
        res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
        res.end('console.log("ok");');
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    },
    async (upUrl) => {
      // 1) Root deployment
      const rootProxy = await startExternalBootstrapProxy(upUrl, 0);
      try {
        const htmlRes = await fetch(`${rootProxy.url}/`);
        assert.deepStrictEqual(htmlRes.status, 200);
        const html = await htmlRes.text();
        assert.ok(html.includes("/__cz_test_hooks.js"), "Injects bootstrap hooks on root");
        const srcMatch = html.match(/src="(assets\/app-123\.js)"/);
        assert.ok(srcMatch !== null, "Expected bare asset script src in root HTML");

        const assetRes = await fetch(new URL(srcMatch[1], htmlRes.url));
        assert.deepStrictEqual(assetRes.status, 200);
        assert.ok((await assetRes.text()).includes('console.log("ok")'));
      } finally {
        await rootProxy.close();
      }

      // 2) Subpath deployment
      const subProxy = await startExternalBootstrapProxy(`${upUrl}/sub/`, 0);
      try {
        assert.deepStrictEqual(subProxy.url.endsWith("/sub"), true);
        const htmlRes = await fetch(`${subProxy.url}/compress/images`);
        assert.deepStrictEqual(htmlRes.status, 200);
        const html = await htmlRes.text();
        assert.ok(html.includes("/__cz_test_hooks.js"), "Injects bootstrap hooks on subpath");
        const srcMatch = html.match(/src="(\/sub\/assets\/app-123\.js)"/);
        assert.ok(srcMatch !== null, "Expected base-prefixed asset script src in nested-route HTML");

        const assetRes = await fetch(new URL(srcMatch[1], htmlRes.url));
        assert.deepStrictEqual(assetRes.status, 200);
        assert.ok((await assetRes.text()).includes('console.log("ok")'));

        const outsideRes = await fetch(`http://127.0.0.1:${new URL(subProxy.url).port}/assets/app-123.js`);
        assert.deepStrictEqual(outsideRes.status, 404);
        const outsideDiscoveredRes = await fetch(`${subProxy.url}/assets/outside-999.js`);
        assert.deepStrictEqual(outsideDiscoveredRes.status, 404);
      } finally {
        await subProxy.close();
      }
    },
  );
});

test("safari pdf-inspect: extractPdfPageTexts preserves PDF page-tree /Kids order", async () => {
  const { buildNodeFixtures } = await loadScript("scripts/safari-e2e.mjs");
  const { extractPdfPageTexts, extractPdfStreamText } = await loadScript("scripts/safari/pdf-inspect.mjs");
  const fixtures = buildNodeFixtures();
  const pageTexts = extractPdfPageTexts(fixtures.threePagePdf);
  assert.deepStrictEqual(pageTexts.length, 3);
  assert.ok(pageTexts[0].includes("Keep Alpha Page 1"));
  assert.ok(pageTexts[1].includes("Delete Secret Page 2"));
  assert.ok(pageTexts[2].includes("Keep Omega Page 3"));

  // Verify /Contents [...] array refs and linear scanning with long digit runs
  const digits = "0".repeat(20_000);
  const syntheticPdf = Buffer.from(
    [
      "%PDF-1.4",
      "1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj",
      "2 0 obj<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>endobj",
      "3 0 obj<< /Type /Page /Parent 2 0 R /Contents [5 0 R 6 0 R] >>endobj",
      "4 0 obj<< /Type /Page /Parent 2 0 R /Contents 7 0 R >>endobj",
      `5 0 obj<< /Length 30 >>stream\n(${digits}) Tj\nBT (FirstHalf) Tj ET\nendstream\nendobj`,
      "6 0 obj<< /Length 22 >>stream\nBT (SecondHalf) Tj ET\nendstream\nendobj",
      "7 0 obj<< /Length 20 >>stream\nBT (PageTwoOnly) Tj ET\nendstream\nendobj",
      "trailer<< /Root 1 0 R >>",
    ].join("\n"),
    "latin1",
  );
  const synPages = extractPdfPageTexts(syntheticPdf);
  assert.deepStrictEqual(synPages.length, 2);
  assert.ok(synPages[0].includes("FirstHalf") && synPages[0].includes("SecondHalf"));
  assert.ok(synPages[1].includes("PageTwoOnly"));
  assert.ok(extractPdfStreamText(syntheticPdf).includes("PageTwoOnly"));

  // Verify PDF 1.5+ /Type /ObjStm compressed page trees with /Kids in reverse object order
  const objStmEntries = [
    [1, "<< /Type /Catalog /Pages 2 0 R >>"],
    [2, "<< /Type /Pages /Kids [4 0 R 3 0 R] /Count 2 >>"],
    [3, "<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>"],
    [4, "<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>"],
  ];
  let objHdr = "";
  let objBody = "";
  for (const [id, body] of objStmEntries) {
    objHdr += `${id} ${objBody.length} `;
    objBody += `${body} `;
  }
  const compressedObjStm = deflateSync(Buffer.from(objHdr + objBody, "latin1"));
  const objStmPdf = Buffer.concat([
    Buffer.from(
      "%PDF-1.7\n" +
        "5 0 obj\n<< /Length 28 >>\nstream\nBT (Keep Alpha Page 1) Tj ET\nendstream\nendobj\n" +
        "6 0 obj\n<< /Length 28 >>\nstream\nBT (Keep Omega Page 3) Tj ET\nendstream\nendobj\n" +
        `7 0 obj\n<< /Type /ObjStm /N 4 /First ${objHdr.length} /Filter /FlateDecode /Length 9 0 R >>\nstream\n`,
      "latin1",
    ),
    compressedObjStm,
    Buffer.from(
      `\nendstream\nendobj\n9 0 obj\n${compressedObjStm.length}\nendobj\n` +
        "8 0 obj\n<< /Type /XRef /Root 1 0 R /Size 10 /Length 0 >>\nstream\n\nendstream\nendobj\n" +
        "startxref\n0\n%%EOF\n",
      "latin1",
    ),
  ]);
  const objStmPages = extractPdfPageTexts(objStmPdf);
  assert.deepStrictEqual(objStmPages.length, 2);
  assert.ok(objStmPages[0].includes("Keep Omega Page 3"));
  assert.ok(objStmPages[1].includes("Keep Alpha Page 1"));

  // Odd-length UTF-16 BOM hex candidate (<FEFF004100>) must not abort inspection
  const oddUtf16Pdf = Buffer.from(
    "%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n" +
      "2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n" +
      "3 0 obj<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>endobj\n" +
      "4 0 obj<< /Length 36 >>stream\n<FEFF004100> Tj BT (AfterOddHex) Tj ET\nendstream\nendobj\n" +
      "trailer<< /Root 1 0 R >>",
    "latin1",
  );
  const oddPages = extractPdfPageTexts(oddUtf16Pdf);
  assert.deepStrictEqual(oddPages.length, 1);
  assert.ok(oddPages[0].includes("AfterOddHex"));
});

test("stagedQueue: queues multiple selections in FIFO order per route", () => {
  let value: UniversalStagedItem | null = null;
  const subs = new Set<(v: UniversalStagedItem | null) => void>();
  const { store, consume } = createStagedFileQueue({
    subscribe(fn) {
      subs.add(fn);
      fn(value);
      return () => subs.delete(fn);
    },
    get: () => value,
    set(next) {
      value = next;
      for (const fn of subs) fn(value);
    },
    update(fn) {
      this.set(fn(value));
    },
  });

  const f1 = new File(["a"], "one.mp3", { type: "audio/mpeg" });
  const f2 = new File(["b"], "two.mp3", { type: "audio/mpeg" });
  const fImg = new File(["c"], "pic.png", { type: "image/png" });

  store.set({ file: f1, targetRoute: "compress/audio" });
  store.set({ file: fImg, targetRoute: "compress/images" });
  store.set({ file: f2, targetRoute: "compress/audio" });

  const firstAudio = consume("compress/audio");
  assert.deepStrictEqual(firstAudio?.file.name, "one.mp3");

  const secondAudio = consume("compress/audio");
  assert.deepStrictEqual(secondAudio?.file.name, "two.mp3");

  const noneLeftAudio = consume("compress/audio");
  assert.deepStrictEqual(noneLeftAudio, null);

  const img = consume("compress/images");
  assert.deepStrictEqual(img?.file.name, "pic.png");
  assert.deepStrictEqual(store.get(), null);

  // Targeted items must match only their exact normalized consumer route
  const convFile = new File(["d"], "doc.pdf", { type: "application/pdf" });
  const mdFile = new File(["e"], "md.pdf", { type: "application/pdf" });
  const img2PdfFile = new File(["f"], "p.png", { type: "image/png" });
  const untargetedFile = new File(["g"], "any.bin", { type: "application/octet-stream" });

  store.set({ file: convFile, targetRoute: "convert?from=pdf&to=docx" });
  store.set({ file: mdFile, targetRoute: "convert/pdf-markdown" });
  store.set({ file: img2PdfFile, targetRoute: "compress/images-to-pdf" });
  store.set({ file: untargetedFile });

  // PdfMarkdown must not steal "convert"; Convert must not steal "convert/pdf-markdown"
  assert.deepStrictEqual(consume("convert/pdf-markdown")?.file.name, "md.pdf");
  assert.deepStrictEqual(consume("convert")?.file.name, "doc.pdf");
  // Images must not steal "compress/images-to-pdf" (matches only untargeted item)
  assert.deepStrictEqual(consume("compress/images")?.file.name, "any.bin");
  assert.deepStrictEqual(consume("compress/images-to-pdf")?.file.name, "p.png");
  assert.deepStrictEqual(store.get(), null);
});

test("safari-e2e simulator capabilities: preinstalled WDA, headless flag, and safe timeout margin", async () => {
  const {
    WebDriverClient,
    buildSimulatorCapabilities,
    computeSimulatorSessionTimeoutMs,
    formatDiagnosticError,
  } = await loadScript("scripts/safari-e2e.mjs");

  const preinstalled = buildSimulatorCapabilities({
    target: "mobile",
    udid: "SIM-1",
    deviceName: "iPhone 16",
    platformVersion: "18.5",
    initialUrl: "http://127.0.0.1:4173",
    prebuiltWdaPath: "/tmp/WebDriverAgentRunner-Runner.app",
    derivedDataPath: "/tmp/unused-dd",
    wdaLocalPort: 8100,
    headless: true,
    usePreinstalledWda: true,
    wdaLaunchTimeout: 180_000,
    wdaStartupRetries: 1,
  });
  assert.deepStrictEqual(preinstalled["appium:isHeadless"], true);
  assert.deepStrictEqual(preinstalled["appium:usePreinstalledWDA"], true);
  assert.deepStrictEqual(preinstalled["appium:prebuiltWDAPath"], "/tmp/WebDriverAgentRunner-Runner.app");
  assert.deepStrictEqual(preinstalled["appium:derivedDataPath"], undefined);
  assert.deepStrictEqual(preinstalled["appium:wdaLocalPort"], 8100);
  assert.deepStrictEqual(preinstalled["appium:reduceMotion"], true);
  assert.deepStrictEqual(preinstalled["appium:usePrebuiltWDA"], undefined);
  assert.deepStrictEqual(preinstalled["appium:includeSafariInWebviews"], true);

  const prebuilt = buildSimulatorCapabilities({
    target: "tablet",
    udid: "SIM-2",
    derivedDataPath: "/tmp/wda-dd",
    wdaLocalPort: 8101,
    headless: false,
    usePrebuiltWda: true,
  });
  assert.deepStrictEqual(prebuilt["appium:deviceName"], "iPad");
  assert.deepStrictEqual(prebuilt["appium:isHeadless"], undefined);
  assert.deepStrictEqual(prebuilt["appium:usePrebuiltWDA"], true);
  assert.deepStrictEqual(prebuilt["appium:derivedDataPath"], "/tmp/wda-dd");
  assert.deepStrictEqual(prebuilt["appium:wdaLocalPort"], 8101);
  assert.deepStrictEqual(prebuilt["appium:reduceMotion"], true);
  assert.deepStrictEqual(prebuilt["appium:usePreinstalledWDA"], undefined);
  assert.deepStrictEqual(prebuilt["appium:prebuiltWDAPath"], undefined);

  // Client POST /session timeout must strictly exceed Appium's WDA retry budget + startup overhead
  const fastTimeout = computeSimulatorSessionTimeoutMs(180_000, 1, 5_000);
  assert.ok(fastTimeout >= 300_000, "Preinstalled WDA timeout must allow cold simulator startup overhead");
  const fallbackTimeout = computeSimulatorSessionTimeoutMs(180_000, 2, 5_000);
  assert.ok(fallbackTimeout > 180_000 * 2 + 5_000 + 120_000, "Fallback timeout must exceed WDA retry window + overhead");

  // formatDiagnosticError preserves nested cause chain
  const rootCause = Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" });
  const topErr = new TypeError("fetch failed", { cause: rootCause });
  const formatted = formatDiagnosticError(topErr);
  assert.ok(formatted.includes("fetch failed"), "Includes outer error message");
  assert.ok(formatted.includes("Headers Timeout Error"), "Includes nested cause message");
  assert.ok(formatted.includes("UND_ERR_HEADERS_TIMEOUT"), "Includes nested cause code");

  // WebDriverClient uses node:http so timeouts produce explicit TimeoutError messages and only clean owned sessions
  const deletedIds: string[] = [];
  await withMockWebDriver(
    {
      sessions: () => [
        { id: "orphan-1", capabilities: { "appium:udid": "SIM-1" } },
        { id: "foreign-sim1", capabilities: { "appium:udid": "SIM-1" } },
        { id: "other-2", capabilities: { "appium:udid": "SIM-OTHER" } },
      ],
      onDeleteSession: (sid, res) => {
        deletedIds.push(sid);
        sendJson(res, 200, null);
      },
      onCustom: (req) => req.url === "/hang",
    },
    async (baseUrl) => {
      const client = new WebDriverClient(baseUrl, "mobile");
      await client.cleanupOrphanedSessions("SIM-1");
      assert.deepStrictEqual(deletedIds, []);

      client.trackOwnedSession("orphan-1");
      await client.cleanupOrphanedSessions("SIM-1");
      assert.deepStrictEqual(deletedIds, ["orphan-1"]);

      let timeoutMsg = "";
      try {
        await client.req("GET", "/hang", undefined, 80);
      } catch (err) {
        timeoutMsg = err instanceof Error ? err.message : String(err);
      }
      assert.ok(timeoutMsg.includes("timed out after 80ms"), `Unexpected timeout message: ${timeoutMsg}`);
    },
  );
});

test("safari sanitize helpers: validates PNG screenshots, strips control chars, and bounds capabilities", async () => {
  const { decodeValidatedPngBase64, sanitizeCapabilities, sanitizeDiagnosticText } = await loadScript(
    "scripts/safari/sanitize.mjs",
  );

  // Valid 1x1 PNG (with whitespace wrapping as WebDriver can return)
  const pngB64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB\nCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const decoded = decodeValidatedPngBase64(pngB64);
  assert.deepStrictEqual(decoded[0], 0x89);
  assert.deepStrictEqual(decoded[1], 0x50);
  assert.deepStrictEqual(decoded[2], 0x4e);
  assert.deepStrictEqual(decoded[3], 0x47);

  // Reject non-PNG base64 and malformed inputs
  assertThrowsSync(
    () => decodeValidatedPngBase64(Buffer.from("not-a-png-payload").toString("base64")),
    "Non-PNG base64 payload must be rejected",
  );
  assertThrowsSync(
    () => decodeValidatedPngBase64("not$valid!base64=="),
    "Malformed base64 characters must be rejected",
  );

  // Diagnostic text sanitization strips ANSI / control chars
  assert.deepStrictEqual(sanitizeDiagnosticText("ok\x1b[31mred\nline\x00", 64, false), "ok?[31mred?line?");
  assert.deepStrictEqual(sanitizeDiagnosticText("err\n\ttrace\x1b", 64, true), "err\n\ttrace?");

  // Capability schema sanitization clamps numbers, allowlists enums, and coerces booleans
  const caps = sanitizeCapabilities({
    userAgent: "Safari/605.1.15\x1b[2J",
    platform: "MacIntel",
    maxTouchPoints: 0,
    cores: Number.POSITIVE_INFINITY,
    innerWidth: 1280,
    innerHeight: 820,
    devicePixelRatio: 2,
    browserProfile: "webkit-desktop",
    browserEngine: "evil-engine",
    deviceForm: "desktop",
    canvas2d: 1,
    getImageDataOk: true,
    getImageDataError: null,
    toBlobError: "Encoding\x07failed",
  });
  assert.deepStrictEqual(caps.userAgent, "Safari/605.1.15?[2J");
  assert.deepStrictEqual(caps.cores, 0);
  assert.deepStrictEqual(caps.browserProfile, "webkit-desktop");
  assert.deepStrictEqual(caps.browserEngine, "unknown");
  assert.deepStrictEqual(caps.canvas2d, false);
  assert.deepStrictEqual(caps.getImageDataOk, true);
  assert.deepStrictEqual(caps.getImageDataError, null);
  assert.deepStrictEqual(caps.toBlobError, "Encoding?failed");
});

test("safari-e2e desktop createSession: preserves other clients' sessions and retries transient RWIApplication timeout", async () => {
  const { WebDriverClient } = await loadScript("scripts/safari-e2e.mjs");
  let sessionPosts = 0;
  const deletedIds: string[] = [];
  const activeSessions = new Set(["other-client-session"]);

  await withMockWebDriver(
    {
      sessions: () => Array.from(activeSessions).map((id) => ({ id, capabilities: { browserName: "safari" } })),
      onDeleteSession: (sid, res) => {
        deletedIds.push(sid);
        activeSessions.delete(sid);
        sendJson(res, 200, null);
      },
      onPostSession: (res) => {
        sessionPosts++;
        if (sessionPosts === 1) {
          return sendJson(res, 500, {
            error: "session not created",
            message:
              "Could not create a session: The session timed out while connecting to a Safari instance. Finding or launching a compatible local Safari and waiting for its RWIApplication to appear and become ready.",
          });
        }
        activeSessions.add("desktop-ok-2");
        sendJson(res, 200, { sessionId: "desktop-ok-2", capabilities: { browserName: "safari" } });
      },
    },
    async (baseUrl) => {
      const client = new WebDriverClient(baseUrl, "desktop");
      await client.createSession({ retryDelayMs: 10 });
      assert.deepStrictEqual(client.sessionId, "desktop-ok-2");
      assert.deepStrictEqual(sessionPosts, 2);
      assert.deepStrictEqual(deletedIds, []);
      assert.ok(activeSessions.has("other-client-session"), "Other client's session must remain active");

      await client.deleteSession();
      assert.deepStrictEqual(deletedIds, ["desktop-ok-2"]);
      assert.ok(activeSessions.has("other-client-session"), "deleteSession must only clean up E2E-owned session");
    },
  );
});

test("safari-e2e SAFARI-02: slow/hung session creation never issues duplicate POST /session and recovers or cleans up created sessions", async () => {
  const { WebDriverClient } = await loadScript("scripts/safari-e2e.mjs");

  // 1) Slow response finishing within grace window recovers session without sending a second POST /session
  {
    let sessionPosts = 0;
    await withMockWebDriver(
      {
        onPostSession: (res) => {
          sessionPosts++;
          setTimeout(() => {
            if (!res.writableEnded) {
              sendJson(res, 200, { sessionId: "slow-1", capabilities: { browserName: "safari" } });
            }
          }, 80);
        },
      },
      async (baseUrl) => {
        const client = new WebDriverClient(baseUrl, "desktop");
        await client.createSession({ desktopRetries: 3, retryDelayMs: 5, desktopTimeoutMs: 35, timeoutGraceMs: 150 });
        assert.deepStrictEqual(client.sessionId, "slow-1");
        assert.deepStrictEqual(sessionPosts, 1);
      },
    );
  }

  // 2) Hung POST /session with no created session refuses to retry while first request may still be active
  {
    let sessionPosts = 0;
    await withMockWebDriver(
      {
        onPostSession: (res, pending) => {
          sessionPosts++;
          pending.push(res);
        },
      },
      async (baseUrl) => {
        const client = new WebDriverClient(baseUrl, "desktop");
        await expectCreateSessionThrows(
          client,
          { desktopRetries: 3, retryDelayMs: 5, desktopTimeoutMs: 30, timeoutGraceMs: 10, recoveryPollMs: 40 },
          (msg) => assert.ok(msg.includes("refusing to retry"), `Expected refusal to retry on ambiguous timeout, got: ${msg}`),
        );
        assert.deepStrictEqual(sessionPosts, 1);
      },
    );
  }

  // 3) Late server-side creation after client socket timeout is discovered via poll, cleaned up, and only then retried
  {
    let sessionPosts = 0;
    const events: string[] = [];
    const activeSessions = new Set<string>();
    await withMockWebDriver(
      {
        sessions: () => Array.from(activeSessions).map((id) => ({ id, capabilities: { browserName: "safari" } })),
        onDeleteSession: (sid, res) => {
          events.push(`DELETE:${sid}`);
          activeSessions.delete(sid);
          sendJson(res, 200, null);
        },
        onPostSession: (res, pending) => {
          sessionPosts++;
          events.push(`POST:${sessionPosts}`);
          if (sessionPosts === 1) {
            pending.push(res);
            setTimeout(() => activeSessions.add("late-orphan-1"), 150);
            return;
          }
          activeSessions.add("desktop-ok-2");
          sendJson(res, 200, { sessionId: "desktop-ok-2", capabilities: { browserName: "safari" } });
        },
      },
      async (baseUrl) => {
        const client = new WebDriverClient(baseUrl, "desktop", { exclusiveEndpoint: true });
        await client.createSession({ desktopRetries: 3, retryDelayMs: 5, desktopTimeoutMs: 120, timeoutGraceMs: 0, recoveryPollMs: 400 });
        assert.deepStrictEqual(client.sessionId, "desktop-ok-2");
        assert.deepStrictEqual(events, ["POST:1", "DELETE:late-orphan-1", "POST:2"]);
      },
    );
  }
});

test("safari-e2e SAFARI-03: cleanup failures during ambiguous timeout recovery block retry and surface errors", async () => {
  const { WebDriverClient } = await loadScript("scripts/safari-e2e.mjs");

  // 1) Listing failure during timeout recovery prevents duplicate session creation
  {
    let sessionPosts = 0;
    let sessionGets = 0;
    await withMockWebDriver(
      {
        onGetSessions: (res) => {
          sessionGets++;
          if (sessionGets === 1) return sendJson(res, 200, []);
          sendJson(res, 500, { error: "unknown error", message: "listing unavailable" });
        },
        onPostSession: (res, pending) => {
          sessionPosts++;
          pending.push(res);
        },
      },
      async (baseUrl) => {
        const client = new WebDriverClient(baseUrl, "desktop");
        await expectCreateSessionThrows(
          client,
          { desktopRetries: 3, retryDelayMs: 5, desktopTimeoutMs: 30, timeoutGraceMs: 0, recoveryPollMs: 40 },
          (msg) => assert.ok(msg.includes("GET /sessions failed during recovery"), `Unexpected error: ${msg}`),
        );
        assert.deepStrictEqual(sessionPosts, 1);
      },
    );
  }

  // 2) Delete failure on a timed-out server-created session prevents duplicate session creation and tracks leaked ID
  {
    let sessionPosts = 0;
    const activeSessions = new Set<string>();
    await withMockWebDriver(
      {
        sessions: () => Array.from(activeSessions).map((id) => ({ id, capabilities: { browserName: "safari" } })),
        onDeleteSession: (sid, res) => {
          if (sid === "leaked-1") {
            return sendJson(res, 500, { error: "unknown error", message: "delete refused" });
          }
          sendJson(res, 200, null);
        },
        onPostSession: (res, pending) => {
          sessionPosts++;
          activeSessions.add("leaked-1");
          pending.push(res);
        },
      },
      async (baseUrl) => {
        const client = new WebDriverClient(baseUrl, "desktop", { exclusiveEndpoint: true });
        await expectCreateSessionThrows(
          client,
          { desktopRetries: 3, retryDelayMs: 5, desktopTimeoutMs: 30, timeoutGraceMs: 0, recoveryPollMs: 40 },
          (msg) => assert.ok(msg.includes('Recovered timed-out session "leaked-1" could not be deleted'), `Unexpected error: ${msg}`),
        );
        assert.deepStrictEqual(sessionPosts, 1);
        assert.ok(client.ownedSessionIds.has("leaked-1"), "Leaked session ID must stay tracked for explicit cleanup");
      },
    );
  }
});

test("safari-e2e SAFARI-04: retries ETIMEDOUT connection errors per desktopRetries and fails immediately on non-retryable errors", async () => {
  const { WebDriverClient, classifySessionCreateError } = await loadScript("scripts/safari-e2e.mjs");

  assert.deepStrictEqual(
    classifySessionCreateError(Object.assign(new Error("connect ETIMEDOUT 127.0.0.1:4444"), { code: "ETIMEDOUT" })).kind,
    "retryable-transient",
  );
  assert.deepStrictEqual(
    classifySessionCreateError(
      new AggregateError([Object.assign(new Error("connect failed"), { code: "ETIMEDOUT" })], "All promises were rejected"),
    ).kind,
    "retryable-transient",
  );
  assert.deepStrictEqual(
    classifySessionCreateError(new Error("WebDriver POST /session failed [invalid argument]: bad cap")).kind,
    "fatal",
  );

  // Retry succeeds on attempt 3 after two ETIMEDOUT failures
  {
    const client = new WebDriverClient("http://127.0.0.1:4444", "desktop");
    let postAttempts = 0;
    installMockHttpPost(client, () => {
      postAttempts++;
      if (postAttempts < 3) throw Object.assign(new Error("Connection failed"), { code: "ETIMEDOUT" });
      return { status: 200, text: JSON.stringify({ value: { sessionId: "etimedout-ok-3" } }) };
    });
    await client.createSession({ desktopRetries: 3, retryDelayMs: 5 });
    assert.deepStrictEqual(postAttempts, 3);
    assert.deepStrictEqual(client.sessionId, "etimedout-ok-3");
  }

  // Exhausts desktopRetries on persistent ETIMEDOUT
  {
    const client = new WebDriverClient("http://127.0.0.1:4444", "desktop");
    let postAttempts = 0;
    installMockHttpPost(client, () => {
      postAttempts++;
      throw Object.assign(new Error("Connection failed"), { code: "ETIMEDOUT" });
    });
    await expectCreateSessionThrows(
      client,
      { desktopRetries: 3, retryDelayMs: 5 },
      (_msg, err) => assert.ok((err as { code?: string })?.code === "ETIMEDOUT", "Expected ETIMEDOUT to throw after exhausting retries"),
    );
    assert.deepStrictEqual(postAttempts, 3);
  }

  // Non-retryable error fails immediately without retries
  {
    const client = new WebDriverClient("http://127.0.0.1:4444", "desktop");
    let postAttempts = 0;
    installMockHttpPost(client, () => {
      postAttempts++;
      return { status: 400, text: JSON.stringify({ value: { error: "invalid argument", message: "Unsupported capability" } }) };
    });
    await expectCreateSessionThrows(
      client,
      { desktopRetries: 3, retryDelayMs: 5 },
      () => {},
    );
    assert.deepStrictEqual(postAttempts, 1);
  }
});

test("safari-e2e SAFARI-05: requestSent gating, post-dispatch ETIMEDOUT/reset recovery, ownership isolation, Appium discovery & executeWithTimeout", async () => {
  const { WebDriverClient, classifySessionCreateError } = await loadScript("scripts/safari-e2e.mjs");

  // 1) isClientTimeout distinguishes explicit requestSent=false (retryable) from true/missing (ambiguous)
  assert.deepStrictEqual(
    classifySessionCreateError(Object.assign(new Error("timed out"), { name: "TimeoutError", isClientTimeout: true, requestSent: false })).kind,
    "retryable-transient",
  );
  assert.deepStrictEqual(
    classifySessionCreateError(Object.assign(new Error("timed out"), { name: "TimeoutError", isClientTimeout: true, requestSent: true })).kind,
    "ambiguous",
  );
  assert.deepStrictEqual(
    classifySessionCreateError(Object.assign(new Error("timed out"), { name: "TimeoutError", isClientTimeout: true })).kind,
    "ambiguous",
  );

  // 1b) Client timeout with explicit requestSent=false retries createSession without failing as ambiguous
  {
    let postAttempts = 0;
    const client = new WebDriverClient("http://127.0.0.1:4444", "desktop");
    installMockHttpPost(client, () => {
      postAttempts++;
      if (postAttempts === 1) {
        throw Object.assign(new Error("connect timeout"), {
          name: "TimeoutError",
          isClientTimeout: true,
          requestSent: false,
        });
      }
      return { status: 200, text: JSON.stringify({ value: { sessionId: "pre-send-timeout-ok" } }) };
    });
    await client.createSession({ desktopRetries: 2, retryDelayMs: 5 });
    assert.deepStrictEqual(postAttempts, 2);
    assert.deepStrictEqual(client.sessionId, "pre-send-timeout-ok");
  }

  // 2) ETIMEDOUT after requestSent=true is ambiguous (post-send-timeout), while connect-phase ETIMEDOUT stays retryable
  assert.deepStrictEqual(
    classifySessionCreateError(Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT", requestSent: true })).kind,
    "ambiguous",
  );
  assert.deepStrictEqual(
    classifySessionCreateError(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT", requestSent: false })).kind,
    "retryable-transient",
  );

  // 3) Post-dispatch ETIMEDOUT triggers recovery on exclusive endpoint and retries only after deleting discovered session
  {
    const activeSessions = new Set<string>();
    const events: string[] = [];
    await withMockWebDriver(
      {
        sessions: () => Array.from(activeSessions).map((id) => ({ id, capabilities: { browserName: "safari" } })),
        onDeleteSession: (sid, res) => {
          events.push(`DELETE:${sid}`);
          activeSessions.delete(sid);
          sendJson(res, 200, null);
        },
        onPostSession: (res) => {
          events.push("POST");
          activeSessions.add("desktop-ok-post-etimedout");
          sendJson(res, 200, { sessionId: "desktop-ok-post-etimedout", capabilities: { browserName: "safari" } });
        },
      },
      async (baseUrl) => {
        const client = new WebDriverClient(baseUrl, "desktop", { exclusiveEndpoint: true });
        const origHttp = client._httpRequest.bind(client);
        let postCalls = 0;
        client._httpRequest = async (method, path, body, timeoutMs, httpOptions) => {
          if (method === "POST" && path === "/session") {
            postCalls++;
            if (postCalls === 1) {
              activeSessions.add("post-etimedout-orphan");
              throw Object.assign(new Error("socket ETIMEDOUT after send"), { code: "ETIMEDOUT", requestSent: true });
            }
          }
          return origHttp(method, path, body, timeoutMs, httpOptions);
        };
        await client.createSession({ desktopRetries: 3, retryDelayMs: 5, recoveryPollMs: 40 });
        assert.deepStrictEqual(client.sessionId, "desktop-ok-post-etimedout");
        assert.deepStrictEqual(events, ["DELETE:post-etimedout-orphan", "POST"]);
      },
    );
  }

  // 4) Unresolved post-send-reset and post-send ETIMEDOUT refuse another POST /session
  for (const makeErr of [
    () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET", requestSent: true }),
    () => Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT", requestSent: true }),
  ]) {
    let postCalls = 0;
    await withMockWebDriver(
      {
        sessions: () => [],
      },
      async (baseUrl) => {
        const client = new WebDriverClient(baseUrl, "desktop", { exclusiveEndpoint: true });
        const origHttp = client._httpRequest.bind(client);
        client._httpRequest = async (method, path, body, timeoutMs, httpOptions) => {
          if (method === "POST" && path === "/session") {
            postCalls++;
            throw makeErr();
          }
          return origHttp(method, path, body, timeoutMs, httpOptions);
        };
        await expectCreateSessionThrows(
          client,
          { desktopRetries: 3, retryDelayMs: 5, recoveryPollMs: 10 },
          (msg) => assert.ok(msg.includes("refusing to retry POST /session"), `Expected refusal to retry, got: ${msg}`),
        );
        assert.deepStrictEqual(postCalls, 1);
      },
    );
  }

  // 5) Shared endpoint (!exclusiveEndpoint): matching/absent UDID alone never deletes foreign sessions,
  //    but direct owned IDs and server-correlated sessions ARE cleaned up; simulator uses /appium/sessions
  {
    const listedPaths: string[] = [];
    const deletedIds: string[] = [];
    let includeForeign = false;
    const prevWdaDir = process.env.WDA_DERIVED_DATA_PATH;
    const tmpWdaRoot = mkdtempSync(join(tmpdir(), "cz-wda-test-"));
    process.env.WDA_DERIVED_DATA_PATH = join(tmpWdaRoot, "dd");
    try {
      await withMockWebDriver(
        {
          sessions: () =>
            includeForeign
              ? [
                  { id: "foreign-matching-udid", capabilities: { "appium:udid": "SIM-1" } },
                  { id: "foreign-no-udid", capabilities: {} },
                  { id: "correlated-session", capabilities: { "appium:udid": "SIM-1", "appium:compresszAttemptId": "corr-1" } },
                ]
              : [],
          onGetSessions: (res, url) => {
            listedPaths.push(url);
            const list = includeForeign
              ? [
                  { id: "foreign-matching-udid", capabilities: { "appium:udid": "SIM-1" } },
                  { id: "foreign-no-udid", capabilities: {} },
                  { id: "correlated-session", capabilities: { "appium:udid": "SIM-1", "appium:compresszAttemptId": "corr-1" } },
                ]
              : [];
            sendJson(res, 200, list);
          },
          onDeleteSession: (sid, res) => {
            deletedIds.push(sid);
            sendJson(res, 200, null);
          },
          onPostSession: (res) => {
            sendJson(res, 200, { sessionId: "direct-owned-1", capabilities: { browserName: "Safari" } });
          },
        },
        async (baseUrl) => {
          const client = new WebDriverClient(baseUrl, "mobile");
          await client.createSession({ udid: "SIM-1", correlationId: "corr-1" });
          assert.ok(listedPaths.every((p) => p === "/appium/sessions"), `Expected /appium/sessions, got: ${listedPaths.join(",")}`);
          includeForeign = true;
          const cleaned = await client.cleanupOrphanedSessions("SIM-1", { settleDelayMs: 0 });
          assert.deepStrictEqual(cleaned.sort(), ["correlated-session", "direct-owned-1"]);
          assert.deepStrictEqual(deletedIds.sort(), ["correlated-session", "direct-owned-1"]);
        },
      );

      // Ambiguous timeout on shared endpoint must NOT delete a foreign session that merely has matching/absent UDID
      const foreignDeleted: string[] = [];
      await withMockWebDriver(
        {
          sessions: () => [{ id: "foreign-sim-session", capabilities: { "appium:udid": "SIM-1" } }],
          onDeleteSession: (sid, res) => {
            foreignDeleted.push(sid);
            sendJson(res, 200, null);
          },
          onPostSession: (res, pending) => {
            pending.push(res);
          },
        },
        async (baseUrl) => {
          const client = new WebDriverClient(baseUrl, "desktop");
          await expectCreateSessionThrows(
            client,
            { desktopRetries: 2, retryDelayMs: 5, desktopTimeoutMs: 25, timeoutGraceMs: 0, recoveryPollMs: 25 },
            (msg) => assert.ok(msg.includes("refusing to retry POST /session"), `Expected refusal to retry, got: ${msg}`),
          );
          assert.deepStrictEqual(foreignDeleted, []);
        },
      );
    } finally {
      if (prevWdaDir === undefined) delete process.env.WDA_DERIVED_DATA_PATH;
      else process.env.WDA_DERIVED_DATA_PATH = prevWdaDir;
      rmSync(tmpWdaRoot, { recursive: true, force: true });
    }
  }

  // 6) executeWithTimeout destroys stalled diagnostic probe at short deadline and returns on fast response
  {
    await withMockWebDriver(
      {
        onCustom: (req, res, pending) => {
          if (req.method === "POST" && req.url === "/session/s1/execute/sync") {
            let body = "";
            req.on("data", (chunk) => {
              body += chunk;
            });
            req.on("end", () => {
              if (body.includes("hang")) {
                pending.push(res);
              } else {
                sendJson(res, 200, { ok: true });
              }
            });
            return true;
          }
          return false;
        },
      },
      async (baseUrl) => {
        const client = new WebDriverClient(baseUrl, "desktop");
        client.sessionId = "s1";
        const fastRes = await client.executeWithTimeout(500, "return { ok: true }");
        assert.deepStrictEqual(fastRes, { ok: true });

        let timedOutMsg = "";
        const t0 = Date.now();
        try {
          await client.executeWithTimeout(50, "/* hang */");
        } catch (err) {
          timedOutMsg = err instanceof Error ? err.message : String(err);
        }
        assert.ok(timedOutMsg.includes("timed out after 50ms"), `Expected short deadline timeout, got: ${timedOutMsg}`);
        assert.ok(Date.now() - t0 < 2_000, "Diagnostic timeout should abort quickly without waiting 150s");
      },
    );
  }
});
