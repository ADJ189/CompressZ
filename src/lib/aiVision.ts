/**
 * aiVision.ts — Local Vision Lab models & zero-model image restoration utilities.
 *
 * Neural inference runs in the isolated Rust/WASM worker (`compressz_ai_vision.wasm`)
 * using Hugging Face Candle (Depth-Anything-V2, MobileSAM Safetensors) and RTen ONNX
 * (RMBG-1.4, Swin2SR 2x, DETR-ResNet-50) with commit-pinned SHA-256 weight verification.
 */

import { unloadModels, type AiBackend } from "./aiEngine.ts";
import { AI_MODEL_MANIFEST } from "./ai/modelManifest.ts";
import type { AiWorkerRequest } from "./ai/aiWorker.ts";
import { extractBoundedRgba, runAiWorkerRequest } from "./ai/aiWorkerClient.ts";
import { clearAiModelCache, inspectAiModelCache } from "./ai/verifiedModelFetch.ts";
import { EngineError, toErrorMessage } from "./engineError.ts";
import { runScheduled } from "./resourceManager.ts";
import { getSettings, resolveExecutionProfile } from "./settings.ts";
import {
  depthBokehWasm,
  detectDocQuadWasm,
  inpaintHarmonicWasm,
} from "./wasm/imagingWasm.ts";
import {
  applyAlphaMaskViaWebGpu,
  depthBokehViaWebGpu,
} from "./gpu/computeKernels.ts";
import type { EngineWarning } from "./types.ts";
import type { Point2D } from "./imageEdit/geometry.ts";

export type AiVisionModelKey = "rmbg" | "depth" | "upscale" | "sam" | "privacy";

export interface AiVisionModelMeta {
  key: AiVisionModelKey;
  modelId: string;
  label: string;
  task: string;
  downloadMb: number;
  license: string;
  description: string;
}

export const AI_VISION_MODELS: Readonly<Record<AiVisionModelKey, AiVisionModelMeta>> = {
  rmbg: {
    key: "rmbg",
    modelId: AI_MODEL_MANIFEST["vision-rmbg"].id,
    label: "Background Removal",
    task: "background-removal",
    downloadMb: AI_MODEL_MANIFEST["vision-rmbg"].estimatedMb,
    license: "Apache-2.0 / BRIA Non-Commercial notice -> RTen Rust q8 ONNX",
    description: "Salient foreground alpha matting for portraits, products, and stickers.",
  },
  depth: {
    key: "depth",
    modelId: AI_MODEL_MANIFEST["vision-depth"].id,
    label: "Depth Estimation",
    task: "depth-estimation",
    downloadMb: AI_MODEL_MANIFEST["vision-depth"].estimatedMb,
    license: "Apache-2.0",
    description: "Monocular depth map estimation via Candle Safetensors for portrait bokeh.",
  },
  upscale: {
    key: "upscale",
    modelId: AI_MODEL_MANIFEST["vision-upscale"].id,
    label: "2x Super-Resolution",
    task: "image-to-image",
    downloadMb: AI_MODEL_MANIFEST["vision-upscale"].estimatedMb,
    license: "Apache-2.0",
    description: "Tiled 2x detail enhancement for avatars, illustrations, and crops.",
  },
  sam: {
    key: "sam",
    modelId: AI_MODEL_MANIFEST["vision-sam"].id,
    label: "MobileSAM Cutout",
    task: "mask-generation",
    downloadMb: AI_MODEL_MANIFEST["vision-sam"].estimatedMb,
    license: "Apache-2.0",
    description: "Interactive click-point object segmentation via Candle Safetensors.",
  },
  privacy: {
    key: "privacy",
    modelId: AI_MODEL_MANIFEST["vision-privacy"].id,
    label: "Privacy Object/Person Detector",
    task: "object-detection",
    downloadMb: AI_MODEL_MANIFEST["vision-privacy"].estimatedMb,
    license: "Apache-2.0",
    description: "Detects people & sensitive objects on-device for instant blur/mosaic redaction.",
  },
};

export interface DocumentQuadResult {
  corners: [Point2D, Point2D, Point2D, Point2D]; // TL, TR, BR, BL
  confidence: number;
}

