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

test("theme: color schemes persist and default to polished", () => {
  const store: Record<string, string> = {};
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => { store[k] = v; },
      removeItem: (k: string) => { delete store[k]; },
    },
    configurable: true,
    writable: true,
  });

  try {
    // Test default is polished
    localStorage.removeItem(COLOR_SCHEME_KEY);
    assert.deepStrictEqual(getColorScheme(), "polished");

    // Test setting origin
    assert.deepStrictEqual(setColorScheme("origin"), "origin");
    assert.deepStrictEqual(getColorScheme(), "origin");

    // Test setting lime
    assert.deepStrictEqual(setColorScheme("lime"), "lime");
    assert.deepStrictEqual(getColorScheme(), "lime");

    // Test setting soft-rose
    assert.deepStrictEqual(setColorScheme("soft-rose"), "soft-rose");
    assert.deepStrictEqual(getColorScheme(), "soft-rose");

    // Test new schemes: christmas, retro, arcade
    assert.deepStrictEqual(setColorScheme("christmas"), "christmas");
    assert.deepStrictEqual(getColorScheme(), "christmas");
    assert.deepStrictEqual(isSeasonalScheme("christmas"), true);
    assert.deepStrictEqual(schemeHasEffects("christmas"), true);

    assert.deepStrictEqual(setColorScheme("retro"), "retro");
    assert.deepStrictEqual(getColorScheme(), "retro");
    assert.deepStrictEqual(isSeasonalScheme("retro"), false);
    assert.deepStrictEqual(schemeHasEffects("retro"), true);

    assert.deepStrictEqual(setColorScheme("arcade"), "arcade");
    assert.deepStrictEqual(getColorScheme(), "arcade");
    assert.deepStrictEqual(schemeHasEffects("arcade"), true);
    assert.deepStrictEqual(schemeHasEffects("polished"), false);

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
    assert.deepStrictEqual(setColorScheme("invalid" as any), "polished");
    assert.deepStrictEqual(getColorScheme(), "polished");
  } finally {
    if (origDesc) {
      Object.defineProperty(globalThis, "localStorage", origDesc);
    } else {
      delete (globalThis as any).localStorage;
    }
  }
});

test("theme: meta theme-color reflects applied scheme/theme regardless of order or storage failures", () => {
  const origStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");

  const attrs: Record<string, string> = {};
  const metaAttrs: Record<string, string> = { content: "#5b5fc7" };
  const fakeDoc = {
    documentElement: {
      setAttribute: (k: string, v: string) => { attrs[k] = v; },
      getAttribute: (k: string) => attrs[k] ?? null,
    },
    querySelector: (sel: string) =>
      sel === 'meta[name="theme-color"]'
        ? {
            setAttribute: (k: string, v: string) => { metaAttrs[k] = v; },
            getAttribute: (k: string) => metaAttrs[k] ?? null,
          }
        : null,
    dispatchEvent: () => true,
  };

  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: () => { throw new Error("storage disabled"); },
      setItem: () => { throw new Error("storage disabled"); },
      removeItem: () => { throw new Error("storage disabled"); },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: fakeDoc,
    configurable: true,
    writable: true,
  });

  try {
    // Order 1: setColorScheme first, then applyThemePreference
    setColorScheme("lime");
    applyThemePreference("dark");
    assert.deepStrictEqual(attrs["data-color-scheme"], "lime");
    assert.deepStrictEqual(attrs["data-theme"], "dark");
    assert.deepStrictEqual(metaAttrs["content"], "#0a0e07");

    // Order 2: applyThemePreference first, then setColorScheme
    applyThemePreference("light");
    setColorScheme("soft-rose");
    assert.deepStrictEqual(attrs["data-theme"], "light");
    assert.deepStrictEqual(attrs["data-color-scheme"], "soft-rose");
    assert.deepStrictEqual(metaAttrs["content"], "#be185d");

    // Switching back to dark preserves applied soft-rose even with disabled storage
    applyThemePreference("dark");
    assert.deepStrictEqual(metaAttrs["content"], "#130d11");

    // New schemes update meta theme-color in both light and dark
    setColorScheme("christmas");
    applyThemePreference("light");
    assert.deepStrictEqual(metaAttrs["content"], "#b91c1c");
    applyThemePreference("dark");
    assert.deepStrictEqual(metaAttrs["content"], "#08120e");

    setColorScheme("retro");
    applyThemePreference("light");
    assert.deepStrictEqual(metaAttrs["content"], "#000080");
    applyThemePreference("dark");
    assert.deepStrictEqual(metaAttrs["content"], "#08100a");

    setColorScheme("arcade");
    applyThemePreference("light");
    assert.deepStrictEqual(metaAttrs["content"], "#1d4ed8");
    applyThemePreference("dark");
    assert.deepStrictEqual(metaAttrs["content"], "#0d0b1a");
  } finally {
    if (origStorageDesc) {
      Object.defineProperty(globalThis, "localStorage", origStorageDesc);
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
    if (origDocDesc) {
      Object.defineProperty(globalThis, "document", origDocDesc);
    } else {
      delete (globalThis as { document?: unknown }).document;
    }
  }
});

test("theme: initTheme display fallback does not overwrite unsupported future scheme in storage", () => {
  const store: Record<string, string> = { [COLOR_SCHEME_KEY]: "future-neon" };
  const attrs: Record<string, string> = {};
  const origStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => { store[k] = v; },
      removeItem: (k: string) => { delete store[k]; },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: {
      documentElement: {
        setAttribute: (k: string, v: string) => { attrs[k] = v; },
        getAttribute: (k: string) => attrs[k] ?? null,
      },
      querySelector: () => null,
      dispatchEvent: () => true,
    },
    configurable: true,
    writable: true,
  });
  try {
    initTheme();
    // DOM falls back to polished, while storage retains the newer saved value
    assert.deepStrictEqual(attrs["data-color-scheme"], "polished");
    assert.deepStrictEqual(store[COLOR_SCHEME_KEY], "future-neon");

    // applyColorScheme updates DOM without persisting
    applyColorScheme("retro");
    assert.deepStrictEqual(attrs["data-color-scheme"], "retro");
    assert.deepStrictEqual(store[COLOR_SCHEME_KEY], "future-neon");

    // Explicit user selection persists
    setColorScheme("arcade");
    assert.deepStrictEqual(attrs["data-color-scheme"], "arcade");
    assert.deepStrictEqual(store[COLOR_SCHEME_KEY], "arcade");
  } finally {
    if (origStorageDesc) {
      Object.defineProperty(globalThis, "localStorage", origStorageDesc);
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
    if (origDocDesc) {
      Object.defineProperty(globalThis, "document", origDocDesc);
    } else {
      delete (globalThis as { document?: unknown }).document;
    }
  }
});

test("theme: head startup module src/init.ts uses non-persisting applyColorScheme", async () => {
  const initSrc = await readFile(new URL("../src/init.ts", import.meta.url), "utf-8");
  assert.deepStrictEqual(initSrc.includes("applyColorScheme(getColorScheme())"), true);
  assert.deepStrictEqual(initSrc.includes("setColorScheme("), false);
});
