import { test } from "node:test";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { COLOR_SCHEME_META, normalizeColorScheme } from "../src/lib/theme.ts";

function parseHex(hex: string): [number, number, number] | null {
  const m = hex.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return null;
  const h = m[1].length === 3
    ? m[1].split("").map((c) => c + c).join("")
    : m[1];
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

function relLum([r, g, b]: [number, number, number]): number {
  const lin = [r, g, b].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrastRatio(a: string, b: string): number {
  const ca = parseHex(a);
  const cb = parseHex(b);
  assert.ok(ca !== null && cb !== null, `Expected hex colors, got "${a}" and "${b}"`);
  const la = relLum(ca!);
  const lb = relLum(cb!);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function extractVars(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    out[m[1]] = m[2].trim();
  }
  return out;
}

test("themeChaos: all 7 schemes x light/dark meet WCAG 2.1 AA contrast", async () => {
  const css = await readFile(new URL("../src/styles/themes.css", import.meta.url), "utf-8");
  const schemes = COLOR_SCHEME_META.map((m) => m.id);
  const required = [
    "--bg", "--surface", "--text", "--text-2", "--text-3",
    "--btn-primary-bg", "--btn-primary-fg", "--accent-ink", "--logo-bg",
    "--r-tab", "--r-chip", "--r-control", "--r-btn-primary",
  ];

  for (const id of schemes) {
    const lightRe = new RegExp(`\\[data-color-scheme="${id}"\\]\\s*\\{([^}]+)\\}`);
    const darkRe = new RegExp(`\\[data-theme="dark"\\]\\[data-color-scheme="${id}"\\][^\\{]*\\{([^}]+)\\}`);
    const lightMatch = css.match(lightRe);
    const darkMatch = css.match(darkRe);
    assert.ok(Boolean(lightMatch), `Missing light block for ${id}`);
    assert.ok(Boolean(darkMatch), `Missing dark block for ${id}`);

    const lightVars = extractVars(lightMatch![1]);
    const darkVars = { ...lightVars, ...extractVars(darkMatch![1]) };

    for (const tok of required) {
      assert.ok(Boolean(lightVars[tok]), `Missing ${tok} on ${id} light`);
      assert.ok(Boolean(darkVars[tok]), `Missing ${tok} on ${id} dark`);
    }

    for (const [mode, v] of [["light", lightVars], ["dark", darkVars]] as const) {
      const textBg = contrastRatio(v["--text"], v["--bg"]);
      const text2Surf = contrastRatio(v["--text-2"], v["--surface"]);
      const text3Bg = contrastRatio(v["--text-3"], v["--bg"]);
      const btn = contrastRatio(v["--btn-primary-fg"], v["--btn-primary-bg"]);
      const accSurf = contrastRatio(v["--accent-ink"], v["--surface"]);

      assert.ok(textBg >= 7.0, `${id} ${mode} --text/--bg contrast ${textBg.toFixed(2)} < 7.0`);
      assert.ok(text2Surf >= 4.5, `${id} ${mode} --text-2/--surface contrast ${text2Surf.toFixed(2)} < 4.5`);
      assert.ok(text3Bg >= 4.5, `${id} ${mode} --text-3/--bg contrast ${text3Bg.toFixed(2)} < 4.5`);
      assert.ok(btn >= 4.5, `${id} ${mode} --btn-primary-fg/--btn-primary-bg contrast ${btn.toFixed(2)} < 4.5`);
      assert.ok(accSurf >= 4.5, `${id} ${mode} --accent-ink/--surface contrast ${accSurf.toFixed(2)} < 4.5`);
    }
  }
});

test("themeChaos: anti-slop, layering, Seasonal label & zero hardcoded blue logo", async () => {
  const styleCss = await readFile(new URL("../src/style.css", import.meta.url), "utf-8");
  const header = await readFile(new URL("../src/app/Header.svelte", import.meta.url), "utf-8");
  const fx = await readFile(new URL("../src/components/SeasonalEffects.svelte", import.meta.url), "utf-8");
  const picker = await readFile(new URL("../src/components/ThemePickerPills.svelte", import.meta.url), "utf-8");
  const early = await readFile(new URL("../public/earlyTheme.js", import.meta.url), "utf-8");

  assert.ok(!header.includes("#3b5bdb"), "Header.svelte must not hardcode blue #3b5bdb logo fill");
  assert.ok(!styleCss.includes("var(--accent) 0%, var(--violet) 45%, var(--sky) 100%"), "Must not force 3-stop rainbow gradient");
  assert.ok(picker.includes("Seasonal"), "ThemePickerPills must label Christmas as Seasonal");
  assert.ok(!picker.includes(">Temp<"), "ThemePickerPills must not use legacy Temp label");

  const crtMatch = fx.match(/\.cz-fx-crt\s*\{[^}]*z-index:\s*(\d+)/);
  assert.ok(crtMatch !== null && Number(crtMatch[1]) < 50, ".cz-fx-crt z-index must stay strictly below chrome (< 50)");

  for (const m of COLOR_SCHEME_META) {
    assert.ok(early.includes(m.id), `earlyTheme.js missing scheme ${m.id}`);
  }
});

test("themeChaos: malformed color schemes never crash normalizeColorScheme", () => {
  assert.deepStrictEqual(normalizeColorScheme("__proto__"), "polished");
  assert.deepStrictEqual(normalizeColorScheme("<script>alert(1)</script>"), "polished");
  assert.deepStrictEqual(normalizeColorScheme("blood-moon"), "soft-rose");
  assert.deepStrictEqual(normalizeColorScheme(null), "polished");
  assert.deepStrictEqual(normalizeColorScheme(42), "polished");
});
