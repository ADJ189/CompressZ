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
/** Conservative bounds used when source channel count or sample rate cannot be parsed from headers. */
const CONSERVATIVE_MAX_CHANNELS = 8;
const CONSERVATIVE_MAX_SAMPLE_RATE = 96_000;

export interface AudioHeaderMeta {
  channels?: number;
  sampleRate?: number;
  duration?: number;
}

function readAscii(bytes: Uint8Array, offset: number, len: number): string {
  let out = "";
  for (let i = 0; i < len && offset + i < bytes.length; i++) {
    out += String.fromCharCode(bytes[offset + i]);
  }
  return out;
}

/**
 * Lightweight zero-dependency container header probe for WAV, FLAC, OGG (Opus/Vorbis),
 * and MPEG audio (MP3) to obtain channel count / sample rate before `decodeAudioData()`.
 */
export function parseAudioHeaderMeta(bytes: Uint8Array): AudioHeaderMeta | null {
  if (bytes.byteLength < 12) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // RIFF / WAVE
  if (readAscii(bytes, 0, 4) === "RIFF" && readAscii(bytes, 8, 4) === "WAVE") {
    let offset = 12;
    let channels: number | undefined;
    let sampleRate: number | undefined;
    let byteRate: number | undefined;
    let dataSize: number | undefined;
    while (offset + 8 <= bytes.byteLength) {
      const id = readAscii(bytes, offset, 4);
      const size = dv.getUint32(offset + 4, true);
      const body = offset + 8;
      if (id === "fmt " && size >= 16 && body + 16 <= bytes.byteLength) {
        channels = dv.getUint16(body + 2, true);
        sampleRate = dv.getUint32(body + 4, true);
        byteRate = dv.getUint32(body + 8, true);
      } else if (id === "data" && size !== 0xffffffff) {
        dataSize = size;
      }
      if (channels !== undefined && sampleRate !== undefined && dataSize !== undefined) break;
      const next = body + size + (size & 1);
      if (next <= offset) break;
      offset = next;
    }
    if (
      channels !== undefined &&
      channels >= 1 &&
      channels <= 64 &&
      sampleRate !== undefined &&
      sampleRate >= 1_000 &&
      sampleRate <= 768_000
    ) {
      const duration =
        dataSize !== undefined && byteRate && byteRate > 0
          ? dataSize / byteRate
          : undefined;
      return { channels, sampleRate, ...(duration && Number.isFinite(duration) ? { duration } : {}) };
    }
    return null;
  }

  // FLAC STREAMINFO
  if (readAscii(bytes, 0, 4) === "fLaC" && bytes.byteLength >= 42) {
    const blockType = bytes[4] & 0x7f;
    if (blockType === 0) {
      // Bytes 18..25: sampleRate (20 bits), channels-1 (3 bits), bps-1 (5 bits), totalSamples (36 bits)
      const sr = (bytes[18] << 12) | (bytes[19] << 4) | (bytes[20] >> 4);
      const ch = ((bytes[20] >> 1) & 0x07) + 1;
      const totalSamples =
        (bytes[21] & 0x0f) * 0x100000000 +
        (bytes[22] << 24 >>> 0) +
        (bytes[23] << 16) +
        (bytes[24] << 8) +
        bytes[25];
      if (sr > 0 && ch > 0) {
        const duration = totalSamples > 0 ? totalSamples / sr : undefined;
        return { channels: ch, sampleRate: sr, ...(duration ? { duration } : {}) };
      }
    }
    return null;
  }

  // OGG (OpusHead or Vorbis identification header)
  if (readAscii(bytes, 0, 4) === "OggS" && bytes.byteLength >= 28) {
    const segCount = bytes[26];
    const body = 27 + segCount;
    if (body + 19 <= bytes.byteLength && readAscii(bytes, body, 8) === "OpusHead") {
      const ch = bytes[body + 9];
      if (ch > 0) return { channels: ch, sampleRate: 48_000 };
    }
    if (body + 16 <= bytes.byteLength && bytes[body] === 0x01 && readAscii(bytes, body + 1, 6) === "vorbis") {
      const ch = bytes[body + 11];
      const sr = dv.getUint32(body + 12, true);
      if (ch > 0 && sr > 0) return { channels: ch, sampleRate: sr };
    }
    return null;
  }

  // MPEG Audio (MP3 Layer III), skipping optional ID3v2 header
  let mp3Off = 0;
  if (readAscii(bytes, 0, 3) === "ID3" && bytes.byteLength >= 10) {
    const tagSize =
      ((bytes[6] & 0x7f) << 21) |
      ((bytes[7] & 0x7f) << 14) |
      ((bytes[8] & 0x7f) << 7) |
      (bytes[9] & 0x7f);
    const hasFooter = (bytes[5] & 0x10) !== 0;
    mp3Off = 10 + tagSize + (hasFooter ? 10 : 0);
  }
  const mpeg1Rates = [44_100, 48_000, 32_000];
  const mpeg2Rates = [22_050, 24_000, 16_000];
  const mpeg25Rates = [11_025, 12_000, 8_000];
  const mpeg1BrL3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  const mpeg2BrL3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  const scanLimit = Math.min(bytes.byteLength - 4, mp3Off + 4096);
  for (let i = mp3Off; i < scanLimit; i++) {
    if (bytes[i] !== 0xff || (bytes[i + 1] & 0xe0) !== 0xe0) continue;
    const versionBits = (bytes[i + 1] >> 3) & 0x03;
    const layerBits = (bytes[i + 1] >> 1) & 0x03;
    const brIdx = (bytes[i + 2] >> 4) & 0x0f;
    const srIdx = (bytes[i + 2] >> 2) & 0x03;
    const padding = (bytes[i + 2] >> 1) & 0x01;
    // Require MPEG Layer III (layerBits === 1) with valid version/bitrate/sample-rate indices.
    if (versionBits === 1 || layerBits !== 1 || brIdx === 0 || brIdx === 15 || srIdx === 3) continue;
    const table = versionBits === 3 ? mpeg1Rates : versionBits === 2 ? mpeg2Rates : mpeg25Rates;
    const brTable = versionBits === 3 ? mpeg1BrL3 : mpeg2BrL3;
    const sampleRate = table[srIdx];
    const frameLen = Math.floor(((versionBits === 3 ? 144 : 72) * brTable[brIdx] * 1000) / sampleRate) + padding;
    if (frameLen < 24) continue;
    // Verify the next consecutive frame header when inside the probed window to reject false syncwords.
    const nextOff = i + frameLen;
    if (nextOff + 4 <= bytes.byteLength) {
      const nextOk =
        bytes[nextOff] === 0xff &&
        (bytes[nextOff + 1] & 0xe0) === 0xe0 &&
        ((bytes[nextOff + 1] >> 3) & 0x03) === versionBits &&
        ((bytes[nextOff + 1] >> 1) & 0x03) === layerBits &&
        ((bytes[nextOff + 2] >> 2) & 0x03) === srIdx;
      if (!nextOk) continue;
    } else {
      // Cannot confirm a second frame within the probed slice; fall back to conservative bounds.
      continue;
    }
    const chMode = (bytes[i + 3] >> 6) & 0x03;
    return {
      channels: chMode === 3 ? 1 : 2,
      sampleRate,
    };
  }

  return null;
}

