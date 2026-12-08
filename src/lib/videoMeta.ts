/**
 * videoMeta.ts — shared video metadata + output-size planning.
 *
 * Kept separate from compressVideo.ts so the pure size planner can be tested
 * in Node (Playwright's pure specs import engine modules directly) without
 * pulling in the FFmpeg/Mediabunny engine code. The DOM probe is only called
 * from browser code.
 */

export interface VideoMeta {
  width: number;
  height: number;
  duration: number;
}

export interface PlannedVideoSize {
  width: number;
  height: number;
  /** True only when the source was downscaled. Never true for an upscale. */
  resized: boolean;
  /** Applied scale in (0, 1]. 1 means the source size was kept. */
  scale: number;
}

/** Round down to an even dimension; most 4:2:0 video encoders require it and we must never enlarge or exceed caps. */
function even(n: number): number {
  return Math.max(2, Math.floor(n / 2) * 2);
}

/**
 * Plan a video output size from an optional maximum width.
 *
 * Ensures dimensions are even numbers without upscaling or exceeding maxWidth caps.
 * An unscaled source with odd dimensions is safely rounded down with resized=true.
 */
export function planVideoSize(
  sourceWidth: number,
  sourceHeight: number,
  maxWidth?: number,
  maxHeight?: number,
): PlannedVideoSize {
  const w = Math.max(1, Math.round(sourceWidth));
  const h = Math.max(1, Math.round(sourceHeight));

  const capW = maxWidth && maxWidth > 0 ? even(maxWidth) : undefined;
  const capH = maxHeight && maxHeight > 0 ? even(maxHeight) : undefined;

  const scaleW = capW && capW < w ? capW / w : 1;
  const scaleH = capH && capH < h ? capH / h : 1;
  const rawScale = Math.min(scaleW, scaleH);

  if (rawScale >= 1) {
    const targetW = even(w);
    const targetH = even(h);
    const resized = targetW !== w || targetH !== h;
    const scale = resized ? targetW / w : 1;
    return { width: targetW, height: targetH, resized, scale };
  }

  const targetW = capW && scaleW <= scaleH ? capW : even(w * rawScale);
  const targetH = capH && scaleH < scaleW ? capH : even(h * rawScale);
  return {
    width: targetW,
    height: targetH,
    resized: true,
    scale: rawScale,
  };
}

/**
 * Build the FFmpeg `-vf` scale filter matching a planned even output size.
 * Returns undefined when no scaling or even-rounding is needed.
 */
export function buildFfmpegScaleFilter(
  planned: PlannedVideoSize,
): string | undefined {
  return planned.resized
    ? `scale=${planned.width}:${planned.height}:flags=lanczos`
    : undefined;
}

/** Resolve display dimensions + duration from a video element with timeout guards. */
export function getVideoMeta(file: File, timeoutMs: number = 10_000): Promise<VideoMeta> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    v.preload = "metadata";
    let settled = false;

    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      v.onloadedmetadata = null;
      v.onerror = null;
      URL.revokeObjectURL(url);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      cleanup();
      reject(new Error("Timed out reading video metadata"));
    }, timeoutMs);

    v.onloadedmetadata = () => {
      if (settled) return;
      const duration = Number.isFinite(v.duration) ? v.duration : 30;
      const meta = {
        width: v.videoWidth || 1280,
        height: v.videoHeight || 720,
        duration: duration > 0 ? duration : 30,
      };
      cleanup();
      resolve(meta);
    };

    v.onerror = () => {
      if (settled) return;
      cleanup();
      reject(new Error("Cannot read video metadata"));
    };

    v.src = url;
  });
}
