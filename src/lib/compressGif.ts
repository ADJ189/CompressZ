import type { CompressOptions, CompressResult } from "./types";
import { getFFmpeg, ffMountInput, ffHasMT, ffJob, setProgressHandler, ffExec } from "./ffmpeg";
import { acquireWakeLock } from "./wakeLock";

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
    onProgress?.(2);
    const ff = (await getFFmpeg()) as any;
    onProgress?.(6);

    setProgressHandler(ff, ({ progress }) =>
      onProgress?.(6 + Math.round(progress * 85)),
    );

    // Two-pass palettegen/paletteuse re-reads input alongside MEMFS palette.png;
    // keep small GIFs (<16 MiB) in MEMFS and run filtergraph single-threaded so MT builds don't deadlock.
    const mounted = await ffMountInput(ff, file, "gifin", 16 * 1024 * 1024);
    const inN = mounted.inputPath;

    let blob: Blob;
    let fmt: string;

    try {
      if (options.gifToVideo) {
        const videoFilters: string[] = [];
        if (options.fps) videoFilters.push(`fps=${options.fps}`);
        if (options.maxWidth) {
          videoFilters.push(`scale='trunc(min(${options.maxWidth},iw)/2)*2':-2:flags=lanczos`);
        } else {
          videoFilters.push("scale=trunc(iw/2)*2:trunc(ih/2)*2");
        }
        await ffExec(
          ff,
          [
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
          ],
          "convert the GIF to WebM",
        );
        const d = await ff.readFile("output.webm");
        blob = new Blob([d], { type: "video/webm" });
        fmt = "WebM VP9 (from GIF)";
        await ff.deleteFile("output.webm").catch(() => {});
      } else {
        const q = options.quality ?? 0.82;
        const colors = Math.round(16 + q * 240);

        const scalePart = options.maxWidth
          ? `scale='min(${options.maxWidth},iw)':-1:flags=lanczos,`
          : "";
        const fpsPart = options.fps ? `fps=${options.fps},` : "";
        const pre = `${fpsPart}${scalePart}`;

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
        await ff.deleteFile("palette.png").catch(() => {});
        await ff.deleteFile("output.gif").catch(() => {});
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
