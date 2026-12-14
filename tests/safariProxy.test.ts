import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import { assert, assertEquals } from "./assert.ts";
import { createStagedFileQueue, type UniversalStagedItem } from "../src/lib/stagedQueue.ts";

Deno.test("safari-e2e proxy: supports root & subpath deployments and discovers bare and base-prefixed assets", async () => {
  const { startExternalBootstrapProxy } = await import(
    pathToFileURL(resolve(process.cwd(), "scripts/safari-e2e.mjs")).href
  );
  const upstream = createServer((req, res) => {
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
  });

  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
  const upPort = (upstream.address() as { port: number }).port;

  try {
    // 1) Root deployment
    const rootProxy = await startExternalBootstrapProxy(`http://127.0.0.1:${upPort}`, 0);
    try {
      const htmlRes = await fetch(`${rootProxy.url}/`);
      assertEquals(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert(html.includes("/__cz_test_hooks.js"), "Injects bootstrap hooks on root");
      const srcMatch = html.match(/src="(assets\/app-123\.js)"/);
      assert(srcMatch !== null, "Expected bare asset script src in root HTML");

      const assetRes = await fetch(new URL(srcMatch[1], htmlRes.url));
      assertEquals(assetRes.status, 200);
      assert((await assetRes.text()).includes('console.log("ok")'));
    } finally {
      await rootProxy.close();
    }

    // 2) Subpath deployment
    const subProxy = await startExternalBootstrapProxy(`http://127.0.0.1:${upPort}/sub/`, 0);
    try {
      assertEquals(subProxy.url.endsWith("/sub"), true);
      const htmlRes = await fetch(`${subProxy.url}/compress/images`);
      assertEquals(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert(html.includes("/__cz_test_hooks.js"), "Injects bootstrap hooks on subpath");
      const srcMatch = html.match(/src="(\/sub\/assets\/app-123\.js)"/);
      assert(srcMatch !== null, "Expected base-prefixed asset script src in nested-route HTML");

      const assetRes = await fetch(new URL(srcMatch[1], htmlRes.url));
      assertEquals(assetRes.status, 200);
      assert((await assetRes.text()).includes('console.log("ok")'));

      const outsideRes = await fetch(`http://127.0.0.1:${new URL(subProxy.url).port}/assets/app-123.js`);
      assertEquals(outsideRes.status, 404);
      const outsideDiscoveredRes = await fetch(`${subProxy.url}/assets/outside-999.js`);
      assertEquals(outsideDiscoveredRes.status, 404);
    } finally {
      await subProxy.close();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

Deno.test("safari pdf-inspect: extractPdfPageTexts preserves PDF page-tree /Kids order", async () => {
  const { buildNodeFixtures } = await import(
    pathToFileURL(resolve(process.cwd(), "scripts/safari-e2e.mjs")).href
  );
  const { extractPdfPageTexts, extractPdfStreamText } = await import(
    pathToFileURL(resolve(process.cwd(), "scripts/safari/pdf-inspect.mjs")).href
  );
  const fixtures = buildNodeFixtures();
  const pageTexts = extractPdfPageTexts(fixtures.threePagePdf);
  assertEquals(pageTexts.length, 3);
  assert(pageTexts[0].includes("Keep Alpha Page 1"));
  assert(pageTexts[1].includes("Delete Secret Page 2"));
  assert(pageTexts[2].includes("Keep Omega Page 3"));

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
  assertEquals(synPages.length, 2);
  assert(synPages[0].includes("FirstHalf") && synPages[0].includes("SecondHalf"));
  assert(synPages[1].includes("PageTwoOnly"));
  assert(extractPdfStreamText(syntheticPdf).includes("PageTwoOnly"));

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
  assertEquals(objStmPages.length, 2);
  assert(objStmPages[0].includes("Keep Omega Page 3"));
  assert(objStmPages[1].includes("Keep Alpha Page 1"));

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
  assertEquals(oddPages.length, 1);
  assert(oddPages[0].includes("AfterOddHex"));
});

Deno.test("stagedQueue: queues multiple selections in FIFO order per route", () => {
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
  assertEquals(firstAudio?.file.name, "one.mp3");

  const secondAudio = consume("compress/audio");
  assertEquals(secondAudio?.file.name, "two.mp3");

  const noneLeftAudio = consume("compress/audio");
  assertEquals(noneLeftAudio, null);

  const img = consume("compress/images");
  assertEquals(img?.file.name, "pic.png");
  assertEquals(store.get(), null);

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
  assertEquals(consume("convert/pdf-markdown")?.file.name, "md.pdf");
  assertEquals(consume("convert")?.file.name, "doc.pdf");
  // Images must not steal "compress/images-to-pdf" (matches only untargeted item)
  assertEquals(consume("compress/images")?.file.name, "any.bin");
  assertEquals(consume("compress/images-to-pdf")?.file.name, "p.png");
  assertEquals(store.get(), null);
});

Deno.test("safari-e2e simulator capabilities: preinstalled WDA, headless flag, and safe timeout margin", () => {
  return import(pathToFileURL(resolve(process.cwd(), "scripts/safari-e2e.mjs")).href).then(
    async ({
      WebDriverClient,
      buildSimulatorCapabilities,
      computeSimulatorSessionTimeoutMs,
      formatDiagnosticError,
    }) => {
      const preinstalled = buildSimulatorCapabilities({
        target: "mobile",
        udid: "SIM-1",
        deviceName: "iPhone 16",
        platformVersion: "18.5",
        initialUrl: "http://127.0.0.1:4173",
        prebuiltWdaPath: "/tmp/WebDriverAgentRunner-Runner.app",
        headless: true,
        usePreinstalledWda: true,
        wdaLaunchTimeout: 180_000,
        wdaStartupRetries: 1,
      });
      assertEquals(preinstalled["appium:isHeadless"], true);
      assertEquals(preinstalled["appium:usePreinstalledWDA"], true);
      assertEquals(preinstalled["appium:prebuiltWDAPath"], "/tmp/WebDriverAgentRunner-Runner.app");
      assertEquals(preinstalled["appium:usePrebuiltWDA"], undefined);
      assertEquals(preinstalled["appium:includeSafariInWebviews"], true);

      const prebuilt = buildSimulatorCapabilities({
        target: "tablet",
        udid: "SIM-2",
        derivedDataPath: "/tmp/wda-dd",
        headless: false,
        usePrebuiltWda: true,
      });
      assertEquals(prebuilt["appium:deviceName"], "iPad");
      assertEquals(prebuilt["appium:isHeadless"], undefined);
      assertEquals(prebuilt["appium:usePrebuiltWDA"], true);
      assertEquals(prebuilt["appium:derivedDataPath"], "/tmp/wda-dd");
      assertEquals(prebuilt["appium:usePreinstalledWDA"], undefined);
      assertEquals(prebuilt["appium:prebuiltWDAPath"], undefined);

      // Client POST /session timeout must strictly exceed Appium's WDA retry budget + startup overhead
      const fastTimeout = computeSimulatorSessionTimeoutMs(180_000, 1, 5_000);
      assert(fastTimeout >= 300_000, "Preinstalled WDA timeout must allow cold simulator startup overhead");
      const fallbackTimeout = computeSimulatorSessionTimeoutMs(180_000, 2, 5_000);
      assert(fallbackTimeout > 180_000 * 2 + 5_000 + 120_000, "Fallback timeout must exceed WDA retry window + overhead");

      // formatDiagnosticError preserves nested cause chain
      const rootCause = Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" });
      const topErr = new TypeError("fetch failed", { cause: rootCause });
      const formatted = formatDiagnosticError(topErr);
      assert(formatted.includes("fetch failed"), "Includes outer error message");
      assert(formatted.includes("Headers Timeout Error"), "Includes nested cause message");
      assert(formatted.includes("UND_ERR_HEADERS_TIMEOUT"), "Includes nested cause code");

      // WebDriverClient uses node:http so timeouts produce explicit TimeoutError messages and only clean owned sessions
      const deletedIds: string[] = [];
      const mockWd = createServer((req, res) => {
        if (req.method === "GET" && req.url === "/sessions") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              value: [
                { id: "orphan-1", capabilities: { "appium:udid": "SIM-1" } },
                { id: "foreign-sim1", capabilities: { "appium:udid": "SIM-1" } },
                { id: "other-2", capabilities: { "appium:udid": "SIM-OTHER" } },
              ],
            }),
          );
          return;
        }
        if (req.method === "DELETE" && req.url?.startsWith("/session/")) {
          deletedIds.push(req.url.slice("/session/".length));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ value: null }));
          return;
        }
        if (req.url === "/hang") {
          return;
        }
        res.writeHead(404);
        res.end("Not found");
      });
      await new Promise<void>((r) => mockWd.listen(0, "127.0.0.1", () => r()));
      const port = (mockWd.address() as { port: number }).port;
      try {
        const client = new WebDriverClient(`http://127.0.0.1:${port}`, "mobile");
        await client.cleanupOrphanedSessions("SIM-1");
        assertEquals(deletedIds, []);

        client.trackOwnedSession("orphan-1");
        await client.cleanupOrphanedSessions("SIM-1");
        assertEquals(deletedIds, ["orphan-1"]);

        let timeoutMsg = "";
        try {
          await client.req("GET", "/hang", undefined, 80);
        } catch (err) {
          timeoutMsg = err instanceof Error ? err.message : String(err);
        }
        assert(timeoutMsg.includes("timed out after 80ms"), `Unexpected timeout message: ${timeoutMsg}`);
      } finally {
        await new Promise<void>((r) => mockWd.close(() => r()));
      }
    },
  );
});