/** Zero-model, instant document boundary corner detector on RGBA buffers. */
export function detectDocumentQuad(
  src: Uint8ClampedArray,
  width: number,
  height: number,
): DocumentQuadResult {
  const insetX = Math.max(2, Math.round(width * 0.04));
  const insetY = Math.max(2, Math.round(height * 0.04));
  const fallback: [Point2D, Point2D, Point2D, Point2D] = [
    { x: insetX, y: insetY },
    { x: Math.max(insetX + 1, width - insetX - 1), y: insetY },
    { x: Math.max(insetX + 1, width - insetX - 1), y: Math.max(insetY + 1, height - insetY - 1) },
    { x: insetX, y: Math.max(insetY + 1, height - insetY - 1) },
  ];

  if (width < 12 || height < 12) {
    return { corners: fallback, confidence: 0 };
  }

  const maxDim = 96;
  const scale = Math.min(1, maxDim / Math.max(width, height));
  const sw = Math.max(12, Math.round(width * scale));
  const sh = Math.max(12, Math.round(height * scale));
  const luma = new Float32Array(sw * sh);

  for (let y = 0; y < sh; y++) {
    const sy = Math.min(height - 1, Math.floor((y / sh) * height));
    for (let x = 0; x < sw; x++) {
      const sx = Math.min(width - 1, Math.floor((x / sw) * width));
      const i = (sy * width + sx) * 4;
      luma[y * sw + x] = 0.299 * src[i] + 0.587 * src[i + 1] + 0.114 * src[i + 2];
    }
  }

  const grad = new Float32Array(sw * sh);
  let maxGrad = 0;
  for (let y = 1; y < sh - 1; y++) {
    for (let x = 1; x < sw - 1; x++) {
      const gx = -luma[(y - 1) * sw + x - 1] - 2 * luma[y * sw + x - 1] - luma[(y + 1) * sw + x - 1] +
        luma[(y - 1) * sw + x + 1] + 2 * luma[y * sw + x + 1] + luma[(y + 1) * sw + x + 1];
      const gy = -luma[(y - 1) * sw + x - 1] - 2 * luma[(y - 1) * sw + x] - luma[(y - 1) * sw + x + 1] +
        luma[(y + 1) * sw + x - 1] + 2 * luma[(y + 1) * sw + x] + luma[(y + 1) * sw + x + 1];
      const mag = Math.hypot(gx, gy);
      grad[y * sw + x] = mag;
      if (mag > maxGrad) maxGrad = mag;
    }
  }

  if (maxGrad < 45) {
    return { corners: fallback, confidence: 0.15 };
  }

  const thresh = maxGrad * 0.35;
  let minSum = Infinity, maxSum = -Infinity;
  let minDiff = Infinity, maxDiff = -Infinity;
  let tl: Point2D = { x: 1, y: 1 };
  let tr: Point2D = { x: sw - 2, y: 1 };
  let br: Point2D = { x: sw - 2, y: sh - 2 };
  let bl: Point2D = { x: 1, y: sh - 2 };
  let edgeHits = 0;

  for (let y = 1; y < sh - 1; y++) {
    for (let x = 1; x < sw - 1; x++) {
      if (grad[y * sw + x] < thresh) continue;
      edgeHits++;
      const sum = x + y;
      const diff = x - y;
      if (sum < minSum) { minSum = sum; tl = { x, y }; }
      if (sum > maxSum) { maxSum = sum; br = { x, y }; }
      if (diff > maxDiff) { maxDiff = diff; tr = { x, y }; }
      if (diff < minDiff) { minDiff = diff; bl = { x, y }; }
    }
  }

  if (edgeHits < 8) {
    return { corners: fallback, confidence: 0.2 };
  }

  const invX = width / sw;
  const invY = height / sh;
  const scalePt = (p: Point2D): Point2D => ({
    x: Math.max(0, Math.min(width - 1, Math.round(p.x * invX))),
    y: Math.max(0, Math.min(height - 1, Math.round(p.y * invY))),
  });

  const corners: [Point2D, Point2D, Point2D, Point2D] = [
    scalePt(tl),
    scalePt(tr),
    scalePt(br),
    scalePt(bl),
  ];

  const wSpan = Math.min(corners[1].x - corners[0].x, corners[2].x - corners[3].x);
  const hSpan = Math.min(corners[3].y - corners[0].y, corners[2].y - corners[1].y);
  if (wSpan < width * 0.2 || hSpan < height * 0.2) {
    return { corners: fallback, confidence: 0.25 };
  }

  return { corners, confidence: 0.85 };
}

