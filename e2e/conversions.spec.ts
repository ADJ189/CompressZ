import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { crc32 as zlibCrc32 } from "node:zlib";
import { test, expect, type Browser, type Download, type Page } from "@playwright/test";
import { packageXlsx } from "../src/lib/conversions/pdfToExcel";
import { packagePptx } from "../src/lib/conversions/pdfToPpt";
import {
  encodeOdpFromSlides,
  encodeOdsFromSheets,
  encodeOdtFromBlocks,
  makeDocBlock,
} from "../src/lib/conversions/odf";
import { encodeRtfFromPages } from "../src/lib/conversions/rtf";
import { encodeEpubFromPages } from "../src/lib/conversions/epub";
import { makePdf, readDownload, upload } from "./helpers";

/**
 * End-to-end conversion matrix.
 *
 * The smoke suite only proves that every route *renders*. These tests drive the
 * real UI — upload a real file into `#dz-mount input[type=file]`, press the
 * route's primary action, wait for the file card to reach "done", then click the
 * card's download button and inspect the bytes that come out. That is the only
 * layer that catches route → engine option mismatches (the class of bug that
 * made Images → PDF throw "`width` must be of type `number`" and made the image
 * quality slider a no-op).
 *
 * Fixtures are synthetic and generated here (no checked-in binaries, no network
 * fetch of sample media). Tests that need a CDN engine (pdf-lib, PDF.js,
 * mammoth, FFmpeg.wasm) are marked and get a longer timeout.
 */

const CDN_TIMEOUT = 60_000;
/** FFmpeg.wasm initialization deadline alone is 120s; allow 180s for CDN fetch + init + conversion */
const FFMPEG_TIMEOUT = 180_000;

// ── Fixture generation ─────────────────────────────────────────

/** Store-only ZIP writer (method 0) — enough for a minimal DOCX. */
function makeZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const [name, text] of Object.entries(files)) {
    const nameBytes = Buffer.from(name, "utf8");
    const data = Buffer.from(text, "utf8");
    const crc = zlibCrc32(data);

    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // method: store
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0, 12); // date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0, 8); // flags
    central.writeUInt16LE(0, 10); // method: store
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);

    locals.push(local, data);
    centrals.push(central);
    offset += local.length + data.length;
  }

  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(centrals.length, 8);
  end.writeUInt16LE(centrals.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, ...centrals, end]);
}

/** Minimal WordprocessingML document mammoth.js can read. */
function makeDocx(text = "CompressZ document text"): Buffer {
  const xmlHead = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  return makeZip({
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
      `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>` +
      "</w:body></w:document>",
  });
}

/** 16-bit mono PCM WAV — 1 s of a 440 Hz tone. */
function makeWav(seconds = 1, rate = 44_100): Buffer {
  const samples = Math.round(seconds * rate);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    data.writeInt16LE(
      Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 12_000),
      i * 2,
    );
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** 1×1 GIF89a — the smallest thing FFmpeg's palettegen will accept. */
const GIF_1PX = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);

/** Render a photo-like PNG/JPEG/WebP in a throwaway page. */
async function makeImage(
  browser: Browser,
  type: "image/png" | "image/jpeg" | "image/webp",
  width = 640,
  height = 480,
): Promise<Buffer> {
  const page = await browser.newPage();
  try {
    const bytes = await page.evaluate(
      async ({ type, width, height }) => {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d")!;
        const gradient = ctx.createLinearGradient(0, 0, width, height);
        gradient.addColorStop(0, "#0b6e4f");
        gradient.addColorStop(1, "#e0b100");
        ctx.fillStyle = gradient;
        ctx.fillRect(0, 0, width, height);
        // Deterministic texture blocks so lossy encoders have real work to do.
        for (let i = 0; i < 300; i++) {
          ctx.fillStyle = `hsl(${(i * 47) % 360} 70% ${30 + (i % 40)}%)`;
          ctx.fillRect((i * 37) % width, (i * 61) % height, 14, 14);
        }
        ctx.fillStyle = "#101010";
        ctx.font = "bold 48px sans-serif";
        ctx.fillText("CompressZ", 32, 88);
        const blob = await new Promise<Blob>((resolve) =>
          canvas.toBlob((b) => resolve(b!), type, 0.92),
        );
        return Array.from(new Uint8Array(await blob.arrayBuffer()));
      },
      { type, width, height },
    );
    return Buffer.from(bytes);
  } finally {
    await page.close();
  }
}

