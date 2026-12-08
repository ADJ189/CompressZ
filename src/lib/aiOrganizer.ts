/**
 * aiOrganizer.ts — Local AI Workflow Organizer & Optimal File Pipeline Planner.
 *
 * 100% client-side:
 *   1. Records anonymized tool usage & tool->tool transitions (`cz-workflow-memory-v1`)
 *      so CompressZ learns the user's frequent habits without storing filenames or data.
 *   2. Analyzes dropped batches using magic headers (`fileRouter.ts`), Rust WASM PDF
 *      pre-scanning (`inspectPdfSummaryWasm`), and Rust WASM image complexity
 *      (`analyzeContentComplexityWasm`) to propose optimal settings & pipeline routes.
 */

import {
  detectFileTypeAndActions,
  readFileHeaderBytes,
  type DetectedCategory,
} from "./fileRouter";
import { inspectPdfSummaryWasm } from "./wasm/coreWasm";
import { analyzeContentComplexityWasm } from "./wasm/imagingWasm";

export const WORKFLOW_MEMORY_STORAGE_KEY = "cz-workflow-memory-v1";

export interface WorkflowMemoryState {
  counts: Record<string, number>;
  transitions: Record<string, Record<string, number>>;
  lastTool: string | null;
  totalActions: number;
  updatedAt: number;
}

export interface WorkflowInsight {
  frequentTools: { route: string; count: number }[];
  nextToolSuggestions: { route: string; score: number; reason: string }[];
  totalActions: number;
}

export interface BatchOptimalPreset {
  tool: "images" | "pdf" | "video" | "audio" | "ocr" | "pdf-suite" | "convert" | "archives";
  route: string;
  headline: string;
  rationale: string;
  confidence: number;
  suggestedQuality?: number;
  suggestedFormat?: string;
  suggestedPdfLevel?: "low" | "recommended" | "extreme";
  suggestedOcrProfile?: "printed" | "handwriting";
  secondaryRoute?: string;
  secondaryLabel?: string;
}

const MAX_TRACKED_ROUTES = 48;
const STATIC_NEXT_CHAINS: Record<string, readonly [route: string, reason: string][]> = {
  "/compress/images": [
    ["/image/exif", "Inspect or verify metadata removal"],
    ["/tools/compare", "Check SSIM/PSNR quality vs original"],
    ["/compress/images-to-pdf", "Bundle compressed images into a PDF"],
  ],
  "/compress/pdf": [
    ["/pdf/crop", "Crop margins, watermark, or password-protect"],
    ["/tools/compare", "Compare before/after pages visually"],
  ],
  "/pdf-suite": [
    ["/compress/pdf", "Compress output PDF smaller"],
    ["/convert/pdf-markdown", "Extract structured Markdown notes"],
  ],
  "/compress/video": [
    ["/convert", "Extract clean MP3/AAC audio or remux container"],
    ["/compress/gif", "Turn short clip segments into compact animated GIF"],
  ],
  "/compress/ocr": [
    ["/convert/pdf-markdown", "Export structured Markdown + pipe tables"],
    ["/compress/pdf", "Shrink searchable PDF file size"],
  ],
  "/studio/image": [
    ["/compress/images", "Compress styled export to WebP/AVIF"],
    ["/tools/compare", "Verify before/after visual delta"],
  ],
};

function getStorage(): Storage | undefined {
  return (globalThis as { localStorage?: Storage }).localStorage;
}

function sanitizeRouteId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.length > 64) return null;
  if (!/^\/[a-z0-9/_-]*$/i.test(trimmed)) return null;
  return trimmed;
}

function parseRouteCounts(raw: unknown, maxEntries: number): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, maxEntries)) {
    const clean = sanitizeRouteId(k);
    if (clean && typeof v === "number" && Number.isFinite(v) && v > 0) {
      out[clean] = Math.min(100_000, Math.round(v));
    }
  }
  return out;
}

