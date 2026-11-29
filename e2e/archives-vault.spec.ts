import { readFileSync } from "node:fs";
import { test, expect } from "@playwright/test";

test.describe("Archives, Vault & Navigation discovery", () => {
  test("archives route packs and downloads a ZIP locally without network requests", async ({
    page,
  }) => {
    await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
    await page.goto("/tools/archives");

    await expect(page.getByRole("heading", { name: /Archives & 7-Zip/i })).toBeVisible();
    await expect(page.locator('#arch-fmt option[value="7z"]')).toBeAttached();
    await expect(page.locator('#arch-fmt option[value="tar.gz"]')).toBeAttached();

    // Drop two tiny files via the route dropzone input (not header UniversalUpload)
    const input = page.locator('#dz-mount input[type="file"]');
    await input.setInputFiles([
      {
        name: "hello.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Hello from CompressZ Archive test"),
      },
      {
        name: "notes.md",
        mimeType: "text/markdown",
        buffer: Buffer.from("# CompressZ\nLocal ZIP check"),
      },
    ]);

    await expect(page.getByText("2 files queued")).toBeVisible();
    await page.getByRole("button", { name: /Create \.zip Archive/i }).click();
    await expect(page.getByRole("button", { name: /Download archive\.zip/i })).toBeVisible({
      timeout: 10_000,
    });
  });

  test("vault route encrypts and decrypts a file end-to-end in the browser", async ({
    page,
  }) => {
    await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
    await page.goto("/tools/vault");

    await expect(page.getByRole("heading", { name: /Encrypted Vault/i })).toBeVisible();

    await page.locator("#vault-pw").fill("correct-horse-battery-staple");
    await page.locator("#vault-pw2").fill("correct-horse-battery-staple");

    const input = page.locator('#dz-mount input[type="file"]');
    await input.setInputFiles({
      name: "secret.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Top secret local bytes"),
    });

    await page.getByRole("button", { name: /^Encrypt File$/i }).click();
    const downloadBtn = page.getByRole("button", { name: /Download secret\.txt\.cz25/i });
    await expect(downloadBtn).toBeVisible({ timeout: 10_000 });

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      downloadBtn.click(),
    ]);
    const path = await download.path();
    expect(path).toBeTruthy();
    const cipherBuf = readFileSync(path!);

    // Switch to Decrypt tab and verify unlocking restores secret.txt
    await page.getByRole("tab", { name: /Decrypt/i }).click();
    await page.locator("#vault-pw").fill("correct-horse-battery-staple");
    await page.locator('#dz-mount input[type="file"]').setInputFiles({
      name: download.suggestedFilename() || "secret.txt.cz25",
      mimeType: "application/octet-stream",
      buffer: cipherBuf,
    });
    await page.getByRole("button", { name: /^Decrypt File$/i }).click();

    const decryptedDownloadBtn = page.getByRole("button", { name: /^Download secret\.txt$/i });
    await expect(decryptedDownloadBtn).toBeVisible({ timeout: 10_000 });

    const [decryptedDownload] = await Promise.all([
      page.waitForEvent("download"),
      decryptedDownloadBtn.click(),
    ]);
    expect(decryptedDownload.suggestedFilename()).toBe("secret.txt");
    const decryptedPath = await decryptedDownload.path();
    expect(decryptedPath).toBeTruthy();
    expect(readFileSync(decryptedPath!, "utf8")).toBe("Top secret local bytes");
  });

  test("Convert Video inspector exposes supported container codecs and filters unsupported ones", async ({ page }) => {
    await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
    await page.goto("/convert?cat=video");

    const codecSel = page.getByLabel("Video codec");
    await expect(codecSel).toBeVisible();
    await expect(codecSel.locator('option[value="h264"]')).toContainText(/H\.264/i);
    await expect(codecSel.locator('option[value="h265"]')).toContainText(/H\.265/i);
    await expect(codecSel.locator('option[value="av1"]')).toHaveCount(0);
  });

  test("Home category pills filter cleanly without breaking search", async ({ page }) => {
    await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
    await page.goto("/");

    const archivesTab = page.getByRole("tab", { name: "Archives & Vault" });
    await archivesTab.click();
    await expect(page.locator('#wb-all .cz-wb-all__card[data-nav="tools/archives"]')).toBeVisible();
    await expect(page.locator('#wb-all .cz-wb-all__card[data-nav="tools/vault"]')).toBeVisible();
  });
});
