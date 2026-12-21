import { test, expect } from "@playwright/test";

test.describe("Theme Experiences, Easter Eggs, Settings Pills & Offline Cache", () => {
  test("Christmas shows Santa cap, Seasonal badge (no Temp), and Holiday Workshop Settings", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    await page.click("#settings-btn");
    await page.click('#settings-nav button[data-section-id="appearance"]');

    await page.getByRole("button", { name: /Christmas/i }).click();
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "christmas");
    await expect(page.locator("#settings-dialog-title")).toHaveText("Holiday Workshop Settings");
    await expect(page.locator(".cz-tp-tag.is-seasonal")).toHaveText("Seasonal");
    await expect(page.locator(".cz-ornament-cap").first()).toBeVisible();
    await expect(page.locator(".cz-brand-mark .cz-brand-svg rect").first()).toHaveAttribute("fill", "#3b5bdb");

    // Turning effects off hides decorative Santa cap
    await page.getByRole("switch", { name: "Decorative theme effects" }).click();
    await expect(page.locator(".cz-ornament-cap")).toHaveCount(0);
  });

  test("Retro Win98/BIOS dialog, CRT layering & winver Easter egg", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    await page.click("#settings-btn");
    await page.click('#settings-nav button[data-section-id="appearance"]');
    await page.getByRole("button", { name: /Retro/i }).click();
    await expect(page.locator("#settings-dialog-title")).toHaveText("Display Properties — Settings");

    // Dark CRT overlay must sit strictly behind header (z-index < 50)
    await page.getByRole("button", { name: "Dark", exact: true }).click();
    const crt = page.locator(".cz-fx-crt");
    await expect(crt).toBeVisible();
    const crtZ = await crt.evaluate((el) => Number(getComputedStyle(el).zIndex));
    expect(crtZ).toBeLessThan(50);

    // Replay intro opens & Esc closes cleanly
    await page.getByRole("button", { name: /Replay intro/i }).click();
    await expect(page.locator(".cz-boot-overlay")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".cz-boot-overlay")).toHaveCount(0);

    // Search command 'winver' opens Win98 dialog
    await page.fill("#wb-search", "winver");
    await page.press("#wb-search", "Enter");
    await expect(page.getByRole("dialog", { name: /winver/i })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: /winver/i })).toHaveCount(0);
  });

  test("Arcade 1UP badge, Test Mode title & Konami FREE PLAY unlock", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    await page.click("#settings-btn");
    await page.click('#settings-nav button[data-section-id="appearance"]');
    await page.getByRole("button", { name: /Arcade/i }).click();
    await expect(page.locator("#settings-dialog-title")).toHaveText("TEST MODE // SETTINGS");
    await page.keyboard.press("Escape");

    await expect(page.locator(".cz-header .cz-ornament-1up")).toHaveText("1UP");
    const seq = [
      "ArrowUp", "ArrowUp", "ArrowDown", "ArrowDown",
      "ArrowLeft", "ArrowRight", "ArrowLeft", "ArrowRight",
      "b", "a",
    ];
    for (const k of seq) await page.keyboard.press(k);
    await expect(page.locator(".cz-header .cz-ornament-1up")).toHaveText("FREE");
  });

  test("ThemePickerPills has zero pairwise overlap at 320px and 390px + filter tabs work", async ({ page }) => {
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 740 });
      await page.goto("/");
      await page.click("#settings-btn");
      await page.click('#settings-nav button[data-section-id="appearance"]');

      const overlap = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll(".cz-tp-pill"));
        const rects = btns.map((b) => b.getBoundingClientRect());
        for (let i = 0; i < rects.length; i++) {
          for (let j = i + 1; j < rects.length; j++) {
            const a = rects[i];
            const b = rects[j];
            const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            if (ox > 1 && oy > 1) return true;
          }
        }
        return false;
      });
      expect(overlap, `Theme pill collision detected at ${width}px`).toBe(false);

      await page.getByRole("tab", { name: "Seasonal & FX" }).click();
      await expect(page.locator(".cz-tp-pill")).toHaveCount(3);
      await page.getByRole("tab", { name: "Classic" }).click();
      await expect(page.locator(".cz-tp-pill")).toHaveCount(4);
    }
  });

  test("Settings Cache & Offline section and OCR Activity Log render cleanly", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    await page.click("#settings-btn");
    await page.click('#settings-nav button[data-section-id="offline"]');
    await expect(page.getByRole("button", { name: /Download selected to cache/i })).toBeVisible();
    await expect(page.getByRole("button", { name: /Re-download & refresh/i })).toBeVisible();
    await page.keyboard.press("Escape");

    await page.goto("/compress/ocr");
    await expect(page.locator("#ocr-engine")).toBeVisible();
    await page.getByRole("button", { name: /OCR Activity Log/i }).click();
    await expect(page.getByRole("log", { name: /OCR Activity Log/i })).toBeVisible();
  });
});
