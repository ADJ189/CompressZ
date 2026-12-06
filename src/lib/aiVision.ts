import { getConfiguredTransformersModule, probeWebGpu, type AiBackend } from "./aiEngine.ts";
import { toErrorMessage } from "./engineError.ts";
import { runScheduled } from "./resourceManager.ts";
import {
  depthBokehWasm,
  detectDocQuadWasm,
  inpaintHarmonicWasm,
} from "./wasm/imagingWasm.ts";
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
    modelId: "briaai/RMBG-1.4",
    label: "Background Removal",
    task: "background-removal",
    downloadMb: 44,
    license: "Apache-2.0 / BRIA Non-Commercial notice -> use onnxruntime q8",
    description: "Salient foreground alpha matting for portraits, products, and stickers.",
  },
  depth: {
    key: "depth",
    modelId: "onnx-community/depth-anything-v2-small",
    label: "Depth Estimation",
    task: "depth-estimation",
    downloadMb: 25,
    license: "Apache-2.0",
    description: "Monocular depth map estimation for portrait bokeh and 3D lighting masks.",
  },
  upscale: {
    key: "upscale",
    modelId: "Xenova/swin2SR-classical-sr-x2-64",
    label: "2x Super-Resolution",
    task: "image-to-image",
    downloadMb: 12,
    license: "Apache-2.0",
    description: "Tiled 2x detail enhancement for avatars, illustrations, and crops.",
  },
  sam: {
    key: "sam",
    modelId: "Xenova/slimsam-77-uniform",
    label: "MobileSAM Cutout",
    task: "mask-generation",
    downloadMb: 40,
    license: "Apache-2.0",
    description: "Interactive click-point object segmentation mask.",
  },
  privacy: {
    key: "privacy",
    modelId: "Xenova/detr-resnet-50",
    label: "Privacy Object/Person Detector",
    task: "object-detection",
    downloadMb: 42,
    license: "Apache-2.0",
    description: "Detects people & sensitive objects on-device for instant blur/mosaic redaction.",
  },
};

export interface DocumentQuadResult {
  corners: [Point2D, Point2D, Point2D, Point2D]; // TL, TR, BR, BL
  confidence: number;
}

/**
 * Zero-model, instant document boundary corner detector on RGBA buffers.
 * Computes spatial Sobel gradient energy and locates extreme diagonal-weighted
 * document corners inside an eroded search band.
 */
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

  // Downsample to <= 96px working grid for fast Sobel gradient scoring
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

  // Validate quad spans at least 20% of image dimensions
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

/**
 * Inward concentric Poisson/Harmonic diffusion spot-heal inpainting (0 MB model).
 * Any pixel with `mask[pixelIdx] > 0` is reconstructed iteratively from surrounding valid boundary pixels.
 */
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

  // Onion-peel inward fill first so large holes converge immediately before smoothing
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

  // Peel boundary layers inward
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

  // Jacobi harmonic smoothing inside mask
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

/**
 * Composites synthetic portrait Depth-of-Field lens blur given a 0..255 depth map
 * (brighter = closer) and `focalDepth` (0..255).
 */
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

