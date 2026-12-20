import { test, expect, type Page } from "@playwright/test";

const SCHEMES = ["polished", "origin", "lime", "soft-rose", "christmas", "retro", "arcade"] as const;
const THEMES = ["light", "dark"] as const;

type Rgb = [number, number, number];
type Rgba = [number, number, number, number];

function parseRgba(str: string): Rgba {
  const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/i);
  if (!m) return [0, 0, 0, 1];
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
}

function relLum([r, g, b]: Rgb): number {
  const chan = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2];
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const l1 = relLum(a);
  const l2 = relLum(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function blendOver(fg: Rgba, bg: Rgba): Rgb {
  const alpha = fg[3];
  return [
    Math.round(fg[0] * alpha + bg[0] * (1 - alpha)),
    Math.round(fg[1] * alpha + bg[1] * (1 - alpha)),
    Math.round(fg[2] * alpha + bg[2] * (1 - alpha)),
  ];
}

async function measureContrast(
  page: Page,
  fgSelector: string,
  bgSelector: string,
  blendOverBody = false,
) {
  const raw = await page.evaluate(
    ([fgSel, bgSel, withBody]) => {
      const fgEl = document.querySelector(fgSel) as HTMLElement | null;
      const bgEl = document.querySelector(bgSel) as HTMLElement | null;
      if (!fgEl || !bgEl) return { found: false as const, fgRaw: "", bgRaw: "", bodyRaw: "" };
      return {
        found: true as const,
        fgRaw: getComputedStyle(fgEl).color,
        bgRaw: getComputedStyle(bgEl).backgroundColor,
        bodyRaw: withBody ? getComputedStyle(document.body).backgroundColor : "",
      };
    },
    [fgSelector, bgSelector, blendOverBody] as const,
  );
  if (!raw.found) return { found: false as const, ratio: 0, fg: "", bg: "" };

  const fg = parseRgba(raw.fgRaw);
  const bgRgba = parseRgba(raw.bgRaw);
  const bg: Rgb = blendOverBody
    ? blendOver(bgRgba, parseRgba(raw.bodyRaw))
    : [bgRgba[0], bgRgba[1], bgRgba[2]];

  return {
    found: true as const,
    ratio: contrastRatio([fg[0], fg[1], fg[2]], bg),
    fg: raw.fgRaw,
    bg: blendOverBody ? `rgb(${bg.join(",")})` : raw.bgRaw,
  };
}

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

        const result = await measureContrast(
          page,
          ".cz-home-cat-pill.is-active",
          ".cz-home-cat-pill.is-active",
          true,
        );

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
      const cardContrast = await measureContrast(page, ".htc .htc-desc", ".htc");
      expect(cardContrast.found).toBe(true);
      expect(cardContrast.ratio).toBeGreaterThanOrEqual(4.5);

      // Enable high contrast mode and open Shortcuts modal via "?"
      await page.evaluate(() => {
        document.documentElement.dataset.highContrast = "true";
      });
      await page.keyboard.press("?");
      const dialog = page.locator(".cz-sc-dialog");
      await expect(dialog).toBeVisible();

      const modalContrast = await measureContrast(page, ".cz-sc-desc", ".cz-sc-dialog");
      expect(modalContrast.found).toBe(true);
      expect(
        modalContrast.ratio,
        `Low modal contrast in ${theme}: fg=${modalContrast.fg} on bg=${modalContrast.bg}`,
      ).toBeGreaterThanOrEqual(4.5);

      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
    });
  }
});
