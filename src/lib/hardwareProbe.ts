/**
 * hardwareProbe.ts — Unified, zero-network runtime hardware & codec capability probe.
 *
 * Probes what the browser actually exposes without fabricating capabilities:
 *   - WebGPU adapter & device (flags software fallback adapters, `shader-f16`,
 *     `subgroups`, `maxStorageBufferBindingSize`, `maxTextureDimension2D`).
 *   - WebGL2 renderer string (reuses the single shared context in `webgl.ts`).
 *   - WebCodecs `VideoEncoder` & `VideoDecoder` matrix for H.264, HEVC, VP8,
 *     VP9, and AV1 split by `prefer-hardware` vs `prefer-software`.
 *   - WebCodecs `AudioEncoder` support for AAC, Opus, FLAC, and PCM.
 *   - Native accelerators: `ImageDecoder`, `BarcodeDetector`, `CompressionStream`,
 *     `crypto.subtle`, WASM SIMD, WASM Memory64, and `crossOriginIsolated`.
 *   - Runtime cache of loaded FFmpeg.wasm encoders populated by `ffmpeg.ts`.
 *
 * Pure TypeScript, zero Svelte imports, safe in headless Node/Bun/Deno tests.
 */

import {
  supportsWasm64,
  supportsWasmSimd,
  supportsWebpCanvasEncode,
} from "./browserProfile";
import { getSharedWebGL2Context } from "./webgl";
import type { VideoCodec } from "./types";

export type AccelerationTier = "hardware" | "software" | "unavailable";

export interface CodecProbeEntry {
  codec: VideoCodec;
  codecString: string;
  /** Whether `VideoEncoder.isConfigSupported` accepted `prefer-hardware` (an ignorable browser hint, not proof of HW acceleration). */
  hwEncode: boolean;
  /** Whether `VideoEncoder.isConfigSupported` accepted `prefer-software`. */
  swEncode: boolean;
  /** Whether `VideoDecoder.isConfigSupported` accepted `prefer-hardware`. */
  hwDecode: boolean;
  /** Whether `VideoDecoder.isConfigSupported` accepted `prefer-software`. */
  swDecode: boolean;
  encodeTier: AccelerationTier;
  decodeTier: AccelerationTier;
}

export interface WebGpuProbeInfo {
  apiPresent: boolean;
  adapterAvailable: boolean;
  isFallbackAdapter: boolean;
  shaderF16: boolean;
  subgroups: boolean;
  maxStorageBufferBytes: number;
  maxTextureDim2D: number;
  vendor: string | null;
  architecture: string | null;
}

export interface AudioCodecProbeInfo {
  aac: boolean;
  opus: boolean;
  flac: boolean;
  pcm: boolean;
}

export interface HardwareCapabilityReport {
  probedAt: number;
  webgpu: WebGpuProbeInfo;
  webgl2: { available: boolean; renderer: string | null };
  videoCodecs: CodecProbeEntry[];
  audioCodecs: AudioCodecProbeInfo;
  imageDecoder: {
    apiPresent: boolean;
    gif: boolean;
    avif: boolean;
    webp: boolean;
  };
  imageEncoderCanvas: { webp: boolean; avif: boolean };
  barcodeDetector: boolean;
  compressionStream: boolean;
  webCrypto: boolean;
  wasmSimd: boolean;
  wasm64: boolean;
  crossOriginIsolated: boolean;
  ffmpegEncoders: string[];
}

const VIDEO_PROBE_SPECS: ReadonlyArray<{ codec: VideoCodec; codecString: string }> = [
  { codec: "h264", codecString: "avc1.4d002a" },
  { codec: "h265", codecString: "hvc1.1.6.L120.90" },
  { codec: "vp8", codecString: "vp8" },
  { codec: "vp9", codecString: "vp09.00.31.08" },
  { codec: "av1", codecString: "av01.0.05M.08" },
];

const AUDIO_PROBE_SPECS: ReadonlyArray<{
  key: keyof AudioCodecProbeInfo;
  codecString: string;
}> = [
  { key: "aac", codecString: "mp4a.40.2" },
  { key: "opus", codecString: "opus" },
  { key: "flac", codecString: "flac" },
  { key: "pcm", codecString: "pcm-s16" },
];