Deno.test("safari sanitize helpers: validates PNG screenshots, strips control chars, and bounds capabilities", async () => {
  const { decodeValidatedPngBase64, sanitizeCapabilities, sanitizeDiagnosticText } = await import(
    pathToFileURL(resolve(process.cwd(), "scripts/safari/sanitize.mjs")).href
  );

  // Valid 1x1 PNG (with whitespace wrapping as WebDriver can return)
  const pngB64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB\nCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const decoded = decodeValidatedPngBase64(pngB64);
  assertEquals(decoded[0], 0x89);
  assertEquals(decoded[1], 0x50);
  assertEquals(decoded[2], 0x4e);
  assertEquals(decoded[3], 0x47);

  // Reject non-PNG base64 and malformed inputs
  let threw = false;
  try {
    decodeValidatedPngBase64(Buffer.from("not-a-png-payload").toString("base64"));
  } catch {
    threw = true;
  }
  assert(threw, "Non-PNG base64 payload must be rejected");

  threw = false;
  try {
    decodeValidatedPngBase64("not$valid!base64==");
  } catch {
    threw = true;
  }
  assert(threw, "Malformed base64 characters must be rejected");

  // Diagnostic text sanitization strips ANSI / control chars
  const cleanSingleLine = sanitizeDiagnosticText("ok\x1b[31mred\nline\x00", 64, false);
  assertEquals(cleanSingleLine, "ok?[31mred?line?");
  const cleanMultiLine = sanitizeDiagnosticText("err\n\ttrace\x1b", 64, true);
  assertEquals(cleanMultiLine, "err\n\ttrace?");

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
  assertEquals(caps.userAgent, "Safari/605.1.15?[2J");
  assertEquals(caps.cores, 0);
  assertEquals(caps.browserProfile, "webkit-desktop");
  assertEquals(caps.browserEngine, "unknown");
  assertEquals(caps.canvas2d, false);
  assertEquals(caps.getImageDataOk, true);
  assertEquals(caps.getImageDataError, null);
  assertEquals(caps.toBlobError, "Encoding?failed");
});

