import { test } from "node:test";
import { assertEquals } from "./assert.ts";
import {
  defaultSettings,
  mergePreservingUnknown,
  mergeSettings,
  resolveExecutionProfile,
} from "../src/lib/settings.ts";

test("settings: defaultSettings contains valid engine defaults", () => {
  const s = defaultSettings();
  assertEquals(s.resourceMode, "auto");
  assertEquals(s.engines.images.quality, 82);
  assertEquals(s.engines.images.format, "image/webp");
  assertEquals(s.engines.pdf.level, "recommended");
  assertEquals(s.engines.video.preset, "fast");
  assertEquals(s.engines.ocr.engine, "tesseract");
  assertEquals(s.engines.rememberPerToolQuality, true);
  assertEquals(s.engines.images.defaultEncoder, "auto");
  assertEquals(s.engines.images.defaultKernel, "lanczos3");
  assertEquals(s.engines.pdf.defaultRedactDpi, 150);
  assertEquals(s.engines.ocr.defaultDpi, 200);
  assertEquals(s.appearance.density, "comfortable");
  assertEquals(s.appearance.reduceTransparency, false);
  assertEquals(s.appearance.highContrastAccents, false);
  assertEquals(s.appearance.workspaceWidth, "standard");
  assertEquals(s.appearance.zenCompactChrome, false);
  assertEquals(s.appearance.navLayout, "horizontal");
  assertEquals(s.appearance.navSide, "left");
  assertEquals(s.appearance.navCollapsed, false);
  assertEquals(s.appearance.navExpandOnHover, false);
  assertEquals(s.appearance.mobileScrollCompact, true);
  assertEquals(s.appearance.themeEffects, true);
  assertEquals(s.ai.trackWorkflowHabits, true);
  assertEquals(s.ai.showFileAnalysisTips, true);
  assertEquals(s.resourceLimits.ffmpegThreads, "auto");
  assertEquals(s.resourceLimits.eagerCacheCleanup, false);
});

test("settings: resolveExecutionProfile honors resourceMode overrides", () => {
  const s = defaultSettings();
  s.resourceMode = "memory-saver";
  const profile = resolveExecutionProfile(s);
  assertEquals(profile.maxConcurrentImages, 1);
  assertEquals(profile.maxDecodedImageDimension, 6000);

  s.resourceMode = "maximum";
  const maxProfile = resolveExecutionProfile(s);
  const expectedMaxConcurrency =
    typeof navigator !== "undefined" && (navigator.hardwareConcurrency ?? 0) >= 8 ? 4 : 3;
  assertEquals(maxProfile.maxConcurrentImages, expectedMaxConcurrency);
  assertEquals(resolveExecutionProfile(s, null).maxConcurrentImages, 3);
  assertEquals(maxProfile.maxDecodedImageDimension, 0);
  assertEquals(maxProfile.ffmpegFallbackPreset, "fast");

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
  assertEquals(phoneProfile.videoPreset, "fast");
  assertEquals(phoneProfile.ffmpegFallbackPreset, "ultrafast");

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
  assertEquals(resolveExecutionProfile(defaultSettings(), desktopCoop).ffmpegThreaded, true);
  assertEquals(resolveExecutionProfile(singleThreadSettings, desktopCoop).ffmpegThreaded, false);

  // mergeSettings handles malformed non-primitive DPI values without throwing
  const malformed = mergeSettings(defaultSettings(), {
    engines: {
      pdf: { defaultRedactDpi: Object.create(null) },
      ocr: { defaultDpi: Symbol("bad") },
    },
  });
  assertEquals(malformed.engines.pdf.defaultRedactDpi, 150);
  assertEquals(malformed.engines.ocr.defaultDpi, 200);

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
  assertEquals(badNav.appearance.navLayout, "horizontal");
  assertEquals(badNav.appearance.navSide, "left");
  assertEquals(badNav.appearance.navCollapsed, false);
  assertEquals(badNav.appearance.navExpandOnHover, false);
  assertEquals(badNav.appearance.mobileScrollCompact, true);
  assertEquals(badNav.appearance.themeEffects, true);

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
  assertEquals(validNav.appearance.navLayout, "vertical");
  assertEquals(validNav.appearance.navSide, "right");
  assertEquals(validNav.appearance.navCollapsed, true);
  assertEquals(validNav.appearance.navExpandOnHover, true);
  assertEquals(validNav.appearance.mobileScrollCompact, false);
  assertEquals(validNav.appearance.themeEffects, false);

  // Mobile profile uses lighter compositor effects and smaller snowflake/DPR budgets
  assertEquals(phoneProfile.browserProfile.ui.maxSnowflakes < 25, true);
  assertEquals(phoneProfile.browserProfile.ui.canvasEffectDprCap, 1);
  assertEquals(phoneProfile.browserProfile.ui.overscrollBehavior, "contain");
  assertEquals(phoneProfile.browserProfile.ui.backdropSaturatePct, 135);
  assertEquals(phoneProfile.browserProfile.ui.scrollCompactThresholdPx, 72);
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
  assertEquals((merged.futureTopLevel as { enabled: boolean }).enabled, true);
  assertEquals((merged.appearance as Record<string, unknown>).futureSidebarMode, "floating");
  assertEquals((merged.appearance as Record<string, unknown>).navLayout, "horizontal");
  assertEquals(Object.prototype.hasOwnProperty.call(merged, "__proto__"), false);
  assertEquals(({} as Record<string, unknown>).polluted, undefined);
});
