import { test } from "node:test";
import assert from "node:assert/strict";
import { COLOR_SCHEME_META } from "../src/lib/theme.ts";
import { THEME_PERSONAS, getThemePersona } from "../src/lib/themePersona.ts";
import {
  createKonamiTracker,
  matchRetroCommand,
  shouldShowBootIntro,
  faviconDataUriForScheme,
  SIGNATURE_LOGO_BG,
} from "../src/lib/themeEasterEggs.ts";

test("themePersona: every ColorScheme has a valid persona entry", () => {
  for (const meta of COLOR_SCHEME_META) {
    const p = THEME_PERSONAS[meta.id];
    assert.ok(Boolean(p), `Missing persona for ${meta.id}`);
    assert.deepStrictEqual(p.id, meta.id);
    assert.ok(p.bootDurationMs >= 200, `Invalid bootDurationMs for ${meta.id}`);
    assert.ok(p.settingsTitle.length > 0, `Empty settingsTitle for ${meta.id}`);
    assert.ok(p.easterEggHint.length > 0, `Empty easterEggHint for ${meta.id}`);
  }
  assert.deepStrictEqual(getThemePersona("christmas").logoOrnament, "santa-cap");
  assert.deepStrictEqual(getThemePersona("retro").progressStyle, "win98-blocks");
  assert.deepStrictEqual(getThemePersona("arcade").progressStyle, "arcade-led");
});

test("themeEasterEggs: Konami tracker detects sequence and resets safely", () => {
  const tracker = createKonamiTracker();
  const keys = [
    "ArrowUp", "ArrowUp", "ArrowDown", "ArrowDown",
    "ArrowLeft", "ArrowRight", "ArrowLeft", "ArrowRight",
    "B", "A",
  ];
  for (let i = 0; i < keys.length - 1; i++) {
    assert.deepStrictEqual(tracker.pushKey(keys[i]), false);
  }
  assert.deepStrictEqual(tracker.pushKey(keys[keys.length - 1]), true);

  // Wrong key resets cleanly; repeated ArrowUp keeps prefix at 1
  assert.deepStrictEqual(tracker.pushKey("ArrowUp"), false);
  assert.deepStrictEqual(tracker.pushKey("x"), false);
  assert.deepStrictEqual(tracker.pushKey("ArrowUp"), false);
  assert.deepStrictEqual(tracker.pushKey("ArrowUp"), false);
  assert.deepStrictEqual(tracker.pushKey("ArrowDown"), false);
});

test("themeEasterEggs: matchRetroCommand handles commands vs normal queries", () => {
  assert.deepStrictEqual(matchRetroCommand("winver"), "winver");
  assert.deepStrictEqual(matchRetroCommand("  VER "), "winver");
  assert.deepStrictEqual(matchRetroCommand("bios"), "bios");
  assert.deepStrictEqual(matchRetroCommand("dir"), "dir");
  assert.deepStrictEqual(matchRetroCommand("compress pdf"), null);
  assert.deepStrictEqual(matchRetroCommand(""), null);
});

test("themeEasterEggs: shouldShowBootIntro respects effects, motion, session & scheme", () => {
  assert.deepStrictEqual(shouldShowBootIntro("retro", true, false, false), true);
  assert.deepStrictEqual(shouldShowBootIntro("arcade", true, false, false), true);
  assert.deepStrictEqual(shouldShowBootIntro("christmas", true, false, false), true);
  assert.deepStrictEqual(shouldShowBootIntro("polished", true, false, false), false);
  assert.deepStrictEqual(shouldShowBootIntro("retro", false, false, false), false);
  assert.deepStrictEqual(shouldShowBootIntro("retro", true, true, false), false);
  assert.deepStrictEqual(shouldShowBootIntro("retro", true, false, true), false);
});

test("themeEasterEggs: faviconDataUriForScheme returns CSP-safe blue-base SVGs", () => {
  assert.deepStrictEqual(faviconDataUriForScheme("christmas", false), null);
  assert.deepStrictEqual(faviconDataUriForScheme("polished", true), null);
  for (const s of ["christmas", "lime", "soft-rose", "retro", "arcade"] as const) {
    const uri = faviconDataUriForScheme(s, true);
    assert.ok(uri !== null && uri.startsWith("data:image/svg+xml,"), `Invalid URI for ${s}`);
    const decoded = decodeURIComponent(uri);
    assert.ok(!decoded.includes("<script"), `Forbidden script in ${s} favicon`);
    assert.ok(!decoded.includes("onload="), `Forbidden event handler in ${s} favicon`);
    assert.ok(
      decoded.includes(`fill="${SIGNATURE_LOGO_BG}"`),
      `${s} favicon must preserve signature blue base ${SIGNATURE_LOGO_BG}`,
    );
  }
  const xmas = decodeURIComponent(faviconDataUriForScheme("christmas", true)!);
  assert.ok(xmas.includes("#dc2626"), "Christmas favicon must include red Santa hat overlay");
  assert.ok(!xmas.includes("#b91c1c"), "Christmas favicon must not replace blue base with red");
});
