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
});
