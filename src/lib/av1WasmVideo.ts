/**
 * av1WasmVideo.ts — Self-hosted pure-Rust `rav1e` AV1 video fallback client.
 *
 * Only invoked when the user explicitly selects AV1 AND both:
 *   1. WebCodecs AV1 encoding is unavailable in the browser, and
 *   2. the loaded FFmpeg.wasm core lacks `libsvtav1` / `libaom-av1` / `librav1e`.
 *
 * Decodes frames via an offscreen `<video>` element + Canvas2D, encodes them
 * off-main-thread in `av1VideoWorker.ts` (`compressz_av1[_simd].wasm.gz`), and
 * muxes the low-overhead AV1 OBU packets into MP4 or WebM via Mediabunny.
 */
import {
  isAbortError,
  throwIfAborted,
  type CompressOptions,
  type CompressResult,
  type EngineWarning,
} from "./types";
import { getVideoMeta, planVideoSize } from "./videoMeta";
import { isAv1WasmAvailable } from "./wasm/av1Wasm";
import { loadMediabunny } from "./webcodecsVideo";
import { get2D, makeCanvas } from "./gpu";

interface MuxOutput {
  target: { buffer: ArrayBuffer | null };
  addVideoTrack?: (src: unknown) => void;
  start?: () => Promise<void>;
  finalize?: () => Promise<void>;
  cancel: () => Promise<void>;
}

const MAX_RAV1E_FRAMES = 900;

interface WorkerPacket {
  isKey: boolean;
  frameNo: number;
  data: ArrayBuffer;
}

interface WorkerResp {
  id: number;
  ok: boolean;
  error?: string;
  seqHeader?: ArrayBuffer;
  packets?: WorkerPacket[];
}

function qualityToRav1eQuantizer(quality?: number): number {
  const q = Math.max(0.01, Math.min(0.99, quality ?? 0.72));
  return Math.max(40, Math.min(220, Math.round(180 - q * 115)));
}

/** Pure keyframe interval helper: all-intra (1) for edit proxies, 2-second GOP otherwise. */
export function rav1eKeyintFor(fps: number, videoProxy?: boolean): number {
  return videoProxy ? 1 : fps * 2;
}

export function av1WasmFallbackWarning(
  hasAudio: boolean,
  container: "mp4" | "webm",
  fpsReducedTo?: number,
): EngineWarning {
  const parts: string[] = [
    `Encoded AV1 (${container.toUpperCase()}) via self-hosted Rust rav1e WASM because WebCodecs AV1 and FFmpeg AV1 encoders are unavailable`,
  ];
  const notes: string[] = [];
  if (hasAudio) {
    notes.push("video-only fallback; source audio track was not muxed");
  }
  if (fpsReducedTo) {
    notes.push(`encoded at ${fpsReducedTo} fps because source frame rate was not specified`);
  }
  const suffix = notes.length > 0 ? ` (${notes.join("; ")}).` : ".";
  return {
    code: "av1-rust-wasm-fallback",
    engine: "video",
    severity: "warn",
    message: `${parts[0]}${suffix}`,
  };
}

/**
 * Attempt a pure-Rust `rav1e` AV1 encode using `av1VideoWorker.ts` + Mediabunny.
 * Returns `null` when prerequisites (`Worker`, `document`, `compressz_av1.wasm`,
 * Mediabunny `EncodedVideoPacketSource`) are unavailable or the encode cannot start.
 */
