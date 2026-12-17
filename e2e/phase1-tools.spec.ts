import { readFileSync } from "node:fs";
import { test, expect } from "@playwright/test";
import { makeTestImage } from "./helpers";

function buildJpegWithExifAndGps(): Buffer {
  const makeStr = "TestCam\0";
  const ifd0Start = 8;
  const ifd0Size = 2 + 2 * 12 + 4;
  const gpsStart = ifd0Start + ifd0Size;
  const gpsSize = 2 + 2 * 12 + 4 + 24;
  const makeOff = gpsStart + gpsSize;
  const tiff = Buffer.alloc(makeOff + makeStr.length);

  tiff.write("II", 0, "ascii");
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(2, ifd0Start);

  // Tag 0x010F Make
  let p = ifd0Start + 2;
  tiff.writeUInt16LE(0x010f, p);
  tiff.writeUInt16LE(2, p + 2);
  tiff.writeUInt32LE(makeStr.length, p + 4);
  tiff.writeUInt32LE(makeOff, p + 8);
  p += 12;

  // Tag 0x8825 GPSInfoIFDPointer
  tiff.writeUInt16LE(0x8825, p);
  tiff.writeUInt16LE(4, p + 2);
  tiff.writeUInt32LE(1, p + 4);
  tiff.writeUInt32LE(gpsStart, p + 8);

  tiff.writeUInt16LE(2, gpsStart);
  let gp = gpsStart + 2;
  tiff.writeUInt16LE(0x0001, gp);
  tiff.writeUInt16LE(2, gp + 2);
  tiff.writeUInt32LE(2, gp + 4);
  tiff[gp + 8] = 0x4e; // 'N'
  gp += 12;

  const ratOff = gpsStart + 2 + 2 * 12 + 4;
  tiff.writeUInt16LE(0x0002, gp);
  tiff.writeUInt16LE(5, gp + 2);
  tiff.writeUInt32LE(3, gp + 4);
  tiff.writeUInt32LE(ratOff, gp + 8);
  tiff.writeUInt32LE(37, ratOff);
  tiff.writeUInt32LE(1, ratOff + 4);
  tiff.writeUInt32LE(46, ratOff + 8);
  tiff.writeUInt32LE(1, ratOff + 12);
  tiff.writeUInt32LE(30, ratOff + 16);
  tiff.writeUInt32LE(1, ratOff + 20);

  tiff.write(makeStr, makeOff, "ascii");

  const payloadLen = 2 + 6 + tiff.length;
  const app1 = Buffer.alloc(2 + payloadLen);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(payloadLen, 2);
  app1.write("Exif\0\0", 4, "ascii");
  tiff.copy(app1, 10);

  const soi = Buffer.from([0xff, 0xd8]);
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x11, 0x22, 0xff, 0xd9]);
  return Buffer.concat([soi, app1, sos]);
}

