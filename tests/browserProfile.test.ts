import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BROWSER_PROFILES,
  BROWSER_PROFILE_IDS,
  type BrowserProfileId,
  clampCanvasDimensions,
  detectBrowserProfileId,
  getBrowserProfileCssVars,
  resolveBrowserProfile,
  tuneProfileForDeviceClass,
} from "../src/lib/browserProfile.ts";
import { detectPlatform, type PlatformInfo } from "../src/lib/platform.ts";
import { defaultSettings, mergeSettings, resolveExecutionProfile } from "../src/lib/settings.ts";

function fakePlatform(
  engine: PlatformInfo["engine"],
  deviceClass: PlatformInfo["deviceClass"],
  os: PlatformInfo["os"],
  overrides: Partial<PlatformInfo> = {},
): PlatformInfo {
  return {
    ...detectPlatform(),
    deviceClass,
    os,
    engine,
    cores: 8,
    memoryGB: engine === "Blink" ? 8 : null,
    touch: deviceClass !== "desktop",
    webgl2: true,
    webgpu: true,
    offscreenCanvas: true,
    webCodecs: true,
    crossOriginIsolated: true,
    tier: deviceClass === "mobile" ? "balanced" : "powerful",
    ...overrides,
  };
}

const DETECTION_CASES: ReadonlyArray<
  [PlatformInfo["engine"], PlatformInfo["deviceClass"], PlatformInfo["os"], BrowserProfileId]
> = [
  ["Blink", "desktop", "Windows", "chromium-desktop"],
  ["Blink", "mobile", "Android", "chromium-mobile"],
  ["WebKit", "desktop", "macOS", "webkit-desktop"],
  ["WebKit", "mobile", "iOS", "webkit-mobile"],
  // All iOS browsers run on WebKit even if engine label varies
  ["Blink", "tablet", "iOS", "webkit-mobile"],
  ["Gecko", "desktop", "Linux", "gecko-desktop"],
  ["Gecko", "mobile", "Android", "gecko-mobile"],
];

test("browserProfile: detects all 6 engine/form-factor profiles accurately", () => {
  for (const [engine, deviceClass, os, expected] of DETECTION_CASES) {
    assert.deepStrictEqual(detectBrowserProfileId(fakePlatform(engine, deviceClass, os)), expected);
  }
});

test("browserProfile: clampCanvasDimensions enforces iOS WebKit 16 MP ceiling without upscaling", () => {
  const ios = BROWSER_PROFILES["webkit-mobile"];
  // 24 MP image (6000x4000) exceeds both 4096 edge and 16 MP area
  const clamped = clampCanvasDimensions(6000, 4000, ios);
  assert.ok(clamped.clamped, "Expected 6000x4000 to be clamped on webkit-mobile");
  assert.ok(clamped.width <= 4096 && clamped.height <= 4096, "Edge must stay <= 4096");
  assert.ok(clamped.width * clamped.height <= ios.canvas.maxCanvasPixels, "Area must stay <= 16 MP");

  // 4096x4096 (16,777,216 px) still exceeds 16,000,000 px area cap and gets scaled cleanly
  const square4k = clampCanvasDimensions(4096, 4096, ios);
  assert.ok(square4k.clamped, "Expected 4096x4096 to clamp to <= 16 MP area");
  assert.ok(square4k.width * square4k.height <= ios.canvas.maxCanvasPixels);

  // Small image is never upscaled
  const small = clampCanvasDimensions(800, 600, ios);
  assert.deepStrictEqual(small, { width: 800, height: 600, clamped: false });
});