/** Async Rust/WASM depth bokeh lens blur with pure-TS fallback. */
export async function applyDepthBokehRgbaAsync(
  src: Uint8ClampedArray,
  depthGray: Uint8Array,
  width: number,
  height: number,
  focalDepth = 180,
  blurStrength = 6,
): Promise<Uint8ClampedArray> {
  const wasmOut = await depthBokehWasm(src, depthGray, width, height, focalDepth, blurStrength);
  if (wasmOut) return wasmOut;
  return applyDepthBokehRgba(src, depthGray, width, height, focalDepth, blurStrength);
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
    const canGpu = await probeWebGpu();
    let runner: VisionPipelineRunner;

    if (_visionLoaderOverrideForTesting) {
      runner = _visionLoaderOverrideForTesting;
    } else {
      const mod = await getConfiguredTransformersModule();
      runner = mod.pipeline as unknown as VisionPipelineRunner;
    }

    if (canGpu) {
      try {
        onProgress?.(`Running ${metaInfo.label} on WebGPU...`);
        const result = await executor("webgpu", runner);
        return {
          result,
          meta: { backend: "webgpu", modelId: metaInfo.modelId, warnings },
        };
      } catch (err) {
        warnings.push({
          code: "ai-webgpu-wasm-fallback",
          engine: "ai",
          message: `WebGPU fallback to WASM for ${metaInfo.label}`,
          detail: toErrorMessage(err, "WebGPU unavailable"),
          severity: "warn",
        });
      }
    }

    onProgress?.(`Running ${metaInfo.label} on ONNX WASM (q8)...`);
    const result = await executor("wasm", runner);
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

export async function runBackgroundRemoval(
  imageBlobUrl: string,
  onProgress?: (note: string) => void,
): Promise<{ mask: RawMaskOutput; meta: VisionExecutionMeta }> {
  const { result, meta } = await runVisionTask("rmbg", onProgress, async (backend, runner) => {
    const fn = await runner("background-removal", AI_VISION_MODELS.rmbg.modelId, {
      device: backend,
      dtype: backend === "webgpu" ? "fp16" : "q8",
    });
    const out = await fn(imageBlobUrl);
    const first = Array.isArray(out) ? out[0] : out;
    const raw = normalizeImageOutput(first);
    if (!raw) throw new Error("Background removal model returned no foreground image.");
    return raw;
  });
  return { mask: result, meta };
}

export async function runDepthEstimation(
  imageBlobUrl: string,
  onProgress?: (note: string) => void,
): Promise<{ depth: RawMaskOutput; meta: VisionExecutionMeta }> {
  const { result, meta } = await runVisionTask("depth", onProgress, async (backend, runner) => {
    const fn = await runner("depth-estimation", AI_VISION_MODELS.depth.modelId, {
      device: backend,
      dtype: backend === "webgpu" ? "fp16" : "q8",
    });
    const out = (await fn(imageBlobUrl)) as Record<string, unknown>;
    const raw = normalizeImageOutput(out?.depth ?? out);
    if (!raw) throw new Error("Depth estimation returned invalid depth tensor.");
    return raw;
  });
  return { depth: result, meta };
}

export async function runSuperResolution2x(
  imageBlobUrl: string,
  onProgress?: (note: string) => void,
): Promise<{ upscaled: RawMaskOutput; meta: VisionExecutionMeta }> {
  const { result, meta } = await runVisionTask("upscale", onProgress, async (backend, runner) => {
    const fn = await runner("image-to-image", AI_VISION_MODELS.upscale.modelId, {
      device: backend,
      dtype: backend === "webgpu" ? "fp32" : "q8",
    });
    const out = await fn(imageBlobUrl);
    const first = Array.isArray(out) ? out[0] : out;
    const raw = normalizeImageOutput(first);
    if (!raw) throw new Error("Super-resolution model returned no upscaled output.");
    return raw;
  });
  return { upscaled: result, meta };
}

export async function runPrivacyObjectDetection(
  imageBlobUrl: string,
  threshold = 0.5,
  onProgress?: (note: string) => void,
): Promise<{ boxes: PrivacyDetectionBox[]; meta: VisionExecutionMeta }> {
  const { result, meta } = await runVisionTask("privacy", onProgress, async (backend, runner) => {
    const fn = await runner("object-detection", AI_VISION_MODELS.privacy.modelId, {
      device: backend,
      dtype: backend === "webgpu" ? "fp16" : "q8",
    });
    const out = await fn(imageBlobUrl, { threshold });
    return Array.isArray(out) ? (out as PrivacyDetectionBox[]) : [];
  });
  return { boxes: result, meta };
}

export async function runPointSegmentationSam(
  imageBlobUrl: string,
  pointX: number,
  pointY: number,
  onProgress?: (note: string) => void,
): Promise<{ mask: RawMaskOutput; meta: VisionExecutionMeta }> {
  const warnings: EngineWarning[] = [];
  const metaInfo = AI_VISION_MODELS.sam;

  return runScheduled({ kind: "ai", label: metaInfo.label }, async () => {
    const mod = await getConfiguredTransformersModule();
    const canGpu = await probeWebGpu();
    const device: AiBackend = canGpu ? "webgpu" : "wasm";
    onProgress?.(`Loading MobileSAM on ${device.toUpperCase()}...`);

    const model = await mod.SamModel.from_pretrained(metaInfo.modelId, {
      device,
      dtype: device === "webgpu" ? "fp16" : "q8",
    });
    const samProc = (await mod.SamProcessor.from_pretrained(metaInfo.modelId)) as unknown as {
      (img: unknown, opts: Record<string, unknown>): Promise<Record<string, unknown>>;
      post_process_masks: (
        pred: unknown,
        origSizes: unknown,
        reshapedSizes: unknown,
      ) => Promise<Array<{ dims: number[]; data: Uint8Array | Float32Array }>>;
    };
    const rawImg = await mod.RawImage.read(imageBlobUrl);
    const inputPoints = [[[pointX, pointY]]];
    const inputs = await samProc(rawImg, { input_points: inputPoints });
    const outputs = await model(inputs);
    const masks = await samProc.post_process_masks(
      outputs.pred_masks,
      inputs.original_sizes,
      inputs.reshaped_input_sizes,
    );

    const firstMaskTensor = masks[0];
    const shape = firstMaskTensor.dims as number[];
    const h = shape[shape.length - 2] ?? rawImg.height;
    const w = shape[shape.length - 1] ?? rawImg.width;
    const rawData = firstMaskTensor.data as Uint8Array | Float32Array;
    const alphaMask = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) {
      alphaMask[i] = Number(rawData[i]) > 0 ? 255 : 0;
    }

    return {
      mask: { data: alphaMask, width: w, height: h, channels: 1 },
      meta: { backend: device, modelId: metaInfo.modelId, warnings },
    };
  });
}

export interface CacheStats {
  supported: boolean;
  entryCount: number;
  totalBytes: number;
}

export async function inspectTransformersCache(): Promise<CacheStats> {
  if (typeof caches === "undefined") return { supported: false, entryCount: 0, totalBytes: 0 };
  try {
    const cache = await caches.open("transformers-cache");
    const keys = await cache.keys();
    let totalBytes = 0;
    for (const req of keys) {
      const resp = await cache.match(req);
      if (!resp) continue;
      const len = resp.headers.get("content-length");
      if (len) totalBytes += Number.parseInt(len, 10) || 0;
    }
    return { supported: true, entryCount: keys.length, totalBytes };
  } catch {
    return { supported: false, entryCount: 0, totalBytes: 0 };
  }
}

export async function clearTransformersCache(): Promise<boolean> {
  if (typeof caches === "undefined") return false;
  try {
    return await caches.delete("transformers-cache");
  } catch {
    return false;
  }
}