let _cachedReport: HardwareCapabilityReport | null = null;
let _pendingProbe: Promise<HardwareCapabilityReport> | null = null;
let _detectedFfmpegEncoders: Set<string> = new Set();
const _reportListeners = new Set<(report: HardwareCapabilityReport | null) => void>();

function notifyHardwareListeners(): void {
  for (const listener of _reportListeners) {
    try {
      listener(_cachedReport);
    } catch {
      /* ignore listener errors */
    }
  }
}

/** Subscribe to hardware capability report updates (including FFmpeg encoder discovery). */
export function onHardwareCapabilitiesChange(
  listener: (report: HardwareCapabilityReport | null) => void,
): () => void {
  _reportListeners.add(listener);
  return () => {
    _reportListeners.delete(listener);
  };
}

/** Record the encoder names discovered from FFmpeg's `-hide_banner -encoders` output. */
export function setDetectedFfmpegEncoders(encoders: Iterable<string>): void {
  _detectedFfmpegEncoders = new Set(encoders);
  if (_cachedReport) {
    _cachedReport = {
      ..._cachedReport,
      ffmpegEncoders: [..._detectedFfmpegEncoders].sort((a, b) => a.localeCompare(b)),
    };
    notifyHardwareListeners();
  }
}

/** Return cached FFmpeg encoder names (empty until FFmpeg has been initialized). */
export function getDetectedFfmpegEncoders(): string[] {
  return [..._detectedFfmpegEncoders].sort((a, b) => a.localeCompare(b));
}

export function clearDetectedFfmpegEncoders(): void {
  _detectedFfmpegEncoders = new Set();
  if (_cachedReport) {
    _cachedReport = { ..._cachedReport, ffmpegEncoders: [] };
    notifyHardwareListeners();
  }
}

/** Reset cached capability report (for tests or after GPU/device changes). */
export function resetHardwareProbeCache(): void {
  _cachedReport = null;
  _pendingProbe = null;
}

/** Return the cached report synchronously if already probed, otherwise null. */
export function getCachedHardwareCapabilities(): HardwareCapabilityReport | null {
  return _cachedReport;
}

function tierFromFlags(hw: boolean, sw: boolean): AccelerationTier {
  if (hw) return "hardware";
  if (sw) return "software";
  return "unavailable";
}

interface GpuAdapterProbeLike {
  isFallbackAdapter?: boolean;
  features?: { has?: (name: string) => boolean };
  limits?: {
    maxStorageBufferBindingSize?: number;
    maxTextureDimension2D?: number;
  };
  info?: {
    vendor?: string;
    architecture?: string;
    isFallbackAdapter?: boolean;
  };
}

async function probeWebGpuAdapter(): Promise<WebGpuProbeInfo> {
  const empty: WebGpuProbeInfo = {
    apiPresent: false,
    adapterAvailable: false,
    isFallbackAdapter: false,
    shaderF16: false,
    subgroups: false,
    maxStorageBufferBytes: 0,
    maxTextureDim2D: 0,
    vendor: null,
    architecture: null,
  };
  const nav = typeof navigator !== "undefined" ? (navigator as unknown as {
    gpu?: { requestAdapter?: (opts?: { powerPreference?: string }) => Promise<GpuAdapterProbeLike | null> };
  }) : null;
  if (!nav?.gpu || typeof nav.gpu.requestAdapter !== "function") {
    return empty;
  }
  empty.apiPresent = true;
  try {
    const adapter = await nav.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) return empty;
    const isFallback = Boolean(
      adapter.isFallbackAdapter ?? adapter.info?.isFallbackAdapter ?? false,
    );
    return {
      apiPresent: true,
      adapterAvailable: true,
      isFallbackAdapter: isFallback,
      shaderF16: Boolean(adapter.features?.has?.("shader-f16")),
      subgroups: Boolean(adapter.features?.has?.("subgroups")),
      maxStorageBufferBytes: Number(adapter.limits?.maxStorageBufferBindingSize ?? 0),
      maxTextureDim2D: Number(adapter.limits?.maxTextureDimension2D ?? 0),
      vendor: adapter.info?.vendor ?? null,
      architecture: adapter.info?.architecture ?? null,
    };
  } catch {
    return empty;
  }
}

