/**
 * webcodecsAudio.ts — Capability-gated native WebCodecs + Mediabunny audio fast path.
 *
 * Avoids downloading the ~30 MB FFmpeg.wasm core for common AAC (`.m4a`), Opus
 * (WebM `.webm`), and PCM WAV conversions.
 * Unsupported formats (MP3, OGG/Vorbis, standalone FLAC) and edge cases return
 * `unsupported-request` or `unavailable` so `compressAudio.ts` falls back transparently to FFmpeg.wasm.
 */

import {
  isAbortError,
  throwIfAborted,
  type AudioFormat,
  type CompressOptions,
  type CompressResult,
  type EngineWarning,
} from "./types";
import { loadMediabunny } from "./webcodecsVideo";

export interface AudioWebCodecsRoute {
  format: AudioFormat;
  codec: "aac" | "opus" | "flac" | "pcm-s16";
  container: "mp4" | "webm" | "wav";
  mime: string;
}

const DEFAULT_BITRATE_KBPS: Record<AudioFormat, number> = {
  mp3: 192,
  aac: 160,
  ogg: 128,
  opus: 96,
  flac: 0,
  wav: 0,
};

const AUDIO_ROUTES: Partial<Record<AudioFormat, AudioWebCodecsRoute>> = {
  aac: { format: "aac", codec: "aac", container: "mp4", mime: "audio/mp4" },
  opus: { format: "opus", codec: "opus", container: "webm", mime: "audio/webm; codecs=opus" },
  wav: { format: "wav", codec: "pcm-s16", container: "wav", mime: "audio/wav" },
};

/** Pure decision helper: whether an audio request can take the native WebCodecs path. */
export function audioWebCodecsRouteFor(
  options: CompressOptions,
): AudioWebCodecsRoute | null {
  if (options.audioPassthrough) return null;
  if (options.stripMetadata) return null;
  const fmt = options.audioFormat ?? "mp3";
  return AUDIO_ROUTES[fmt] ?? null;
}

/**
 * Pure TypeScript RIFF/WAVE PCM16 encoder (interleaved Float32 channels -> `.wav` bytes).
 * Zero dependencies, safe in headless unit tests.
 */
export function encodePcm16Wav(
  channels: readonly Float32Array[],
  sampleRate: number,
): Uint8Array {
  const numChannels = Math.max(1, channels.length);
  const frameCount = channels[0]?.length ?? 0;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = Math.round(sampleRate) * blockAlign;
  const dataBytes = frameCount * blockAlign;
  const out = new ArrayBuffer(44 + dataBytes);
  const dv = new DataView(out);

  const writeAscii = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) dv.setUint8(offset + i, s.charCodeAt(i));
  };

  writeAscii(0, "RIFF");
  dv.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  dv.setUint32(16, 16, true); // PCM chunk size
  dv.setUint16(20, 1, true); // AudioFormat = PCM
  dv.setUint16(22, numChannels, true);
  dv.setUint32(24, Math.round(sampleRate), true);
  dv.setUint32(28, byteRate, true);
  dv.setUint16(32, blockAlign, true);
  dv.setUint16(34, 16, true); // BitsPerSample
  writeAscii(36, "data");
  dv.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < frameCount; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const sample = Math.max(-1, Math.min(1, channels[ch]?.[i] ?? 0));
      const int16 = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
      dv.setInt16(offset, Math.round(int16), true);
      offset += 2;
    }
  }
  return new Uint8Array(out);
}

export type AudioWebCodecsAttempt =
  | { status: "ok"; result: CompressResult }
  | { status: "unsupported-request" }
  | { status: "unavailable"; reason: string };

export function audioFallbackWarningFor(
  attempt: AudioWebCodecsAttempt,
): EngineWarning | null {
  if (attempt.status !== "unavailable") return null;
  return {
    code: "audio-webcodecs-fallback",
    engine: "audio",
    severity: "info",
    message: "Native WebCodecs audio encoding unavailable; used FFmpeg.wasm instead.",
    detail: attempt.reason,
  };
}

/** Audio Engine stated 256 MiB per-task allocation ceiling (decoded PCM + optional resample + WAV bytes). */
const MAX_WAV_TASK_BYTES = 256 * 1024 * 1024;
/** Conservative encoded-size threshold above which we defer directly to streaming FFmpeg.wasm. */
const MAX_WAV_PREDECODE_FILE_BYTES = 32 * 1024 * 1024;

