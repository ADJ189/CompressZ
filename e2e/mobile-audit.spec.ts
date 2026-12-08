import { test, expect } from "@playwright/test";

const VIEWPORTS = [
  { name: "phone-narrow", width: 360, height: 740 },
  { name: "iphone", width: 375, height: 812 },
  { name: "tablet", width: 768, height: 1024 },
];

const ROUTES = [
  "/",
  "/compress/images",
  "/compress/pdf",
  "/pdf/crop",
  "/pdf/split",
  "/convert",
  "/compress/video",
  "/compress/ocr",
  "/studio/image",
  "/tools/compare",
  "/tools/utilities",
];

test.describe("Mobile & Tablet Responsive Layout Audit", () => {
  for (const vp of VIEWPORTS) {
    test(`no horizontal page overflow across routes at ${vp.name} (${vp.width}x${vp.height})`, async ({ page }) => {
      test.slow();
      await page.setViewportSize({ width: vp.width, height: vp.height });
      for (const route of ROUTES) {
        await page.goto(route);
        await page.waitForSelector("#page-view");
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
