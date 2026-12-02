import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assert, assertEquals } from "./assert.ts";
import { createStagedFileQueue, type UniversalStagedItem } from "../src/lib/stagedQueue.ts";

Deno.test("safari-e2e proxy: supports root & subpath deployments and discovers bare assets/", async () => {
  const { startExternalBootstrapProxy } = await import(
    pathToFileURL(resolve(process.cwd(), "scripts/safari-e2e.mjs")).href
  );
  const upstream = createServer((req, res) => {
    const url = req.url || "/";
    if (url === "/" || url === "/sub/" || url === "/sub/compress/images") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        '<!doctype html><html><head></head><body><script type="module" src="assets/app-123.js"></script></body></html>',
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

  // 1) Root deployment
  const rootProxy = await startExternalBootstrapProxy(`http://127.0.0.1:${upPort}`, 0);
  try {
    const htmlRes = await fetch(`${rootProxy.url}/`);
    assertEquals(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert(html.includes("/__cz_test_hooks.js"), "Injects bootstrap hooks on root");

    const assetRes = await fetch(`${rootProxy.url}/assets/app-123.js`);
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

    const assetRes = await fetch(`${subProxy.url}/assets/app-123.js`);
    assertEquals(assetRes.status, 200);
    assert((await assetRes.text()).includes('console.log("ok")'));

    const outsideRes = await fetch(`http://127.0.0.1:${new URL(subProxy.url).port}/assets/app-123.js`);
    assertEquals(outsideRes.status, 404);
  } finally {
    await subProxy.close();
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
});

Deno.test("safari-e2e simulator capabilities: preinstalled WDA, headless flag, and safe timeout margin", () => {
  return import(pathToFileURL(resolve(process.cwd(), "scripts/safari-e2e.mjs")).href).then(
    ({ buildSimulatorCapabilities, computeSimulatorSessionTimeoutMs }) => {
      const preinstalled = buildSimulatorCapabilities({
        target: "mobile",
        udid: "SIM-1",
        deviceName: "iPhone 16",
        platformVersion: "18.5",
        initialUrl: "http://127.0.0.1:4173",
        prebuiltWdaPath: "/tmp/WebDriverAgentRunner-Runner.app",
        headless: true,
        usePreinstalledWda: true,
        wdaLaunchTimeout: 120_000,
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

      // Client POST /session timeout must strictly exceed Appium's WDA retry budget
      const fastTimeout = computeSimulatorSessionTimeoutMs(120_000, 1, 5_000);
      assert(fastTimeout > 120_000, "Fast timeout must exceed wdaLaunchTimeout");
      const fallbackTimeout = computeSimulatorSessionTimeoutMs(180_000, 2, 5_000);
      assert(fallbackTimeout > 180_000 * 2 + 5_000, "Fallback timeout must exceed WDA retry window");
    },
  );
});
