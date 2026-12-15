import { test, expect } from "@playwright/test";

const VIEWPORTS = [
  { name: "phone-narrow", width: 360, height: 740 },
  { name: "iphone", width: 375, height: 812 },
  { name: "tablet", width: 768, height: 1024 },
];

const ROUTE_CHECKS: Array<{ route: string; heading: RegExp }> = [
  { route: "/", heading: /Compress anything|CompressZ|Local/i },
  { route: "/compress/images", heading: /Image Compression|Compress Images/i },
  { route: "/compress/pdf", heading: /PDF Compressor|Compress PDF/i },
  { route: "/pdf/crop", heading: /Crop PDF|PDF Suite/i },
  { route: "/pdf/split", heading: /Split PDF|PDF Suite/i },
  { route: "/convert", heading: /Convert/i },
  { route: "/compress/video", heading: /Video Compressor|Compress Video/i },
  { route: "/compress/ocr", heading: /OCR/i },
  { route: "/studio/image", heading: /Image Studio/i },
  { route: "/studio/batch", heading: /Collage, Stitch/i },
  { route: "/tools/color", heading: /Color & Vector Lab/i },
  { route: "/ai/images", heading: /AI Vision/i },
  { route: "/image/exif", heading: /EXIF/i },
  { route: "/tools/compare", heading: /Compare/i },
  { route: "/tools/barcodes", heading: /QR & Barcode/i },
  { route: "/tools/utilities", heading: /Utilities|Batch, Hash/i },
];

test.describe("Mobile & Tablet Responsive Layout Audit", () => {
  for (const vp of VIEWPORTS) {
    test(`no horizontal page overflow across routes at ${vp.name} (${vp.width}x${vp.height})`, async ({ page }) => {
      test.slow();
      await page.setViewportSize({ width: vp.width, height: vp.height });
      for (const { route, heading } of ROUTE_CHECKS) {
        await page.goto(route);
        await page.waitForSelector("#page-view");
        await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible({
          timeout: 15_000,
        });
        const overflow = await page.evaluate(() => {
          const doc = document.documentElement;
          return {
            scrollWidth: doc.scrollWidth,
            innerWidth: window.innerWidth,
          };
        });
        expect(
          overflow.scrollWidth,
          `Unexpected horizontal overflow on ${route} at ${vp.width}px: scrollWidth=${overflow.scrollWidth}, innerWidth=${overflow.innerWidth}`,
        ).toBeLessThanOrEqual(overflow.innerWidth + 1);
      }
    });
  }
});