Deno.test("safari-e2e desktop createSession: preserves other clients' sessions and retries transient RWIApplication timeout", async () => {
  const { WebDriverClient } = await import(
    pathToFileURL(resolve(process.cwd(), "scripts/safari-e2e.mjs")).href
  );

  let sessionPosts = 0;
  const deletedIds: string[] = [];
  const activeSessions = new Set(["other-client-session"]);
  const mockWd = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/sessions") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          value: Array.from(activeSessions).map((id) => ({ id, capabilities: { browserName: "safari" } })),
        }),
      );
      return;
    }
    if (req.method === "DELETE" && req.url?.startsWith("/session/")) {
      const sid = req.url.slice("/session/".length);
      deletedIds.push(sid);
      activeSessions.delete(sid);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ value: null }));
      return;
    }
    if (req.method === "POST" && req.url === "/session") {
      sessionPosts++;
      if (sessionPosts === 1) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            value: {
              error: "session not created",
              message:
                "Could not create a session: The session timed out while connecting to a Safari instance. Finding or launching a compatible local Safari and waiting for its RWIApplication to appear and become ready.",
            },
          }),
        );
        return;
      }
      activeSessions.add("desktop-ok-2");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ value: { sessionId: "desktop-ok-2", capabilities: { browserName: "safari" } } }));
      return;
    }
    if (req.method === "POST" && req.url === "/session/desktop-ok-2/timeouts") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ value: null }));
      return;
    }
    if (req.method === "POST" && req.url === "/session/desktop-ok-2/window/rect") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ value: { x: 0, y: 0, width: 1280, height: 820 } }));
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });

  await new Promise<void>((r) => mockWd.listen(0, "127.0.0.1", () => r()));
  const port = (mockWd.address() as { port: number }).port;
  try {
    const client = new WebDriverClient(`http://127.0.0.1:${port}`, "desktop");
    await client.createSession({ retryDelayMs: 10 });
    assertEquals(client.sessionId, "desktop-ok-2");
    assertEquals(sessionPosts, 2);
    assertEquals(deletedIds, []);
    assert(activeSessions.has("other-client-session"), "Other client's session must remain active");

    await client.deleteSession();
    assertEquals(deletedIds, ["desktop-ok-2"]);
    assert(activeSessions.has("other-client-session"), "deleteSession must only clean up E2E-owned session");
  } finally {
    await new Promise<void>((r) => mockWd.close(() => r()));
  }
});

