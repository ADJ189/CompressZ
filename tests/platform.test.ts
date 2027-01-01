import { test } from "node:test";
import { assert, assertEquals } from "./assert.ts";
import {
  classifyDeviceClass,
  detectPlatform,
  recommend,
  type PlatformInfo,
} from "../src/lib/platform.ts";

test("platform: detects platform snapshot safely", () => {
  const p = detectPlatform();
  assert(p.tier === "efficient" || p.tier === "balanced" || p.tier === "powerful");
  assert(typeof p.cores === "number");
  assert(typeof p.webgl2 === "boolean");
});

test("platform: classifyDeviceClass distinguishes phones, tablets, iPadOS desktop UA, and desktops", () => {
  assertEquals(
    classifyDeviceClass("iOS", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)", {
      platform: "iPhone",
      maxTouchPoints: 5,
    }),
    "mobile",
  );
  assertEquals(
    classifyDeviceClass("iOS", "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)", {
      platform: "iPad",
      maxTouchPoints: 5,
    }),
    "tablet",
  );
  // iPadOS 13+ desktop mode reports Macintosh / MacIntel with multi-touch
  assertEquals(
    classifyDeviceClass("iOS", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", {
      platform: "MacIntel",
      maxTouchPoints: 5,
    }),
    "tablet",
  );
  assertEquals(
    classifyDeviceClass("Android", "Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile", {
      uaMobile: true,
    }),
    "mobile",
  );
  assertEquals(
    classifyDeviceClass("Android", "Mozilla/5.0 (Linux; Android 14; Pixel Tablet)", {
      uaMobile: false,
    }),
    "tablet",
  );
  assertEquals(
    classifyDeviceClass("macOS", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", {
      platform: "MacIntel",
      maxTouchPoints: 0,
    }),
    "desktop",
  );
});

test("platform: recommend maps performance tiers accurately", () => {
  const mockEfficient: PlatformInfo = {
    deviceClass: "mobile",
    os: "Android",
    engine: "Blink",
    cores: 2,
    memoryGB: 2,
    touch: true,
    gpuRenderer: null,
    webgl2: false,
    webgpu: false,
    offscreenCanvas: false,
    webCodecs: false,
    crossOriginIsolated: false,
    connection: "3g",
    saveData: false,
    reducedMotion: false,
    tier: "efficient",
  };

  const recEff = recommend(mockEfficient);
  assertEquals(recEff.aiModelTier, "efficient");
  assertEquals(recEff.batchConcurrency, 1);
  assertEquals(recEff.videoPreset, "ultrafast");

  const mockPowerful: PlatformInfo = {
    ...mockEfficient,
    deviceClass: "desktop",
    os: "Windows",
    cores: 16,
    memoryGB: 32,
    webgl2: true,
    tier: "powerful",
  };

  const recPow = recommend(mockPowerful);
  assertEquals(recPow.aiModelTier, "powerful");
  assertEquals(recPow.batchConcurrency, 4);
  assertEquals(recPow.videoPreset, "medium");
});
