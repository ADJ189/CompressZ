import { test } from "node:test";
import assert from "node:assert/strict";
import {
  defaultSettings,
  mergePreservingUnknown,
  mergeSettings,
  resolveExecutionProfile,
} from "../src/lib/settings.ts";

test("settings: defaultSettings contains valid engine defaults", () => {
  const s = defaultSettings();
  assert.deepStrictEqual(s.resourceMode, "auto");
  assert.deepStrictEqual(s.engines.images.quality, 82);
  assert.deepStrictEqual(s.engines.images.format, "image/webp");
  assert.deepStrictEqual(s.engines.pdf.level, "recommended");
  assert.deepStrictEqual(s.engines.video.preset, "fast");
  assert.deepStrictEqual(s.engines.ocr.engine, "tesseract");
  assert.deepStrictEqual(s.engines.rememberPerToolQuality, true);
  assert.deepStrictEqual(s.engines.images.defaultEncoder, "auto");
  assert.deepStrictEqual(s.engines.images.defaultKernel, "lanczos3");
  assert.deepStrictEqual(s.engines.pdf.defaultRedactDpi, 150);
  assert.deepStrictEqual(s.engines.ocr.defaultDpi, 200);
  assert.deepStrictEqual(s.appearance.density, "comfortable");
  assert.deepStrictEqual(s.appearance.reduceTransparency, false);
  assert.deepStrictEqual(s.appearance.highContrastAccents, false);
  assert.deepStrictEqual(s.appearance.workspaceWidth, "standard");
  assert.deepStrictEqual(s.appearance.zenCompactChrome, false);
  assert.deepStrictEqual(s.appearance.navLayout, "horizontal");
  assert.deepStrictEqual(s.appearance.navSide, "left");
  assert.deepStrictEqual(s.appearance.navCollapsed, false);
  assert.deepStrictEqual(s.appearance.navExpandOnHover, false);
  assert.deepStrictEqual(s.appearance.mobileScrollCompact, true);
  assert.deepStrictEqual(s.appearance.themeEffects, true);
  assert.deepStrictEqual(s.ai.trackWorkflowHabits, true);
  assert.deepStrictEqual(s.ai.showFileAnalysisTips, true);
  assert.deepStrictEqual(s.resourceLimits.ffmpegThreads, "auto");
  assert.deepStrictEqual(s.resourceLimits.eagerCacheCleanup, false);
});

