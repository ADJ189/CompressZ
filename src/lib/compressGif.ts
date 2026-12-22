import type { CompressOptions, CompressResult, VideoCodec } from "./types";
import { getFFmpeg, ffMountInput, ffHasMT, ffJob, setProgressHandler, ffExec, pickFfmpegAv1Encoder } from "./ffmpeg";
import { acquireWakeLock } from "./wakeLock";
import { resolveExecutionProfile } from "./settings";
import { loadMediabunny } from "./webcodecsVideo";
import { decodeGifRustWasm } from "./wasm/codecsWasm";

/**
 * Hardware-accelerated GIF → Video fast path using native `ImageDecoder`
 * (or Rust `decodeGifRustWasm` fallback) + WebCodecs `VideoEncoder` + Mediabunny.
 */
async function tryGifToVideoViaWebCodecs(
  file: File,
  options: CompressOptions,
  onProgress?: (pct: number) => void,
): Promise<CompressResult | null> {
  if (
    typeof VideoEncoder === "undefined" ||
    typeof VideoFrame === "undefined"
  ) {
    return null;
  }
  const codec: VideoCodec = options.videoCodec ?? "vp9";
  const isMp4 = codec === "h264" || codec === "h265" || (codec === "av1" && options.videoContainer !== "webm");
  const mbCodec = codec === "h264" ? "avc" : codec === "h265" ? "hevc" : codec;
  const mime = isMp4 ? "video/mp4" : "video/webm";

  const frames: Array<{ canvas: OffscreenCanvas | HTMLCanvasElement; durationUs: number }> = [];
  let width = 0;
  let height = 0;

  try {
    const idCtor = (globalThis as {
      ImageDecoder?: new (init: { data: BufferSource; type: string }) => {
        tracks: { ready: Promise<void>; selectedTrack: { frameCount: number } | null };
        decode(opts: { frameIndex: number }): Promise<{ image: VideoFrame & { duration?: number } }>;
        close(): void;
      };
    }).ImageDecoder;

    if (idCtor) {
      const buf = await file.arrayBuffer();
      const decoder = new idCtor({ data: buf, type: "image/gif" });
      try {
        await decoder.tracks.ready;
        const count = Math.min(600, decoder.tracks.selectedTrack?.frameCount ?? 0);
        for (let i = 0; i < count; i++) {
          const { image } = await decoder.decode({ frameIndex: i });
          if (i === 0) {
            width = image.displayWidth;
            height = image.displayHeight;
          }
          const evenW = Math.max(2, Math.floor((options.maxWidth ? Math.min(width, options.maxWidth) : width) / 2) * 2);
          const scale = evenW / Math.max(1, width);
          const evenH = Math.max(2, Math.floor((height * scale) / 2) * 2);
          const c = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(evenW, evenH) : document.createElement("canvas");
          c.width = evenW;
          c.height = evenH;
          const ctx = (c as HTMLCanvasElement).getContext("2d");
          if (ctx) ctx.drawImage(image as unknown as CanvasImageSource, 0, 0, evenW, evenH);
          const durUs = Math.max(16_667, image.duration || 100_000);
          image.close();
          frames.push({ canvas: c, durationUs: durUs });
          if (i % 8 === 0) onProgress?.(5 + Math.round((i / Math.max(1, count)) * 35));
        }
      } finally {
        decoder.close();
      }
    } else {
      const decoded = await decodeGifRustWasm(new Uint8Array(await file.arrayBuffer()));
      if (!decoded || decoded.frames.length === 0) return null;
      width = decoded.width;
      height = decoded.height;
      const evenW = Math.max(2, Math.floor((options.maxWidth ? Math.min(width, options.maxWidth) : width) / 2) * 2);
      const scale = evenW / Math.max(1, width);
      const evenH = Math.max(2, Math.floor((height * scale) / 2) * 2);
      for (let i = 0; i < decoded.frames.length; i++) {
        const srcC = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(width, height) : document.createElement("canvas");
        srcC.width = width;
        srcC.height = height;
        const sctx = (srcC as HTMLCanvasElement).getContext("2d");
        if (sctx) sctx.putImageData(new ImageData(new Uint8ClampedArray(decoded.frames[i]), width, height), 0, 0);
        const c = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(evenW, evenH) : document.createElement("canvas");
        c.width = evenW;
        c.height = evenH;
        const ctx = (c as HTMLCanvasElement).getContext("2d");
        if (ctx) ctx.drawImage(srcC as CanvasImageSource, 0, 0, evenW, evenH);
        srcC.width = 0;
        srcC.height = 0;
        frames.push({ canvas: c, durationUs: Math.max(16_667, (decoded.delaysMs[i] || 100) * 1000) });
      }
    }

    if (frames.length === 0) return null;
    const outW = frames[0].canvas.width;
    const outH = frames[0].canvas.height;
    const mb = await loadMediabunny();
    const canHw = await mb.canEncodeVideo(mbCodec, { width: outW, height: outH, hardwareAcceleration: "prefer-hardware" });
    const canAny = canHw || (await mb.canEncodeVideo(mbCodec, { width: outW, height: outH, hardwareAcceleration: "no-preference" }));
    if (!canAny || !mb.EncodedVideoPacketSource || !mb.EncodedPacket) return null;

    const format = isMp4 ? new mb.Mp4OutputFormat({ fastStart: "in-memory" }) : new mb.WebMOutputFormat();
    const output = new mb.Output({ format, target: new mb.BufferTarget() }) as {
      target: { buffer: ArrayBuffer | null };
      addVideoTrack?: (src: unknown) => void;
      start?: () => Promise<void>;
      finalize?: () => Promise<void>;
      cancel: () => Promise<void>;
    };
    if (typeof output.addVideoTrack !== "function" || typeof output.start !== "function" || typeof output.finalize !== "function") {
      return null;
    }

    const packetSource = new mb.EncodedVideoPacketSource(mbCodec);
    output.addVideoTrack(packetSource);
    await output.start();

    const codecStr =
      codec === "av1"
        ? "av01.0.04M.08"
        : codec === "h264"
          ? "avc1.4d002a"
          : codec === "h265"
            ? "hvc1.1.6.L120.90"
            : codec === "vp8"
              ? "vp8"
              : "vp09.00.31.08";
    const pendingAdds: Promise<void>[] = [];
    let encError: Error | null = null;
    const encoder = new VideoEncoder({
      output: (chunk, meta) => {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        const pkt = new mb.EncodedPacket!(
          data,
          chunk.type,
          chunk.timestamp / 1_000_000,
          (chunk.duration ?? 100_000) / 1_000_000,
        );
        pendingAdds.push(packetSource.add(pkt, meta));
      },
      error: (err) => {
        encError = err instanceof Error ? err : new Error(String(err));
      },
    });
    encoder.configure({
      codec: codecStr,
      width: outW,
      height: outH,
      bitrate: Math.max(250_000, Math.round(outW * outH * 1.5)),
      hardwareAcceleration: canHw ? "prefer-hardware" : "no-preference",
    });

    let tsUs = 0;
    for (let i = 0; i < frames.length; i++) {
      if (encError) throw encError;
      const vf = new VideoFrame(frames[i].canvas as unknown as CanvasImageSource, {
        timestamp: tsUs,
        duration: frames[i].durationUs,
      });
      encoder.encode(vf, { keyFrame: i === 0 || i % 30 === 0 });
      vf.close();
      tsUs += frames[i].durationUs;
      onProgress?.(40 + Math.round(((i + 1) / frames.length) * 50));
    }
    await encoder.flush();
    encoder.close();
    if (encError) throw encError;
    await Promise.all(pendingAdds);
    packetSource.close?.();
    await output.finalize();

    const buf = output.target.buffer;
    if (!buf || buf.byteLength === 0) return null;
    const blob = new Blob([buf], { type: mime });
    onProgress?.(100);
    return {
      blob,
      originalSize: file.size,
      compressedSize: blob.size,
      compressionRatio: file.size / Math.max(1, blob.size),
      format: `${codec.toUpperCase()} ${isMp4 ? "MP4" : "WebM"} (from GIF) · ${canHw ? "HW" : "SW"} WebCodecs`,
      width: outW,
      height: outH,
      duration: tsUs / 1_000_000,
    };
  } catch {
    return null;
  } finally {
    for (const f of frames) {
      f.canvas.width = 0;
      f.canvas.height = 0;
    }
  }
}

