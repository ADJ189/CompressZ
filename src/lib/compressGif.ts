import type { CompressOptions, CompressResult } from "./types";
import { getFFmpeg, ffMountInput, ffHasMT, ffJob, setProgressHandler, ffExec } from "./ffmpeg";
import { acquireWakeLock } from "./wakeLock";
import { resolveExecutionProfile } from "./settings";

export function compressGif(
  file: File,
  options: CompressOptions,
  onProgress?: (pct: number) => void,
): Promise<CompressResult> {
  return ffJob(() => runCompressGif(file, options, onProgress));
}

async function runCompressGif(
  file: File,
  options: CompressOptions,
  onProgress?: (pct: number) => void,
): Promise<CompressResult> {
  const releaseWake = await acquireWakeLock();
  try {
    const profile = resolveExecutionProfile();
    const isConstrained =
      profile.mode === "efficient" ||
      profile.resourceMode === "memory-saver" ||
      profile.browserProfile.formFactor === "mobile";
    const maxDimCap = Math.min(
      profile.maxDecodedImageDimension || profile.browserProfile.canvas.maxCanvasDim,
      profile.browserProfile.canvas.maxCanvasDim,
    );
    const effectiveMaxWidth = options.maxWidth
      ? Math.min(options.maxWidth, maxDimCap)
      : isConstrained
        ? Math.min(720, maxDimCap)
        : undefined;
    const memfsThreshold = isConstrained ? 8 * 1024 * 1024 : 16 * 1024 * 1024;

    onProgress?.(2);
    const ff = (await getFFmpeg()) as any;
    onProgress?.(6);

    setProgressHandler(ff, ({ progress }) =>
      onProgress?.(6 + Math.round(progress * 85)),
    );

    // Two-pass palettegen/paletteuse re-reads input alongside MEMFS palette.png;
    // keep small GIFs (<8/16 MiB) in MEMFS and run filtergraph single-threaded so MT builds don't deadlock.
    const mounted = await ffMountInput(ff, file, "gifin", memfsThreshold);
    const inN = mounted.inputPath;

    let blob: Blob;
    let fmt: string;

    try {
      if (options.gifToVideo) {
        const videoFilters: string[] = [];
        if (options.fps) videoFilters.push(`fps=${options.fps}`);
        if (effectiveMaxWidth) {
          videoFilters.push(`scale='trunc(min(${effectiveMaxWidth},iw)/2)*2':-2:flags=lanczos`);
        } else {
          videoFilters.push("scale=trunc(iw/2)*2:trunc(ih/2)*2");
        }
        const webmArgs = [
          ...(isConstrained ? ["-threads", "1"] : []),
          "-i",
          inN,
          "-c:v",
          "libvpx-vp9",
          "-b:v",
          "0",
          "-crf",
          "33",
          "-vf",
          videoFilters.join(","),
          "-an",
          "-loop",
          "0",
          "-y",
          "output.webm",
        ];
        try {
          await ffExec(ff, webmArgs, "convert the GIF to WebM");
          const d = await ff.readFile("output.webm");
          blob = new Blob([d], { type: "video/webm" });
          fmt = "WebM VP9 (from GIF)";
        } finally {
          await ff.deleteFile("output.webm").catch(() => {});
        }
      } else {
        const q = options.quality ?? 0.82;
        const colors = Math.round(16 + q * 240);

        const scalePart = effectiveMaxWidth
          ? `scale='min(${effectiveMaxWidth},iw)':-1:flags=lanczos,`
          : "";
        const fpsPart = options.fps ? `fps=${options.fps},` : "";
        const pre = `${fpsPart}${scalePart}`;

        try {
          await ffExec(
            ff,
            [
              "-threads",
              "1",
              "-filter_threads",
              "1",
              "-filter_complex_threads",
              "1",
              "-i",
              inN,
              "-vf",
              `${pre}palettegen=max_colors=${colors}:stats_mode=diff`,
              "-y",
              "palette.png",
            ],
            "build the GIF colour palette",
          );

          await ffExec(
            ff,
            [
              "-threads",
              "1",
              "-filter_threads",
              "1",
              "-filter_complex_threads",
              "1",
              "-i",
              inN,
              "-i",
              "palette.png",
              "-lavfi",
              `${pre}paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`,
              "-y",
              "output.gif",
            ],
            "optimise the GIF",
          );

          const d = await ff.readFile("output.gif");
          blob = new Blob([d], { type: "image/gif" });
          fmt = `GIF · ${colors} colours`;
        } finally {
          await ff.deleteFile("palette.png").catch(() => {});
          await ff.deleteFile("output.gif").catch(() => {});
        }
      }
    } finally {
      await mounted.cleanup();
    }

    onProgress?.(100);

    return {
      blob,
      originalSize: file.size,
      compressedSize: blob.size,
      compressionRatio: file.size / blob.size,
      format: `${fmt} · FFmpeg.wasm${ffHasMT() ? " MT" : ""}`,
    };
  } finally {
    await releaseWake();
  }
}
