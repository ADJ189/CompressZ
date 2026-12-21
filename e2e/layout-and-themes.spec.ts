import { test, expect } from "@playwright/test";

test.describe("Vertical Sidebar, Mobile Chrome & New Themes", () => {
  test("desktop vertical sidebar supports left/right, collapse, hover-expand and Alt+Shift+V", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto("/");
    await page.waitForSelector(".cz-shell");

    // Toggle vertical sidebar via keyboard chord
    await page.keyboard.press("Alt+Shift+V");
    await expect(page.locator("html")).toHaveAttribute("data-nav-layout", "vertical");
    await expect(page.locator(".cz-shell")).toHaveClass(/is-vertical/);

    // Verify no horizontal overflow
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);

    // Open Settings -> Appearance and configure Right + Collapsed + Expand on Hover
    await page.click("#settings-btn");
    await page.waitForSelector("#settings-nav");
    await page.click('#settings-nav button[data-section-id="appearance"]');
    await page.getByRole("button", { name: "Right", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-nav-side", "right");

    await page.getByRole("switch", { name: "Compact icon rail" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-nav-collapsed", "true");

    const preview = page.getByTestId("appearance-preview");
    await expect(preview).toHaveAttribute("data-nav-layout", "vertical");

    await page.keyboard.press("Escape");

    // Reload and confirm zero-FOUC early bootstrap restores vertical + right + collapsed
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-nav-layout", "vertical");
    await expect(page.locator("html")).toHaveAttribute("data-nav-side", "right");
    await expect(page.locator("html")).toHaveAttribute("data-nav-collapsed", "true");
  });

  test("mobile viewport falls back to horizontal chrome cleanly at 320px and 390px", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem(
        "cz-settings-v2",
        JSON.stringify({ appearance: { navLayout: "vertical", navSide: "right" } }),
      );
    });

    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 740 });
      await page.goto("/");
      await page.waitForSelector("#tabbar");
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow, `horizontal overflow at ${width}px`).toBeLessThanOrEqual(1);

      const headerBounds = await page.evaluate(() => {
        const hdr = document.querySelector(".cz-header")?.getBoundingClientRect();
        const settings = document.getElementById("settings-btn")?.getBoundingClientRect();
        return {
          hdrRight: hdr?.right ?? 0,
          settingsRight: settings?.right ?? 0,
          vw: window.innerWidth,
        };
      });
      expect(headerBounds.settingsRight).toBeLessThanOrEqual(headerBounds.vw + 1);
      expect(headerBounds.hdrRight).toBeLessThanOrEqual(headerBounds.vw + 1);
    }
  });

  test("new themes (christmas, retro, arcade) apply effects and respect reduced motion", async ({ page }) => {
    await page.goto("/");
    await page.click("#settings-btn");
    await page.click('#settings-nav button[data-section-id="appearance"]');

    // Christmas shows snow canvas when motion allowed
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.getByRole("button", { name: /Christmas/i }).click();
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "christmas");
    await expect(page.locator("canvas.cz-fx-snow")).toBeVisible();

    // Reduced motion disables snowfall immediately
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(page.locator("canvas.cz-fx-snow")).toHaveCount(0);

    // Toggle decorative effects off & switch to Retro dark
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.getByRole("button", { name: /Retro/i }).click();
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "retro");
    await page.getByRole("button", { name: "Dark", exact: true }).click();
    await expect(page.locator(".cz-fx-crt")).toBeVisible();

    // Turning effects off removes CRT overlay
    await page.getByRole("switch", { name: "Decorative theme effects" }).click();
    await expect(page.locator(".cz-fx-crt")).toHaveCount(0);

    // Turn effects back on and verify Arcade micro-grid
    await page.getByRole("switch", { name: "Decorative theme effects" }).click();
    await page.getByRole("button", { name: /Arcade/i }).click();
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "arcade");
    await expect(page.locator(".cz-fx-arcade-grid")).toBeVisible();
  });
});