Deno.test("safari-e2e SAFARI-02: slow/hung session creation never issues duplicate POST /session and recovers or cleans up created sessions", async () => {
  const { WebDriverClient } = await import(
    pathToFileURL(resolve(process.cwd(), "scripts/safari-e2e.mjs")).href
  );

  // 1) Slow response finishing within grace window recovers session without sending a second POST /session
  {
    let sessionPosts = 0;
    const mockWd = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/sessions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ value: [] }));
        return;
      }
      if (req.method === "POST" && req.url === "/session") {
        sessionPosts++;
        setTimeout(() => {
          if (res.writableEnded) return;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ value: { sessionId: "slow-1", capabilities: { browserName: "safari" } } }));
        }, 80);
        return;
      }
      if (req.method === "POST" && req.url === "/session/slow-1/timeouts") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ value: null }));
        return;
      }
      if (req.method === "POST" && req.url === "/session/slow-1/window/rect") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ value: { x: 0, y: 0, width: 1280, height: 820 } }));
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });
    await new Promise<void>((r) => mockWd.listen(0, "127.0.0.1", () => r()));
    const port = (mockWd.address() as { port: number }).port;
    try {
      const client = new WebDriverClient(`http://127.0.0.1:${port}`, "desktop");
      await client.createSession({
        desktopRetries: 3,
        retryDelayMs: 5,
        desktopTimeoutMs: 35,
        timeoutGraceMs: 150,
      });
      assertEquals(client.sessionId, "slow-1");
      assertEquals(sessionPosts, 1);
    } finally {
      await new Promise<void>((r) => mockWd.close(() => r()));
    }
  }

  // 2) Hung POST /session with no created session refuses to retry while first request may still be active
  {
    let sessionPosts = 0;
    const pendingRes: Array<import("node:http").ServerResponse> = [];
    const mockWd = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/sessions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ value: [] }));
        return;
      }
      if (req.method === "POST" && req.url === "/session") {
        sessionPosts++;
        pendingRes.push(res);
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });
    await new Promise<void>((r) => mockWd.listen(0, "127.0.0.1", () => r()));
    const port = (mockWd.address() as { port: number }).port;
    try {
      const client = new WebDriverClient(`http://127.0.0.1:${port}`, "desktop");
      let caught = "";
      try {
        await client.createSession({
          desktopRetries: 3,
          retryDelayMs: 5,
          desktopTimeoutMs: 30,
          timeoutGraceMs: 10,
          recoveryPollMs: 40,
        });
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }
      assert(caught.includes("refusing to retry"), `Expected refusal to retry on ambiguous timeout, got: ${caught}`);
      assertEquals(sessionPosts, 1);
    } finally {
      for (const r of pendingRes) r.destroy();
      await new Promise<void>((r) => mockWd.close(() => r()));
    }
  }

  // 3) Late server-side creation after client socket timeout is discovered via poll, cleaned up, and only then retried
  {
    let sessionPosts = 0;
    const events: string[] = [];
    const activeSessions = new Set<string>();
    const pendingRes: Array<import("node:http").ServerResponse> = [];
    const mockWd = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/sessions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            value: Array.from(activeSessions).map((id) => ({ id, capabilities: { browserName: "safari" } })),
          }),
        );
        return;
      }
      if (req.method === "DELETE" && req.url?.startsWith("/session/")) {
        const sid = req.url.slice("/session/".length);
        events.push(`DELETE:${sid}`);
        activeSessions.delete(sid);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ value: null }));
        return;
      }
      if (req.method === "POST" && req.url === "/session") {
        sessionPosts++;
        events.push(`POST:${sessionPosts}`);
        if (sessionPosts === 1) {
          pendingRes.push(res);
          setTimeout(() => {
            activeSessions.add("late-orphan-1");
          }, 60);
          return;
        }
        activeSessions.add("desktop-ok-2");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ value: { sessionId: "desktop-ok-2", capabilities: { browserName: "safari" } } }));
        return;
      }
      if (req.method === "POST" && req.url === "/session/desktop-ok-2/timeouts") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ value: null }));
        return;
      }
      if (req.method === "POST" && req.url === "/session/desktop-ok-2/window/rect") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ value: { x: 0, y: 0, width: 1280, height: 820 } }));
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });
    await new Promise<void>((r) => mockWd.listen(0, "127.0.0.1", () => r()));
    const port = (mockWd.address() as { port: number }).port;
    try {
      const client = new WebDriverClient(`http://127.0.0.1:${port}`, "desktop");
      await client.createSession({
        desktopRetries: 3,
        retryDelayMs: 5,
        desktopTimeoutMs: 30,
        timeoutGraceMs: 0,
        recoveryPollMs: 250,
      });
      assertEquals(client.sessionId, "desktop-ok-2");
      assertEquals(events, ["POST:1", "DELETE:late-orphan-1", "POST:2"]);
    } finally {
      for (const r of pendingRes) r.destroy();
      await new Promise<void>((r) => mockWd.close(() => r()));
    }
  }
});

