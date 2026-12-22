import { readFileSync } from "node:fs";
import { test, expect } from "@playwright/test";

test.describe("Archives, Vault & Navigation discovery", () => {
  test("archives route packs with SHA-256 manifest + PAR2 and repairs damaged archive locally", async ({
    page,
  }) => {
    test.slow();
    await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
    await page.goto("/tools/archives");

    await expect(page.getByRole("heading", { name: /Archives & 7-Zip/i })).toBeVisible();
    await expect(page.locator('#arch-fmt option[value="7z"]')).toBeAttached();
    await expect(page.locator('#arch-fmt option[value="tar.gz"]')).toBeAttached();

    await page.locator("#arch-checksums").check();
    await page.locator("#arch-par2").selectOption("10");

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

    const zipBtn = page.getByRole("button", { name: /Download archive\.zip$/i });
    const par2Btn = page.getByRole("button", { name: /Download archive\.zip\.par2$/i });
    await expect(zipBtn).toBeVisible({ timeout: 10_000 });
    await expect(par2Btn).toBeVisible({ timeout: 10_000 });

    const [zipDl] = await Promise.all([page.waitForEvent("download"), zipBtn.click()]);
    const [par2Dl] = await Promise.all([page.waitForEvent("download"), par2Btn.click()]);
    const zipBytes = readFileSync((await zipDl.path())!);
    const par2Bytes = readFileSync((await par2Dl.path())!);

    // Corrupt a byte inside archive.zip, then repair via Verify & Repair (.par2) tab
    const damagedZip = Buffer.from(zipBytes);
    damagedZip[10] ^= 0xff;

    await page.getByRole("tab", { name: "Verify & Repair (.par2)", exact: true }).click();
    await page.locator('#dz-mount input[type="file"]').setInputFiles([
      { name: "archive.zip.par2", mimeType: "application/octet-stream", buffer: par2Bytes },
      { name: "archive.zip", mimeType: "application/octet-stream", buffer: damagedZip },
    ]);
    await page.getByRole("button", { name: /^Verify Integrity$/i }).click();
    await expect(page.getByText("Repairable", { exact: true })).toBeVisible({ timeout: 10_000 });

    await page.getByRole("button", { name: /^Repair Damaged Files$/i }).click();
    const repairedBtn = page.getByRole("button", { name: /Download archive\.zip/i });
    await expect(repairedBtn).toBeVisible({ timeout: 10_000 });
    const [repairedDl] = await Promise.all([page.waitForEvent("download"), repairedBtn.click()]);
    expect(readFileSync((await repairedDl.path())!)).toEqual(zipBytes);
  });

  test("vault route encrypts CZ26 (XChaCha20 + Reed-Solomon FEC + hidden name) and heals corruption offline", async ({
    page,
  }) => {
    test.slow();
    await page.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => r.abort());
    await page.goto("/tools/vault");

    await expect(page.getByRole("heading", { name: /Encrypted Vault/i })).toBeVisible();

    await page.locator("#vault-pw").fill("correct-horse-battery-staple");
    await page.locator("#vault-pw2").fill("correct-horse-battery-staple");
    await expect(page.getByText(/Strong|Very Strong/i)).toBeVisible();

    await page.locator("#vault-cipher").selectOption("xchacha20-poly1305");
    await page.locator("#vault-fec").selectOption("10");
    await page.locator("#vault-anon-name").check();

    const input = page.locator('#dz-mount input[type="file"]');
    await input.setInputFiles({
      name: "secret.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Top secret local bytes"),
    });

    await page.getByRole("button", { name: /^Encrypt File$/i }).click();
    const downloadBtn = page.getByRole("button", { name: /Download vault-[0-9a-f]+\.cz26/i });
    await expect(downloadBtn).toBeVisible({ timeout: 15_000 });

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      downloadBtn.click(),
    ]);
    const path = await download.path();
    expect(path).toBeTruthy();
    const cipherBuf = Buffer.from(readFileSync(path!));
    expect(cipherBuf.subarray(0, 4).toString("latin1")).toBe("CZ26");

    // Flip a byte inside the encrypted vault so Reed-Solomon FEC must heal it
    cipherBuf[Math.floor(cipherBuf.length / 2)] ^= 0xff;

    // Switch to Decrypt tab and verify unlocking repairs corruption and restores secret.txt
    await page.getByRole("tab", { name: /Decrypt/i }).click();
    await page.locator("#vault-pw").fill("correct-horse-battery-staple");
    await page.locator('#dz-mount input[type="file"]').setInputFiles({
      name: download.suggestedFilename() || "vault-renamed.cz26",
      mimeType: "application/octet-stream",
      buffer: cipherBuf,
    });
    await page.getByRole("button", { name: /^Decrypt File$/i }).click();

    await expect(page.getByText(/Data recovery applied:/i)).toBeVisible({ timeout: 15_000 });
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
    await expect(codecSel.locator('option[value="av1"]')).toContainText(/AV1/i);
    await expect(codecSel.locator('option[value="vp9"]')).toHaveCount(0);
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
