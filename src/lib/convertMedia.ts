/**
 * convertMedia.ts — video/audio *format* conversion for the Convert page.
 *
 * This is deliberately separate from compressVideo.ts / compressAudio.ts:
 * those optimise for smallest file size at acceptable quality, hardcode
 * MP4 as the only video output container, and expose a lot of size/bitrate
 * controls that don't make sense for a "just change the container/codec"
 * tool. convertVideo() here is container-aware (mp4/webm/mov/mkv/avi/gif)
 * and defaults to a near-lossless quality tier instead of an aggressive
 * compression tier. Audio conversion is already fully format-parameterised
 * in compressAudio.ts, so it's reused directly with a high-quality bitrate.
 */
import {
  getFFmpeg,
  ffMountInput,
  ffHasMT,
  ffJob,
  setProgressHandler,
  ffExec,
  isFFmpegInstanceLive,
  pickFfmpegAv1Encoder,
} from "./ffmpeg";
import { acquireWakeLock } from "./wakeLock";
import { resolveExecutionProfile } from "./settings";
import { tryVideoViaWebCodecs, webCodecsFallbackWarningFor } from "./webcodecsVideo";
import { tryAv1ViaRustWasm } from "./av1WasmVideo";
import {
  isAbortError,
  throwIfAborted,
  type AudioFormat,
  type CompressOptions,
  type EngineWarning,
  type VideoCodec,
} from "./types";

export type VideoContainer = "mp4" | "webm" | "mov" | "mkv" | "avi" | "gif";

export const VIDEO_CODECS_BY_CONTAINER: Record<VideoContainer, readonly VideoCodec[]> = {
  mp4: ["h264", "h265", "av1"],
  webm: ["vp9", "vp8", "av1"],
  mov: ["h264", "h265"],
  mkv: ["h264", "h265", "vp9", "av1"],
  avi: [],
  gif: [],
};

export function isSupportedVideoCodec(
  target: VideoContainer,
  codec?: VideoCodec,
): boolean {
  if (!codec) return true;
  const supported = VIDEO_CODECS_BY_CONTAINER[target];
  return (supported as readonly string[]).includes(codec);
}

export interface ConvertVideoOptions {
  crf?: number; // 18 (visually lossless), 23 (balanced), 28 (small file)
  codec?: VideoCodec;
  resolution?: "original" | "1080p" | "720p" | "480p";
  fps?: number; // 0 (original), 60, 30, 24
  muteAudio?: boolean;
  fastStart?: boolean;
  stripMetadata?: boolean;
  audioBitrate?: string; // "320k", "192k", "128k", "96k"
  trimStartSec?: number;
  trimEndSec?: number;
  signal?: AbortSignal;
}

const VIDEO_MIME: Record<VideoContainer, string> = {
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  gif: "image/gif",
};

export interface ConvertResult {
  blob: Blob;
  originalSize: number;
  convertedSize: number;
  format: string;
  warnings?: EngineWarning[];
}