/** Async Rust/WASM document quad detector with pure-TS fallback. */
export async function detectDocumentQuadAsync(
  src: Uint8ClampedArray,
  width: number,
  height: number,
): Promise<DocumentQuadResult> {
  const wasmRes = await detectDocQuadWasm(src, width, height);
  if (wasmRes) return wasmRes;
  return detectDocumentQuad(src, width, height);
}

/** Inward concentric Poisson/Harmonic diffusion spot-heal inpainting (0 MB model). */
export function inpaintMaskRgba(
  src: Uint8ClampedArray,
  mask: Uint8Array,
  width: number,
  height: number,
  iterations = 18,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(src);
  const total = width * height;
  if (mask.length < total) return out;

  const filled = new Uint8Array(total);
  const targets: number[] = [];
  for (let p = 0; p < total; p++) {
    if (mask[p] > 0) targets.push(p);
    else filled[p] = 1;
  }
  if (targets.length === 0) return out;

  const bufR = new Float32Array(total);
  const bufG = new Float32Array(total);
  const bufB = new Float32Array(total);
  for (let p = 0; p < total; p++) {
    bufR[p] = out[p * 4];
    bufG[p] = out[p * 4 + 1];
    bufB[p] = out[p * 4 + 2];
  }

  let remaining = targets;
  let guard = Math.max(width, height) + 8;
  while (remaining.length > 0 && guard-- > 0) {
    const nextRemaining: number[] = [];
    const newlyFilled: Array<{ p: number; r: number; g: number; b: number }> = [];
    for (const p of remaining) {
      const x = p % width;
      const y = (p - x) / width;
      let sr = 0, sg = 0, sb = 0, wSum = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const np = ny * width + nx;
          if (!filled[np]) continue;
          const wt = dx === 0 || dy === 0 ? 1 : 0.707;
          sr += bufR[np] * wt;
          sg += bufG[np] * wt;
          sb += bufB[np] * wt;
          wSum += wt;
        }
      }
      if (wSum > 0) {
        newlyFilled.push({ p, r: sr / wSum, g: sg / wSum, b: sb / wSum });
      } else {
        nextRemaining.push(p);
      }
    }
    if (newlyFilled.length === 0) break;
    for (const item of newlyFilled) {
      filled[item.p] = 1;
      bufR[item.p] = item.r;
      bufG[item.p] = item.g;
      bufB[item.p] = item.b;
    }
    remaining = nextRemaining;
  }

  const passes = Math.max(1, Math.min(40, Math.round(iterations)));
  for (let it = 0; it < passes; it++) {
    for (const p of targets) {
      const x = p % width;
      const y = (p - x) / width;
      let sr = 0, sg = 0, sb = 0, cnt = 0;
      const nbrs = [
        y > 0 ? p - width : -1,
        y < height - 1 ? p + width : -1,
        x > 0 ? p - 1 : -1,
        x < width - 1 ? p + 1 : -1,
      ];
      for (const np of nbrs) {
        if (np >= 0) {
          sr += bufR[np];
          sg += bufG[np];
          sb += bufB[np];
          cnt++;
        }
      }
      if (cnt > 0) {
        bufR[p] = sr / cnt;
        bufG[p] = sg / cnt;
        bufB[p] = sb / cnt;
      }
    }
  }

  for (const p of targets) {
    const o = p * 4;
    out[o] = Math.max(0, Math.min(255, Math.round(bufR[p])));
    out[o + 1] = Math.max(0, Math.min(255, Math.round(bufG[p])));
    out[o + 2] = Math.max(0, Math.min(255, Math.round(bufB[p])));
  }
  return out;
}

/** Async entry point delegating inward harmonic Spot-Heal inpainting to Rust WASM when loaded. */
export async function inpaintMaskRgbaAsync(
  src: Uint8ClampedArray,
  mask: Uint8Array,
  width: number,
  height: number,
  iterations = 18,
): Promise<Uint8ClampedArray> {
  const wasmOut = await inpaintHarmonicWasm(src, mask, width, height, iterations);
  return wasmOut ?? inpaintMaskRgba(src, mask, width, height, iterations);
}