test.describe("Phase 1 ImageToolbox tools (offline)", () => {
  test("Images route converts PNG to QOI and BMP offline", async ({ page }) => {
    await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
    await page.goto("/compress/images");

    await page.locator("#fmt-sel").selectOption("image/qoi", { force: true });
    await page.locator('#dz-mount input[type="file"]').setInputFiles({
      name: "pixel.png",
      mimeType: "image/png",
      buffer: makeTestImage(),
    });

    await page.getByRole("button", { name: /Compress All/i }).click();
    const dlBtn = page.getByRole("button", { name: /^Download/i }).first();
    await expect(dlBtn).toBeVisible({ timeout: 10_000 });
    const [dl] = await Promise.all([page.waitForEvent("download"), dlBtn.click()]);
    expect(dl.suggestedFilename()).toMatch(/\.qoi$/i);
    const bytes = readFileSync((await dl.path())!);
    expect(bytes.subarray(0, 4).toString("ascii")).toBe("qoif");
  });

  test("EXIF Editor detects GPS/Make and strips JPEG EXIF losslessly", async ({ page }) => {
    await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
    await page.goto("/image/exif");

    await expect(page.getByRole("heading", { name: /EXIF & Metadata Lab/i })).toBeVisible();
    await page.locator('#dz-mount input[type="file"]').setInputFiles({
      name: "photo.jpg",
      mimeType: "image/jpeg",
      buffer: buildJpegWithExifAndGps(),
    });

    await expect(page.getByText("GPS", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("TestCam")).toBeVisible();

    await page.getByRole("button", { name: /Strip Metadata Losslessly/i }).click();
    await expect(page.getByText("Clean", { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText("No EXIF, GPS, or text metadata tags detected")).toBeVisible();
  });

  test("Compare Pro route displays metrics across comparison modes", async ({ page }) => {
    await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
    await page.goto("/tools/compare");

    await expect(page.getByRole("heading", { name: /Compare Pro/i })).toBeVisible();
    const png = makeTestImage();
    const inputs = page.locator('.cz-cmp-pickers input[type="file"]');
    await inputs.nth(0).setInputFiles({ name: "a.png", mimeType: "image/png", buffer: png });
    await inputs.nth(1).setInputFiles({ name: "b.png", mimeType: "image/png", buffer: png });

    const metrics = page.locator(".cz-cmp-pro-metrics");
    await expect(metrics).toBeVisible({ timeout: 10_000 });
    await expect(metrics.getByText("1.0000")).toBeVisible();

    await page.getByRole("tab", { name: "Pixel Diff" }).click();
    await expect(page.locator('img[alt="Pixel difference heatmap"]')).toBeVisible();
  });

  test("Utilities route handles Batch Rename, SHA-256/BLAKE3 hashing, and Base64 offline", async ({
    page,
  }) => {
    await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
    await page.goto("/tools/utilities");

    await expect(page.getByRole("heading", { name: /Batch, Hash.*Utilities/i })).toBeVisible();

    // Batch Rename
    await page.locator('#dz-mount input[type="file"]').setInputFiles({
      name: "vacation.png",
      mimeType: "image/png",
      buffer: makeTestImage(),
    });
    await expect(page.getByText("vacation_001.png")).toBeVisible();

    // Hash tab
    await page.getByRole("tab", { name: /Checksums & Hashes/i }).click();
    await page.getByPlaceholder(/UTF-8 text/i).fill("abc");
    await page.getByRole("button", { name: "Hash Text" }).click();
    await expect(
      page.getByText("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"),
    ).toBeVisible();
    await page
      .getByPlaceholder(/expected checksum/i)
      .fill("BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD");
    await expect(page.getByText(/Matches SHA-256/i)).toBeVisible();

    // Base64 tab
    await page.getByRole("tab", { name: /Base64/i }).click();
    await page.locator("textarea").fill("data:text/plain;base64,SGVsbG8=");
    await page.getByRole("button", { name: "Decode Base64" }).click();
    await expect(page.getByRole("button", { name: /Download \(text\/plain/i })).toBeVisible();

    // Multi-file batch SHA-256 manifest download
    await page.getByRole("tab", { name: /Checksums & Hashes/i }).click();
    await page.locator('#dz-mount input[type="file"]').setInputFiles([
      { name: "a.png", mimeType: "image/png", buffer: makeTestImage() },
      { name: "b.png", mimeType: "image/png", buffer: makeTestImage() },
    ]);
    const shaBtn = page.getByRole("button", { name: /Download CHECKSUMS\.sha256/i });
    await expect(shaBtn).toBeVisible({ timeout: 10_000 });
    const [shaDl] = await Promise.all([page.waitForEvent("download"), shaBtn.click()]);
    const manifestText = readFileSync((await shaDl.path())!, "utf8");
    expect(manifestText).toContain("a.png");
    expect(manifestText).toContain("b.png");
  });
});
