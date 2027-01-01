import { test } from "node:test";
import assert from "node:assert/strict";
import {
  clearDetectedFfmpegEncoders,
  findVideoCodecProbe,
  formatCodecAccelBadge,
  probeHardwareCapabilities,
  resetHardwareProbeCache,
  setDetectedFfmpegEncoders,
} from "../src/lib/hardwareProbe.ts";

test("hardwareProbe: reports unavailable cleanly in headless env", async () => {
  resetHardwareProbeCache();
  clearDetectedFfmpegEncoders();
  const report = await probeHardwareCapabilities(true);
  assert.deepStrictEqual(report.videoCodecs.length, 5);
  const av1 = findVideoCodecProbe(report, "av1");
  assert.ok(av1 !== null, "AV1 probe entry should exist");
  assert.deepStrictEqual(av1.encodeTier, "unavailable");
  assert.deepStrictEqual(formatCodecAccelBadge(av1), "FFmpeg / Rust AV1");
  assert.deepStrictEqual(formatCodecAccelBadge(av1, ["libsvtav1"]), "FFmpeg AV1 WASM");
  assert.deepStrictEqual(formatCodecAccelBadge(av1, ["libx264"]), "Rust WASM rav1e");
  assert.deepStrictEqual(formatCodecAccelBadge(findVideoCodecProbe(report, "h264")), "FFmpeg WASM");
});

test("hardwareProbe: detects HW/SW video codecs and ffmpeg encoders", async () => {
  resetHardwareProbeCache();
  const origVE = (globalThis as Record<string, unknown>).VideoEncoder;
  (globalThis as Record<string, unknown>).VideoEncoder = {
    isConfigSupported: async (cfg: { codec: string; hardwareAcceleration?: string }) => ({
      supported:
        cfg.codec.startsWith("av01") && cfg.hardwareAcceleration === "prefer-hardware"
          ? true
          : cfg.codec.startsWith("vp09") && cfg.hardwareAcceleration === "prefer-software",
    }),
  };
  try {
    const report = await probeHardwareCapabilities(true);
    const av1 = findVideoCodecProbe(report, "av1");
    const vp9 = findVideoCodecProbe(report, "vp9");
    assert.deepStrictEqual(av1?.hwEncode, true);
    assert.deepStrictEqual(av1?.encodeTier, "hardware");
    assert.deepStrictEqual(formatCodecAccelBadge(av1), "WebCodecs (HW pref)");
    assert.deepStrictEqual(vp9?.swEncode, true);
    assert.deepStrictEqual(vp9?.encodeTier, "software");
    assert.deepStrictEqual(formatCodecAccelBadge(vp9), "WebCodecs (SW pref)");

    setDetectedFfmpegEncoders(["libsvtav1", "libx264"]);
    const updated = await probeHardwareCapabilities(false);
    assert.deepStrictEqual(updated.ffmpegEncoders, ["libsvtav1", "libx264"]);
  } finally {
    (globalThis as Record<string, unknown>).VideoEncoder = origVE;
    clearDetectedFfmpegEncoders();
    resetHardwareProbeCache();
  }
});

test("hardwareProbe: caches result and flags fallback WebGPU adapters", async () => {
  resetHardwareProbeCache();
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let adapterCalls = 0;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      gpu: {
        requestAdapter: async () => {
          adapterCalls += 1;
          return {
            isFallbackAdapter: true,
            features: new Set(["shader-f16"]),
            limits: { maxStorageBufferBindingSize: 67108864, maxTextureDimension2D: 8192 },
          };
        },
      },
    },
  });
  try {
    const report = await probeHardwareCapabilities(true);
    assert.deepStrictEqual(report.webgpu.apiPresent, true);
    assert.deepStrictEqual(report.webgpu.adapterAvailable, true);
    assert.deepStrictEqual(report.webgpu.isFallbackAdapter, true);
    assert.deepStrictEqual(report.webgpu.shaderF16, true);
    assert.deepStrictEqual(report.webgpu.maxStorageBufferBytes, 67108864);
    assert.deepStrictEqual(adapterCalls, 1);

    const cached = await probeHardwareCapabilities(false);
    assert.deepStrictEqual(cached, report);
    assert.deepStrictEqual(adapterCalls, 1);
  } finally {
    if (origNavDesc) {
      Object.defineProperty(globalThis, "navigator", origNavDesc);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
    resetHardwareProbeCache();
  }
});
