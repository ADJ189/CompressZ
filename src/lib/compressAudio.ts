import type { CompressOptions, CompressResult, AudioFormat } from "./types";
import { getFFmpeg, ffMountInput, ffHasMT, ffJob, setProgressHandler, ffExec } from "./ffmpeg";
import { acquireWakeLock } from "./wakeLock";
import { resolveExecutionProfile } from "./settings";
import { audioFallbackWarningFor, tryAudioViaWebCodecs } from "./webcodecsAudio";
import { mergeWarnings } from "./warnings";

const DEFAULT_BITRATE: Record<AudioFormat, number> = {
  mp3: 192,
  aac: 160,
  ogg: 128,
  opus: 96,
  flac: 0,
  wav: 0,
};

const MIME_TYPE: Record<AudioFormat, string> = {
  mp3: "audio/mpeg",
  aac: "audio/mp4",
  ogg: "audio/ogg",
  opus: "audio/ogg; codecs=opus",
  flac: "audio/flac",
  wav: "audio/wav",
};

export async function compressAudio(
  file: File,
  options: CompressOptions,
  onProgress?: (pct: number) => void,
): Promise<CompressResult> {
  const attempt = await tryAudioViaWebCodecs(file, options, onProgress);
  if (attempt.status === "ok") return attempt.result;
  const warn = audioFallbackWarningFor(attempt);
  const res = await ffJob(() => runCompressAudio(file, options, onProgress));
  if (warn) {
    const merged = mergeWarnings(res.warnings, [warn]);
    return merged ? { ...res, warnings: merged } : res;
  }
  return res;
}

async function runCompressAudio(
  file: File,
  options: CompressOptions,
  onProgress?: (pct: number) => void,
): Promise<CompressResult> {
  const releaseWake = await acquireWakeLock();
  try {
    onProgress?.(2);
    const ff = (await getFFmpeg()) as any;
    onProgress?.(6);

    setProgressHandler(ff, ({ progress }) =>
      onProgress?.(6 + Math.round(progress * 88)),
    );

    const profile = resolveExecutionProfile();
    const isConstrained =
      profile.mode === "efficient" ||
      profile.resourceMode === "memory-saver" ||
      profile.browserProfile.formFactor === "mobile";
    const memfsThreshold = isConstrained ? 12 * 1024 * 1024 : undefined;

    if (options.audioPassthrough) {
      return await passthroughAudio(file, ff, options.stripMetadata, onProgress, memfsThreshold, options.signal);
    }

    const fmt = (options.audioFormat ?? "mp3") as AudioFormat;
    const br = options.audioBitrate ?? DEFAULT_BITRATE[fmt];
    const outN = `output.${fmt === "aac" ? "m4a" : fmt}`;

    const mounted = await ffMountInput(ff, file, "audin", memfsThreshold);
    try {
      const args: string[] = [
        ...(isConstrained ? ["-threads", "1"] : []),
        "-i",
        mounted.inputPath,
      ];

      switch (fmt) {
        case "mp3":
          args.push("-c:a", "libmp3lame", "-b:a", `${br}k`);
          break;
        case "aac":
          args.push("-c:a", "aac", "-b:a", `${br}k`, "-movflags", "+faststart");
          break;
        case "ogg":
          args.push("-c:a", "libvorbis", "-b:a", `${br}k`);
          break;
        case "opus":
          args.push(
            "-c:a",
            "libopus",
            "-b:a",
            `${br}k`,
            "-vbr",
            "on",
            "-compression_level",
            "10",
          );
          break;
        case "flac":
          args.push("-c:a", "flac", "-compression_level", "8");
          break;
        case "wav":
          args.push("-c:a", "pcm_s16le");
          break;
      }

      if (options.audioSampleRate)
        args.push("-ar", String(options.audioSampleRate));
      if (options.stripMetadata) args.push("-map_metadata", "-1");
      args.push("-vn", "-y", outN);

      let data: Uint8Array;
      try {
        await ffExec(ff, args, "compress the audio", options.signal);
        data = await ff.readFile(outN);
      } finally {
        await ff.deleteFile(outN).catch(() => {});
      }

      if (!data || data.byteLength === 0) {
        throw new Error("Audio compression produced empty output (0 bytes).");
      }
      const blob = new Blob([data as BlobPart], { type: MIME_TYPE[fmt] });
      onProgress?.(100);

      return {
        blob,
        originalSize: file.size,
        compressedSize: blob.size,
        compressionRatio: file.size / blob.size,
        format: `${fmt.toUpperCase()} · FFmpeg.wasm${ffHasMT() ? " MT" : ""}`,
      };
    } finally {
      await mounted.cleanup();
    }
  } finally {
    await releaseWake();
  }
}

// ── Passthrough (stream copy, no re-encode) ─────────────────────
async function passthroughAudio(
  file: File,
  ff: any,
  stripMetadata: boolean | undefined,
  onProgress?: (pct: number) => void,
  memfsThreshold?: number,
  signal?: AbortSignal,
): Promise<CompressResult> {
  const ext = file.name.match(/\.[^.]+$/)?.[0] ?? ".audio";
  const containerSafe = /\.(mkv|mka|m4a|mp4|mov|wav|flac|ogg|opus)$/i.test(ext);
  const outExt = containerSafe ? ext : ".mka";
  const outN = `output${outExt}`;

  const mounted = await ffMountInput(ff, file, "audpass", memfsThreshold);
  try {
    const args: string[] = ["-i", mounted.inputPath, "-map", "0:a", "-c:a", "copy"];
    if (stripMetadata) args.push("-map_metadata", "-1");
    args.push("-vn", "-y", outN);

    let data: Uint8Array;
    try {
      await ffExec(ff, args, "repackage the audio stream", signal);
      data = await ff.readFile(outN);
    } finally {
      await ff.deleteFile(outN).catch(() => {});
    }
    if (!data || data.byteLength === 0) {
      throw new Error("Audio stream copy produced empty output (0 bytes).");
    }

    const PASSTHROUGH_MIME: Record<string, string> = {
      ".mka": "audio/x-matroska",
      ".mkv": "video/x-matroska",
      ".m4a": "audio/mp4",
      ".mp4": "video/mp4",
      ".mov": "video/quicktime",
      ".wav": "audio/wav",
      ".flac": "audio/flac",
      ".ogg": "audio/ogg",
      ".opus": "audio/ogg; codecs=opus",
    };
    const mime = PASSTHROUGH_MIME[outExt.toLowerCase()] ?? "audio/x-matroska";
    const blob = new Blob([data as BlobPart], { type: mime });
    onProgress?.(100);

    return {
      blob,
      originalSize: file.size,
      compressedSize: blob.size,
      compressionRatio: file.size / blob.size,
      format: `Passthrough (${ext.slice(1).toUpperCase()} · stream copy, no re-encode)`,
    };
  } finally {
    await mounted.cleanup();
  }
}