/** Composites synthetic portrait Depth-of-Field lens blur given a 0..255 depth map. */
export function applyDepthBokehRgba(
  src: Uint8ClampedArray,
  depthGray: Uint8Array,
  width: number,
  height: number,
  focalDepth = 180,
  blurStrength = 6,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(src.length);
  const maxR = Math.max(1, Math.min(12, Math.round(blurStrength)));

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const d = depthGray[p] ?? 128;
      const coc = Math.min(1, Math.max(0, (Math.abs(d - focalDepth) - 24) / 140));
      const r = Math.round(coc * maxR);
      const o = p * 4;
      if (r <= 0) {
        out[o] = src[o];
        out[o + 1] = src[o + 1];
        out[o + 2] = src[o + 2];
        out[o + 3] = src[o + 3];
        continue;
      }

      let sr = 0, sg = 0, sb = 0, cnt = 0;
      const step = Math.max(1, Math.floor(r / 3));
      for (let dy = -r; dy <= r; dy += step) {
        const ny = Math.max(0, Math.min(height - 1, y + dy));
        for (let dx = -r; dx <= r; dx += step) {
          if (dx * dx + dy * dy > r * r) continue;
          const nx = Math.max(0, Math.min(width - 1, x + dx));
          const si = (ny * width + nx) * 4;
          sr += src[si];
          sg += src[si + 1];
          sb += src[si + 2];
          cnt++;
        }
      }
      out[o] = Math.round(sr / cnt);
      out[o + 1] = Math.round(sg / cnt);
      out[o + 2] = Math.round(sb / cnt);
      out[o + 3] = src[o + 3];
    }
  }
  return out;
}

/** Async WebGPU-first depth bokeh lens blur (WebGPU WGSL → Rust/WASM → pure TS). */
export async function applyDepthBokehRgbaAsync(
  src: Uint8ClampedArray,
  depthGray: Uint8Array,
  width: number,
  height: number,
  focalDepth = 180,
  blurStrength = 6,
): Promise<Uint8ClampedArray> {
  try {
    const profile = resolveExecutionProfile();
    if (profile.webGpuComputeEnabled && profile.aiBackendPreference !== "wasm") {
      const gpuOut = await depthBokehViaWebGpu(
        src,
        depthGray,
        width,
        height,
        focalDepth,
        blurStrength,
      );
      if (gpuOut) return gpuOut;
    }
  } catch {
    /* fall through to Rust/WASM */
  }
  const wasmOut = await depthBokehWasm(src, depthGray, width, height, focalDepth, blurStrength);
  if (wasmOut) return wasmOut;
  return applyDepthBokehRgba(src, depthGray, width, height, focalDepth, blurStrength);
}

/**
 * Apply a dense alpha mask over RGBA pixels using WebGPU WGSL compute when enabled
 * on a non-fallback adapter, falling back transparently to CPU compositing.
 */
export async function applyAlphaMaskRgbaAsync(
  src: Uint8ClampedArray,
  alphaMask: Uint8Array,
  width: number,
  height: number,
): Promise<{ rgba: Uint8ClampedArray; postProcessBackend: "webgpu" | "cpu" }> {
  try {
    const profile = resolveExecutionProfile();
    if (profile.webGpuComputeEnabled && profile.aiBackendPreference !== "wasm") {
      const gpuOut = await applyAlphaMaskViaWebGpu(src, alphaMask, width, height);
      if (gpuOut) return { rgba: gpuOut, postProcessBackend: "webgpu" };
    }
  } catch {
    /* fall through to CPU */
  }
  const out = new Uint8ClampedArray(src);
  const pixelCount = Math.min(width * height, alphaMask.byteLength);
  for (let i = 0; i < pixelCount; i++) {
    const idx = i * 4 + 3;
    out[idx] = Math.round((out[idx] * alphaMask[i]) / 255);
  }
  return { rgba: out, postProcessBackend: "cpu" };
}

export interface PrivacyDetectionBox {
  label: string;
  score: number;
  box: { xmin: number; ymin: number; xmax: number; ymax: number };
}

export interface VisionExecutionMeta {
  backend: AiBackend;
  modelId: string;
  warnings: EngineWarning[];
}

export type VisionPipelineRunner = (
  task: string,
  model: string,
  opts: Record<string, unknown>,
) => Promise<(input: unknown, callOpts?: Record<string, unknown>) => Promise<unknown>>;

let _visionLoaderOverrideForTesting: VisionPipelineRunner | null = null;

export function setVisionPipelineForTesting(fn: VisionPipelineRunner | null): void {
  _visionLoaderOverrideForTesting = fn;
}

