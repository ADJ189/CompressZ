import { test, expect } from "@playwright/test";
import {
  makePdf,
  upload,
  triggerDownload,
  createE2eFixture,
  createPageErrorCollector,
} from "./helpers";

const CDN_TIMEOUT = 120_000;

let fixturePath: string;

test.beforeAll(async () => {
  fixturePath = createE2eFixture(
    "pdf-markdown-e2e",
    "extract-sample.pdf",
    makePdf("CompressZ Markdown Heading"),
  );
});

test.describe("PDF to Markdown extractor", () => {
  let getErrors: (() => string[]) | undefined;
  test.beforeEach(({ page }) => {
    getErrors = createPageErrorCollector(page);
  });
  test.afterEach(() => {
    if (getErrors) {
      expect(getErrors(), "uncaught exception in the page").toEqual([]);
    }
  });

  test("PDF to Markdown: extracts text and downloads standalone .md", async ({ page }) => {
    test.setTimeout(CDN_TIMEOUT);
    await page.goto("/convert/pdf-markdown");
    await upload(page, fixturePath);

    const extractBtn = page.getByRole("button", { name: "Extract Markdown" });
    await expect(extractBtn).toBeVisible({ timeout: CDN_TIMEOUT });
    await extractBtn.click();

    const downloadBtn = page.getByRole("button", { name: /Download \.md/i });
    await expect(downloadBtn).toBeVisible({ timeout: CDN_TIMEOUT });

    const { download, bytes } = await triggerDownload(page, () => downloadBtn.click());
    expect(download.suggestedFilename()).toMatch(/\.md$/);
    const md = bytes.toString("utf8");
    expect(md.length).toBeGreaterThan(10);
  });

  test("Markdown Preview: data/blob images render while external HTTPS image beacons are blocked by CSP", async ({ page }) => {
    const testRemoteUrl = "https://cdn.remote-media.test/sample-photo.png";
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const png1x1 = Buffer.from(pngBase64, "base64");
    await page.route(testRemoteUrl, (route) => {
      route.fulfill({
        status: 200,
        contentType: "image/png",
        body: png1x1,
      });
    });

    await page.goto("/convert/pdf-markdown");
    const result = await page.evaluate(
      async ({ remoteUrl, dataUrl }) => {
        const probe = (src: string) =>
          new Promise<boolean>((resolve) => {
            const img = document.createElement("img");
            img.className = "cz-rendered-img";
            img.onload = () => {
              img.remove();
              resolve(true);
            };
            img.onerror = () => {
              img.remove();
              resolve(false);
            };
            img.src = src;
            document.body.appendChild(img);
          });
        const localOk = await probe(dataUrl);
        const remoteBlocked = !(await probe(remoteUrl));
        return { localOk, remoteBlocked };
      },
      { remoteUrl: testRemoteUrl, dataUrl: `data:image/png;base64,${pngBase64}` },
    );

    expect(result.localOk).toBe(true);
    expect(result.remoteBlocked).toBe(true);
  });
});