function buildVideoEngineOptions(
  target: "mp4" | "webm",
  codec: VideoCodec,
  options?: ConvertVideoOptions,
  extra?: Partial<CompressOptions>,
): CompressOptions {
  const crf = options?.crf ?? (target === "webm" ? 24 : 18);
  const quality = Math.max(0.01, Math.min(0.99, 1 - (crf - 18) / 17));
  const maxHeight =
    options?.resolution === "1080p"
      ? 1080
      : options?.resolution === "720p"
        ? 720
        : options?.resolution === "480p"
          ? 480
          : undefined;
  return {
    videoCodec: codec,
    videoContainer: target,
    quality,
    ...(maxHeight ? { maxHeight } : {}),
    ...(options?.fps && options.fps > 0 ? { fps: options.fps } : {}),
    ...(options?.muteAudio ? { muteAudio: true } : {}),
    ...(typeof options?.trimStartSec === "number" && options.trimStartSec > 0
      ? { trimStartSec: options.trimStartSec }
      : {}),
    ...(typeof options?.trimEndSec === "number" &&
    options.trimEndSec > (options.trimStartSec ?? 0)
      ? { trimEndSec: options.trimEndSec }
      : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
    ...extra,
  };
}

export async function convertVideo(
  file: File,
  target: VideoContainer,
  options?: ConvertVideoOptions,
  onProgress?: (pct: number) => void,
): Promise<ConvertResult> {
  if (target !== "gif" && target !== "avi" && !isSupportedVideoCodec(target, options?.codec)) {
    throw new Error(
      `Video codec "${options?.codec}" is not supported for ${target.toUpperCase()} output.`,
    );
  }
  const parsedAudioBitrateKbps = options?.audioBitrate
    ? Number(options.audioBitrate.replace(/k$/i, ""))
    : undefined;
  const hasValidAudioBitrate =
    parsedAudioBitrateKbps === undefined ||
    (Number.isFinite(parsedAudioBitrateKbps) && parsedAudioBitrateKbps > 0);

  const releaseWake = await acquireWakeLock();
  let webcodecsFallbackWarning: EngineWarning | null = null;
  try {
    throwIfAborted(options?.signal);
    // Fast path via WebCodecs + Mediabunny for simple MP4/WebM requests (now including scale/fps/mute/trim)
    const canTryWebCodecs =
      (target === "mp4" || target === "webm") &&
      !(target === "mp4" && options?.fastStart === false) &&
      !options?.stripMetadata &&
      hasValidAudioBitrate;
    if (canTryWebCodecs) {
      const requestedCodec: VideoCodec =
        options?.codec ?? (target === "webm" ? "vp9" : "h264");
      const compatible =
        (target === "mp4" &&
          (requestedCodec === "h264" || requestedCodec === "h265" || requestedCodec === "av1")) ||
        (target === "webm" &&
          (requestedCodec === "vp9" || requestedCodec === "vp8" || requestedCodec === "av1"));
      if (compatible) {
        try {
          const attempt = await tryVideoViaWebCodecs(
            file,
            buildVideoEngineOptions(target, requestedCodec, options, {
              videoPreset: "fast",
              ...(parsedAudioBitrateKbps !== undefined
                ? { audioBitrate: parsedAudioBitrateKbps }
                : {}),
            }),
            onProgress,
          );
          if (attempt.status === "ok") {
            const native = attempt.result;
            return {
              blob: native.blob,
              originalSize: file.size,
              convertedSize: native.compressedSize,
              format: native.format,
              ...(native.warnings ? { warnings: native.warnings } : {}),
            };
          }
          webcodecsFallbackWarning = webCodecsFallbackWarningFor(attempt, "converted");
        } catch (err) {
          if (isAbortError(err)) throw err;
          throwIfAborted(options?.signal);
          webcodecsFallbackWarning = {
            code: "webcodecs-fallback",
            engine: "video",
            severity: "warn",
            message: "WebCodecs conversion failed; fell back to FFmpeg.wasm.",
            detail: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }

    throwIfAborted(options?.signal);
    let res: ConvertResult;
    try {
      res = await ffJob(async () => {
        throwIfAborted(options?.signal);
        return runConvertVideo(file, target, options, onProgress);
      });
    } catch (err) {
      if (isAbortError(err)) throw err;
      throwIfAborted(options?.signal);
      if (
        (target === "mp4" || target === "webm") &&
        !(target === "mp4" && options?.fastStart === false) &&
        options?.codec === "av1" &&
        err instanceof Error &&
        /AV1 encoder is not available/i.test(err.message)
      ) {
        const rustAv1 = await tryAv1ViaRustWasm(
          file,
          buildVideoEngineOptions(target, "av1", options),
          onProgress,
          { rejectIfHasAudio: true },
        );
        if (rustAv1) {
          return {
            blob: rustAv1.blob,
            originalSize: file.size,
            convertedSize: rustAv1.compressedSize,
            format: rustAv1.format,
            ...(rustAv1.warnings ? { warnings: rustAv1.warnings } : {}),
          };
        }
      }
      throw err;
    }
    throwIfAborted(options?.signal);
    if (webcodecsFallbackWarning) {
      res.warnings = [...(res.warnings ?? []), webcodecsFallbackWarning];
    }
    return res;
  } finally {
    await releaseWake();
  }
}

async function runConvertVideo(
  file: File,
  target: VideoContainer,
  options?: ConvertVideoOptions,
  onProgress?: (pct: number) => void,
): Promise<ConvertResult> {
  const signal = options?.signal;
  throwIfAborted(signal);
  const ff = (await getFFmpeg()) as any;
  throwIfAborted(signal);
  onProgress?.(4);
  setProgressHandler(ff, ({ progress }) =>
    onProgress?.(4 + Math.round(progress * 90)),
  );

  const mounted = await ffMountInput(ff, file, "cvin");
  const inN = mounted.inputPath;

  let outN: string;
  let fmtLabel: string;

  const trimArgs: string[] = [];
  if (typeof options?.trimStartSec === "number" && Number.isFinite(options.trimStartSec) && options.trimStartSec > 0) {
    trimArgs.push("-ss", String(options.trimStartSec));
  }
  if (
    typeof options?.trimEndSec === "number" &&
    Number.isFinite(options.trimEndSec) &&
    options.trimEndSec > (options.trimStartSec ?? 0)
  ) {
    trimArgs.push("-to", String(options.trimEndSec));
  }

  try {
    throwIfAborted(signal);
    if (target === "gif") {
      outN = "cvout.gif";
      const fps = options?.fps && options.fps > 0 ? options.fps : 12;
      const scale = options?.resolution === "480p" ? 480 : 720;
      await ffExec(
        ff,
        [
          ...trimArgs,
          "-i",
          inN,
          "-vf",
          `fps=${fps},scale=${scale}:-1:flags=lanczos,palettegen=max_colors=192:stats_mode=diff`,
          "-y",
          "cvpalette.png",
        ],
        "build the GIF colour palette",
        signal,
      );
      await ffExec(
        ff,
        [
          ...trimArgs,
          "-i",
          inN,
          "-i",
          "cvpalette.png",
          "-lavfi",
          `fps=${fps},scale=${scale}:-1:flags=lanczos,paletteuse=dither=bayer:bayer_scale=5`,
          "-y",
          outN,
        ],
        "convert the video to GIF",
        signal,
      );
      await ff.deleteFile("cvpalette.png").catch(() => {});
      fmtLabel = `GIF · ${fps}fps/${scale}px`;
    } else {
      outN = `cvout.${target}`;
      const args: string[] = [...trimArgs, "-i", inN];

      // Video filters: scaling (always produce even width & height for yuv420p) and fps
      const vf: string[] = [];
      if (options?.resolution === "1080p") vf.push("scale=-2:'trunc(min(1080,ih)/2)*2'");
      else if (options?.resolution === "720p") vf.push("scale=-2:'trunc(min(720,ih)/2)*2'");
      else if (options?.resolution === "480p") vf.push("scale=-2:'trunc(min(480,ih)/2)*2'");
      else if (target !== "webm") vf.push("pad=ceil(iw/2)*2:ceil(ih/2)*2");

      if (options?.fps && options.fps > 0) {
        args.push("-r", String(options.fps));
      }

      if (vf.length > 0) {
        args.push("-vf", vf.join(","));
      }

      if (options?.stripMetadata) {
        args.push("-map_metadata", "-1");
      }

      const crfVal = String(options?.crf ?? (target === "webm" ? 24 : 18));
      const aBitrate = options?.audioBitrate ?? "192k";
      const requestedCodec = options?.codec;
      const execProfile = resolveExecutionProfile();
      const ffPreset = execProfile.ffmpegFallbackPreset;
      let codecTag = "";

      if (target === "webm") {
        if (requestedCodec === "av1") {
          const av1Enc = await pickFfmpegAv1Encoder(ff);
          if (!av1Enc) {
            throw new Error(
              "AV1 encoder is not available in the loaded FFmpeg.wasm core. Use a WebCodecs AV1-capable browser or switch to VP9.",
            );
          }
          args.push("-c:v", av1Enc, "-crf", crfVal, "-b:v", "0");
          if (av1Enc === "libaom-av1") args.push("-cpu-used", ffPreset === "ultrafast" ? "8" : "6", "-row-mt", "1");
          else if (av1Enc === "libsvtav1") args.push("-preset", ffPreset === "ultrafast" ? "10" : "7");
          codecTag = "AV1/Opus";
        } else if (requestedCodec === "vp8") {
          args.push("-c:v", "libvpx", "-crf", crfVal, "-b:v", "1M");
          codecTag = "VP8/Opus";
        } else {
          args.push(
            "-c:v",
            "libvpx-vp9",
            "-crf",
            crfVal,
            "-b:v",
            "0",
            "-speed",
            ffPreset === "ultrafast" ? "4" : ffPreset === "fast" ? "3" : "2",
            "-row-mt",
            "1",
          );
          if (ffPreset === "ultrafast") args.push("-deadline", "realtime");
          codecTag = "VP9/Opus";
        }
        if (options?.muteAudio) {
          args.push("-an");
        } else {
          args.push("-c:a", "libopus", "-b:a", aBitrate === "320k" ? "192k" : aBitrate);
        }
      } else if (target === "avi") {
        args.push(
          "-c:v",
          "mpeg4",
          "-qscale:v",
          "3",
        );
        codecTag = "MPEG-4/MP3";
        if (options?.muteAudio) {
          args.push("-an");
        } else {
          args.push("-c:a", "libmp3lame", "-b:a", aBitrate);
        }
      } else {
        // mp4 / mov / mkv
        if (requestedCodec === "av1") {
          const av1Enc = await pickFfmpegAv1Encoder(ff);
          if (!av1Enc) {
            throw new Error(
              "AV1 encoder is not available in the loaded FFmpeg.wasm core. Use a WebCodecs AV1-capable browser or switch to H.264/VP9.",
            );
          }
          args.push("-c:v", av1Enc, "-crf", crfVal, "-b:v", "0", "-pix_fmt", "yuv420p");
          if (av1Enc === "libaom-av1") args.push("-cpu-used", ffPreset === "ultrafast" ? "8" : "6", "-row-mt", "1");
          else if (av1Enc === "libsvtav1") args.push("-preset", ffPreset === "ultrafast" ? "10" : "7");
          codecTag = "AV1/AAC";
        } else if (requestedCodec === "h265") {
          args.push("-c:v", "libx265", "-crf", crfVal, "-preset", ffPreset, "-pix_fmt", "yuv420p");
          codecTag = "H.265/AAC";
        } else if (requestedCodec === "vp9" && target === "mkv") {
          args.push(
            "-c:v",
            "libvpx-vp9",
            "-crf",
            crfVal,
            "-b:v",
            "0",
            "-speed",
            ffPreset === "ultrafast" ? "4" : "3",
            "-row-mt",
            "1",
          );
          codecTag = "VP9/AAC";
        } else {
          args.push(
            "-c:v",
            "libx264",
            "-crf",
            crfVal,
            "-preset",
            ffPreset,
            "-pix_fmt",
            "yuv420p",
          );
          codecTag = "H.264/AAC";
        }
        if (options?.muteAudio) {
          args.push("-an");
        } else {
          args.push("-c:a", "aac", "-b:a", aBitrate);
        }
        if (target === "mp4" && options?.fastStart !== false) {
          args.push("-movflags", "+faststart");
        }
      }
      args.push("-y", outN);
      await ffExec(ff, args, "convert the video", signal);
      fmtLabel = `${target.toUpperCase()} · ${codecTag}`;
    }

    throwIfAborted(signal);
    const data = await ff.readFile(outN);
    throwIfAborted(signal);
    if (!data || data.byteLength === 0) {
      throw new Error("Video conversion produced empty output (0 bytes).");
    }
    const blob = new Blob([data], { type: VIDEO_MIME[target] });
    onProgress?.(100);
    return {
      blob,
      originalSize: file.size,
      convertedSize: blob.size,
      format: `${fmtLabel} · FFmpeg.wasm${ffHasMT() ? " MT" : ""}`,
    };
  } finally {
    await mounted.cleanup();
    // outN may not exist if exec threw before writing it — deleteFile
    // failures are already swallowed above per-file, this just covers the
    // success path's output file too.
    if (isFFmpegInstanceLive(ff)) {
      for (const n of [
        "cvpalette.png",
        "cvout.mp4",
        "cvout.webm",
        "cvout.mov",
        "cvout.mkv",
        "cvout.avi",
        "cvout.gif",
      ]) {
        await ff.deleteFile(n).catch(() => {});
      }
    }
  }
}

export interface ExtractAudioOptions {
  bitrateKbps?: number;
  trimStartSec?: number;
  trimEndSec?: number;
  stripMetadata?: boolean;
  signal?: AbortSignal;
}

const AUDIO_EXTRACT_SPEC: Record<
  AudioFormat,
  { ext: string; mime: string; codecArgs: (kbps: number) => string[] }
> = {
  mp3: { ext: "mp3", mime: "audio/mpeg", codecArgs: (k) => ["-c:a", "libmp3lame", "-b:a", `${k}k`] },
  aac: { ext: "m4a", mime: "audio/mp4", codecArgs: (k) => ["-c:a", "aac", "-b:a", `${k}k`, "-movflags", "+faststart"] },
  opus: { ext: "opus", mime: "audio/opus", codecArgs: (k) => ["-c:a", "libopus", "-b:a", `${Math.min(256, k)}k`] },
  ogg: { ext: "ogg", mime: "audio/ogg", codecArgs: (k) => ["-c:a", "libvorbis", "-b:a", `${k}k`] },
  flac: { ext: "flac", mime: "audio/flac", codecArgs: () => ["-c:a", "flac"] },
  wav: { ext: "wav", mime: "audio/wav", codecArgs: () => ["-c:a", "pcm_s16le"] },
};

/**
 * Extract the audio stream from any video file into MP3/AAC/Opus/OGG/FLAC/WAV via FFmpeg.wasm.
 */
export async function extractAudioFromVideo(
  file: File,
  targetFormat: AudioFormat,
  options?: ExtractAudioOptions,
  onProgress?: (pct: number) => void,
): Promise<ConvertResult> {
  const releaseWake = await acquireWakeLock();
  try {
    return await ffJob(async () => {
      const ff = (await getFFmpeg()) as any;
      onProgress?.(5);
      setProgressHandler(ff, ({ progress }) =>
        onProgress?.(5 + Math.round(progress * 90)),
      );
      const mounted = await ffMountInput(ff, file, "audex");
      const spec = AUDIO_EXTRACT_SPEC[targetFormat] ?? AUDIO_EXTRACT_SPEC.mp3;
      const outN = `audex_out.${spec.ext}`;
      try {
        const args: string[] = [];
        if (typeof options?.trimStartSec === "number" && options.trimStartSec > 0) {
          args.push("-ss", String(options.trimStartSec));
        }
        if (
          typeof options?.trimEndSec === "number" &&
          options.trimEndSec > (options.trimStartSec ?? 0)
        ) {
          args.push("-to", String(options.trimEndSec));
        }
        args.push("-i", mounted.inputPath, "-vn");
        if (options?.stripMetadata) args.push("-map_metadata", "-1");
        const kbps = Math.max(64, Math.min(320, Math.round(options?.bitrateKbps ?? 192)));
        args.push(...spec.codecArgs(kbps), "-y", outN);
        await ffExec(ff, args, `extract ${targetFormat.toUpperCase()} audio from video`, options?.signal);
        throwIfAborted(options?.signal);
        const data = await ff.readFile(outN);
        throwIfAborted(options?.signal);
        if (!data || data.byteLength === 0) {
          throw new Error("Audio extraction produced empty output (0 bytes).");
        }
        const blob = new Blob([data], { type: spec.mime });
        onProgress?.(100);
        return {
          blob,
          originalSize: file.size,
          convertedSize: blob.size,
          format: `${targetFormat.toUpperCase()} Audio · FFmpeg.wasm${ffHasMT() ? " MT" : ""}`,
        };
      } finally {
        await mounted.cleanup();
        await ff.deleteFile(outN).catch(() => {});
      }
    });
  } finally {
    await releaseWake();
  }
}
