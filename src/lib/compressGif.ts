import { isAbortError, throwIfAborted, type CompressOptions, type CompressResult, type EngineWarning, type VideoCodec } from "./types";
import { getFFmpeg, ffMountInput, ffHasMT, ffJob, setProgressHandler, ffExec, pickFfmpegAv1Encoder } from "./ffmpeg";
import { acquireWakeLock } from "./wakeLock";
import { resolveExecutionProfile } from "./settings";
import { loadMediabunny, resolveWebCodecsHwPreference } from "./webcodecsVideo";
import { decodeGifRustWasm } from "./wasm/codecsWasm";
import { get2D, makeCanvas } from "./gpu";

interface GifMuxOutput {
  target: { buffer: ArrayBuffer | null };
  addVideoTrack?: (src: unknown) => void;
  start?: () => Promise<void>;
  finalize?: () => Promise<void>;
  cancel: () => Promise<void>;
}

/** Mirror the Rust GIF decoder's 64 MiB decoded-pixel bomb cap. */
const MAX_GIF_DECODED_BYTES = 64 * 1024 * 1024;
/** Hard frame-count cap matching `av1WasmVideo.ts` so tiny multi-million-frame GIFs fall back to FFmpeg. */
const MAX_GIF_FRAMES = 900;

/**
 * Zero-allocation GIF block walker that counts Image Descriptor blocks (`0x2C`)
 * and stops as soon as `count > limit` so oversized animations bail before decoding.
 */
export function countGifFramesUpTo(bytes: Uint8Array, limit: number): number {
  if (bytes.byteLength < 14) return 0;
  let pos = 10;
  const packed = bytes[pos++];
  pos += 2; // bg color index + pixel aspect ratio
  if (packed & 0x80) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1));
    pos += gctSize;
  }

  let frames = 0;
  const skipSubBlocks = () => {
    while (pos < bytes.byteLength) {
      const len = bytes[pos++];
      if (len === 0) break;
      pos += len;
    }
  };

  while (pos < bytes.byteLength) {
    const intro = bytes[pos++];
    if (intro === 0x3b) break; // trailer
    if (intro === 0x21) {
      // extension block
      pos += 1; // label
      skipSubBlocks();
    } else if (intro === 0x2c) {
      frames += 1;
      if (frames > limit) return frames;
      if (pos + 9 > bytes.byteLength) break;
      const imgPacked = bytes[pos + 8];
      pos += 9;
      if (imgPacked & 0x80) {
        pos += 3 * (1 << ((imgPacked & 0x07) + 1));
      }
      pos += 1; // LZW minimum code size
      skipSubBlocks();
    } else {
      break;
    }
  }
  return frames;
}

async function readGifHeaderSize(file: File): Promise<{ width: number; height: number } | null> {
  try {
    const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
    if (head.byteLength < 10) return null;
    const sig = String.fromCharCode(head[0], head[1], head[2], head[3], head[4], head[5]);
    if (sig !== "GIF87a" && sig !== "GIF89a") return null;
    const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const width = dv.getUint16(6, true);
    const height = dv.getUint16(8, true);
    if (width <= 0 || height <= 0) return null;
    return { width, height };
  } catch {
    return null;
  }
}

async function flushEncodeBackpressure(
  encoder: VideoEncoder,
  pendingAdds: Promise<void>[],
): Promise<void> {
  if (pendingAdds.length >= 16) {
    const batch = pendingAdds.splice(0, pendingAdds.length);
    await Promise.all(batch);
  }
  while (encoder.encodeQueueSize > 8 && encoder.state === "configured") {
    await new Promise<void>((r) => setTimeout(r, 0));
  }
}

function resolveGifSizing(options: CompressOptions): {
  isConstrained: boolean;
  effectiveMaxWidth: number | undefined;
  memfsThreshold: number;
} {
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
  return { isConstrained, effectiveMaxWidth, memfsThreshold };
}

function computeEvenGifSize(
  width: number,
  height: number,
  effectiveMaxWidth?: number,
): { evenW: number; evenH: number } {
  const targetW = effectiveMaxWidth ? Math.min(width, effectiveMaxWidth) : width;
  const evenW = Math.max(2, Math.floor(targetW / 2) * 2);
  const scale = evenW / Math.max(1, width);
  const evenH = Math.max(2, Math.floor((height * scale) / 2) * 2);
  return { evenW, evenH };
}