export function loadWorkflowMemory(): WorkflowMemoryState {
  const empty: WorkflowMemoryState = {
    counts: {},
    transitions: {},
    lastTool: null,
    totalActions: 0,
    updatedAt: 0,
  };
  try {
    const raw = getStorage()?.getItem(WORKFLOW_MEMORY_STORAGE_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<WorkflowMemoryState>;
    if (!parsed || typeof parsed !== "object") return empty;

    const counts = parseRouteCounts(parsed.counts, MAX_TRACKED_ROUTES);
    const transitions: Record<string, Record<string, number>> = {};
    if (parsed.transitions && typeof parsed.transitions === "object") {
      for (const [from, map] of Object.entries(parsed.transitions).slice(0, MAX_TRACKED_ROUTES)) {
        const cleanFrom = sanitizeRouteId(from);
        if (!cleanFrom) continue;
        const inner = parseRouteCounts(map, 12);
        if (Object.keys(inner).length > 0) transitions[cleanFrom] = inner;
      }
    }

    return {
      counts,
      transitions,
      lastTool: sanitizeRouteId(parsed.lastTool),
      totalActions:
        typeof parsed.totalActions === "number" && Number.isFinite(parsed.totalActions)
          ? Math.max(0, Math.round(parsed.totalActions))
          : Object.values(counts).reduce((a, b) => a + b, 0),
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
    };
  } catch {
    return empty;
  }
}

const workflowListeners = new Set<() => void>();

export function onWorkflowMemoryChange(fn: () => void): () => void {
  workflowListeners.add(fn);
  return () => workflowListeners.delete(fn);
}

function notifyWorkflowMemoryChange(): void {
  workflowListeners.forEach((fn) => fn());
}

export function recordWorkflowUse(route: string, enabled = true): WorkflowMemoryState {
  const clean = sanitizeRouteId(route);
  const state = loadWorkflowMemory();
  if (!enabled || !clean || clean === "/") return state;

  const counts = { ...state.counts, [clean]: (state.counts[clean] ?? 0) + 1 };
  const transitions = { ...state.transitions };
  if (state.lastTool && state.lastTool !== clean) {
    const prevMap = { ...(transitions[state.lastTool] ?? {}) };
    prevMap[clean] = (prevMap[clean] ?? 0) + 1;
    transitions[state.lastTool] = prevMap;
  }

  const next: WorkflowMemoryState = {
    counts,
    transitions,
    lastTool: clean,
    totalActions: state.totalActions + 1,
    updatedAt: Date.now(),
  };

  try {
    getStorage()?.setItem(WORKFLOW_MEMORY_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* ignore storage quota failures */
  }
  notifyWorkflowMemoryChange();
  return next;
}

export function clearWorkflowMemory(): void {
  try {
    getStorage()?.removeItem(WORKFLOW_MEMORY_STORAGE_KEY);
  } catch {
    /* ignore */
  }
  notifyWorkflowMemoryChange();
}

export function getWorkflowInsights(currentRoute?: string, limit = 6): WorkflowInsight {
  const mem = loadWorkflowMemory();
  const frequentTools = Object.entries(mem.counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([route, count]) => ({ route, count }));

  const nextMap = new Map<string, { score: number; reason: string }>();
  const activeKey = sanitizeRouteId(currentRoute) ?? mem.lastTool;
  if (activeKey) {
    const learned = mem.transitions[activeKey];
    if (learned) {
      for (const [to, weight] of Object.entries(learned)) {
        nextMap.set(to, {
          score: weight * 10,
          reason: `Often used right after ${activeKey.replace("/", "")}`,
        });
      }
    }
    for (const [route, reason] of STATIC_NEXT_CHAINS[activeKey] ?? []) {
      const existing = nextMap.get(route);
      if (existing) {
        existing.score += 4;
      } else {
        nextMap.set(route, { score: 4, reason });
      }
    }
  }

  const nextToolSuggestions = Array.from(nextMap.entries())
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, 4)
    .map(([route, meta]) => ({ route, ...meta }));

  return {
    frequentTools,
    nextToolSuggestions,
    totalActions: mem.totalActions,
  };
}

/**
 * Pure heuristic & Rust-complexity decision helper (separated for synchronous unit testing).
 */
export function buildImageOptimalPlan(metrics: {
  flatUiScore: number;
  alphaRatio: number;
  width: number;
  height: number;
  fileCount: number;
}): BatchOptimalPreset {
  const megapixels = (metrics.width * metrics.height) / 1_000_000;
  if (metrics.alphaRatio > 0.02 || metrics.flatUiScore >= 0.55) {
    return {
      tool: "images",
      route: "/compress/images",
      headline: "Screenshot / Graphic Pipeline Detected",
      rationale:
        metrics.alphaRatio > 0.02
          ? "Transparency detected — lossless OxiPNG or high-quality WebP keeps crisp UI edges without halos."
          : "Flat graphic / UI tone distribution detected — WebP q=88 or OxiPNG preserves sharp text cleanly.",
      confidence: 0.9,
      suggestedQuality: 88,
      suggestedFormat: metrics.alphaRatio > 0.05 ? "png" : "webp",
      secondaryRoute: "/studio/image",
      secondaryLabel: "Open in Image Studio Crop",
    };
  }
  return {
    tool: "images",
    route: "/compress/images",
    headline: megapixels > 8 ? "High-Resolution Photo Pipeline" : "Photographic Compression Pipeline",
    rationale:
      megapixels > 8
        ? `Large ${metrics.width}×${metrics.height} photo (${megapixels.toFixed(1)} MP) — WebP q=82 gives high SSIM with dramatic savings.`
        : "Rich photographic texture — WebP q=82 balances visual fidelity and size.",
    confidence: 0.86,
    suggestedQuality: 82,
    suggestedFormat: "webp",
    secondaryRoute: metrics.fileCount > 1 ? "/compress/images-to-pdf" : "/image/exif",
    secondaryLabel: metrics.fileCount > 1 ? "Combine to PDF" : "Strip / Edit EXIF",
  };
}

const STATIC_CATEGORY_PRESETS: Partial<Record<DetectedCategory, BatchOptimalPreset>> = {
  svg: {
    tool: "images",
    route: "/compress/images?mode=svg",
    headline: "SVG Vector Optimization",
    rationale: "Compacts path coordinates and removes editor metadata using Rust WASM linearization.",
    confidence: 0.92,
    secondaryRoute: "/convert",
    secondaryLabel: "Rasterize SVG to PNG/WebP",
  },
  video: {
    tool: "video",
    route: "/compress/video",
    headline: "Video Hardware / FFmpeg Pipeline",
    rationale: "Uses WebCodecs + Mediabunny when compatible, with automatic clip trim & audio extraction support.",
    confidence: 0.88,
    suggestedQuality: 72,
    secondaryRoute: "/convert",
    secondaryLabel: "Extract Audio Track",
  },
  audio: {
    tool: "audio",
    route: "/compress/audio",
    headline: "Audio Compression Pipeline",
    rationale: "Encode spoken audio efficiently at 96–128 kbps Opus/AAC or music at 192 kbps.",
    confidence: 0.86,
    suggestedQuality: 80,
    secondaryRoute: "/convert",
    secondaryLabel: "Convert Audio Format",
  },
};

async function analyzePdfBatch(first: File, fileCount: number): Promise<BatchOptimalPreset> {
  try {
    const sampleCap = Math.min(first.size, 4 * 1024 * 1024);
    const isTruncated = first.size > sampleCap;
    const sample = new Uint8Array(await first.slice(0, sampleCap).arrayBuffer());
    const summary = await inspectPdfSummaryWasm(sample);
    if (summary) {
      if (summary.encrypted) {
        return {
          tool: "pdf-suite",
          route: "/pdf/protect",
          headline: "Encrypted PDF Detected",
          rationale: "Password protection marker found — open in PDF Unlock before cropping, merging, or compressing.",
          confidence: 0.96,
          secondaryRoute: "/pdf/protect",
          secondaryLabel: "Open Security Tool",
        };
      }
      if (isTruncated) {
        return {
          tool: "pdf",
          route: "/compress/pdf",
          headline: `Large PDF Batch (${fileCount} file${fileCount > 1 ? "s" : ""})`,
          rationale: "Inspected initial 4 MiB header sample only — open in Compress PDF or PDF Suite for full-document inspection.",
          confidence: 0.72,
          suggestedPdfLevel: "recommended",
          secondaryRoute: fileCount > 1 ? "/compress/merge-pdf" : "/pdf/split",
          secondaryLabel: fileCount > 1 ? "Merge PDFs" : "Open PDF Suite",
        };
      }
      if (summary.imageXObjects > 0 && !summary.hasFonts) {
        return {
          tool: "ocr",
          route: "/compress/ocr",
          headline: `Scanned Image PDF (~${summary.estimatedPages || "?"} pages)`,
          rationale: `Contains ${summary.imageXObjects} raster image XObjects with minimal embedded fonts — run OCR to make it searchable or shrink at Recommended 150 DPI.`,
          confidence: 0.9,
          suggestedPdfLevel: "recommended",
          suggestedOcrProfile: "printed",
          secondaryRoute: "/compress/pdf",
          secondaryLabel: "Compress PDF",
        };
      }
      return {
        tool: "pdf",
        route: "/compress/pdf",
        headline: `Vector / Hybrid PDF v${summary.version} (${summary.estimatedPages || 1}+ pages)`,
        rationale:
          summary.imageXObjects > 4
            ? `Found ${summary.imageXObjects} embedded images — Recommended compression shrinks images while keeping sharp vector text.`
            : "Mostly vector text & paths — edit/crop/split in PDF Suite or convert to clean Markdown.",
        confidence: 0.85,
        suggestedPdfLevel: "recommended",
        secondaryRoute: "/pdf/crop",
        secondaryLabel: "Open in PDF Reviewer",
      };
    }
  } catch {
    /* fall through to generic PDF recommendation */
  }
  return {
    tool: "pdf",
    route: "/compress/pdf",
    headline: `PDF Batch (${fileCount} file${fileCount > 1 ? "s" : ""})`,
    rationale: "Structural Recommended mode optimizes embedded images without rasterizing selectable text.",
    confidence: 0.8,
    suggestedPdfLevel: "recommended",
    secondaryRoute: fileCount > 1 ? "/compress/merge-pdf" : "/pdf/split",
    secondaryLabel: fileCount > 1 ? "Merge PDFs" : "Open PDF Suite",
  };
}

async function analyzeImageBatch(first: File, fileCount: number): Promise<BatchOptimalPreset> {
  if (typeof createImageBitmap === "function" && typeof document !== "undefined") {
    try {
      const bmp = await createImageBitmap(first);
      const maxSample = 160;
      const scale = Math.min(1, maxSample / Math.max(bmp.width, bmp.height, 1));
      const sw = Math.max(8, Math.round(bmp.width * scale));
      const sh = Math.max(8, Math.round(bmp.height * scale));
      const c = document.createElement("canvas");
      c.width = sw;
      c.height = sh;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      const fullW = bmp.width;
      const fullH = bmp.height;
      if (ctx) {
        ctx.drawImage(bmp, 0, 0, sw, sh);
        bmp.close();
        const rgba = ctx.getImageData(0, 0, sw, sh).data;
        const metrics = await analyzeContentComplexityWasm(rgba, sw, sh);
        if (metrics) {
          return buildImageOptimalPlan({
            flatUiScore: metrics.flatUiScore,
            alphaRatio: metrics.alphaRatio,
            width: fullW,
            height: fullH,
            fileCount,
          });
        }
      } else {
        bmp.close();
      }
    } catch {
      /* ignore decode errors and use metadata fallback */
    }
  }
  return {
    tool: "images",
    route: "/compress/images",
    headline: `${fileCount} Image${fileCount > 1 ? "s" : ""} Ready`,
    rationale: "Recommended balanced output: WebP at quality 82 with SSIM quality guard enabled.",
    confidence: 0.78,
    suggestedQuality: 82,
    suggestedFormat: "webp",
    secondaryRoute: "/studio/image",
    secondaryLabel: "Crop / Filter in Studio",
  };
}

/**
 * Inspect dropped files (first 64–64KB header bytes + Rust WASM PDF/image analyzers)
 * and return an optimal workflow recommendation.
 */
export async function analyzeBatchForWorkflow(files: readonly File[]): Promise<BatchOptimalPreset | null> {
  if (files.length === 0) return null;
  const first = files[0];
  let header: Uint8Array | undefined;
  try {
    header = await readFileHeaderBytes(first);
  } catch {
    header = undefined;
  }
  const detected = detectFileTypeAndActions(first, header);

  if (detected.category === "pdf") return analyzePdfBatch(first, files.length);
  if (detected.category === "image") return analyzeImageBatch(first, files.length);

  const staticPreset = STATIC_CATEGORY_PRESETS[detected.category];
  if (staticPreset) return { ...staticPreset };

  if (detected.category === "archive" || files.length > 1) {
    return {
      tool: "archives",
      route: "/tools/archives",
      headline: detected.category === "archive" ? "Archive Workbench" : "Multi-File Batch Packing",
      rationale: "Inspect contents safely with path-traversal protection or bundle into verified ZIP/TAR.GZ/7z.",
      confidence: 0.8,
      secondaryRoute: "/tools/vault",
      secondaryLabel: "Encrypt in CZ26 Vault",
    };
  }

  return null;
}