function probeAudioDuration(file: File): Promise<number | null> {
  if (typeof document === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const el = document.createElement("audio");
    el.preload = "metadata";
    let settled = false;
    const finish = (d: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      el.onloadedmetadata = null;
      el.onerror = null;
      URL.revokeObjectURL(url);
      resolve(d);
    };
    const timer = setTimeout(() => finish(null), 3_000);
    el.onloadedmetadata = () => {
      finish(Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null);
    };
    el.onerror = () => finish(null);
    el.src = url;
  });
}

async function encodeWavViaWebAudio(
  file: File,
  targetSampleRate?: number,
  onProgress?: (pct: number) => void,
  signal?: AbortSignal,
): Promise<AudioWebCodecsAttempt> {
  if (file.size > MAX_WAV_PREDECODE_FILE_BYTES) {
    return {
      status: "unavailable",
      reason: "Audio file exceeds safe in-tab WAV decode limit; routing to FFmpeg.wasm.",
    };
  }
  const AudioCtx = (globalThis as {
    AudioContext?: new () => AudioContext;
    webkitAudioContext?: new () => AudioContext;
  }).AudioContext ?? (globalThis as { webkitAudioContext?: new () => AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    return { status: "unavailable", reason: "Browser does not expose Web Audio API." };
  }
  let ctx: AudioContext | null = null;
  try {
    throwIfAborted(signal);
    const probedDuration = await probeAudioDuration(file);
    throwIfAborted(signal);
    if (probedDuration !== null) {
      const estRate = Math.max(48_000, targetSampleRate && targetSampleRate > 0 ? targetSampleRate : 48_000);
      const bytesPerFrame = 2 * (targetSampleRate && targetSampleRate > 0 ? 10 : 6);
      if (probedDuration * estRate * bytesPerFrame > MAX_WAV_TASK_BYTES) {
        return {
          status: "unavailable",
          reason: "Estimated decoded PCM allocation exceeds 256 MiB per-task cap; routing to FFmpeg.wasm.",
        };
      }
    }
    ctx = new AudioCtx();
    onProgress?.(10);
    const decoded = await ctx.decodeAudioData(await file.arrayBuffer());
    throwIfAborted(signal);
    const decodedBytes = decoded.numberOfChannels * decoded.length * 4;
    const needsResample = Boolean(
      targetSampleRate &&
      targetSampleRate > 0 &&
      Math.round(targetSampleRate) !== Math.round(decoded.sampleRate),
    );
    const outRate = needsResample ? Math.round(targetSampleRate!) : decoded.sampleRate;
    const outFrames = needsResample
      ? Math.max(1, Math.ceil(decoded.duration * outRate))
      : decoded.length;
    const resampleBytes = needsResample ? decoded.numberOfChannels * outFrames * 4 : 0;
    const wavBytesEstimate = 44 + decoded.numberOfChannels * outFrames * 2;
    if (decodedBytes + resampleBytes + wavBytesEstimate > MAX_WAV_TASK_BYTES) {
      return {
        status: "unavailable",
        reason: "Decoded PCM and WAV output exceed 256 MiB per-task cap; routing to FFmpeg.wasm.",
      };
    }
    let buffer = decoded;
    if (needsResample && targetSampleRate) {
      const OfflineCtx = (globalThis as {
        OfflineAudioContext?: new (ch: number, len: number, sr: number) => OfflineAudioContext;
        webkitOfflineAudioContext?: new (ch: number, len: number, sr: number) => OfflineAudioContext;
      }).OfflineAudioContext ?? (globalThis as {
        webkitOfflineAudioContext?: new (ch: number, len: number, sr: number) => OfflineAudioContext;
      }).webkitOfflineAudioContext;
      if (!OfflineCtx) {
        return {
          status: "unavailable",
          reason: "Browser cannot resample audio to the requested sample rate without OfflineAudioContext.",
        };
      }
      const length = Math.max(1, Math.ceil(decoded.duration * targetSampleRate));
      const offline = new OfflineCtx(decoded.numberOfChannels, length, targetSampleRate);
      const src = offline.createBufferSource();
      src.buffer = decoded;
      src.connect(offline.destination);
      src.start(0);
      buffer = await offline.startRendering();
      throwIfAborted(signal);
    }
    onProgress?.(65);
    const channels: Float32Array[] = [];
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      channels.push(buffer.getChannelData(ch));
    }
    const wavBytes = encodePcm16Wav(channels, buffer.sampleRate);
    const blob = new Blob([wavBytes as BlobPart], { type: "audio/wav" });
    onProgress?.(100);
    return {
      status: "ok",
      result: {
        blob,
        originalSize: file.size,
        compressedSize: blob.size,
        compressionRatio: file.size / Math.max(1, blob.size),
        format: "WAV · Web Audio PCM16 (zero WASM)",
        duration: buffer.duration,
      },
    };
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) throw err;
    return {
      status: "unavailable",
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (ctx) await ctx.close().catch(() => {});
  }
}