function probeWebGL2Info(): { available: boolean; renderer: string | null } {
  try {
    const gl = getSharedWebGL2Context();
    if (!gl) return { available: false, renderer: null };
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = ext
      ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL))
      : null;
    return { available: true, renderer };
  } catch {
    return { available: false, renderer: null };
  }
}

function supportsAvifCanvasEncode(): boolean {
  if (typeof document === "undefined") return false;
  try {
    const c = document.createElement("canvas");
    c.width = 1;
    c.height = 1;
    return c.toDataURL("image/avif").startsWith("data:image/avif");
  } catch {
    return false;
  }
}

async function probeVideoEncoderSupport(
  codecString: string,
  hardwareAcceleration: "prefer-hardware" | "prefer-software",
): Promise<boolean> {
  const ve = (globalThis as unknown as {
    VideoEncoder?: { isConfigSupported?: (cfg: Record<string, unknown>) => Promise<{ supported?: boolean }> };
  }).VideoEncoder;
  if (!ve || typeof ve.isConfigSupported !== "function") return false;
  try {
    const res = await ve.isConfigSupported({
      codec: codecString,
      width: 1280,
      height: 720,
      bitrate: 2_500_000,
      framerate: 30,
      hardwareAcceleration,
    });
    return Boolean(res?.supported);
  } catch {
    return false;
  }
}

async function probeVideoDecoderSupport(
  codecString: string,
  hardwareAcceleration: "prefer-hardware" | "prefer-software",
): Promise<boolean> {
  const vd = (globalThis as unknown as {
    VideoDecoder?: { isConfigSupported?: (cfg: Record<string, unknown>) => Promise<{ supported?: boolean }> };
  }).VideoDecoder;
  if (!vd || typeof vd.isConfigSupported !== "function") return false;
  try {
    const res = await vd.isConfigSupported({
      codec: codecString,
      codedWidth: 1280,
      codedHeight: 720,
      hardwareAcceleration,
    });
    return Boolean(res?.supported);
  } catch {
    return false;
  }
}

async function probeAudioEncoderSupport(codecString: string): Promise<boolean> {
  const ae = (globalThis as unknown as {
    AudioEncoder?: { isConfigSupported?: (cfg: Record<string, unknown>) => Promise<{ supported?: boolean }> };
  }).AudioEncoder;
  if (!ae || typeof ae.isConfigSupported !== "function") return false;
  try {
    const cfg: Record<string, unknown> = {
      codec: codecString,
      sampleRate: 48_000,
      numberOfChannels: 2,
    };
    if (codecString !== "flac" && codecString !== "pcm-s16") {
      cfg.bitrate = 128_000;
    }
    const res = await ae.isConfigSupported(cfg);
    return Boolean(res?.supported);
  } catch {
    return false;
  }
}

async function probeImageDecoderSupport(): Promise<HardwareCapabilityReport["imageDecoder"]> {
  const id = (globalThis as {
    ImageDecoder?: { isTypeSupported?: (mime: string) => Promise<boolean> };
  }).ImageDecoder;
  if (!id || typeof id.isTypeSupported !== "function") {
    return { apiPresent: false, gif: false, avif: false, webp: false };
  }
  const check = async (mime: string) => {
    try {
      return Boolean(await id.isTypeSupported!(mime));
    } catch {
      return false;
    }
  };
  const [gif, avif, webp] = await Promise.all([
    check("image/gif"),
    check("image/avif"),
    check("image/webp"),
  ]);
  return { apiPresent: true, gif, avif, webp };
}

/**
 * Run (or reuse) the full zero-network hardware & codec capability probe.
 * Failures in individual sub-probes degrade cleanly to `false` / `"unavailable"`.
 */