async function runVisionTask<T>(
  modelKey: AiVisionModelKey,
  onProgress: ((note: string) => void) | undefined,
  executor: (backend: AiBackend, runner: VisionPipelineRunner) => Promise<T>,
): Promise<{ result: T; meta: VisionExecutionMeta }> {
  const metaInfo = AI_VISION_MODELS[modelKey];
  const warnings: EngineWarning[] = [];

  return runScheduled({ kind: "ai", label: metaInfo.label }, async () => {
    let preference: "auto" | "webgpu" | "wasm" = "auto";
    try {
      const s = getSettings();
      preference = resolveExecutionProfile(s).aiBackendPreference;
    } catch {
      /* test/SSR */
    }

    if (_visionLoaderOverrideForTesting) {
      try {
        onProgress?.(`Running ${metaInfo.label} on test WASM seam...`);
        const result = await executor("wasm", _visionLoaderOverrideForTesting);
        return {
          result,
          meta: { backend: "wasm", modelId: metaInfo.modelId, warnings },
        };
      } catch (err) {
        throw new Error(toErrorMessage(err, `Failed ${metaInfo.label}`), { cause: err });
      }
    }

    if (preference === "webgpu") {
      warnings.push({
        code: "ai-webgpu-wasm-fallback",
        engine: "ai",
        severity: "info",
        message: `${metaInfo.label} neural inference executed in isolated Rust/WASM.`,
      });
    }

    onProgress?.(`Running ${metaInfo.label} on Rust/WASM...`);
    const result = await executor("wasm", async () => {
      throw new Error("Unexpected direct runner call");
    });
    return {
      result,
      meta: { backend: "wasm", modelId: metaInfo.modelId, warnings },
    };
  });
}

export interface RawMaskOutput {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
  channels: number;
}

function normalizeImageOutput(val: unknown): RawMaskOutput | null {
  if (!val || typeof val !== "object") return null;
  const obj = val as Record<string, unknown>;
  const data = obj.data;
  const width = typeof obj.width === "number" ? obj.width : 0;
  const height = typeof obj.height === "number" ? obj.height : 0;
  const channels = typeof obj.channels === "number" ? obj.channels : 1;
  if ((data instanceof Uint8Array || data instanceof Uint8ClampedArray) && width > 0 && height > 0) {
    return { data, width, height, channels };
  }
  return null;
}

async function postVisionWorkerBuffer<TRes>(
  imageBlobUrl: string,
  maxDim: number,
  buildReq: (id: string, rgba: ArrayBuffer, width: number, height: number) => AiWorkerRequest,
  onProgress?: (note: string) => void,
): Promise<{ result: TRes; width: number; height: number; srcWidth: number; srcHeight: number }> {
  const { rgba, width, height, srcWidth, srcHeight } = await extractBoundedRgba(imageBlobUrl, maxDim);
  const buf = rgba.buffer.slice(rgba.byteOffset, rgba.byteOffset + rgba.byteLength) as ArrayBuffer;
  const result = await runAiWorkerRequest<TRes>(
    (id) => buildReq(id, buf, width, height),
    { transfer: [buf], onProgress: (_pct, note) => onProgress?.(note) },
  );
  return { result, width, height, srcWidth, srcHeight };
}

function toRawMaskOutput(
  workerOut: { buffer: ArrayBuffer; width: number; height: number },
  channels: number,
): RawMaskOutput {
  return {
    data: new Uint8Array(workerOut.buffer),
    width: workerOut.width,
    height: workerOut.height,
    channels,
  };
}

export function resampleMaskNearest(
  mask: RawMaskOutput,
  targetW: number,
  targetH: number,
): RawMaskOutput {
  if (mask.width === targetW && mask.height === targetH) return mask;
  const ch = mask.channels;
  const out = new Uint8Array(targetW * targetH * ch);
  for (let y = 0; y < targetH; y++) {
    const sy = Math.min(mask.height - 1, Math.floor((y * mask.height) / targetH));
    for (let x = 0; x < targetW; x++) {
      const sx = Math.min(mask.width - 1, Math.floor((x * mask.width) / targetW));
      const srcIdx = (sy * mask.width + sx) * ch;
      const dstIdx = (y * targetW + x) * ch;
      for (let c = 0; c < ch; c++) {
        out[dstIdx + c] = mask.data[srcIdx + c] ?? 0;
      }
    }
  }
  return { data: out, width: targetW, height: targetH, channels: ch };
}