/**
 * Attempt native audio transcoding via Web Audio (WAV) or WebCodecs + Mediabunny (AAC/Opus).
 */
export async function tryAudioViaWebCodecs(
  file: File,
  options: CompressOptions,
  onProgress?: (pct: number) => void,
): Promise<AudioWebCodecsAttempt> {
  throwIfAborted(options.signal);
  const route = audioWebCodecsRouteFor(options);
  if (!route) return { status: "unsupported-request" };

  if (route.container === "wav") {
    return encodeWavViaWebAudio(file, options.audioSampleRate, onProgress, options.signal);
  }

  if (
    typeof AudioEncoder === "undefined" ||
    typeof AudioDecoder === "undefined"
  ) {
    return {
      status: "unavailable",
      reason: "Browser does not expose WebCodecs AudioEncoder/AudioDecoder APIs.",
    };
  }

  let input: {
    canRead(): Promise<boolean>;
    getAudioTracks(): Promise<Array<{ canDecode(): Promise<boolean> }>>;
    dispose(): void;
  } | null = null;
  let output: { target: { buffer: ArrayBuffer | null }; cancel(): Promise<void> } | null = null;
  let conversion: {
    readonly isValid: boolean;
    onProgress: ((p: number) => void) | null;
    execute(): Promise<void>;
    cancel(): Promise<void>;
  } | null = null;
  let completed = false;

  try {
    const mb = await loadMediabunny();
    throwIfAborted(options.signal);
    input = new mb.Input({
      formats: mb.ALL_FORMATS,
      source: new mb.BlobSource(file),
    });
    if (!(await input.canRead())) {
      return { status: "unavailable", reason: "Input audio container could not be read by Mediabunny." };
    }
    const audioTracks = await input.getAudioTracks();
    if (audioTracks.length === 0 || !(await audioTracks[0].canDecode())) {
      return { status: "unavailable", reason: "Audio track missing or undecodable by WebCodecs." };
    }
    const bitrateKbps = options.audioBitrate ?? DEFAULT_BITRATE_KBPS[route.format];
    const quality = new mb.Quality({ bitrate: Math.max(16_000, Math.round(bitrateKbps * 1000)) });
    const probeCfg: Record<string, unknown> = { quality };
    if (options.audioSampleRate && options.audioSampleRate > 0) {
      probeCfg.sampleRate = Math.round(options.audioSampleRate);
    }
    if (!(await mb.canEncodeAudio(route.codec, probeCfg))) {
      return {
        status: "unavailable",
        reason: `Browser cannot encode ${route.codec.toUpperCase()} via WebCodecs.`,
      };
    }

    const format =
      route.container === "webm"
        ? new mb.WebMOutputFormat()
        : new mb.Mp4OutputFormat({ fastStart: "in-memory" });
    output = new mb.Output({ format, target: new mb.BufferTarget() });
    conversion = await mb.Conversion.init({
      input: input as Parameters<typeof mb.Conversion.init>[0]["input"],
      output,
      video: { discard: true },
      audio: {
        codec: route.codec,
        quality,
        ...(options.audioSampleRate ? { sampleRate: Math.round(options.audioSampleRate) } : {}),
      },
      tracks: "primary",
      copy: false,
    });
    if (!conversion.isValid) {
      return { status: "unavailable", reason: "Mediabunny rejected audio conversion configuration." };
    }

    onProgress?.(10);
    conversion.onProgress = (p) => onProgress?.(10 + Math.round(p * 85));
    const onAbort = () => {
      void conversion?.cancel().catch(() => {});
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      throwIfAborted(options.signal);
      await conversion.execute();
      throwIfAborted(options.signal);
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }

    const buf = output.target.buffer;
    if (!buf || buf.byteLength === 0) {
      return { status: "unavailable", reason: "Mediabunny produced an empty audio file." };
    }
    completed = true;
    const blob = new Blob([buf], { type: route.mime });
    onProgress?.(100);
    return {
      status: "ok",
      result: {
        blob,
        originalSize: file.size,
        compressedSize: blob.size,
        compressionRatio: file.size / Math.max(1, blob.size),
        format: `${route.format.toUpperCase()}${route.container === "webm" ? " (WebM)" : ""} · WebCodecs / Mediabunny`,
      },
    };
  } catch (err) {
    if (isAbortError(err) || options.signal?.aborted) throw err;
    return {
      status: "unavailable",
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (!completed) {
      try { await conversion?.cancel(); } catch { /* ignore */ }
      try { await output?.cancel(); } catch { /* ignore */ }
    }
    try { input?.dispose(); } catch { /* ignore */ }
  }
}