export async function probeHardwareCapabilities(
  forceRefresh = false,
): Promise<HardwareCapabilityReport> {
  if (!forceRefresh && _cachedReport) return _cachedReport;
  if (!forceRefresh && _pendingProbe) return _pendingProbe;

  const task = (async (): Promise<HardwareCapabilityReport> => {
    const g = globalThis as Record<string, unknown>;
    const [webgpu, videoCodecs, audioEntries, imageDecoder] = await Promise.all([
      probeWebGpuAdapter(),
      Promise.all(
        VIDEO_PROBE_SPECS.map(async ({ codec, codecString }): Promise<CodecProbeEntry> => {
          const [hwEncode, swEncode, hwDecode, swDecode] = await Promise.all([
            probeVideoEncoderSupport(codecString, "prefer-hardware"),
            probeVideoEncoderSupport(codecString, "prefer-software"),
            probeVideoDecoderSupport(codecString, "prefer-hardware"),
            probeVideoDecoderSupport(codecString, "prefer-software"),
          ]);
          return {
            codec,
            codecString,
            hwEncode,
            swEncode,
            hwDecode,
            swDecode,
            encodeTier: tierFromFlags(hwEncode, swEncode),
            decodeTier: tierFromFlags(hwDecode, swDecode),
          };
        }),
      ),
      Promise.all(
        AUDIO_PROBE_SPECS.map(async ({ key, codecString }) => [
          key,
          await probeAudioEncoderSupport(codecString),
        ] as const),
      ),
      probeImageDecoderSupport(),
    ]);

    const audioCodecs: AudioCodecProbeInfo = {
      aac: false,
      opus: false,
      flac: false,
      pcm: false,
    };
    for (const [k, ok] of audioEntries) audioCodecs[k] = ok;

    const report: HardwareCapabilityReport = {
      probedAt: Date.now(),
      webgpu,
      webgl2: probeWebGL2Info(),
      videoCodecs,
      audioCodecs,
      imageDecoder,
      imageEncoderCanvas: {
        webp: supportsWebpCanvasEncode(),
        avif: supportsAvifCanvasEncode(),
      },
      barcodeDetector: typeof g.BarcodeDetector === "function",
      compressionStream:
        typeof g.CompressionStream === "function" &&
        typeof g.DecompressionStream === "function",
      webCrypto: Boolean(
        typeof g.crypto === "object" &&
          g.crypto !== null &&
          typeof (g.crypto as { subtle?: { digest?: unknown } }).subtle?.digest === "function",
      ),
      wasmSimd: supportsWasmSimd(),
      wasm64: supportsWasm64(),
      crossOriginIsolated: Boolean(g.crossOriginIsolated),
      ffmpegEncoders: getDetectedFfmpegEncoders(),
    };
    _cachedReport = report;
    notifyHardwareListeners();
    return report;
  })();

  _pendingProbe = task;
  try {
    return await task;
  } finally {
    if (_pendingProbe === task) _pendingProbe = null;
  }
}

/** Convenience lookup for a single video codec's probed acceleration entry. */
export function findVideoCodecProbe(
  report: HardwareCapabilityReport | null,
  codec: VideoCodec,
): CodecProbeEntry | null {
  return report?.videoCodecs.find((c) => c.codec === codec) ?? null;
}

/** Format a compact human label for a video codec's probed encoding route. */
export function formatCodecAccelBadge(
  entry: CodecProbeEntry | null,
  ffmpegEncoders?: readonly string[],
): string {
  if (!entry) return "Probing…";
  if (entry.hwEncode) return "WebCodecs (HW pref)";
  if (entry.swEncode) return "WebCodecs (SW pref)";
  if (entry.codec === "av1") {
    const encList = ffmpegEncoders ?? _cachedReport?.ffmpegEncoders ?? [];
    if (
      encList.includes("libsvtav1") ||
      encList.includes("libaom-av1") ||
      encList.includes("librav1e")
    ) {
      return "FFmpeg AV1 WASM";
    }
    if (encList.length > 0) {
      return "Rust WASM rav1e";
    }
    return "FFmpeg / Rust AV1";
  }
  return "FFmpeg WASM";
}
