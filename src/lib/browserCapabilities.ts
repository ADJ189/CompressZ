/**
 * browserCapabilities.ts — Runtime capability probe & honest per-tool browser notices.
 *
 * Ensures CompressZ NEVER abandons tools simply because one browser engine lacks
 * a specific API (e.g. Safari canvas caps, Firefox WebCodecs codec mix, missing
 * BarcodeDetector or WebGPU). Every tool runs on its optimal profile path and
 * displays a calm, accurate non-blocking advisory when a browser limit applies.
 */

import {
  resolveBrowserProfile,
  supportsWasmSimd,
  supportsWebpCanvasEncode,
  type BrowserProfile,
  type BrowserProfileSetting,
} from "./browserProfile";
import type { PlatformInfo } from "./platform";
import { findVideoCodecProbe, getCachedHardwareCapabilities } from "./hardwareProbe";

export type CapabilityToolId =
  | "images"
  | "pdf"
  | "video"
  | "audio"
  | "gif"
  | "ocr"
  | "ai"
  | "barcodes"
  | "studio"
  | "convert";

export interface RuntimeCapabilitySnapshot {
  profile: BrowserProfile;
  webCodecs: boolean;
  webCodecsAudio: boolean;
  imageDecoder: boolean;
  imageDecoderGif?: boolean;
  webGpu: boolean;
  webGpuFallbackAdapter?: boolean;
  av1HwEncode?: boolean;
  barcodeDetector: boolean;
  offscreenCanvas: boolean;
  crossOriginIsolated: boolean;
  wasmSimd: boolean;
  webpEncode: boolean;
}

export interface BrowserCapabilityNoticeItem {
  id: string;
  level: "info" | "warn";
  title: string;
  detail: string;
  fallbackPath: string;
}

export function probeRuntimeCapabilities(
  profileSetting: BrowserProfileSetting = "auto",
  platformOverride?: Pick<PlatformInfo, "engine" | "deviceClass" | "os"> | null,
): RuntimeCapabilitySnapshot {
  const profile = resolveBrowserProfile(profileSetting, platformOverride);
  const g = globalThis as Record<string, unknown>;
  const nav = (typeof navigator !== "undefined" ? navigator : null) as
    | (Navigator & { gpu?: unknown })
    | null;

  const hw = getCachedHardwareCapabilities();
  const av1Probe = findVideoCodecProbe(hw, "av1");

  return {
    profile,
    webCodecs:
      typeof g.VideoEncoder === "function" &&
      typeof g.VideoDecoder === "function",
    webCodecsAudio:
      typeof g.AudioEncoder === "function" &&
      typeof g.AudioDecoder === "function",
    imageDecoder: typeof g.ImageDecoder === "function",
    ...(hw ? { imageDecoderGif: hw.imageDecoder.gif } : {}),
    webGpu: Boolean(nav && nav.gpu),
    ...(hw && hw.webgpu.adapterAvailable
      ? { webGpuFallbackAdapter: hw.webgpu.isFallbackAdapter }
      : {}),
    ...(av1Probe ? { av1HwEncode: av1Probe.hwEncode } : {}),
    barcodeDetector: typeof g.BarcodeDetector === "function",
    offscreenCanvas: typeof g.OffscreenCanvas === "function",
    crossOriginIsolated: Boolean(g.crossOriginIsolated),
    wasmSimd: supportsWasmSimd(),
    webpEncode: supportsWebpCanvasEncode(),
  };
}

/**
 * Compute concise, honest non-blocking advisories for a specific tool given the
 * active browser profile and probed runtime APIs.
 */