Deno.test("safari-e2e SAFARI-03: cleanup failures during ambiguous timeout recovery block retry and surface errors", async () => {
  const { WebDriverClient } = await import(
    pathToFileURL(resolve(process.cwd(), "scripts/safari-e2e.mjs")).href
  );

  // 1) Listing failure during timeout recovery prevents duplicate session creation
  {
    let sessionPosts = 0;
    let sessionGets = 0;
    const pendingRes: Array<import("node:http").ServerResponse> = [];
    const mockWd = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/sessions") {
        sessionGets++;
        if (sessionGets === 1) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ value: [] }));
        } else {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ value: { error: "unknown error", message: "listing unavailable" } }));
        }
        return;
      }
      if (req.method === "POST" && req.url === "/session") {
        sessionPosts++;
        pendingRes.push(res);
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });
    await new Promise<void>((r) => mockWd.listen(0, "127.0.0.1", () => r()));
    const port = (mockWd.address() as { port: number }).port;
    try {
      const client = new WebDriverClient(`http://127.0.0.1:${port}`, "desktop");
      let caught = "";
      try {
        await client.createSession({
          desktopRetries: 3,
          retryDelayMs: 5,
          desktopTimeoutMs: 30,
          timeoutGraceMs: 0,
          recoveryPollMs: 40,
        });
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }
      assert(caught.includes("GET /sessions failed during recovery"), `Unexpected error: ${caught}`);
      assertEquals(sessionPosts, 1);
    } finally {
      for (const r of pendingRes) r.destroy();
      await new Promise<void>((r) => mockWd.close(() => r()));
    }
  }

  // 2) Delete failure on a timed-out server-created session prevents duplicate session creation and tracks leaked ID
  {
    let sessionPosts = 0;
    const activeSessions = new Set<string>();
    const pendingRes: Array<import("node:http").ServerResponse> = [];
    const mockWd = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/sessions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            value: Array.from(activeSessions).map((id) => ({ id, capabilities: { browserName: "safari" } })),
          }),
        );
        return;
      }
      if (req.method === "DELETE" && req.url === "/session/leaked-1") {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ value: { error: "unknown error", message: "delete refused" } }));
        return;
      }
      if (req.method === "POST" && req.url === "/session") {
        sessionPosts++;
        activeSessions.add("leaked-1");
        pendingRes.push(res);
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });
    await new Promise<void>((r) => mockWd.listen(0, "127.0.0.1", () => r()));
    const port = (mockWd.address() as { port: number }).port;
    try {
      const client = new WebDriverClient(`http://127.0.0.1:${port}`, "desktop");
      let caught = "";
      try {
        await client.createSession({
          desktopRetries: 3,
          retryDelayMs: 5,
          desktopTimeoutMs: 30,
          timeoutGraceMs: 0,
          recoveryPollMs: 40,
        });
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }
      assert(caught.includes('Recovered timed-out session "leaked-1" could not be deleted'), `Unexpected error: ${caught}`);
      assertEquals(sessionPosts, 1);
      assert(client.ownedSessionIds.has("leaked-1"), "Leaked session ID must stay tracked for explicit cleanup");
    } finally {
      for (const r of pendingRes) r.destroy();
      await new Promise<void>((r) => mockWd.close(() => r()));
    }
  }
});

