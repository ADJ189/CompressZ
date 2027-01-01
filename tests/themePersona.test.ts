import { test } from "node:test";
import { assert, assertEquals } from "./assert.ts";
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
    assert(Boolean(p), `Missing persona for ${meta.id}`);
    assertEquals(p.id, meta.id);
    assert(p.bootDurationMs >= 200, `Invalid bootDurationMs for ${meta.id}`);
    assert(p.settingsTitle.length > 0, `Empty settingsTitle for ${meta.id}`);
    assert(p.easterEggHint.length > 0, `Empty easterEggHint for ${meta.id}`);
  }
  assertEquals(getThemePersona("christmas").logoOrnament, "santa-cap");
  assertEquals(getThemePersona("retro").progressStyle, "win98-blocks");
  assertEquals(getThemePersona("arcade").progressStyle, "arcade-led");
});

test("themeEasterEggs: Konami tracker detects sequence and resets safely", () => {
  const tracker = createKonamiTracker();
  const keys = [
    "ArrowUp", "ArrowUp", "ArrowDown", "ArrowDown",
    "ArrowLeft", "ArrowRight", "ArrowLeft", "ArrowRight",
    "B", "A",
  ];
  for (let i = 0; i < keys.length - 1; i++) {
    assertEquals(tracker.pushKey(keys[i]), false);
  }
  assertEquals(tracker.pushKey(keys[keys.length - 1]), true);

  // Wrong key resets cleanly; repeated ArrowUp keeps prefix at 1
  assertEquals(tracker.pushKey("ArrowUp"), false);
  assertEquals(tracker.pushKey("x"), false);
  assertEquals(tracker.pushKey("ArrowUp"), false);
  assertEquals(tracker.pushKey("ArrowUp"), false);
  assertEquals(tracker.pushKey("ArrowDown"), false);
});

test("themeEasterEggs: matchRetroCommand handles commands vs normal queries", () => {
  assertEquals(matchRetroCommand("winver"), "winver");
  assertEquals(matchRetroCommand("  VER "), "winver");
  assertEquals(matchRetroCommand("bios"), "bios");
  assertEquals(matchRetroCommand("dir"), "dir");
  assertEquals(matchRetroCommand("compress pdf"), null);
  assertEquals(matchRetroCommand(""), null);
});

test("themeEasterEggs: shouldShowBootIntro respects effects, motion, session & scheme", () => {
  assertEquals(shouldShowBootIntro("retro", true, false, false), true);
  assertEquals(shouldShowBootIntro("arcade", true, false, false), true);
  assertEquals(shouldShowBootIntro("christmas", true, false, false), true);
  assertEquals(shouldShowBootIntro("polished", true, false, false), false);
  assertEquals(shouldShowBootIntro("retro", false, false, false), false);
  assertEquals(shouldShowBootIntro("retro", true, true, false), false);
  assertEquals(shouldShowBootIntro("retro", true, false, true), false);
});

test("themeEasterEggs: faviconDataUriForScheme returns CSP-safe blue-base SVGs", () => {
  assertEquals(faviconDataUriForScheme("christmas", false), null);
  assertEquals(faviconDataUriForScheme("polished", true), null);
  for (const s of ["christmas", "lime", "soft-rose", "retro", "arcade"] as const) {
    const uri = faviconDataUriForScheme(s, true);
    assert(uri !== null && uri.startsWith("data:image/svg+xml,"), `Invalid URI for ${s}`);
    const decoded = decodeURIComponent(uri);
    assert(!decoded.includes("<script"), `Forbidden script in ${s} favicon`);
    assert(!decoded.includes("onload="), `Forbidden event handler in ${s} favicon`);
    assert(
      decoded.includes(`fill="${SIGNATURE_LOGO_BG}"`),
      `${s} favicon must preserve signature blue base ${SIGNATURE_LOGO_BG}`,
    );
  }
  const xmas = decodeURIComponent(faviconDataUriForScheme("christmas", true)!);
  assert(xmas.includes("#dc2626"), "Christmas favicon must include red Santa hat overlay");
  assert(!xmas.includes("#b91c1c"), "Christmas favicon must not replace blue base with red");
});