async function runVisionMaskWorker(
  modelKey: "rmbg" | "depth" | "upscale",
  op: "vision-rmbg" | "vision-depth" | "vision-upscale",
  maxDim: number,
  channels: number,
  imageBlobUrl: string,
  onProgress: ((note: string) => void) | undefined,
  runTestPipeline: (backend: AiBackend, runner: VisionPipelineRunner) => Promise<RawMaskOutput>,
  validateSource?: (srcWidth: number, srcHeight: number) => void,
): Promise<{ result: RawMaskOutput; meta: VisionExecutionMeta }> {
  return runVisionTask(modelKey, onProgress, async (backend, runner) => {
    if (_visionLoaderOverrideForTesting) {
      return runTestPipeline(backend, runner);
    }
    const { rgba, width, height, srcWidth, srcHeight } = await extractBoundedRgba(imageBlobUrl, maxDim);
    validateSource?.(srcWidth, srcHeight);
    const buf = rgba.buffer.slice(rgba.byteOffset, rgba.byteOffset + rgba.byteLength) as ArrayBuffer;
    const workerOut = await runAiWorkerRequest<{ buffer: ArrayBuffer; width: number; height: number }>(
      (id) => ({ id, op, rgba: buf, width, height }),
      { transfer: [buf], onProgress: (_pct, note) => onProgress?.(note) },
    );
    return toRawMaskOutput(workerOut, channels);
  });
}

export async function runBackgroundRemoval(
  imageBlobUrl: string,
  onProgress?: (note: string) => void,
): Promise<{ mask: RawMaskOutput; meta: VisionExecutionMeta }> {
  const { result, meta } = await runVisionMaskWorker(
    "rmbg",
    "vision-rmbg",
    1024,
    1,
    imageBlobUrl,
    onProgress,
    async (backend, runner) => {
      const fn = await runner("background-removal", AI_VISION_MODELS.rmbg.modelId, { device: backend });
      const out = await fn(imageBlobUrl);
      const raw = normalizeImageOutput(Array.isArray(out) ? out[0] : out);
      if (!raw) throw new Error("Background removal model returned no foreground image.");
      return raw;
    },
  );
  return { mask: result, meta };
}

export async function runDepthEstimation(
  imageBlobUrl: string,
  onProgress?: (note: string) => void,
): Promise<{ depth: RawMaskOutput; meta: VisionExecutionMeta }> {
  const { result, meta } = await runVisionMaskWorker(
    "depth",
    "vision-depth",
    1024,
    1,
    imageBlobUrl,
    onProgress,
    async (backend, runner) => {
      const fn = await runner("depth-estimation", AI_VISION_MODELS.depth.modelId, { device: backend });
      const out = (await fn(imageBlobUrl)) as Record<string, unknown>;
      const raw = normalizeImageOutput(out?.depth ?? out);
      if (!raw) throw new Error("Depth estimation returned invalid depth tensor.");
      return raw;
    },
  );
  return { depth: result, meta };
}

export const MAX_UPSCALE_INPUT_EDGE = 512;

export async function runSuperResolution2x(
  imageBlobUrl: string,
  onProgress?: (note: string) => void,
): Promise<{ upscaled: RawMaskOutput; meta: VisionExecutionMeta }> {
  const { result, meta } = await runVisionMaskWorker(
    "upscale",
    "vision-upscale",
    MAX_UPSCALE_INPUT_EDGE,
    3,
    imageBlobUrl,
    onProgress,
    async (backend, runner) => {
      const fn = await runner("image-to-image", AI_VISION_MODELS.upscale.modelId, { device: backend });
      const out = await fn(imageBlobUrl);
      const raw = normalizeImageOutput(Array.isArray(out) ? out[0] : out);
      if (!raw) throw new Error("Super-resolution model returned no upscaled output.");
      return raw;
    },
    (srcWidth, srcHeight) => {
      if (srcWidth > MAX_UPSCALE_INPUT_EDGE || srcHeight > MAX_UPSCALE_INPUT_EDGE) {
        throw new EngineError(
          `2x Super-Resolution supports source images up to ${MAX_UPSCALE_INPUT_EDGE}×${MAX_UPSCALE_INPUT_EDGE} px (got ${srcWidth}×${srcHeight}). Resize or crop the image to ≤${MAX_UPSCALE_INPUT_EDGE} px per edge first.`,
          "ai",
        );
      }
    },
  );
  return { upscaled: result, meta };
}