export async function compressGif(
  file: File,
  options: CompressOptions,
  onProgress?: (pct: number) => void,
): Promise<CompressResult> {
  if (options.gifToVideo) {
    const fast = await tryGifToVideoViaWebCodecs(file, options, onProgress);
    if (fast) return fast;
  }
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
        const requestedCodec: VideoCodec = options.videoCodec ?? "vp9";
        const useMp4 = requestedCodec === "h264" || requestedCodec === "h265" || (requestedCodec === "av1" && options.videoContainer !== "webm");
        const outName = useMp4 ? "output.mp4" : "output.webm";
        const videoFilters: string[] = [];
        if (options.fps) videoFilters.push(`fps=${options.fps}`);
        if (effectiveMaxWidth) {
          videoFilters.push(`scale='trunc(min(${effectiveMaxWidth},iw)/2)*2':-2:flags=lanczos`);
        } else {
          videoFilters.push("scale=trunc(iw/2)*2:trunc(ih/2)*2");
        }
        let vCodecArg = "libvpx-vp9";
        let labelCodec = "WebM VP9";
        if (requestedCodec === "av1") {
          const av1Enc = await pickFfmpegAv1Encoder(ff);
          if (av1Enc) {
            vCodecArg = av1Enc;
            labelCodec = useMp4 ? "MP4 AV1" : "WebM AV1";
          } else {
            vCodecArg = "libvpx-vp9";
            labelCodec = "WebM VP9";
          }
        } else if (requestedCodec === "h264") {
          vCodecArg = "libx264";
          labelCodec = "MP4 H.264";
        }
        const finalOutName = vCodecArg === "libvpx-vp9" ? "output.webm" : outName;
        const vidArgs = [
          ...(isConstrained ? ["-threads", "1"] : []),
          "-i",
          inN,
          "-c:v",
          vCodecArg,
          ...(vCodecArg === "libvpx-vp9" || vCodecArg === "libaom-av1" ? ["-b:v", "0", "-crf", "33"] : ["-crf", "26", "-pix_fmt", "yuv420p"]),
          "-vf",
          videoFilters.join(","),
          "-an",
          ...(finalOutName.endsWith(".webm") ? ["-loop", "0"] : ["-movflags", "+faststart"]),
          "-y",
          finalOutName,
        ];
        try {
          await ffExec(ff, vidArgs, "convert the GIF to video");
          const d = await ff.readFile(finalOutName);
          blob = new Blob([d], { type: finalOutName.endsWith(".mp4") ? "video/mp4" : "video/webm" });
          fmt = `${labelCodec} (from GIF)`;
        } finally {
          await ff.deleteFile(finalOutName).catch(() => {});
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
