import { test } from "node:test";
import { assert, assertEquals } from "./assert.ts";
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
  assertEquals(report.videoCodecs.length, 5);
  const av1 = findVideoCodecProbe(report, "av1");
  assert(av1 !== null, "AV1 probe entry should exist");
  assertEquals(av1.encodeTier, "unavailable");
  assertEquals(formatCodecAccelBadge(av1), "FFmpeg / Rust AV1");
  assertEquals(formatCodecAccelBadge(av1, ["libsvtav1"]), "FFmpeg AV1 WASM");
  assertEquals(formatCodecAccelBadge(av1, ["libx264"]), "Rust WASM rav1e");
  assertEquals(formatCodecAccelBadge(findVideoCodecProbe(report, "h264")), "FFmpeg WASM");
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
    assertEquals(av1?.hwEncode, true);
    assertEquals(av1?.encodeTier, "hardware");
    assertEquals(formatCodecAccelBadge(av1), "WebCodecs (HW pref)");
    assertEquals(vp9?.swEncode, true);
    assertEquals(vp9?.encodeTier, "software");
    assertEquals(formatCodecAccelBadge(vp9), "WebCodecs (SW pref)");

    setDetectedFfmpegEncoders(["libsvtav1", "libx264"]);
    const updated = await probeHardwareCapabilities(false);
    assertEquals(updated.ffmpegEncoders, ["libsvtav1", "libx264"]);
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
    assertEquals(report.webgpu.apiPresent, true);
    assertEquals(report.webgpu.adapterAvailable, true);
    assertEquals(report.webgpu.isFallbackAdapter, true);
    assertEquals(report.webgpu.shaderF16, true);
    assertEquals(report.webgpu.maxStorageBufferBytes, 67108864);
    assertEquals(adapterCalls, 1);

    const cached = await probeHardwareCapabilities(false);
    assertEquals(cached, report);
    assertEquals(adapterCalls, 1);
  } finally {
    if (origNavDesc) {
      Object.defineProperty(globalThis, "navigator", origNavDesc);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
    resetHardwareProbeCache();
  }
});