test("settings: resolveExecutionProfile honors resourceMode overrides", () => {
  const s = defaultSettings();
  s.resourceMode = "memory-saver";
  const profile = resolveExecutionProfile(s);
  assert.deepStrictEqual(profile.maxConcurrentImages, 1);
  assert.deepStrictEqual(profile.maxDecodedImageDimension, 6000);

  s.resourceMode = "maximum";
  const maxProfile = resolveExecutionProfile(s);
  const expectedMaxConcurrency =
    typeof navigator !== "undefined" && (navigator.hardwareConcurrency ?? 0) >= 8 ? 4 : 3;
  assert.deepStrictEqual(maxProfile.maxConcurrentImages, expectedMaxConcurrency);
  assert.deepStrictEqual(resolveExecutionProfile(s, null).maxConcurrentImages, 3);
  assert.deepStrictEqual(maxProfile.maxDecodedImageDimension, 0);
  assert.deepStrictEqual(maxProfile.ffmpegFallbackPreset, "fast");

  // Phone profiles keep video.preset = "fast" (WebCodecs-eligible) while
  // routing FFmpeg fallbacks to "ultrafast".
  const phoneProfile = resolveExecutionProfile(defaultSettings(), {
    deviceClass: "mobile",
    os: "Android",
    engine: "Blink",
    cores: 4,
    memoryGB: 4,
    touch: true,
    gpuRenderer: null,
    webgl2: true,
    webgpu: false,
    offscreenCanvas: true,
    webCodecs: true,
    crossOriginIsolated: false,
    connection: "4g",
    saveData: false,
    reducedMotion: false,
    tier: "balanced",
  });
  assert.deepStrictEqual(phoneProfile.videoPreset, "fast");
  assert.deepStrictEqual(phoneProfile.ffmpegFallbackPreset, "ultrafast");

  // ffmpegThreads="single" prevents ffmpegThreaded from returning true even when crossOriginIsolated is true
  const singleThreadSettings = defaultSettings();
  singleThreadSettings.resourceLimits.ffmpegThreads = "single";
  const desktopCoop = {
    deviceClass: "desktop" as const,
    os: "Linux" as const,
    engine: "Blink" as const,
    cores: 8,
    memoryGB: 16,
    touch: false,
    gpuRenderer: null,
    webgl2: true,
    webgpu: true,
    offscreenCanvas: true,
    webCodecs: true,
    crossOriginIsolated: true,
    connection: "4g",
    saveData: false,
    reducedMotion: false,
    tier: "powerful" as const,
  };
  assert.deepStrictEqual(resolveExecutionProfile(defaultSettings(), desktopCoop).ffmpegThreaded, true);
  assert.deepStrictEqual(resolveExecutionProfile(singleThreadSettings, desktopCoop).ffmpegThreaded, false);

  // mergeSettings handles malformed non-primitive DPI values without throwing
  const malformed = mergeSettings(defaultSettings(), {
    engines: {
      pdf: { defaultRedactDpi: Object.create(null) },
      ocr: { defaultDpi: Symbol("bad") },
    },
  });
  assert.deepStrictEqual(malformed.engines.pdf.defaultRedactDpi, 150);
  assert.deepStrictEqual(malformed.engines.ocr.defaultDpi, 200);

  // mergeSettings sanitizes invalid vertical-nav and theme-effect fields
  const badNav = mergeSettings(defaultSettings(), {
    appearance: {
      navLayout: "diagonal",
      navSide: "top",
      navCollapsed: "yes",
      navExpandOnHover: 1,
      mobileScrollCompact: "nope",
      themeEffects: null,
    },
  });
  assert.deepStrictEqual(badNav.appearance.navLayout, "horizontal");
  assert.deepStrictEqual(badNav.appearance.navSide, "left");
  assert.deepStrictEqual(badNav.appearance.navCollapsed, false);
  assert.deepStrictEqual(badNav.appearance.navExpandOnHover, false);
  assert.deepStrictEqual(badNav.appearance.mobileScrollCompact, true);
  assert.deepStrictEqual(badNav.appearance.themeEffects, true);

  const validNav = mergeSettings(defaultSettings(), {
    appearance: {
      navLayout: "vertical",
      navSide: "right",
      navCollapsed: true,
      navExpandOnHover: true,
      mobileScrollCompact: false,
      themeEffects: false,
    },
  });
  assert.deepStrictEqual(validNav.appearance.navLayout, "vertical");
  assert.deepStrictEqual(validNav.appearance.navSide, "right");
  assert.deepStrictEqual(validNav.appearance.navCollapsed, true);
  assert.deepStrictEqual(validNav.appearance.navExpandOnHover, true);
  assert.deepStrictEqual(validNav.appearance.mobileScrollCompact, false);
  assert.deepStrictEqual(validNav.appearance.themeEffects, false);

  // Mobile profile uses lighter compositor effects and smaller snowflake/DPR budgets
  assert.deepStrictEqual(phoneProfile.browserProfile.ui.maxSnowflakes < 25, true);
  assert.deepStrictEqual(phoneProfile.browserProfile.ui.canvasEffectDprCap, 1);
  assert.deepStrictEqual(phoneProfile.browserProfile.ui.overscrollBehavior, "contain");
  assert.deepStrictEqual(phoneProfile.browserProfile.ui.backdropSaturatePct, 135);
  assert.deepStrictEqual(phoneProfile.browserProfile.ui.scrollCompactThresholdPx, 72);
});

test("settings: mergePreservingUnknown keeps future keys and skips dangerous keys", () => {
  const known = defaultSettings() as unknown as Record<string, unknown>;
  const raw = {
    futureTopLevel: { enabled: true },
    appearance: {
      navLayout: "vertical",
      futureSidebarMode: "floating",
    },
    ["__proto__"]: { polluted: true },
  };
  const merged = mergePreservingUnknown(raw, known);
  assert.deepStrictEqual((merged.futureTopLevel as { enabled: boolean }).enabled, true);
  assert.deepStrictEqual((merged.appearance as Record<string, unknown>).futureSidebarMode, "floating");
  assert.deepStrictEqual((merged.appearance as Record<string, unknown>).navLayout, "horizontal");
  assert.deepStrictEqual(Object.prototype.hasOwnProperty.call(merged, "__proto__"), false);
  assert.deepStrictEqual(({} as Record<string, unknown>).polluted, undefined);
});
