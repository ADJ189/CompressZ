import { test } from "node:test";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import {
  resolveThemePreference,
  getColorScheme,
  setColorScheme,
  applyColorScheme,
  applyThemePreference,
  initTheme,
  COLOR_SCHEME_KEY,
  COLOR_SCHEME_META,
  SCHEME_LABELS,
  isSeasonalScheme,
  schemeHasEffects,
} from "../src/lib/theme.ts";

test("theme: resolves explicit light and dark preferences", () => {
  assert.deepStrictEqual(resolveThemePreference("light"), "light");
  assert.deepStrictEqual(resolveThemePreference("dark"), "dark");
});

test("theme: defaults system preference gracefully in headless runtime", () => {
  const resolved = resolveThemePreference("system");
  // In headless without matchMedia matching dark, it should resolve to light
  assert.deepStrictEqual(resolved === "light" || resolved === "dark", true);
});

interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

function createMemoryStorage(store: Record<string, string> = {}): StorageLike {
  return {
    getItem: (k) => store[k] ?? null,
    setItem: (k, v) => { store[k] = v; },
    removeItem: (k) => { delete store[k]; },
  };
}

function createFakeDocument(metaAttrs?: Record<string, string>) {
  const attrs: Record<string, string> = {};
  const fakeDoc = {
    documentElement: {
      setAttribute: (k: string, v: string) => { attrs[k] = v; },
      getAttribute: (k: string) => attrs[k] ?? null,
    },
    querySelector: (sel: string) =>
      metaAttrs && sel === 'meta[name="theme-color"]'
        ? {
            setAttribute: (k: string, v: string) => { metaAttrs[k] = v; },
            getAttribute: (k: string) => metaAttrs[k] ?? null,
          }
        : null,
    dispatchEvent: () => true,
  };
  return { attrs, fakeDoc };
}

function withMockGlobals(mocks: Record<string, unknown>, run: () => void): void {
  const saved = Object.keys(mocks).map((key) => ({
    key,
    desc: Object.getOwnPropertyDescriptor(globalThis, key),
  }));
  for (const [key, value] of Object.entries(mocks)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  try {
    run();
  } finally {
    for (const { key, desc } of saved) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        delete (globalThis as Record<string, unknown>)[key];
      }
    }
  }
}

test("theme: color schemes persist and default to polished", () => {
  withMockGlobals({ localStorage: createMemoryStorage() }, () => {
    // Test default is polished
    localStorage.removeItem(COLOR_SCHEME_KEY);
    assert.deepStrictEqual(getColorScheme(), "polished");

    // Standard and effectful schemes round-trip cleanly
    for (const scheme of ["origin", "lime", "soft-rose", "christmas", "retro", "arcade"] as const) {
      assert.deepStrictEqual(setColorScheme(scheme), scheme);
      assert.deepStrictEqual(getColorScheme(), scheme);
    }

    assert.deepStrictEqual(isSeasonalScheme("christmas"), true);
    assert.deepStrictEqual(isSeasonalScheme("retro"), false);
    for (const [scheme, hasEffects] of [
      ["christmas", true],
      ["retro", true],
      ["arcade", true],
      ["polished", false],
    ] as const) {
      assert.deepStrictEqual(schemeHasEffects(scheme), hasEffects);
    }

    // Every metadata entry maps cleanly to SCHEME_LABELS
    assert.deepStrictEqual(COLOR_SCHEME_META.length, Object.keys(SCHEME_LABELS).length);
    for (const meta of COLOR_SCHEME_META) {
      assert.deepStrictEqual(SCHEME_LABELS[meta.id], meta.label);
    }

    // Test legacy blood-moon migrates cleanly to soft-rose
    localStorage.setItem(COLOR_SCHEME_KEY, "blood-moon");
    assert.deepStrictEqual(getColorScheme(), "soft-rose");
    assert.deepStrictEqual(localStorage.getItem(COLOR_SCHEME_KEY), "soft-rose");

    // Test invalid scheme resets to polished
    assert.deepStrictEqual(setColorScheme("invalid" as never), "polished");
    assert.deepStrictEqual(getColorScheme(), "polished");
  });
});

test("theme: meta theme-color reflects applied scheme/theme regardless of order or storage failures", () => {
  const metaAttrs: Record<string, string> = { content: "#5b5fc7" };
  const { attrs, fakeDoc } = createFakeDocument(metaAttrs);
  const throwingStorage: StorageLike = {
    getItem: () => { throw new Error("storage disabled"); },
    setItem: () => { throw new Error("storage disabled"); },
    removeItem: () => { throw new Error("storage disabled"); },
  };

  withMockGlobals({ localStorage: throwingStorage, document: fakeDoc }, () => {
    const cases: Array<[() => void, Record<string, string>, string]> = [
      // Order 1: setColorScheme first, then applyThemePreference
      [() => { setColorScheme("lime"); applyThemePreference("dark"); }, { "data-color-scheme": "lime", "data-theme": "dark" }, "#0a0e07"],
      // Order 2: applyThemePreference first, then setColorScheme
      [() => { applyThemePreference("light"); setColorScheme("soft-rose"); }, { "data-theme": "light", "data-color-scheme": "soft-rose" }, "#be185d"],
      // Switching back to dark preserves applied soft-rose even with disabled storage
      [() => { applyThemePreference("dark"); }, {}, "#130d11"],
    ];
    for (const [act, expectedAttrs, expectedMeta] of cases) {
      act();
      for (const [k, v] of Object.entries(expectedAttrs)) assert.deepStrictEqual(attrs[k], v);
      assert.deepStrictEqual(metaAttrs["content"], expectedMeta);
    }

    // New schemes update meta theme-color in both light and dark
    for (const [scheme, lightHex, darkHex] of [
      ["christmas", "#b91c1c", "#08120e"],
      ["retro", "#000080", "#08100a"],
      ["arcade", "#1d4ed8", "#0d0b1a"],
    ] as const) {
      setColorScheme(scheme);
      for (const [mode, hex] of [["light", lightHex], ["dark", darkHex]] as const) {
        applyThemePreference(mode);
        assert.deepStrictEqual(metaAttrs["content"], hex);
      }
    }
  });
});

test("theme: initTheme display fallback does not overwrite unsupported future scheme in storage", () => {
  const store: Record<string, string> = { [COLOR_SCHEME_KEY]: "future-neon" };
  const { attrs, fakeDoc } = createFakeDocument();

  withMockGlobals({ localStorage: createMemoryStorage(store), document: fakeDoc }, () => {
    const steps: Array<[() => void, string, string]> = [
      // DOM falls back to polished, while storage retains the newer saved value
      [() => initTheme(), "polished", "future-neon"],
      // applyColorScheme updates DOM without persisting
      [() => applyColorScheme("retro"), "retro", "future-neon"],
      // Explicit user selection persists
      [() => setColorScheme("arcade"), "arcade", "arcade"],
    ];
    for (const [act, expectedDom, expectedStored] of steps) {
      act();
      assert.deepStrictEqual(attrs["data-color-scheme"], expectedDom);
      assert.deepStrictEqual(store[COLOR_SCHEME_KEY], expectedStored);
    }
  });
});

test("theme: head startup module src/init.ts uses non-persisting applyColorScheme", async () => {
  const initSrc = await readFile(new URL("../src/init.ts", import.meta.url), "utf-8");
  assert.deepStrictEqual(initSrc.includes("applyColorScheme(getColorScheme())"), true);
  assert.deepStrictEqual(initSrc.includes("setColorScheme("), false);
});