/** Record a short real WebM clip (canvas capture → MediaRecorder). */
async function makeVideo(browser: Browser): Promise<Buffer | null> {
  const page = await browser.newPage();
  try {
    const bytes = await page.evaluate(async () => {
      if (typeof MediaRecorder === "undefined") return null;
      const mime = ["video/webm;codecs=vp8", "video/webm"]
        .find((t) => MediaRecorder.isTypeSupported(t));
      if (!mime) return null;

      const canvas = document.createElement("canvas");
      canvas.width = 320;
      canvas.height = 240;
      const ctx = canvas.getContext("2d")!;
      const stream = canvas.captureStream(30);
      const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 800_000 });
      const chunks: BlobPart[] = [];
      recorder.ondataavailable = (e) => e.data.size > 0 && chunks.push(e.data);
      const done = new Promise<void>((resolve) => (recorder.onstop = () => resolve()));
      recorder.start();

      const started = performance.now();
      await new Promise<void>((resolve) => {
        const frame = () => {
          const t = performance.now() - started;
          ctx.fillStyle = `hsl(${t / 8} 70% 45%)`;
          ctx.fillRect(0, 0, 320, 240);
          ctx.fillStyle = "#fff";
          ctx.font = "bold 28px sans-serif";
          ctx.fillText(`${Math.round(t)}ms`, 40, 130);
          if (t < 1200) requestAnimationFrame(frame);
          else resolve();
        };
        requestAnimationFrame(frame);
      });
      recorder.stop();
      await done;
      stream.getTracks().forEach((t) => t.stop());

      const blob = new Blob(chunks, { type: mime });
      return Array.from(new Uint8Array(await blob.arrayBuffer()));
    });
    return bytes ? Buffer.from(bytes) : null;
  } finally {
    await page.close();
  }
}

// ── UI helpers ─────────────────────────────────────────────────