/** Pure pre-decode WAV task allocation estimator (decoded PCM + optional resample + PCM16 WAV). */
export function estimateWavTaskBytes(
  durationSec: number,
  meta: AudioHeaderMeta | null,
  ctxSampleRate?: number,
  targetSampleRate?: number,
): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return Infinity;
  const channels =
    meta?.channels && meta.channels > 0 ? meta.channels : CONSERVATIVE_MAX_CHANNELS;
  const sourceRate =
    meta?.sampleRate && meta.sampleRate > 0 ? meta.sampleRate : CONSERVATIVE_MAX_SAMPLE_RATE;
  const validCtxRate = ctxSampleRate && ctxSampleRate > 0 ? ctxSampleRate : undefined;
  const decodeRate = Math.max(sourceRate, validCtxRate ?? 0);
  const resampleBaseRate = validCtxRate ?? decodeRate;
  const hasTargetRate = Boolean(targetSampleRate && targetSampleRate > 0);
  const needsResample = Boolean(
    hasTargetRate &&
      Math.round(targetSampleRate!) !== Math.round(resampleBaseRate),
  );
  const outRate = needsResample
    ? Math.round(targetSampleRate!)
    : hasTargetRate
      ? resampleBaseRate
      : decodeRate;
  const decodedBytes = durationSec * decodeRate * channels * 4;
  const resampleBytes = needsResample ? durationSec * outRate * channels * 4 : 0;
  const wavBytes = 44 + durationSec * outRate * channels * 2;
  return decodedBytes + resampleBytes + wavBytes;
}