export function getToolCapabilityNotices(
  tool: CapabilityToolId,
  caps: RuntimeCapabilitySnapshot = probeRuntimeCapabilities(),
): BrowserCapabilityNoticeItem[] {
  const notices: BrowserCapabilityNoticeItem[] = [];
  const { profile } = caps;
  const isWebKit = profile.engine === "WebKit";
  const isGecko = profile.engine === "Gecko";
  const isMobile = profile.formFactor === "mobile";

  if (tool === "images" || tool === "studio") {
    if (isWebKit) {
      notices.push({
        id: "webkit-canvas-cap",
        level: "info",
        title: `${profile.shortLabel} Canvas Ceiling`,
        detail: `WebKit caps backing canvases around ${(profile.canvas.maxCanvasPixels / 1_000_000).toFixed(1)} MP (${profile.canvas.maxCanvasDim}px edge). Oversized photos are safely clamped without failing.`,
        fallbackPath: "Canvas clamp + Rust WASM resample",
      });
    }
    if (!caps.webpEncode) {
      notices.push({
        id: "webp-encode-fallback",
        level: "warn",
        title: "Native WebP Canvas Unavailable",
        detail: "This browser cannot encode WebP directly via Canvas 2D.",
        fallbackPath: "Automatically uses JPEG / PNG or Rust WASM codecs",
      });
    }
  }

  if (tool === "video" || tool === "convert") {
    if (!caps.webCodecs) {
      notices.push({
        id: "no-webcodecs",
        level: "info",
        title: "FFmpeg.wasm Active (No WebCodecs)",
        detail: `${profile.shortLabel} does not expose full hardware WebCodecs encoding here.`,
        fallbackPath: "FFmpeg.wasm + MediaRecorder pipeline active",
      });
    } else if (isGecko) {
      notices.push({
        id: "gecko-video-profile",
        level: "info",
        title: "Firefox Media Optimization",
        detail: "Firefox favors WebM (VP9 + Opus) on WebCodecs; H.265/HEVC and complex filters route through FFmpeg.wasm.",
        fallbackPath: "WebM/VP9 native + FFmpeg.wasm for H.264/H.265",
      });
    } else if (isWebKit) {
      notices.push({
        id: "webkit-video-profile",
        level: "info",
        title: "Safari Media Optimization",
        detail: "Safari prioritizes H.264/AAC MP4 fast-path via WebCodecs; WebM/MKV conversions route through FFmpeg.wasm.",
        fallbackPath: "MP4 H.264 fast path + FFmpeg.wasm fallback",
      });
    }
    if (caps.av1HwEncode === false && caps.webCodecs) {
      notices.push({
        id: "av1-no-hw-encode",
        level: "info",
        title: "AV1 Uses Software or Rust WASM",
        detail: "This GPU does not report hardware AV1 encoding. AV1 runs via browser software WebCodecs or self-hosted Rust rav1e WASM.",
        fallbackPath: "SW WebCodecs / compressz_av1.wasm (rav1e)",
      });
    }
    if (!caps.crossOriginIsolated) {
      notices.push({
        id: "ffmpeg-single-thread",
        level: "info",
        title: "Single-Threaded WASM Mode",
        detail: "Cross-origin isolation headers are disabled on this host, so FFmpeg.wasm runs single-threaded for maximum compatibility.",
        fallbackPath: "Single-threaded FFmpeg core",
      });
    }
  }

  if (tool === "audio") {
    if (caps.webCodecsAudio) {
      notices.push({
        id: "audio-webcodecs-native",
        level: "info",
        title: "Native Audio Paths Available",
        detail: "WAV encodes via Web Audio PCM16; AAC (MP4) and Opus (WebM) use WebCodecs when supported by your browser. MP3, OGG, and FLAC route through FFmpeg.wasm.",
        fallbackPath: "Web Audio / WebCodecs + Mediabunny (FFmpeg fallback)",
      });
    } else {
      notices.push({
        id: "audio-webaudio-wav",
        level: "info",
        title: "Native WAV + FFmpeg Audio",
        detail: "PCM WAV can encode locally via Web Audio; MP3, AAC, OGG, Opus, and FLAC route through FFmpeg.wasm.",
        fallbackPath: "Web Audio WAV / FFmpeg.wasm",
      });
    }
  }

  if (tool === "gif" && caps.imageDecoder && caps.imageDecoderGif === true && caps.webCodecs) {
    notices.push({
      id: "gif-imagedecoder-native",
      level: "info",
      title: "Native ImageDecoder Available",
      detail: "Animated GIF frames can decode natively with ImageDecoder and stream into WebCodecs for fast GIF-to-Video conversion (AV1/VP9/H.264). Larger GIFs fall back to FFmpeg.wasm.",
      fallbackPath: "ImageDecoder + WebCodecs (FFmpeg fallback)",
    });
  }

  if (tool === "ai" || tool === "ocr") {
    if (caps.webGpuFallbackAdapter) {
      notices.push({
        id: "webgpu-fallback-adapter",
        level: "warn",
        title: "WebGPU Software Adapter Detected",
        detail: "This browser exposes only a software fallback WebGPU adapter; Auto mode keeps compute on WebGL2 / Rust WASM SIMD for better speed.",
        fallbackPath: caps.wasmSimd ? "WebGL2 / WASM SIMD" : "Scalar WASM",
      });
    }
    if (!caps.webGpu && tool === "ai") {
      notices.push({
        id: "ai-wasm-fallback",
        level: "info",
        title: "Running AI Models on CPU/WASM",
        detail: `WebGPU is unavailable on ${profile.shortLabel}. Models run cleanly via ${caps.wasmSimd ? "WASM SIMD" : "scalar WASM"} inside your browser.`,
        fallbackPath: caps.wasmSimd ? "ONNX WASM SIMD" : "ONNX Scalar WASM",
      });
    }
    if (!caps.wasmSimd) {
      notices.push({
        id: "no-wasm-simd",
        level: "warn",
        title: "WASM SIMD Restricted",
        detail: "Vector SIMD instructions are disabled (e.g. strict lockdown environment). OCR and imaging kernels remain functional via scalar WASM.",
        fallbackPath: "Scalar baseline WASM modules",
      });
    }
    if (isMobile && tool === "ocr") {
      notices.push({
        id: "mobile-ocr-dpi",
        level: "info",
        title: "Mobile Memory Guard Active",
        detail: `OCR render DPI is capped around ${profile.wasm.ocrMaxRenderDpi} DPI on mobile to keep memory within browser limits.`,
        fallbackPath: "Reduced OCR render DPI (mobile memory guard)",
      });
    }
  }

  if (tool === "barcodes" && !caps.barcodeDetector) {
    notices.push({
      id: "zxing-barcode-fallback",
      level: "info",
      title: "ZXing WASM Scanner Active",
      detail: `${profile.shortLabel} does not ship native BarcodeDetector; QR & barcode scanning uses the self-contained ZXing WASM decoder.`,
      fallbackPath: "ZXing WASM + JS fallback",
    });
  }

  if (tool === "pdf" && isWebKit) {
    notices.push({
      id: "webkit-pdf-blob-worker",
      level: "info",
      title: "WebKit Same-Origin PDF Worker",
      detail: "PDF.js runs in a same-origin blob worker with print-sRGB color intent tuned for Safari memory bounds.",
      fallbackPath: "Blob PDF.js worker + Rust salvage",
    });
  }

  return notices;
}