export async function runPrivacyObjectDetection(
  imageBlobUrl: string,
  threshold = 0.5,
  onProgress?: (note: string) => void,
  targetDims?: { width: number; height: number },
): Promise<{ boxes: PrivacyDetectionBox[]; meta: VisionExecutionMeta }> {
  const { result, meta } = await runVisionTask("privacy", onProgress, async (backend, runner) => {
    if (_visionLoaderOverrideForTesting) {
      const fn = await runner("object-detection", AI_VISION_MODELS.privacy.modelId, { device: backend });
      const out = await fn(imageBlobUrl, { threshold });
      return Array.isArray(out) ? (out as PrivacyDetectionBox[]) : [];
    }

    const { result: rawBoxes, width, height, srcWidth, srcHeight } = await postVisionWorkerBuffer<
      Array<{ label: string; score: number; box_: { xmin: number; ymin: number; xmax: number; ymax: number }; box?: { xmin: number; ymin: number; xmax: number; ymax: number } }>
    >(
      imageBlobUrl,
      1024,
      (id, rgba, w, h) => ({ id, op: "vision-privacy", rgba, width: w, height: h, threshold }),
      onProgress,
    );
    const dstW = targetDims && targetDims.width > 0 ? targetDims.width : srcWidth;
    const dstH = targetDims && targetDims.height > 0 ? targetDims.height : srcHeight;
    const sx = width !== dstW && width > 0 ? dstW / width : 1;
    const sy = height !== dstH && height > 0 ? dstH / height : 1;
    return rawBoxes.map((b) => {
      const box = b.box ?? b.box_;
      return {
        label: b.label,
        score: b.score,
        box: sx === 1 && sy === 1
          ? box
          : {
              xmin: box.xmin * sx,
              ymin: box.ymin * sy,
              xmax: box.xmax * sx,
              ymax: box.ymax * sy,
            },
      };
    });
  });
  return { boxes: result, meta };
}

export async function runPointSegmentationSam(
  imageBlobUrl: string,
  pointX: number,
  pointY: number,
  onProgress?: (note: string) => void,
  sourceDims?: { width: number; height: number },
): Promise<{ mask: RawMaskOutput; meta: VisionExecutionMeta }> {
  const metaInfo = AI_VISION_MODELS.sam;
  return runScheduled({ kind: "ai", label: metaInfo.label }, async () => {
    onProgress?.("Running MobileSAM in Rust/WASM...");
    const { rgba, width, height, srcWidth, srcHeight } = await extractBoundedRgba(imageBlobUrl, 1024);
    const refW = sourceDims && sourceDims.width > 0 ? sourceDims.width : srcWidth;
    const refH = sourceDims && sourceDims.height > 0 ? sourceDims.height : srcHeight;
    const sx = refW !== width && refW > 0 ? width / refW : 1;
    const sy = refH !== height && refH > 0 ? height / refH : 1;
    const buf = rgba.buffer.slice(rgba.byteOffset, rgba.byteOffset + rgba.byteLength) as ArrayBuffer;
    const workerOut = await runAiWorkerRequest<{
      buffer: ArrayBuffer;
      width: number;
      height: number;
    }>(
      (id) => ({
        id,
        op: "vision-sam",
        rgba: buf,
        width,
        height,
        pointX: sx === 1 ? pointX : pointX * sx,
        pointY: sy === 1 ? pointY : pointY * sy,
      }),
      { transfer: [buf], onProgress: (_pct, note) => onProgress?.(note) },
    );
    const rawMask = toRawMaskOutput(workerOut, 1);
    return {
      mask: rawMask,
      meta: { backend: "wasm", modelId: metaInfo.modelId, warnings: [] },
    };
  });
}

export interface CacheStats {
  supported: boolean;
  entryCount: number;
  totalBytes: number;
}

export async function inspectTransformersCache(): Promise<CacheStats> {
  const info = await inspectAiModelCache();
  return {
    supported: info.available,
    entryCount: info.entryCount,
    totalBytes: info.totalBytes,
  };
}

export async function clearTransformersCache(): Promise<boolean> {
  unloadModels();
  return clearAiModelCache();
}
