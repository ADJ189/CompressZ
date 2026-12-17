import { assertEquals } from "./assert.ts";
import {
  defaultSettings,
  mergeSettings,
  resolveExecutionProfile,
} from "../src/lib/settings.ts";

Deno.test("settings: defaultSettings contains valid engine defaults", () => {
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
  assertEquals(s.ai.trackWorkflowHabits, true);
  assertEquals(s.ai.showFileAnalysisTips, true);
  assertEquals(s.resourceLimits.ffmpegThreads, "auto");
  assertEquals(s.resourceLimits.eagerCacheCleanup, false);
});

Deno.test("settings: resolveExecutionProfile honors resourceMode overrides", () => {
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
});
