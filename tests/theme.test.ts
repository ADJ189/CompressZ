import { assertEquals } from "./assert.ts";
import {
  resolveThemePreference,
  getColorScheme,
  setColorScheme,
  applyThemePreference,
  COLOR_SCHEME_KEY,
} from "../src/lib/theme.ts";

Deno.test("theme: resolves explicit light and dark preferences", () => {
  assertEquals(resolveThemePreference("light"), "light");
  assertEquals(resolveThemePreference("dark"), "dark");
});

Deno.test("theme: defaults system preference gracefully in headless runtime", () => {
  const resolved = resolveThemePreference("system");
  // In headless without matchMedia matching dark, it should resolve to light
  assertEquals(resolved === "light" || resolved === "dark", true);
});

Deno.test("theme: color schemes persist and default to polished", () => {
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
    assertEquals(getColorScheme(), "polished");

    // Test setting origin
    assertEquals(setColorScheme("origin"), "origin");
    assertEquals(getColorScheme(), "origin");

    // Test setting lime
    assertEquals(setColorScheme("lime"), "lime");
    assertEquals(getColorScheme(), "lime");

    // Test setting soft-rose
    assertEquals(setColorScheme("soft-rose"), "soft-rose");
    assertEquals(getColorScheme(), "soft-rose");

    // Test legacy blood-moon migrates cleanly to soft-rose
    localStorage.setItem(COLOR_SCHEME_KEY, "blood-moon");
    assertEquals(getColorScheme(), "soft-rose");
    assertEquals(localStorage.getItem(COLOR_SCHEME_KEY), "soft-rose");

    // Test invalid scheme resets to polished
    assertEquals(setColorScheme("invalid" as any), "polished");
    assertEquals(getColorScheme(), "polished");
  } finally {
    if (origDesc) {
      Object.defineProperty(globalThis, "localStorage", origDesc);
    } else {
      delete (globalThis as any).localStorage;
    }
  }
});

Deno.test("theme: meta theme-color reflects applied scheme/theme regardless of order or storage failures", () => {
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
    assertEquals(attrs["data-color-scheme"], "lime");
    assertEquals(attrs["data-theme"], "dark");
    assertEquals(metaAttrs["content"], "#090c06");

    // Order 2: applyThemePreference first, then setColorScheme
    applyThemePreference("light");
    setColorScheme("soft-rose");
    assertEquals(attrs["data-theme"], "light");
    assertEquals(attrs["data-color-scheme"], "soft-rose");
    assertEquals(metaAttrs["content"], "#d63864");

    // Switching back to dark preserves applied soft-rose even with disabled storage
    applyThemePreference("dark");
    assertEquals(metaAttrs["content"], "#121012");
  } finally {
    if (origStorageDesc) {
      Object.defineProperty(globalThis, "localStorage", origStorageDesc);
    } else {
      delete (globalThis as any).localStorage;
    }
    if (origDocDesc) {
      Object.defineProperty(globalThis, "document", origDocDesc);
    } else {
      delete (globalThis as any).document;
    }
  }
});
