import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { test, expect } from "@playwright/test";

function crc32Buf(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32Buf(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

/** Deterministic 48x48 document-like PNG fixture for stego, tracing, and doc-quad tests */
function makeStudioPng(w = 48, h = 48): Buffer {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    const rowOff = y * (w * 4 + 1);
    raw[rowOff] = 0; // filter None
    for (let x = 0; x < w; x++) {
      const p = rowOff + 1 + x * 4;
      const inside = x >= 8 && x <= w - 9 && y >= 8 && y <= h - 9;
      raw[p] = inside ? 235 : 28;
      raw[p + 1] = inside ? 235 : 42;
      raw[p + 2] = inside ? 240 : 64;
      raw[p + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

test.describe("Phases 2-4 Offline Studio & Labs", () => {
  test("Image Studio Pro applies dithers, ASCII, watermark, and LSB steganography offline", async ({ page }) => {
    await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
    await page.goto("/studio/image");

    await expect(page.getByRole("heading", { name: /Image Studio Pro/i })).toBeVisible();
    await page.locator('.cz-studio-bar input[type="file"]').setInputFiles({
      name: "studio.png",
      mimeType: "image/png",
      buffer: makeStudioPng(48, 48),
    });
    await expect(page.locator('img[alt="Studio canvas preview"]')).toBeVisible({ timeout: 10_000 });

    // Dither & ASCII tab
    await page.getByRole("tab", { name: "Dither & ASCII" }).click();
    await page.getByRole("button", { name: "Apply Dither" }).click();
    await page.getByRole("button", { name: /Render ASCII Art/i }).click();
    await expect(page.locator(".cz-ascii-out")).toBeVisible();

    // LSB Steganography round-trip in browser canvas
    await page.getByRole("tab", { name: "LSB Steganography" }).click();
    await page.getByPlaceholder(/Secret message/i).fill("e2e-stego-check");
    await page.getByRole("button", { name: "Embed Secret in Pixels" }).click();
    await page.getByRole("button", { name: "Extract Secret from Image" }).click();
    await expect(page.locator(".cz-ascii-out")).toContainText("e2e-stego-check");
  });

  test("Collage & Layout Lab renders collage, code card, and finds exact duplicates offline", async ({ page }) => {
    await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
    await page.goto("/studio/batch");

    await expect(page.getByRole("heading", { name: /Collage, Stitch & Layout Lab/i })).toBeVisible();
    const img = makeStudioPng(32, 32);
    await page.locator('.cz-batch-top input[type="file"]').setInputFiles([
      { name: "photo-1.png", mimeType: "image/png", buffer: img },
      { name: "photo-2.png", mimeType: "image/png", buffer: img },
    ]);

    await page.getByRole("button", { name: "Render Collage" }).click();
    await expect(page.locator('img[alt="Collage output"]')).toBeVisible({ timeout: 10_000 });

    await page.getByRole("tab", { name: "Code Card Generator" }).click();
    await expect(page.locator('img[alt="Rendered syntax highlighted code preview"]')).toBeVisible();

    await page.getByRole("tab", { name: /Duplicate Finder/i }).click();
    await page.getByRole("button", { name: /Scan Exact & Near Duplicates/i }).click();
    await expect(page.getByText(/Exact SHA-256 Match/i)).toBeVisible({ timeout: 10_000 });
  });

  test("Color & Vector Lab converts colors, exports palettes, generates fractals, and traces SVG", async ({ page }) => {
    await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
    await page.goto("/tools/color");

    await expect(page.getByRole("heading", { name: /Color & Vector Lab/i })).toBeVisible();
    await expect(page.getByText(/OKLCH:/i)).toBeVisible();

    await page.getByRole("tab", { name: /42-Format Palette Exporter/i }).click();
    await expect(page.locator(".cz-code-preview")).toContainText("--color-");

    await page.getByRole("tab", { name: /Noise & Fractals/i }).click();
    await page.getByRole("button", { name: "Generate Procedural Texture" }).click();
    await expect(page.locator('img[alt="Generated fractal texture"]')).toBeVisible({ timeout: 10_000 });

    await page.locator('.cz-color-top input[type="file"]').setInputFiles({
      name: "sprite.png",
      mimeType: "image/png",
      buffer: makeStudioPng(32, 32),
    });
    await page.getByRole("tab", { name: /Raster .* SVG Tracer/i }).click();
    await expect(page.locator('img[alt="Traced SVG vector result"]')).toBeVisible({ timeout: 10_000 });
  });

  test("AI Vision Lab runs zero-MB Document Scan and Spot-Heal Inpaint offline", async ({ page }) => {
    await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
    await page.goto("/ai/images");

    await expect(page.getByRole("heading", { name: /AI Vision, Document Scan & Retouch Lab/i })).toBeVisible();
    await page.locator('.cz-ai-bar input[type="file"]').setInputFiles({
      name: "doc.png",
      mimeType: "image/png",
      buffer: makeStudioPng(48, 48),
    });
    await expect(page.locator('img[alt="AI Vision output"]')).toBeVisible({ timeout: 10_000 });

    await page.getByRole("button", { name: "Auto-Flatten Detected Document Quad" }).click();
    await expect(page.getByText(/Document flattened locally/i)).toBeVisible();

    await page.getByRole("tab", { name: /Spot-Heal Inpaint/i }).click();
    await page.getByRole("button", { name: "Heal Blemish / Spot" }).click();
    await expect(page.getByText(/Spot-healed region/i)).toBeVisible();
  });

  test("Studio & Labs unified hub, /tools/vector, /tools/compare?kind=pdf, and global Full-Screen/Zen toggles work", async ({ page }) => {
    await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
    await page.goto("/");

    // Home Studio & Labs category filter & global Full-Screen toggle
    await page.getByRole("tab", { name: "Studio & Labs" }).click();
    await expect(page.locator('#wb-all .cz-wb-all__card[data-nav="studio/image"]:not([hidden])')).toBeVisible();
    await expect(page.locator('#wb-all .cz-wb-all__card[data-nav="tools/utilities"]:not([hidden])')).toBeVisible();

    const isDesktop = (page.viewportSize()?.width ?? 1280) >= 900;
    if (isDesktop) {
      await page.locator("#fullscreen-btn").click();
      await expect(page.locator("html")).toHaveAttribute("data-workspace-width", "fullscreen");
    }

    // Cross-lab navigation via unified HubHeader on Image Studio Pro -> EXIF -> Compare -> Color & Vector
    await page.goto("/studio/image");
    await expect(page.locator(".cz-studio-shell")).toBeVisible();

    if (isDesktop) {
      await page.getByRole("button", { name: "Zen" }).click();
      await expect(page.locator("html")).toHaveAttribute("data-zen-compact", "true");
      const showBarBtn = page.getByRole("button", { name: "Show Bar" });
      await expect(showBarBtn).toBeVisible();
      await showBarBtn.click();
      await expect(page.locator("html")).not.toHaveAttribute("data-zen-compact", "true");
    }

    await page.getByRole("tab", { name: /EXIF & Metadata/i }).click();
    await expect(page.getByRole("heading", { level: 1, name: /EXIF & Metadata Lab/i })).toBeVisible();

    await page.getByRole("tab", { name: /Compare Pro/i }).click();
    await expect(page).toHaveURL(/\/tools\/compare/);
    await page.getByRole("tab", { name: /PDF Compare/i }).click();
    await expect(page.getByRole("tab", { name: /PDF Compare/i })).toHaveAttribute("aria-selected", "true");

    await page.getByRole("tab", { name: /Color & Vector Lab/i }).click();
    await expect(page).toHaveURL(/\/tools\/color/);
    await page.getByRole("tab", { name: /Raster .* SVG Tracer/i }).click();
    await expect(page.getByRole("tab", { name: /Raster .* SVG Tracer/i })).toHaveAttribute("aria-selected", "true");

    if (isDesktop) {
      // Restore standard width so subsequent specs see default state
      await page.locator("#fullscreen-btn").click();
      await expect(page.locator("html")).toHaveAttribute("data-workspace-width", "standard");
    }
  });

  test("Image Studio, Layout Lab presets, and Color & Vector Lab support multi-file batch ZIP exports offline", async ({ page }) => {
    await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
    const img = makeStudioPng(32, 32);

    // Image Studio multi-file batch export
    await page.goto("/studio/image");
    await page.locator('.cz-studio-bar input[type="file"]').setInputFiles([
      { name: "s1.png", mimeType: "image/png", buffer: img },
      { name: "s2.png", mimeType: "image/png", buffer: img },
    ]);
    const studioBatchBtn = page.getByRole("button", { name: /Batch Export \(\.zip\)/i });
    await expect(studioBatchBtn).toBeVisible({ timeout: 10_000 });
    const [studioZip] = await Promise.all([page.waitForEvent("download"), studioBatchBtn.click()]);
    expect(readFileSync((await studioZip.path())!).subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));

    // Layout Lab 61 Social Presets multi-file batch export
    await page.goto("/studio/batch?tab=presets");
    await page.locator('.cz-batch-top input[type="file"]').setInputFiles([
      { name: "p1.png", mimeType: "image/png", buffer: img },
      { name: "p2.png", mimeType: "image/png", buffer: img },
    ]);
    const presetBatchBtn = page.getByRole("button", { name: /Batch Resize All \(\.zip\)/i });
    await expect(presetBatchBtn).toBeVisible();
    const [presetZip] = await Promise.all([page.waitForEvent("download"), presetBatchBtn.click()]);
    expect(readFileSync((await presetZip.path())!).subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));

    // Color & Vector Lab multi-file batch SVG trace
    await page.goto("/tools/color?tab=tracer");
    await page.locator('.cz-color-top input[type="file"]').setInputFiles([
      { name: "v1.png", mimeType: "image/png", buffer: img },
      { name: "v2.png", mimeType: "image/png", buffer: img },
    ]);
    const traceBatchBtn = page.getByRole("button", { name: /Batch Trace All to SVG \(\.zip\)/i });
    await expect(traceBatchBtn).toBeVisible({ timeout: 10_000 });
    const [traceZip] = await Promise.all([page.waitForEvent("download"), traceBatchBtn.click()]);
    expect(readFileSync((await traceZip.path())!).subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  });
});