/**
 * Pure pre-decode WAV safety guard. Fails closed whenever duration is missing/invalid
 * or the estimated allocation exceeds the 256 MiB per-task ceiling.
 */
export function evaluateWavPredecodeGuard(
  probedDuration: number | null,
  headerMeta: AudioHeaderMeta | null,
  ctxSampleRate?: number,
  targetSampleRate?: number,
): { allowed: true; estimatedBytes: number } | { allowed: false; reason: string } {
  if (probedDuration === null || !Number.isFinite(probedDuration) || probedDuration <= 0) {
    return {
      allowed: false,
      reason: "Could not determine audio duration before decode; routing to FFmpeg.wasm.",
    };
  }
  const estimatedBytes = estimateWavTaskBytes(
    probedDuration,
    headerMeta,
    ctxSampleRate,
    targetSampleRate,
  );
  if (!Number.isFinite(estimatedBytes) || estimatedBytes > MAX_WAV_TASK_BYTES) {
    return {
      allowed: false,
      reason: "Estimated decoded PCM allocation exceeds 256 MiB per-task cap; routing to FFmpeg.wasm.",
    };
  }
  return { allowed: true, estimatedBytes };
}

async function probeAudioHeaderMeta(file: File): Promise<AudioHeaderMeta | null> {
  try {
    const head = new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer());
    return parseAudioHeaderMeta(head);
  } catch {
    return null;
  }
}

function probeAudioDuration(file: File, signal?: AbortSignal): Promise<number | null> {
  if (signal?.aborted || typeof document === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const el = document.createElement("audio");
    el.preload = "metadata";
    let settled = false;
    const onAbort = () => finish(null);
    const finish = (d: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      el.onloadedmetadata = null;
      el.onerror = null;
      el.removeAttribute("src");
      try {
        el.load();
      } catch {
        /* ignore in minimal DOM environments */
      }
      URL.revokeObjectURL(url);
      resolve(d);
    };
    const timer = setTimeout(() => finish(null), 3_000);
    signal?.addEventListener("abort", onAbort, { once: true });
    el.onloadedmetadata = () => {
      finish(Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null);
    };
    el.onerror = () => finish(null);
    el.src = url;
  });
}

const WAV_STRUCTURAL_CHUNKS = new Set(["fmt ", "data", "fact"]);

/**
 * Returns `true` only when `file` is a well-formed RIFF/WAVE file containing
 * strictly structural audio chunks (`fmt `, `data`, `fact`) spanning the full
 * file length with no metadata chunks or trailing bytes. Fails closed (`false`).
 */