/** Wait for every queued card to reach `done`, surfacing the engine's error. */
async function waitForCards(page: Page, count: number, timeout = 120_000) {
  const cards = page.locator("#file-list .file-card");
  await expect(cards).toHaveCount(count);

  const deadline = Date.now() + timeout;
  for (;;) {
    const errors = page.locator("#file-list .cz-card-error-msg");
    if ((await errors.count()) > 0) {
      throw new Error(
        `conversion failed: ${(await errors.allInnerTexts()).join(" | ")}`,
      );
    }
    const done = await page.locator("#file-list .file-card.is-done").count();
    if (done === count) return;
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for ${count} finished cards (${done} done)`,
      );
    }
    await page.waitForTimeout(100);
  }
}

/** Convert page: pick a source category (its button is `icon + label`). */
function category(page: Page, label: string) {
  return page
    .locator(".cz-cat-segmented button")
    .filter({ hasText: new RegExp(`\\b${label}\\b`) });
}

async function selectCategory(page: Page, label: string) {
  await expect(async () => {
    await category(page, label).click();
    await expect(category(page, label)).toHaveAttribute("aria-selected", "true");
  }).toPass({ timeout: 10_000 });
}

/** Convert page: the per-result download button. */
function convertDownload(page: Page) {
  return page.locator('button[title="Download converted file"]').first();
}

async function clickDownload(page: Page, index = 0): Promise<{ name: string; bytes: Buffer }> {
  const button = page.locator('button[aria-label="Download"]').nth(index);
  await expect(button).toBeEnabled();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    button.click(),
  ]);
  return { name: download.suggestedFilename(), bytes: await readDownload(download) };
}

async function runConvertPipeline(
  page: Page,
  cat: string,
  targetFormat: string | RegExp,
  fixtureFile: string,
  exactBtn = false,
  timeout = (cat === "Audio" || cat === "Video") ? FFMPEG_TIMEOUT : CDN_TIMEOUT,
): Promise<{ download: Download; bytes: Buffer }> {
  test.setTimeout(timeout);
  await page.goto("/convert");
  await selectCategory(page, cat);
  await page.getByRole("button", { name: targetFormat, exact: exactBtn }).click();
  await upload(page, fixtureFile);
  await page.getByRole("button", { name: "Convert All" }).click();

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    convertDownload(page).click({ timeout }),
  ]);
  const bytes = await readDownload(download);
  return { download, bytes };
}

async function clickConvertDownload(
  page: Page,
  timeout = CDN_TIMEOUT,
): Promise<{ name: string; bytes: Buffer }> {
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    convertDownload(page).click({ timeout }),
  ]);
  return { name: download.suggestedFilename(), bytes: await readDownload(download) };
}

async function runCompression(
  page: Page,
  count = 1,
  timeout = 120_000,
): Promise<{ name: string; bytes: Buffer }> {
  await page.getByRole("button", { name: "Compress all" }).click();
  await waitForCards(page, count, timeout);
  return clickDownload(page);
}

async function runImageCompressionWithFormat(
  page: Page,
  format: string,
  fixturePath: string,
  timeout = CDN_TIMEOUT,
): Promise<void> {
  test.setTimeout(timeout);
  await page.goto("/compress/images");
  await page.locator("#fmt-sel").selectOption(format);
  await upload(page, fixturePath);
  await page.getByRole("button", { name: "Compress all" }).click();
  await waitForCards(page, 1, timeout);
}

async function runConvertImageToFormat(
  page: Page,
  targetFormat: string | null,
  fixturePath: string,
  expectedStatusClass: "is-done" | "is-warn" = "is-done",
  timeout = CDN_TIMEOUT,
): Promise<{ name: string; bytes: Buffer }> {
  test.setTimeout(timeout);
  await page.goto("/convert");
  await selectCategory(page, "Image");
  if (targetFormat) {
    await page.getByRole("button", { name: targetFormat, exact: true }).click();
  }
  await upload(page, fixturePath);
  await page.getByRole("button", { name: "Convert All" }).click();
  await expect(page.locator(`.cz-status-pill.${expectedStatusClass}`).first()).toBeVisible({
    timeout,
  });
  return clickConvertDownload(page, timeout);
}

function expectMp3Bytes(bytes: Buffer): void {
  // ID3 tag or a raw MPEG frame sync.
  const id3 = bytes.subarray(0, 3).toString("latin1") === "ID3";
  const frameSync = bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
  expect(id3 || frameSync).toBe(true);
}

// ── Suite ──────────────────────────────────────────────────────

let fixtures: {
  png: string;
  jpg: string;
  pdf: string;
  pdfB: string;
  gif: string;
  docx: string;
  wav: string;
  webm: string | null;
  xlsx: string;
  pptx: string;
  odt: string;
  ods: string;
  odp: string;
  rtf: string;
  epub: string;
  unsupported: string;
};

test.beforeAll(async ({ browser }, testInfo) => {
  const workerFixtures = resolve("test-results", "conversion-fixtures", `worker-${testInfo.workerIndex}`);
  mkdirSync(workerFixtures, { recursive: true });
  const write = (name: string, bytes: Buffer) => {
    const path = join(workerFixtures, name);
    writeFileSync(path, bytes);
    return path;
  };

  const xlsxBytes = await packageXlsx([
    ["Item", "Quantity", "Price"],
    ["Widget A", "10", "5.99"],
    ["Widget B", "5", "12.50"],
  ]);
  const pptxBytes = await packagePptx([
    [
      { type: "heading", text: "Slide One Header", readingOrder: 0, pageNumber: 1, source: "native" },
      { type: "paragraph", text: "This is slide body content.", readingOrder: 1, pageNumber: 1, source: "native" },
    ],
  ]);
  const odtBytes = await encodeOdtFromBlocks([[
    makeDocBlock("heading", "ODT Header", 1, { level: 1 }),
    makeDocBlock("paragraph", "ODT body line.", 2),
  ]]);
  const odsBytes = await encodeOdsFromSheets([
    { name: "Sheet1", grid: [["Item", "Formula"], ["CalcA", "=SUM(A1:A2)"]] },
  ]);
  const odpBytes = await encodeOdpFromSlides([[
    makeDocBlock("heading", "ODP Slide Title", 1, { level: 1 }),
    makeDocBlock("paragraph", "Impress slide text.", 2),
  ]]);
  const rtfBytes = encodeRtfFromPages([[
    makeDocBlock("heading", "RTF Heading", 1, { level: 1 }),
    makeDocBlock("paragraph", "Rich text body.", 2),
  ]]);
  const epubBytes = await encodeEpubFromPages("E2E Book", [[
    makeDocBlock("heading", "Chapter 1", 1, { level: 1 }),
    makeDocBlock("paragraph", "EPUB chapter body.", 2),
  ]]);

  fixtures = {
    png: write("photo.png", await makeImage(browser, "image/png")),
    jpg: write("photo.jpg", await makeImage(browser, "image/jpeg")),
    pdf: write("sample.pdf", makePdf("CompressZ sample page")),
    pdfB: write("sample-b.pdf", makePdf("Second sample page")),
    gif: write("pixel.gif", GIF_1PX),
    docx: write("sample.docx", makeDocx()),
    wav: write("tone.wav", makeWav()),
    webm: null,
    xlsx: write("sample.xlsx", Buffer.from(xlsxBytes)),
    pptx: write("sample.pptx", Buffer.from(pptxBytes)),
    odt: write("sample.odt", Buffer.from(odtBytes)),
    ods: write("sample.ods", Buffer.from(odsBytes)),
    odp: write("sample.odp", Buffer.from(odpBytes)),
    rtf: write("sample.rtf", Buffer.from(rtfBytes)),
    epub: write("sample.epub", Buffer.from(epubBytes)),
    unsupported: write("dummy.unsupportedext", Buffer.from("arbitrary raw text")),
  };

  const video = await makeVideo(browser);
  if (video) fixtures.webm = write("clip.webm", video);
});

test.describe("conversion matrix", () => {
  // Uncaught exceptions are the failure mode that leaves the UI looking fine
  // (a "done" card, an enabled download button) while nothing was produced —
  // exactly how the Merge PDF download used to throw inside createObjectURL.
  let pageErrors: string[] = [];
  test.beforeEach(({ page }) => {
    pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));
  });
  test.afterEach(() => {
    expect(pageErrors, "uncaught exception in the page").toEqual([]);
  });

  test("Images: two photos compress to WebP with blob-derived names", async ({ page }) => {
    await page.goto("/compress/images");
    await upload(page, fixtures.png, fixtures.jpg);
    await page.getByRole("button", { name: "Compress all" }).click();
    await waitForCards(page, 2);

    const { name, bytes } = await clickDownload(page);
    expect(name).toMatch(/-compressed\.webp$/);
    expect(bytes.subarray(0, 4).toString("latin1")).toBe("RIFF");
    expect(bytes.subarray(8, 12).toString("latin1")).toBe("WEBP");
    expect(bytes.length).toBeGreaterThan(200);
  });

  test("Images: PNG → AVIF encodes real ftypavif bytes with zero fallback warnings", async ({ page }) => {
    await runImageCompressionWithFormat(page, "image/avif", fixtures.png);

    const { name, bytes } = await clickDownload(page);
    expect(name).toMatch(/-compressed\.avif$/);
    expect(bytes.subarray(4, 12).toString("latin1")).toBe("ftypavif");
    await expect(page.locator(".cz-warn-banner")).toHaveCount(0);
  });

  test("Images: CDN-blocked AVIF fallback surfaces WarningBanner and row warning badge", async ({ page }) => {
    await page.route("**/avif_enc*", (route) => route.abort());
    await page.route("**/compressz_av1*", (route) => route.abort());
    await runImageCompressionWithFormat(page, "image/avif", fixtures.png);

    await expect(page.locator(".cz-warn-banner")).toBeVisible();
    await expect(page.locator(".cz-warn-banner")).toContainText(/AVIF/i);
    await expect(page.locator("#file-list .cz-status-pill.is-warn")).toBeVisible();
    await expect(page.locator("#file-list .cz-card-warn-box")).toBeVisible();
    await expect(page.locator(".toast-item")).toContainText(/fallback|notice/i);

    const { name } = await clickDownload(page);
    expect(name).toMatch(/-compressed\.(webp|jpg)$/);
  });

  test("Images → PDF: two images become one readable PDF", async ({ page }) => {
    test.setTimeout(CDN_TIMEOUT);
    await page.goto("/compress/images-to-pdf");
    await upload(page, fixtures.png, fixtures.jpg);
    await page.getByRole("button", { name: "Create PDF" }).click();

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Download PDF" }).click({ timeout: CDN_TIMEOUT }),
    ]);
    const bytes = await readDownload(download);
    expect(download.suggestedFilename()).toBe("compiled-document.pdf");
    expect(bytes.subarray(0, 4).toString("latin1")).toBe("%PDF");
    expect(bytes.length).toBeGreaterThan(10_000);
  });

  test("PDF: compression returns a valid PDF", async ({ page }) => {
    test.setTimeout(CDN_TIMEOUT);
    await page.goto("/compress/pdf");
    await upload(page, fixtures.pdf);
    await page.getByRole("button", { name: "Compress all" }).click();
    await waitForCards(page, 1);

    const { name, bytes } = await clickDownload(page);
    expect(name).toMatch(/-compressed\.pdf$/);
    expect(bytes.subarray(0, 4).toString("latin1")).toBe("%PDF");
  });

  test("Merge PDF: two PDFs merge into one document", async ({ page }) => {
    test.setTimeout(CDN_TIMEOUT);
    await page.goto("/compress/merge-pdf");
    await upload(page, fixtures.pdf, fixtures.pdfB);
    await page.getByRole("button", { name: "Merge documents" }).click();

    const button = page.getByRole("button", { name: "Download merged PDF" });
    await expect(button).toBeVisible({ timeout: CDN_TIMEOUT });
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      button.click(),
    ]);
    const bytes = await readDownload(download);
    expect(download.suggestedFilename()).toBe("merged-document.pdf");
    expect(bytes.subarray(0, 4).toString("latin1")).toBe("%PDF");
  });

  test("Convert: image → WebP", async ({ page }) => {
    const { name, bytes } = await runConvertImageToFormat(page, null, fixtures.png);
    expect(name).toMatch(/\.webp$/);
    expect(bytes.subarray(8, 12).toString("latin1")).toBe("WEBP");
  });

  test("Convert: image → AVIF", async ({ page }) => {
    const { name, bytes } = await runConvertImageToFormat(page, "AVIF", fixtures.png);
    expect(name).toMatch(/\.avif$/);
    expect(bytes.subarray(4, 12).toString("latin1")).toBe("ftypavif");
  });

  test("Convert: CDN-blocked AVIF fallback surfaces WarningBanner and row warning badge", async ({ page }) => {
    await page.route("**/avif_enc*", (route) => route.abort());
    await page.route("**/compressz_av1*", (route) => route.abort());
    const { name } = await runConvertImageToFormat(page, "AVIF", fixtures.png, "is-warn");

    await expect(page.locator(".cz-warn-banner")).toBeVisible();
    await expect(page.locator("#file-list .cz-card-warn-box")).toBeVisible();
    expect(name).toMatch(/\.(webp|jpg)$/);
  });

  test("Convert: images → PDF", async ({ page }) => {
    test.setTimeout(CDN_TIMEOUT);
    await page.goto("/convert");
    await selectCategory(page, "Images to PDF");
    await upload(page, fixtures.png, fixtures.jpg);
    await page.getByRole("button", { name: "Convert All" }).click();

    const { name, bytes } = await clickConvertDownload(page);
    expect(name).toMatch(/-combined-2\.pdf$/);
    expect(bytes.subarray(0, 4).toString("latin1")).toBe("%PDF");
  });

  test("Convert: PDF → PNG uses the returned blob", async ({ page }) => {
    test.setTimeout(CDN_TIMEOUT);
    await page.goto("/convert");
    await selectCategory(page, "PDF to Images");
    await upload(page, fixtures.pdf);
    await page.getByRole("button", { name: "Convert All" }).click();

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      convertDownload(page).click({ timeout: CDN_TIMEOUT }),
    ]);
    const bytes = await readDownload(download);
    expect(download.suggestedFilename()).toMatch(/-images\.png$/);
    expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  });

  test("Convert: DOCX → TXT", async ({ page }) => {
    const { download, bytes } = await runConvertPipeline(page, "DOCX", "Plain Text", fixtures.docx);
    expect(download.suggestedFilename()).toMatch(/\.txt$/);
    expect(bytes.toString("utf8")).toContain("CompressZ document text");
  });

  test("Convert: DOCX → HTML", async ({ page }) => {
    const { download, bytes } = await runConvertPipeline(page, "DOCX", "HTML", fixtures.docx, true);
    expect(download.suggestedFilename()).toMatch(/\.html$/);
    expect(bytes.toString("utf8")).toContain("CompressZ document text");
  });

  test("GIF: re-optimise keeps a GIF", async ({ page }) => {
    test.setTimeout(FFMPEG_TIMEOUT);
    await page.goto("/compress/gif");
    await upload(page, fixtures.gif);
    await page.getByRole("button", { name: "Compress all" }).click();
    await waitForCards(page, 1, FFMPEG_TIMEOUT);

    const { name, bytes } = await clickDownload(page);
    expect(name).toMatch(/-compressed\.gif$/);
    expect(bytes.subarray(0, 6).toString("latin1")).toMatch(/^GIF8[79]a$/);
  });

  test("GIF → WebM toggle produces a WebM file", async ({ page }) => {
    test.setTimeout(FFMPEG_TIMEOUT);
    await page.goto("/compress/gif");
    const webmBtn = page.getByRole("button", { name: /Convert to (WebM|Video)/i });
    await expect(webmBtn).toHaveAttribute("aria-pressed", "false");
    await webmBtn.click();
    await expect(webmBtn).toHaveAttribute("aria-pressed", "true");
    await upload(page, fixtures.gif);
    const { name, bytes } = await runCompression(page, 1, FFMPEG_TIMEOUT);
    expect(name).toMatch(/-compressed\.webm$/);
    expect(bytes.subarray(0, 4).toString("hex")).toBe("1a45dfa3"); // EBML
  });

  test("Audio: WAV → MP3", async ({ page }) => {
    test.setTimeout(FFMPEG_TIMEOUT);
    await page.goto("/compress/audio");
    await upload(page, fixtures.wav);
    await page.getByRole("button", { name: "Compress all" }).click();
    await waitForCards(page, 1, FFMPEG_TIMEOUT);

    const { name, bytes } = await clickDownload(page);
    expect(name).toMatch(/-compressed\.mp3$/);
    expectMp3Bytes(bytes);
  });

  test("Video: WebM → MP4", async ({ page }) => {
    test.setTimeout(FFMPEG_TIMEOUT);
    test.skip(!fixtures.webm, "MediaRecorder produced no WebM clip in this browser");
    await page.goto("/compress/video");
    await upload(page, fixtures.webm!);
    await page.getByRole("button", { name: "Compress all" }).click();
    await waitForCards(page, 1, FFMPEG_TIMEOUT);

    const { name, bytes } = await clickDownload(page);
    expect(name).toMatch(/-compressed\.mp4$/);
    expect(bytes.subarray(4, 8).toString("latin1")).toBe("ftyp");
  });

  test("Convert: profile restore round-trip", async ({ page }) => {
    await page.goto("/convert");
    await category(page, "Audio").click();
    await page.getByRole("button", { name: "FLAC" }).click();
    await page.locator(".cz-advanced-drawer-toggle").click();
    await page.locator("#conv-quality").fill("90");
    await page.locator("#conv-quality").dispatchEvent("change");

    await page.reload();
    await expect(page.locator(".cz-cat-segmented .is-active")).toContainText("Audio");
    await expect(page.locator(".cz-options-pill-bar .is-active")).toContainText("FLAC");
    await expect(page.locator(".cz-drawer-summary")).toContainText("90%");
  });

  test("Convert: unsupported file dropped leaves queue empty", async ({ page }) => {
    await page.goto("/convert");
    await upload(page, fixtures.unsupported);
    await expect(page.locator(".toast-item")).toContainText("Unsupported conversion file format");
    await expect(page.locator("#file-list .cz-inset-row")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Convert All" })).not.toBeVisible();
  });

  test("Convert: Audio WAV → MP3", async ({ page }) => {
    const { download, bytes } = await runConvertPipeline(page, "Audio", "MP3", fixtures.wav);
    expect(download.suggestedFilename()).toMatch(/\.mp3$/);
    expectMp3Bytes(bytes);
  });

  test("Convert: XLSX → CSV", async ({ page }) => {
    const { download, bytes } = await runConvertPipeline(page, "Excel", "CSV (.csv)", fixtures.xlsx);
    expect(download.suggestedFilename()).toMatch(/\.csv$/);
    const csvContent = bytes.toString("utf8");
    expect(csvContent).toContain("Widget A");
    expect(csvContent).toContain("5.99");
  });

  test("Convert: PPTX → TXT", async ({ page }) => {
    const { download, bytes } = await runConvertPipeline(page, "PPTX", "Plain Text", fixtures.pptx);
    expect(download.suggestedFilename()).toMatch(/\.txt$/);
    expect(bytes.toString("utf8")).toContain("Slide One Header");
  });

  test("Convert: DOCX → PDF (Typst Office WASM & Fast Vector Native)", async ({ page }) => {
    const { download, bytes } = await runConvertPipeline(page, "DOCX", "PDF Document", fixtures.docx);
    expect(download.suggestedFilename()).toMatch(/\.pdf$/);
    expect(bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    await expect(page.locator("#file-list .cz-card-format-note")).toContainText("Typst WASM");
    // Unstyled Word documents default to Aptos, so Typst WASM emits a font substitution
    // notice (`res.warnings`) while still completing without falling back to Vector Native.
    await expect(page.locator(".cz-warn-banner")).toContainText(/compatibility notice/i);
    await expect(page.locator("#file-list .cz-card-warn-box")).not.toContainText(
      /fell back to the Fast Vector Native engine/i,
    );

    await page.getByRole("button", { name: /Fast Vector Native/i }).click();
    await page.getByRole("button", { name: "Convert All" }).click();
    const fallbackDownload = await clickConvertDownload(page, 60_000);
    expect(fallbackDownload.name).toMatch(/\.pdf$/);
    expect(fallbackDownload.bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    await expect(page.locator("#file-list .cz-card-format-note")).toContainText("Vector Native");
  });

  test("Convert: XLSX → PDF (Typst Office WASM)", async ({ page }) => {
    const { download, bytes } = await runConvertPipeline(page, "Excel", "PDF Document", fixtures.xlsx);
    expect(download.suggestedFilename()).toMatch(/\.pdf$/);
    expect(bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    await expect(page.locator("#file-list .cz-card-format-note")).toContainText("Typst WASM");
    await expect(page.locator(".cz-warn-banner")).toHaveCount(0);
  });

  test("Convert: PPTX → PDF (Typst Office WASM)", async ({ page }) => {
    const { download, bytes } = await runConvertPipeline(page, "PPTX", "PDF Document", fixtures.pptx);
    expect(download.suggestedFilename()).toMatch(/\.pdf$/);
    expect(bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    await expect(page.locator("#file-list .cz-card-format-note")).toContainText("Typst WASM");
    await expect(page.locator(".cz-warn-banner")).toHaveCount(0);
  });

  test("Convert: ODT → PDF (Typst Office WASM)", async ({ page }) => {
    const odtPdf = await runConvertPipeline(page, "ODT", "PDF Document", fixtures.odt);
    expect(odtPdf.download.suggestedFilename()).toMatch(/\.pdf$/);
    expect(odtPdf.bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    await expect(page.locator("#file-list .cz-card-format-note")).toContainText("Typst WASM");
  });

  test("Convert: ODS → CSV", async ({ page }) => {
    const odsCsv = await runConvertPipeline(page, "ODS", "CSV (.csv)", fixtures.ods);
    expect(odsCsv.download.suggestedFilename()).toMatch(/\.csv$/);
    expect(odsCsv.bytes.toString("utf8")).toContain("'=SUM(A1:A2)");
  });

  test("Convert: ODS → PDF (Typst Office WASM)", async ({ page }) => {
    const odsPdf = await runConvertPipeline(page, "ODS", "PDF Document", fixtures.ods);
    expect(odsPdf.download.suggestedFilename()).toMatch(/\.pdf$/);
    expect(odsPdf.bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    await expect(page.locator("#file-list .cz-card-format-note")).toContainText("Typst WASM");
    await expect(page.locator(".cz-warn-banner")).toHaveCount(0);
    await expect(page.locator("#file-list .cz-card-warn-box")).toHaveCount(0);
  });

  test("Convert: ODP → PDF (Typst Office WASM)", async ({ page }) => {
    const odpPdf = await runConvertPipeline(page, "ODP", "PDF Document", fixtures.odp);
    expect(odpPdf.download.suggestedFilename()).toMatch(/\.pdf$/);
    expect(odpPdf.bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    await expect(page.locator("#file-list .cz-card-format-note")).toContainText("Typst WASM");
    await expect(page.locator(".cz-warn-banner")).toHaveCount(0);
    await expect(page.locator("#file-list .cz-card-warn-box")).toHaveCount(0);
  });

  test("Convert: RTF → PDF (Typst Office WASM)", async ({ page }) => {
    const rtfPdf = await runConvertPipeline(page, "RTF", "PDF Document", fixtures.rtf);
    expect(rtfPdf.download.suggestedFilename()).toMatch(/\.pdf$/);
    expect(rtfPdf.bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    await expect(page.locator("#file-list .cz-card-format-note")).toContainText("Typst WASM");
    await expect(page.locator(".cz-warn-banner")).toHaveCount(0);
    await expect(page.locator("#file-list .cz-card-warn-box")).toHaveCount(0);
  });

  test("Convert: EPUB → Markdown", async ({ page }) => {
    const epubMd = await runConvertPipeline(page, "EPUB", "Markdown (.md)", fixtures.epub);
    expect(epubMd.download.suggestedFilename()).toMatch(/\.md$/);
    expect(epubMd.bytes.toString("utf8")).toContain("# Chapter 1");
  });

  test("Convert: DOCX → PDF recovers automatically via Fast Vector Native when WASM loading fails", async ({ page }) => {
    await page.route("**/wasm/compressz_office.wasm.gz*", (route) => route.abort());
    const { download, bytes } = await runConvertPipeline(page, "DOCX", "PDF Document", fixtures.docx);
    expect(download.suggestedFilename()).toMatch(/\.pdf$/);
    expect(bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    await expect(page.locator("#file-list .cz-card-format-note")).toContainText("Vector Native");
    await expect(page.locator(".cz-warn-banner")).toBeVisible();
    await expect(page.locator("#file-list .cz-card-warn-box")).toContainText(
      /fell back to the Fast Vector Native engine/i,
    );
  });

  test("Convert: forced engine error leaves UI usable", async ({ page }) => {
    await page.goto("/convert");
    await category(page, "Image").click();
    const workerFixtures = resolve("test-results", "conversion-fixtures", "error-test");
    mkdirSync(workerFixtures, { recursive: true });
    const corruptPng = join(workerFixtures, "fake.png");
    writeFileSync(corruptPng, Buffer.from("not a real png content at all"));

    await upload(page, corruptPng);
    await page.getByRole("button", { name: "Convert All" }).click();

    await expect(page.locator(".toast-item")).toBeVisible({ timeout: 15_000 });
    const convertBtn = page.getByRole("button", { name: "Convert All" });
    await expect(convertBtn).toBeEnabled();

    await page.getByRole("button", { name: "Clear" }).click();
    await expect(page.locator("#file-list .cz-inset-row")).toHaveCount(0);
  });

  test("Convert: staging an upload while earlier conversion is pending cancels previous run and isolates staged queue", async ({ page }) => {
    await page.goto("/convert");
    await category(page, "Audio").click();
    await upload(page, fixtures.wav);

    // Click Convert All
    await page.getByRole("button", { name: "Convert All" }).click();

    // Immediately stage a new universal upload while previous run is in-flight/pending
    await page.evaluate(() => {
      const file = new File(["minimal docx text content"], "staged-new.docx", {
        type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      });
      window.dispatchEvent(
        new CustomEvent("compressz:stage-universal-file", {
          detail: { file, actionId: "docx-to-txt", targetRoute: "convert" },
        }),
      );
    });

    // Staging the new file must reset the queue to only contain the new staged file
    await expect(page.locator("#file-list .cz-inset-row")).toHaveCount(1);
    await expect(page.locator("#file-list .cz-inset-row")).toContainText("staged-new.docx");
  });

  test("Convert: Image viewBox SVG rasterization, stale result clearing on target change, and 4-file batch ZIP at concurrency 4", async ({ page }) => {
    test.slow();
    await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
    await page.goto("/convert");
    await category(page, "Image").click();

    await page.locator('.cz-options-pill-bar button', { hasText: /^PNG$/ }).first().click();

    const dir = resolve("test-results", "conversion-fixtures", "svg-batch");
    mkdirSync(dir, { recursive: true });
    const vbSvgPath = join(dir, "viewbox-only.svg");
    writeFileSync(
      vbSvgPath,
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120"><rect width="240" height="120" fill="#2563eb"/></svg>',
    );

    await upload(page, vbSvgPath);
    const svgToggle = page.locator("#side-conv-svg");
    if (await svgToggle.count()) {
      await svgToggle.check();
    }
    await page.locator("#side-conv-dim").selectOption("1280");
    await page.getByRole("button", { name: "Convert All" }).click();
    await expect(page.locator("#file-list .cz-status-pill.is-done")).toHaveCount(1, { timeout: 20_000 });

    const [pngDl] = await Promise.all([
      page.waitForEvent("download"),
      page.locator('button[title="Download converted file"]').first().click(),
    ]);
    const pngBytes = await readDownload(pngDl);
    expect(pngBytes.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    // Switching Target Format must clear stale converted state immediately
    await page.locator('.cz-options-pill-bar button', { hasText: /^JPEG$/ }).first().click();
    await expect(page.locator("#file-list .cz-status-pill.is-done")).toHaveCount(0);

    await page.getByRole("button", { name: "Convert All" }).click();
    await expect(page.locator("#file-list .cz-status-pill.is-done")).toHaveCount(1, { timeout: 20_000 });
    const [jpgDl] = await Promise.all([
      page.waitForEvent("download"),
      page.locator('button[title="Download converted file"]').first().click(),
    ]);
    const jpgBytes = await readDownload(jpgDl);
    expect(jpgBytes.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));

    // Batch 4 images with Workers=4 and Download All (.zip)
    await page.getByRole("button", { name: "Clear" }).click();
    await expect(page.locator("#file-list .cz-inset-row")).toHaveCount(0);

    await category(page, "Image").click();
    await page.locator('.cz-options-pill-bar button', { hasText: /^JPEG$/ }).first().click();
    await page.locator('#dz-mount input[type="file"]').setInputFiles([
      { name: "a.png", mimeType: "image/png", buffer: pngBytes },
      { name: "b.png", mimeType: "image/png", buffer: pngBytes },
      { name: "c.png", mimeType: "image/png", buffer: pngBytes },
      { name: "d.png", mimeType: "image/png", buffer: pngBytes },
    ]);
    await expect(page.locator("#file-list .cz-inset-row")).toHaveCount(4);

    await page.locator('select[aria-label="Parallel batch workers"]').first().selectOption("4");
    await page.getByRole("button", { name: "Convert All" }).click();
    await expect(page.locator("#file-list .cz-status-pill.is-done")).toHaveCount(4, { timeout: 25_000 });

    const [zipDl] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: /Download All \(\.zip\)/i }).first().click(),
    ]);
    const zipBytes = await readDownload(zipDl);
    expect(zipBytes.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  });
});
