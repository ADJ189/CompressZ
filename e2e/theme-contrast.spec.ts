import { test, expect } from "@playwright/test";

const SCHEMES = ["polished", "origin", "lime", "soft-rose"] as const;
const THEMES = ["light", "dark"] as const;

test.describe("Theme & Active Highlight Contrast Audit", () => {
  for (const theme of THEMES) {
    for (const scheme of SCHEMES) {
      test(`active highlight contrast passes readability threshold for ${theme}/${scheme}`, async ({ page }) => {
        await page.addInitScript(
          ({ t, s }) => {
            localStorage.setItem("theme", t);
            localStorage.setItem("cz-color-scheme", s);
          },
          { t: theme, s: scheme },
        );
        await page.goto("/");
        await page.waitForSelector(".cz-home-cat-pill.is-active");

        const result = await page.evaluate(() => {
          function parseRgb(str: string): [number, number, number, number] {
            const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/i);
            if (!m) return [0, 0, 0, 1];
            return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
          }
          function relLum([r, g, b]: [number, number, number]): number {
            const chan = [r, g, b].map((v) => {
              const s = v / 255;
              return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
            });
            return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2];
          }
          function contrast(rgb1: [number, number, number], rgb2: [number, number, number]): number {
            const l1 = relLum(rgb1);
            const l2 = relLum(rgb2);
            return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
          }

          const pill = document.querySelector(".cz-home-cat-pill.is-active") as HTMLElement | null;
          const bodyBg = parseRgb(getComputedStyle(document.body).backgroundColor);
          if (!pill) return { found: false, ratio: 0, fg: "", bg: "" };
          const cs = getComputedStyle(pill);
          const fg = parseRgb(cs.color);
          const bgRaw = parseRgb(cs.backgroundColor);
          // Blend semi-transparent pill background over body background
          const alpha = bgRaw[3];
          const bg: [number, number, number] = [
            Math.round(bgRaw[0] * alpha + bodyBg[0] * (1 - alpha)),
            Math.round(bgRaw[1] * alpha + bodyBg[1] * (1 - alpha)),
            Math.round(bgRaw[2] * alpha + bodyBg[2] * (1 - alpha)),
          ];
          return {
            found: true,
            ratio: contrast([fg[0], fg[1], fg[2]], bg),
            fg: cs.color,
            bg: `rgb(${bg.join(",")})`,
          };
        });

        expect(result.found).toBe(true);
        expect(
          result.ratio,
          `Low contrast on active highlight for ${theme}/${scheme}: fg=${result.fg} on bg=${result.bg}`,
        ).toBeGreaterThanOrEqual(4.5);
      });
    }
  }

  for (const theme of THEMES) {
    test(`dark/light secondary text & shortcuts modal contrast passes WCAG AA (${theme})`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem("theme", t);
      }, theme);
      await page.goto("/");
      await page.waitForSelector(".htc");

      // Check secondary muted text inside Home card against its surface
      const cardContrast = await page.evaluate(() => {
        function parseRgb(str: string): [number, number, number] {
          const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
          return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
        }
        function relLum([r, g, b]: [number, number, number]): number {
          const chan = [r, g, b].map((v) => {
            const s = v / 255;
            return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
          });
          return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2];
        }
        function contrast(a: [number, number, number], b: [number, number, number]): number {
          const l1 = relLum(a);
          const l2 = relLum(b);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        }

        const card = document.querySelector(".htc") as HTMLElement | null;
        const desc = card?.querySelector(".htc-desc") as HTMLElement | null;
        if (!card || !desc) return { ok: false, ratio: 0 };
        const bg = parseRgb(getComputedStyle(card).backgroundColor);
        const fg = parseRgb(getComputedStyle(desc).color);
        return { ok: true, ratio: contrast(fg, bg) };
      });
      expect(cardContrast.ok).toBe(true);
      expect(cardContrast.ratio).toBeGreaterThanOrEqual(4.5);

      // Enable high contrast mode and open Shortcuts modal via "?"
      await page.evaluate(() => {
        document.documentElement.dataset.highContrast = "true";
      });
      await page.keyboard.press("?");
      const dialog = page.locator(".cz-sc-dialog");
      await expect(dialog).toBeVisible();

      const modalContrast = await page.evaluate(() => {
        function parseRgb(str: string): [number, number, number] {
          const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
          return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
        }
        function relLum([r, g, b]: [number, number, number]): number {
          const chan = [r, g, b].map((v) => {
            const s = v / 255;
            return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
          });
          return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2];
        }
        function contrast(a: [number, number, number], b: [number, number, number]): number {
          const l1 = relLum(a);
          const l2 = relLum(b);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        }

        const sheet = document.querySelector(".cz-sc-dialog") as HTMLElement | null;
        const rowDesc = document.querySelector(".cz-sc-desc") as HTMLElement | null;
        if (!sheet || !rowDesc) return { ok: false, ratio: 0, bgRaw: "", fgRaw: "" };
        const bgRaw = getComputedStyle(sheet).backgroundColor;
        const fgRaw = getComputedStyle(rowDesc).color;
        return {
          ok: true,
          ratio: contrast(parseRgb(fgRaw), parseRgb(bgRaw)),
          bgRaw,
          fgRaw,
        };
      });
      expect(modalContrast.ok).toBe(true);
      expect(
        modalContrast.ratio,
        `Low modal contrast in ${theme}: fg=${modalContrast.fgRaw} on bg=${modalContrast.bgRaw}`,
      ).toBeGreaterThanOrEqual(4.5);

      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
    });
  }
});