export async function hasVerifiedMetadataFreeWav(file: File): Promise<boolean> {
  if (file.size < 12) return false;
  try {
    const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    if (head.byteLength < 12) return false;
    if (readAscii(head, 0, 4) !== "RIFF" || readAscii(head, 8, 4) !== "WAVE") return false;
    const headView = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const riffSize = headView.getUint32(4, true);
    if (riffSize === 0xffffffff) return false;
    const riffEnd = 8 + riffSize;
    if (riffEnd !== file.size) return false;

    let offset = 12;
    let sawFmt = false;
    let sawData = false;
    let chunks = 0;
    while (offset + 8 <= riffEnd) {
      if (++chunks > 64) return false;
      const hdr = new Uint8Array(await file.slice(offset, offset + 8).arrayBuffer());
      if (hdr.byteLength < 8) return false;
      const id = readAscii(hdr, 0, 4);
      if (!WAV_STRUCTURAL_CHUNKS.has(id)) return false;
      const size = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength).getUint32(4, true);
      if (size === 0xffffffff) return false;
      if (id === "fmt ") sawFmt = true;
      else if (id === "data") sawData = true;
      const next = offset + 8 + size + (size & 1);
      if (next <= offset || next > riffEnd) return false;
      offset = next;
    }
    return offset === riffEnd && sawFmt && sawData;
  } catch {
    return false;
  }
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
  throwIfAborted(signal);
  if (!(await hasVerifiedMetadataFreeWav(file))) {
    return {
      status: "unavailable",
      reason: "Source may contain metadata tags that the native PCM16 WAV writer does not preserve; routing to FFmpeg.wasm.",
    };
  }
  throwIfAborted(signal);
  const AudioCtx = (globalThis as {
    AudioContext?: new (contextOptions?: AudioContextOptions) => AudioContext;
    webkitAudioContext?: new (contextOptions?: AudioContextOptions) => AudioContext;
  }).AudioContext ?? (globalThis as {
    webkitAudioContext?: new (contextOptions?: AudioContextOptions) => AudioContext;
  }).webkitAudioContext;
  if (!AudioCtx) {
    return { status: "unavailable", reason: "Browser does not expose Web Audio API." };
  }
  let ctx: AudioContext | null = null;
  try {
    throwIfAborted(signal);
    const [headerMeta, domDuration] = await Promise.all([
      probeAudioHeaderMeta(file),
      probeAudioDuration(file, signal),
    ]);
    throwIfAborted(signal);
    const probedDuration =
      domDuration !== null && headerMeta?.duration !== undefined
        ? Math.max(domDuration, headerMeta.duration)
        : domDuration ?? headerMeta?.duration ?? null;
    if (probedDuration === null || !Number.isFinite(probedDuration) || probedDuration <= 0) {
      return {
        status: "unavailable",
        reason: "Could not determine audio duration before decode; routing to FFmpeg.wasm.",
      };
    }
    const hasTargetRate = Boolean(targetSampleRate && targetSampleRate > 0);
    const sourceSampleRate =
      headerMeta?.sampleRate && headerMeta.sampleRate > 0
        ? Math.round(headerMeta.sampleRate)
        : undefined;
    if (!hasTargetRate && !sourceSampleRate) {
      return {
        status: "unavailable",
        reason: "Could not determine source sample rate before decode; routing to FFmpeg.wasm to preserve it.",
      };
    }
    if (!hasTargetRate && sourceSampleRate) {
      try {
        ctx = new AudioCtx({ sampleRate: sourceSampleRate });
      } catch {
        return {
          status: "unavailable",
          reason: `Browser AudioContext rejected source sample rate ${sourceSampleRate} Hz; routing to FFmpeg.wasm.`,
        };
      }
      if (Math.round(ctx.sampleRate) !== sourceSampleRate) {
        return {
          status: "unavailable",
          reason: `Browser AudioContext could not preserve source sample rate (${sourceSampleRate} Hz vs ${ctx.sampleRate} Hz); routing to FFmpeg.wasm.`,
        };
      }
    } else {
      ctx = new AudioCtx();
    }
    const guard = evaluateWavPredecodeGuard(
      probedDuration,
      headerMeta,
      ctx.sampleRate,
      targetSampleRate,
    );
    if (!guard.allowed) {
      return {
        status: "unavailable",
        reason: guard.reason,
      };
    }
    onProgress?.(10);
    const decoded = await ctx.decodeAudioData(await file.arrayBuffer());
    throwIfAborted(signal);
    if (!hasTargetRate && sourceSampleRate && Math.round(decoded.sampleRate) !== sourceSampleRate) {
      return {
        status: "unavailable",
        reason: `Decoded sample rate (${decoded.sampleRate} Hz) did not match source (${sourceSampleRate} Hz); routing to FFmpeg.wasm.`,
      };
    }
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