test("browserProfile: resolveExecutionProfile integrates browser limits and manual overrides", () => {
  const s = defaultSettings();
  const iosProfile = resolveExecutionProfile(
    s,
    fakePlatform("WebKit", "mobile", "iOS", { tier: "balanced" }),
  );
  assert.deepStrictEqual({
      id: iosProfile.browserProfile.id,
      maxConcurrentImages: iosProfile.maxConcurrentImages,
      maxDecodedImageDimension: iosProfile.maxDecodedImageDimension,
      aiBackend: iosProfile.aiBackendPreference,
      releaseWebGL: iosProfile.browserProfile.canvas.releaseWebGLContextAfterResize,
      offscreen: iosProfile.browserProfile.canvas.useOffscreenCanvas,
    }, {
      id: "webkit-mobile",
      maxConcurrentImages: 1,
      maxDecodedImageDimension: 4096,
      aiBackend: "wasm",
      releaseWebGL: true,
      offscreen: false,
    });

  const geckoDesktop = resolveExecutionProfile(
    s,
    fakePlatform("Gecko", "desktop", "Windows", { tier: "powerful" }),
  );
  assert.deepStrictEqual(geckoDesktop.browserProfile.id, "gecko-desktop");
  assert.deepStrictEqual(geckoDesktop.browserProfile.media.preferredVideoCodec, "vp9");
  assert.deepStrictEqual(geckoDesktop.aiBackendPreference, "wasm");

  // Manual browserProfile override in settings is validated and honored
  const merged = mergeSettings(s, { browserProfile: "webkit-mobile" });
  assert.deepStrictEqual(merged.browserProfile, "webkit-mobile");
  const manualProfile = resolveExecutionProfile(
    merged,
    fakePlatform("Blink", "desktop", "Windows", { tier: "powerful" }),
  );
  assert.deepStrictEqual(manualProfile.browserProfileSource, "manual");
  assert.deepStrictEqual(manualProfile.browserProfile.id, "webkit-mobile");
  assert.deepStrictEqual(manualProfile.maxConcurrentImages, 1);
  assert.deepStrictEqual(manualProfile.maxDecodedImageDimension, 4096);

  // Invalid persisted browserProfile falls back safely to 'auto'
  const sanitized = mergeSettings(s, { browserProfile: "bogus-engine" });
  assert.deepStrictEqual(sanitized.browserProfile, "auto");
  assert.deepStrictEqual(resolveBrowserProfile("auto", null).id, "chromium-desktop");
  assert.deepStrictEqual(BROWSER_PROFILE_IDS.length, 6);

  // Balanced mode with browserProfile 'auto' still enforces the detected profile concurrency cap,
  // while preserving explicit concurrency overrides.
  const balancedIos = resolveExecutionProfile(
    mergeSettings(s, { resourceMode: "balanced", browserProfile: "auto" }),
    fakePlatform("WebKit", "mobile", "iOS", { tier: "balanced" }),
  );
  assert.deepStrictEqual(balancedIos.maxConcurrentImages, 1);

  const balancedExplicit = resolveExecutionProfile(
    mergeSettings(s, {
      resourceMode: "balanced",
      browserProfile: "auto",
      resourceLimits: { ...s.resourceLimits, concurrency: 3 },
    }),
    fakePlatform("WebKit", "mobile", "iOS", { tier: "balanced" }),
  );
  assert.deepStrictEqual(balancedExplicit.maxConcurrentImages, 3);

  // Tablet profiles keep iPadOS 16 MP / 4096 px safety limits while allowing
  // tablet-appropriate concurrency & PDF/OCR scale, and Android tablets expand to 8K.
  const ipadProfile = resolveExecutionProfile(
    s,
    fakePlatform("WebKit", "tablet", "iOS", { tier: "balanced" }),
  );
  assert.deepStrictEqual(ipadProfile.deviceClass, "tablet");
  assert.deepStrictEqual(ipadProfile.browserProfile.id, "webkit-mobile");
  assert.deepStrictEqual(ipadProfile.browserProfile.canvas.maxCanvasDim, 4096);
  assert.deepStrictEqual(ipadProfile.browserProfile.canvas.maxCanvasPixels, 16_000_000);
  assert.deepStrictEqual(ipadProfile.maxConcurrentImages, 2);
  assert.deepStrictEqual(ipadProfile.browserProfile.wasm.pdfMaxRenderScale, 2.0);
  assert.deepStrictEqual(ipadProfile.ffmpegFallbackPreset, "fast");

  const androidTabletProfile = resolveExecutionProfile(
    s,
    fakePlatform("Blink", "tablet", "Android", { tier: "balanced" }),
  );
  assert.deepStrictEqual(androidTabletProfile.deviceClass, "tablet");
  assert.deepStrictEqual(androidTabletProfile.browserProfile.id, "chromium-mobile");
  assert.deepStrictEqual(androidTabletProfile.browserProfile.canvas.maxCanvasDim, 8192);
  assert.deepStrictEqual(androidTabletProfile.maxConcurrentImages, 2);
  assert.deepStrictEqual(androidTabletProfile.aiBackendPreference, "wasm");
});

test("browserProfile: UI motion, width-animation gating, and scrollbar profiles match engine constraints", () => {
  const blinkDesktop = BROWSER_PROFILES["chromium-desktop"];
  const geckoDesktop = BROWSER_PROFILES["gecko-desktop"];
  const webkitDesktop = BROWSER_PROFILES["webkit-desktop"];
  const webkitMobile = BROWSER_PROFILES["webkit-mobile"];

  assert.deepStrictEqual(blinkDesktop.ui.animateLayoutWidth, true);
  assert.deepStrictEqual(blinkDesktop.ui.scrollbarStyle, "overlay");
  assert.deepStrictEqual(blinkDesktop.ui.motionScale, 1);

  assert.deepStrictEqual(geckoDesktop.ui.animateLayoutWidth, true);
  assert.deepStrictEqual(geckoDesktop.ui.scrollbarStyle, "thin");
  assert.deepStrictEqual(geckoDesktop.ui.motionScale, 1);

  // WebKit desktop and all mobile profiles avoid animated width relayouts
  assert.deepStrictEqual(webkitDesktop.ui.animateLayoutWidth, false);
  assert.deepStrictEqual(webkitDesktop.ui.scrollbarStyle, "native");
  assert.deepStrictEqual(webkitMobile.ui.animateLayoutWidth, false);
  assert.deepStrictEqual(webkitMobile.ui.motionScale, 0.8);

  const tabletBlink = tuneProfileForDeviceClass(BROWSER_PROFILES["chromium-mobile"], "tablet");
  assert.deepStrictEqual(tabletBlink.ui.motionScale, 0.9);
  assert.deepStrictEqual(tabletBlink.ui.animateLayoutWidth, false);

  const blinkVars = getBrowserProfileCssVars(blinkDesktop);
  assert.deepStrictEqual(blinkVars["--chrome-blur"], "20px");
  assert.deepStrictEqual(blinkVars["--cz-settings-width-transition"], "220ms cubic-bezier(0.22, 1, 0.36, 1)");
  assert.deepStrictEqual(blinkVars["--cz-motion-scale"], "1");

  const webkitVars = getBrowserProfileCssVars(webkitDesktop);
  assert.deepStrictEqual(webkitVars["--cz-settings-width-transition"], "0ms");
});

test("clampCanvasDimensions guards non-finite and non-positive inputs safely", () => {
  const profile = BROWSER_PROFILES["webkit-mobile"];
  assert.deepStrictEqual(clampCanvasDimensions(Number.NaN, 100, profile), {
    width: 1,
    height: 100,
    clamped: false,
  });
  assert.deepStrictEqual(clampCanvasDimensions(Number.POSITIVE_INFINITY, -5, profile), {
    width: 1,
    height: 1,
    clamped: false,
  });
});
