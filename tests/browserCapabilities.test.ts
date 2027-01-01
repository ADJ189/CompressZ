import { test } from "node:test";
import { assert, assertEquals } from "./assert.ts";
import {
  getToolCapabilityNotices,
  probeRuntimeCapabilities,
} from "../src/lib/browserCapabilities.ts";

test("browserCapabilities: generates honest non-blocking notices per browser engine", () => {
  const webkitCaps = {
    ...probeRuntimeCapabilities("webkit-mobile", { engine: "WebKit", deviceClass: "mobile", os: "iOS" }),
    webCodecs: true,
    webGpu: false,
    barcodeDetector: false,
    offscreenCanvas: true,
    crossOriginIsolated: false,
    wasmSimd: true,
    webpEncode: true,
  };

  const imgNotices = getToolCapabilityNotices("images", webkitCaps);
  assert(imgNotices.some((n) => n.id === "webkit-canvas-cap"));

  const barcodeNotices = getToolCapabilityNotices("barcodes", webkitCaps);
  assert(barcodeNotices.some((n) => n.id === "zxing-barcode-fallback"));

  const aiNotices = getToolCapabilityNotices("ai", webkitCaps);
  assert(aiNotices.some((n) => n.id === "ai-wasm-fallback"));

  const geckoCaps = {
    ...probeRuntimeCapabilities("gecko-desktop", { engine: "Gecko", deviceClass: "desktop", os: "Windows" }),
    webCodecs: true,
    webGpu: true,
    barcodeDetector: false,
    offscreenCanvas: true,
    crossOriginIsolated: false,
    wasmSimd: true,
    webpEncode: true,
  };
  const videoNotices = getToolCapabilityNotices("video", geckoCaps);
  assertEquals(
    videoNotices.some((n) => n.id === "gecko-video-profile"),
    true,
  );
});