/**
 * Hardware-accelerated GIF → Video fast path using native `ImageDecoder`
 * (or Rust `decodeGifRustWasm` fallback) + WebCodecs `VideoEncoder` + Mediabunny.
 * Streams frames one at a time, enforces the 64 MiB decoded-pixel budget, and
 * bypasses to FFmpeg.wasm for FPS conversion or unsupported configurations.
 */
async function tryGifToVideoViaWebCodecs(
  file: File,
  options: CompressOptions,
  onProgress?: (pct: number) => void,
): Promise<CompressResult | null> {
  if (
    typeof VideoEncoder === "undefined" ||
    typeof VideoFrame === "undefined" ||
    options.videoContainer === "mkv" ||
    (options.fps && options.fps > 0)
  ) {
    return null;
  }
  const codec: VideoCodec = options.videoCodec ?? "vp9";
  const isMp4 = codec === "h264" || codec === "h265" || (codec === "av1" && options.videoContainer !== "webm");
  const mbCodec = codec === "h264" ? "avc" : codec === "h265" ? "hevc" : codec;
  const mime = isMp4 ? "video/mp4" : "video/webm";
  const { effectiveMaxWidth } = resolveGifSizing(options);

  const muxState: {
    output: GifMuxOutput | null;
    encoder: VideoEncoder | null;
  } = {
    output: null,
    encoder: null,
  };
  const header = await readGifHeaderSize(file);
  if (!header) return null;
  // Guard decoded input frame size before allocating full file buffers or starting ImageDecoder.
  if (header.width * header.height * 4 > MAX_GIF_DECODED_BYTES) {
    return null;
  }

  let completed = false;

  try {
    throwIfAborted(options.signal);
    const idCtor = (globalThis as {
      ImageDecoder?: new (init: { data: BufferSource; type: string }) => {
        tracks: { ready: Promise<void>; selectedTrack: { frameCount: number } | null };
        decode(opts: { frameIndex: number }): Promise<{ image: VideoFrame & { duration?: number } }>;
        close(): void;
      };
    }).ImageDecoder;

    const mb = await loadMediabunny();
    const PacketSourceCtor = mb.EncodedVideoPacketSource;
    const PacketCtor = mb.EncodedPacket;
    if (!PacketSourceCtor || !PacketCtor) return null;

    const hwPref = resolveWebCodecsHwPreference(options.hardwareAcceleration);
    const pickEncodeMode = async (
      outW: number,
      outH: number,
    ): Promise<"prefer-hardware" | "prefer-software" | "no-preference" | null> => {
      if (hwPref === "prefer-software") {
        const ok = await mb.canEncodeVideo(mbCodec, { width: outW, height: outH, hardwareAcceleration: "prefer-software" });
        return ok ? "prefer-software" : null;
      }
      if (hwPref === "prefer-hardware" || hwPref === "auto") {
        if (await mb.canEncodeVideo(mbCodec, { width: outW, height: outH, hardwareAcceleration: "prefer-hardware" })) {
          return "prefer-hardware";
        }
        if (await mb.canEncodeVideo(mbCodec, { width: outW, height: outH, hardwareAcceleration: "no-preference" })) {
          return "no-preference";
        }
        return null;
      }
      const ok = await mb.canEncodeVideo(mbCodec, { width: outW, height: outH, hardwareAcceleration: "no-preference" });
      return ok ? "no-preference" : null;
    };

    const startMuxerAndEncoder = async (
      outW: number,
      outH: number,
      chosenMode: "prefer-hardware" | "prefer-software" | "no-preference",
    ) => {
      const format = isMp4 ? new mb.Mp4OutputFormat({ fastStart: "in-memory" }) : new mb.WebMOutputFormat();
      const createdOutput = new mb.Output({ format, target: new mb.BufferTarget() }) as GifMuxOutput;
      muxState.output = createdOutput;
      if (typeof createdOutput.addVideoTrack !== "function" || typeof createdOutput.start !== "function" || typeof createdOutput.finalize !== "function") {
        return null;
      }
      const packetSource = new PacketSourceCtor(mbCodec);
      createdOutput.addVideoTrack(packetSource);
      await createdOutput.start();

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
      muxState.encoder = new VideoEncoder({
        output: (chunk, meta) => {
          const data = new Uint8Array(chunk.byteLength);
          chunk.copyTo(data);
          const pkt = new PacketCtor(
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
      muxState.encoder.configure({
        codec: codecStr,
        width: outW,
        height: outH,
        bitrate: Math.max(250_000, Math.round(outW * outH * 1.5)),
        hardwareAcceleration: chosenMode,
      });
      return { packetSource, pendingAdds, getEncError: () => encError };
    };

    let outW = 0;
    let outH = 0;
    let tsUs = 0;
    let modeLabel = "WebCodecs";
    let session: Awaited<ReturnType<typeof startMuxerAndEncoder>> = null;

    if (idCtor) {
      const buf = await file.arrayBuffer();
      const decoder = new idCtor({ data: buf, type: "image/gif" });
      const workCanvasRef: { c: HTMLCanvasElement | OffscreenCanvas | null } = { c: null };
      try {
        await decoder.tracks.ready;
        const count = decoder.tracks.selectedTrack?.frameCount ?? 0;
        if (count <= 0 || count > MAX_GIF_FRAMES) return null;
        // Enforce decoded source-pixel budget before decoding frames (even if output is downscaled).
        if (count * header.width * header.height * 4 > MAX_GIF_DECODED_BYTES) {
          return null;
        }

        for (let i = 0; i < count; i++) {
          throwIfAborted(options.signal);
          const { image } = await decoder.decode({ frameIndex: i });
          const durUs = Math.max(16_667, image.duration || 100_000);
          try {
            if (i === 0) {
              const srcBytes = count * image.displayWidth * image.displayHeight * 4;
              if (srcBytes > MAX_GIF_DECODED_BYTES) {
                return null;
              }
              const sized = computeEvenGifSize(image.displayWidth, image.displayHeight, effectiveMaxWidth);
              outW = sized.evenW;
              outH = sized.evenH;
              if (count * outW * outH * 4 > MAX_GIF_DECODED_BYTES) {
                return null;
              }
              const chosenMode = await pickEncodeMode(outW, outH);
              if (!chosenMode) return null;
              modeLabel = chosenMode === "prefer-hardware"
                ? "WebCodecs (HW pref)"
                : chosenMode === "prefer-software"
                  ? "WebCodecs (SW pref)"
                  : "WebCodecs";
              session = await startMuxerAndEncoder(outW, outH, chosenMode);
              if (!session) return null;
              workCanvasRef.c = makeCanvas(outW, outH);
            }
            if (!session || !workCanvasRef.c || session.getEncError()) {
              throw session?.getEncError() ?? new Error("GIF WebCodecs encoder failed");
            }
            const ctx = get2D(workCanvasRef.c, "video");
            ctx.clearRect(0, 0, outW, outH);
            ctx.drawImage(image as unknown as CanvasImageSource, 0, 0, outW, outH);
            const vf = new VideoFrame(workCanvasRef.c as unknown as CanvasImageSource, {
              timestamp: tsUs,
              duration: durUs,
            });
            muxState.encoder!.encode(vf, { keyFrame: i === 0 || i % 30 === 0 });
            vf.close();
            tsUs += durUs;
          } finally {
            image.close();
          }
          await flushEncodeBackpressure(muxState.encoder!, session.pendingAdds);
          if (i % 8 === 0) onProgress?.(5 + Math.round(((i + 1) / count) * 85));
        }
      } finally {
        decoder.close();
        if (workCanvasRef.c) {
          workCanvasRef.c.width = 0;
          workCanvasRef.c.height = 0;
        }
      }
    } else {
      const decodeGifViaWasm = async () => {
        const rawBytes = new Uint8Array(await file.arrayBuffer());
        const frameCount = countGifFramesUpTo(rawBytes, MAX_GIF_FRAMES);
        if (frameCount <= 0 || frameCount > MAX_GIF_FRAMES) return null;
        if (frameCount * header.width * header.height * 4 > MAX_GIF_DECODED_BYTES) return null;
        return decodeGifRustWasm(rawBytes);
      };
      const decoded = await decodeGifViaWasm();
      if (!decoded || decoded.frames.length === 0 || decoded.frames.length > MAX_GIF_FRAMES) return null;
      if (decoded.frames.length * decoded.width * decoded.height * 4 > MAX_GIF_DECODED_BYTES) return null;
      const sized = computeEvenGifSize(decoded.width, decoded.height, effectiveMaxWidth);
      outW = sized.evenW;
      outH = sized.evenH;
      if (decoded.frames.length * outW * outH * 4 > MAX_GIF_DECODED_BYTES) {
        return null;
      }
      const chosenMode = await pickEncodeMode(outW, outH);
      if (!chosenMode) return null;
      modeLabel = chosenMode === "prefer-hardware"
        ? "WebCodecs (HW pref)"
        : chosenMode === "prefer-software"
          ? "WebCodecs (SW pref)"
          : "WebCodecs";
      session = await startMuxerAndEncoder(outW, outH, chosenMode);
      if (!session) return null;

      const srcC = makeCanvas(decoded.width, decoded.height);
      const dstC = makeCanvas(outW, outH);
      try {
        const sctx = get2D(srcC, "video");
        const dctx = get2D(dstC, "video");
        for (let i = 0; i < decoded.frames.length; i++) {
          throwIfAborted(options.signal);
          if (session.getEncError()) throw session.getEncError()!;
          sctx.putImageData(new ImageData(new Uint8ClampedArray(decoded.frames[i]), decoded.width, decoded.height), 0, 0);
          dctx.clearRect(0, 0, outW, outH);
          dctx.drawImage(srcC as CanvasImageSource, 0, 0, outW, outH);
          const durUs = Math.max(16_667, (decoded.delaysMs[i] || 100) * 1000);
          const vf = new VideoFrame(dstC as unknown as CanvasImageSource, {
            timestamp: tsUs,
            duration: durUs,
          });
          muxState.encoder!.encode(vf, { keyFrame: i === 0 || i % 30 === 0 });
          vf.close();
          tsUs += durUs;
          await flushEncodeBackpressure(muxState.encoder!, session.pendingAdds);
          if (i % 8 === 0) onProgress?.(5 + Math.round(((i + 1) / decoded.frames.length) * 85));
        }
      } finally {
        srcC.width = 0;
        srcC.height = 0;
        dstC.width = 0;
        dstC.height = 0;
      }
    }

    const activeEncoder = muxState.encoder;
    const activeOutput = muxState.output;
    if (!session || !activeEncoder || !activeOutput) return null;
    await activeEncoder.flush();
    activeEncoder.close();
    muxState.encoder = null;
    if (session.getEncError()) throw session.getEncError()!;
    await Promise.all(session.pendingAdds);
    session.packetSource.close?.();
    await activeOutput.finalize!();
    completed = true;

    const buf = activeOutput.target.buffer;
    if (!buf || buf.byteLength === 0) return null;
    const blob = new Blob([buf], { type: mime });
    onProgress?.(100);
    return {
      blob,
      originalSize: file.size,
      compressedSize: blob.size,
      compressionRatio: file.size / Math.max(1, blob.size),
      format: `${codec.toUpperCase()} ${isMp4 ? "MP4" : "WebM"} (from GIF) · ${modeLabel}`,
      width: outW,
      height: outH,
      duration: tsUs / 1_000_000,
    };
  } catch (err) {
    if (isAbortError(err) || options.signal?.aborted) throw err;
    return null;
  } finally {
    if (muxState.encoder && muxState.encoder.state !== "closed") {
      try { muxState.encoder.close(); } catch { /* ignore */ }
    }
    if (!completed && muxState.output) {
      try { await muxState.output.cancel(); } catch { /* ignore */ }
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
    const { isConstrained, effectiveMaxWidth, memfsThreshold } = resolveGifSizing(options);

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
    const warnings: EngineWarning[] = [];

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
            warnings.push({
              code: "gif-av1-vp9-fallback",
              engine: "gif",
              severity: "warn",
              message: "AV1 encoder is unavailable in FFmpeg.wasm; converted the GIF to WebM VP9 instead.",
            });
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
          await ffExec(ff, vidArgs, "convert the GIF to video", options.signal);
          const d = await ff.readFile(finalOutName);
          if (!d || d.byteLength === 0) {
            throw new Error("GIF to video conversion produced empty output (0 bytes).");
          }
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
            options.signal,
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
            options.signal,
          );

          const d = await ff.readFile("output.gif");
          if (!d || d.byteLength === 0) {
            throw new Error("GIF optimisation produced empty output (0 bytes).");
          }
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
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  } finally {
    await releaseWake();
  }
}