Deno.test("safari-e2e SAFARI-04: retries ETIMEDOUT connection errors per desktopRetries and fails immediately on non-retryable errors", async () => {
  const { WebDriverClient, classifySessionCreateError } = await import(
    pathToFileURL(resolve(process.cwd(), "scripts/safari-e2e.mjs")).href
  );

  assertEquals(
    classifySessionCreateError(Object.assign(new Error("connect ETIMEDOUT 127.0.0.1:4444"), { code: "ETIMEDOUT" })).kind,
    "retryable-transient",
  );
  assertEquals(
    classifySessionCreateError(
      new AggregateError([Object.assign(new Error("connect failed"), { code: "ETIMEDOUT" })], "All promises were rejected"),
    ).kind,
    "retryable-transient",
  );
  assertEquals(
    classifySessionCreateError(new Error("WebDriver POST /session failed [invalid argument]: bad cap")).kind,
    "fatal",
  );

  // Retry succeeds on attempt 3 after two ETIMEDOUT failures
  {
    const client = new WebDriverClient("http://127.0.0.1:4444", "desktop");
    let postAttempts = 0;
    client._httpRequest = async (method: string, path: string) => {
      if (method === "GET" && path === "/sessions") {
        return { status: 200, text: JSON.stringify({ value: [] }) };
      }
      if (method === "POST" && path === "/session") {
        postAttempts++;
        if (postAttempts < 3) {
          throw Object.assign(new Error("Connection failed"), { code: "ETIMEDOUT" });
        }
        return { status: 200, text: JSON.stringify({ value: { sessionId: "etimedout-ok-3" } }) };
      }
      return { status: 200, text: JSON.stringify({ value: null }) };
    };
    await client.createSession({ desktopRetries: 3, retryDelayMs: 5 });
    assertEquals(postAttempts, 3);
    assertEquals(client.sessionId, "etimedout-ok-3");
  }

  // Exhausts desktopRetries on persistent ETIMEDOUT
  {
    const client = new WebDriverClient("http://127.0.0.1:4444", "desktop");
    let postAttempts = 0;
    client._httpRequest = async (method: string, path: string) => {
      if (method === "GET" && path === "/sessions") {
        return { status: 200, text: JSON.stringify({ value: [] }) };
      }
      if (method === "POST" && path === "/session") {
        postAttempts++;
        throw Object.assign(new Error("Connection failed"), { code: "ETIMEDOUT" });
      }
      return { status: 200, text: JSON.stringify({ value: null }) };
    };
    let threw = false;
    try {
      await client.createSession({ desktopRetries: 3, retryDelayMs: 5 });
    } catch (err) {
      threw = (err as { code?: string })?.code === "ETIMEDOUT";
    }
    assert(threw, "Expected ETIMEDOUT to throw after exhausting retries");
    assertEquals(postAttempts, 3);
  }

  // Non-retryable error fails immediately without retries
  {
    const client = new WebDriverClient("http://127.0.0.1:4444", "desktop");
    let postAttempts = 0;
    client._httpRequest = async (method: string, path: string) => {
      if (method === "GET" && path === "/sessions") {
        return { status: 200, text: JSON.stringify({ value: [] }) };
      }
      if (method === "POST" && path === "/session") {
        postAttempts++;
        return {
          status: 400,
          text: JSON.stringify({ value: { error: "invalid argument", message: "Unsupported capability" } }),
        };
      }
      return { status: 200, text: JSON.stringify({ value: null }) };
    };
    let threw = false;
    try {
      await client.createSession({ desktopRetries: 3, retryDelayMs: 5 });
    } catch {
      threw = true;
    }
    assert(threw, "Expected non-retryable error to throw");
    assertEquals(postAttempts, 1);
  }
});