export async function tryAv1ViaRustWasm(
  file: File,
  options: CompressOptions,
  onProgress?: (pct: number) => void,
  opts?: { rejectIfHasAudio?: boolean },
): Promise<CompressResult | null> {
  if (
    options.videoCodec !== "av1" ||
    options.videoContainer === "mkv" ||
    !isAv1WasmAvailable() ||
    typeof Worker === "undefined" ||
    typeof document === "undefined"
  ) {
    return null;
  }

  let worker: Worker | null = null;
  let videoUrl = "";
  let output: MuxOutput | null = null;
  let completed = false;
  let abortListener: (() => void) | null = null;
  let workCanvas: HTMLCanvasElement | OffscreenCanvas | null = null;
  const container: "mp4" | "webm" = options.videoContainer === "webm" ? "webm" : "mp4";
  const mime = container === "webm" ? "video/webm" : "video/mp4";

  try {
    throwIfAborted(options.signal);
    const meta = await getVideoMeta(file);
    if (!meta.width || !meta.height || !meta.duration || meta.duration <= 0) {
      return null;
    }

    const mb = await loadMediabunny();
    if (!mb.EncodedVideoPacketSource || !mb.EncodedPacket) return null;

    interface ProbeInputLike {
      getPrimaryVideoTrack(): Promise<{ computePacketStats?: (targetPacketCount?: number) => Promise<{ averagePacketRate?: number }> } | null>;
      getAudioTracks(): Promise<unknown[]>;
      dispose(): void;
    }
    // Probe source FPS/audio via Mediabunny metadata before planning frames.
    let probedFps: number | null = null;
    let probedHasAudio: boolean | null = null;
    if (!options.fps || options.fps <= 0 || !options.muteAudio) {
      let probeInput: ProbeInputLike | null = null;
      try {
        const createdProbe = new mb.Input({
          formats: mb.ALL_FORMATS,
          source: new mb.BlobSource(file),
        }) as unknown as ProbeInputLike;
        probeInput = createdProbe;
        if (!options.muteAudio) {
          const tracks = await createdProbe.getAudioTracks();
          probedHasAudio = tracks.length > 0;
        }
        if (!options.fps || options.fps <= 0) {
          const vt = await createdProbe.getPrimaryVideoTrack();
          const stats = await vt?.computePacketStats?.(30);
          const rate = stats?.averagePacketRate;
          if (typeof rate === "number" && Number.isFinite(rate) && rate > 0) {
            probedFps = rate;
          }
        }
      } catch {
        /* keep null (unknown) */
      } finally {
        try { probeInput?.dispose(); } catch { /* ignore */ }
      }
    }

    if (opts?.rejectIfHasAudio && !options.muteAudio && probedHasAudio !== false) {
      // Do not silently return a video-only output when the caller did not mute audio
      // and audio presence is confirmed or unknown.
      return null;
    }

    // Cap fallback dimension at 1280px max width to keep CPU-bound WASM rav1e practical.
    const maxCap = options.maxWidth ? Math.min(options.maxWidth, 1280) : 1280;
    const planned = planVideoSize(meta.width, meta.height, maxCap, options.maxHeight);
    const width = Math.max(16, Math.floor(planned.width / 2) * 2);
    const height = Math.max(16, Math.floor(planned.height / 2) * 2);
    const requestedFps = options.fps && options.fps > 0 ? options.fps : null;
    const usingFallbackFps = !requestedFps && probedFps === null;
    const rawFps = requestedFps ?? probedFps ?? 15;
    const fps = Math.max(1, Math.min(60, Math.round(rawFps)));

    const trimStart =
      typeof options.trimStartSec === "number" && Number.isFinite(options.trimStartSec) && options.trimStartSec > 0
        ? options.trimStartSec
        : 0;
    if (trimStart >= meta.duration) {
      throw new Error(`Invalid trim interval: start (${trimStart}s) is at or past video duration (${meta.duration}s).`);
    }
    const trimEnd =
      typeof options.trimEndSec === "number" &&
      Number.isFinite(options.trimEndSec) &&
      options.trimEndSec > trimStart
        ? Math.min(meta.duration, options.trimEndSec)
        : meta.duration;
    const trimDuration = trimEnd - trimStart;
    if (!(trimDuration > 0)) {
      return null;
    }
    const totalFrames = Math.max(1, Math.ceil(trimDuration * fps));
    if (totalFrames > MAX_RAV1E_FRAMES) {
      console.warn(
        `[av1WasmVideo] Skipping Rust rav1e fallback: ${totalFrames} frames exceeds ${MAX_RAV1E_FRAMES}-frame safety limit.`,
      );
      return null;
    }
    const maxFrames = totalFrames;

    throwIfAborted(options.signal);
    worker = new Worker(new URL("./av1VideoWorker.ts", import.meta.url), { type: "module" });
    let nextId = 1;
    const pending = new Map<number, { resolve: (r: WorkerResp) => void; reject: (e: Error) => void }>();
    worker.onmessage = (event: MessageEvent<WorkerResp>) => {
      const entry = pending.get(event.data.id);
      if (!entry) return;
      pending.delete(event.data.id);
      if (event.data.ok) entry.resolve(event.data);
      else entry.reject(new Error(event.data.error ?? "AV1 worker error"));
    };
    worker.onerror = (event) => {
      const err = new Error(event.message || "AV1 worker crashed");
      for (const entry of pending.values()) entry.reject(err);
      pending.clear();
    };
    const send = (payload: Record<string, unknown>, transfer: Transferable[] = []) =>
      new Promise<WorkerResp>((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new DOMException("Operation cancelled", "AbortError"));
          return;
        }
        const id = nextId++;
        pending.set(id, { resolve, reject });
        worker!.postMessage({ ...payload, id }, transfer);
      });
    if (options.signal) {
      abortListener = () => {
        const abortErr = new DOMException("Operation cancelled", "AbortError");
        for (const entry of pending.values()) entry.reject(abortErr);
        pending.clear();
        if (worker) {
          try { worker.terminate(); } catch { /* ignore */ }
          worker = null;
        }
      };
      options.signal.addEventListener("abort", abortListener, { once: true });
    }

    const quantizer = qualityToRav1eQuantizer(options.quality);
    const initResp = await send({
      op: "init",
      width,
      height,
      fpsNum: fps,
      fpsDen: 1,
      quantizer,
      speed: options.videoPreset === "slow" ? 6 : options.videoPreset === "medium" ? 8 : 10,
      keyint: rav1eKeyintFor(fps, options.videoProxy),
    });
    const seqHeader = initResp.seqHeader ? new Uint8Array(initResp.seqHeader) : new Uint8Array(0);

    const format =
      container === "webm"
        ? new mb.WebMOutputFormat()
        : new mb.Mp4OutputFormat({ fastStart: "in-memory" });
    const createdOutput = new mb.Output({ format, target: new mb.BufferTarget() }) as MuxOutput;
    output = createdOutput;
    if (
      typeof createdOutput.addVideoTrack !== "function" ||
      typeof createdOutput.start !== "function" ||
      typeof createdOutput.finalize !== "function"
    ) {
      return null;
    }

    const packetSource = new mb.EncodedVideoPacketSource("av1");
    createdOutput.addVideoTrack(packetSource);
    await createdOutput.start();

    videoUrl = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.src = videoUrl;
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out loading video metadata")), 10_000);
      video.onloadedmetadata = () => {
        clearTimeout(timer);
        resolve();
      };
      video.onerror = () => {
        clearTimeout(timer);
        reject(new Error("Failed to decode video for AV1 WASM fallback"));
      };
    });
    throwIfAborted(options.signal);

    const videoEl = video as HTMLVideoElement & {
      mozHasAudio?: boolean;
      audioTracks?: { length?: number };
    };
    const hasAudio = !options.muteAudio && (
      probedHasAudio !== null
        ? probedHasAudio
        : typeof videoEl.mozHasAudio === "boolean"
          ? videoEl.mozHasAudio
          : typeof videoEl.audioTracks?.length === "number"
            ? videoEl.audioTracks.length > 0
            : true
    );
    if (opts?.rejectIfHasAudio && hasAudio) {
      return null;
    }

    workCanvas = makeCanvas(width, height);
    const ctx = get2D(workCanvas, "video", { willReadFrequently: true });
    if (!ctx) return null;

    let sentMeta = false;
    const pushPackets = async (packets: WorkerPacket[] | undefined) => {
      if (!packets || packets.length === 0) return;
      for (const pkt of packets) {
        const data = new Uint8Array(pkt.data);
        const encoded = new mb.EncodedPacket!(
          data,
          pkt.isKey ? "key" : "delta",
          pkt.frameNo / fps,
          1 / fps,
        );
        const chunkMeta: EncodedVideoChunkMetadata | undefined =
          !sentMeta && pkt.isKey
            ? {
                decoderConfig: {
                  codec: "av01.0.04M.08",
                  codedWidth: width,
                  codedHeight: height,
                  ...(seqHeader.byteLength > 0 ? { description: seqHeader } : {}),
                },
              }
            : undefined;
        await packetSource.add(encoded, chunkMeta);
        if (chunkMeta) sentMeta = true;
      }
    };

    onProgress?.(5);
    for (let i = 0; i < maxFrames; i++) {
      throwIfAborted(options.signal);
      const t = Math.min(trimEnd, trimStart + i / fps);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out seeking video frame")), 5_000);
        video.onseeked = () => {
          clearTimeout(timer);
          resolve();
        };
        video.onerror = () => {
          clearTimeout(timer);
          reject(new Error("Video seek error during AV1 WASM encode"));
        };
        video.currentTime = t;
      });
      ctx.drawImage(video, 0, 0, width, height);
      const rgba = ctx.getImageData(0, 0, width, height).data;
      const copy = new Uint8ClampedArray(rgba);
      const resp = await send({ op: "push", rgba: copy.buffer }, [copy.buffer]);
      await pushPackets(resp.packets);
      onProgress?.(5 + Math.round(((i + 1) / maxFrames) * 85));
    }

    const flushResp = await send({ op: "flush" });
    await pushPackets(flushResp.packets);
    packetSource.close?.();
    await createdOutput.finalize!();
    throwIfAborted(options.signal);
    completed = true;

    const buf = output.target.buffer;
    if (!buf || buf.byteLength === 0) return null;
    const blob = new Blob([buf], { type: mime });
    onProgress?.(100);
    return {
      blob,
      originalSize: file.size,
      compressedSize: blob.size,
      compressionRatio: file.size / Math.max(1, blob.size),
      format: `${mime} · Rust rav1e WASM${options.videoProxy ? " · Proxy" : ""}`,
      width,
      height,
      duration: trimDuration,
      warnings: [av1WasmFallbackWarning(hasAudio, container, usingFallbackFps ? fps : undefined)],
    };
  } catch (err) {
    if (isAbortError(err)) throw err;
    throwIfAborted(options.signal);
    console.warn("[av1WasmVideo] Rust rav1e fallback failed:", err);
    return null;
  } finally {
    if (options.signal && abortListener) {
      options.signal.removeEventListener("abort", abortListener);
    }
    if (!completed && output) {
      try { await output.cancel(); } catch { /* ignore */ }
    }
    if (workCanvas) {
      workCanvas.width = 0;
      workCanvas.height = 0;
    }
    if (videoUrl) {
      URL.revokeObjectURL(videoUrl);
    }
    if (worker) {
      try {
        worker.postMessage({ id: 0, op: "dispose" });
      } catch {
        /* ignore */
      }
      worker.terminate();
    }
  }
}
