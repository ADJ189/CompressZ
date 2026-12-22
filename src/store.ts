/**
 * store.ts — Central reactive state store for CompressZ.
 *
 * Implements the standard Svelte Store contract ({ subscribe, set, update })
 * using a pure TypeScript subscriber model that works both inside Svelte components
 * (via auto-subscription `$store`) and inside framework-independent TypeScript
 * controllers and unit test suites.
 *
 * State survives route navigation, preserving file queues and user settings.
 */

import type {
  FileEntry,
  ImageEncoderEngine,
  ImageFormat,
  AudioFormat,
  VideoCodec,
  PdfLevel,
  ResampleKernel,
} from "./lib/types";
import { getSettings } from "./lib/settings";
import type { OcrEngine, OcrLanguage, OcrProfile } from "./lib/ocrEngines";
import type { PdfMarkdownBundle } from "./lib/pdfToMarkdown";

export interface Writable<T> {
  subscribe: (fn: (value: T) => void) => () => void;
  set: (value: T) => void;
  update: (fn: (current: T) => T) => void;
  get: () => T;
}

export function createStore<T>(initialValue: T): Writable<T> {
  let value = initialValue;
  const subscribers = new Set<(val: T) => void>();

  return {
    subscribe(fn: (val: T) => void): () => void {
      subscribers.add(fn);
      fn(value);
      return () => {
        subscribers.delete(fn);
      };
    },
    set(newValue: T) {
      value = newValue;
      for (const fn of subscribers) {
        try {
          fn(value);
        } catch (err) {
          console.error("[store] subscriber error:", err);
        }
      }
    },
    update(updater: (current: T) => T) {
      this.set(updater(value));
    },
    get() {
      return value;
    },
  };
}

const engineDefaults = getSettings().engines;

// ── Active Route Store ─────────────────────────────────────────
export const currentRoute = createStore<string>("");
export const currentRouteUrl = createStore<string>("");

// ── Images Store ──────────────────────────────────────────────
export interface ImageState {
  files: FileEntry[];
  mode: "quality" | "targetSize";
  quality: number;
  targetSizeKB: number;
  format: ImageFormat;
  maxDim: number;
  imageEncoder: ImageEncoderEngine;
  resampleKernel: ResampleKernel;
  linearScaling: boolean;
}
export const imageStore = createStore<ImageState>({
  files: [],
  mode: "quality",
  quality: engineDefaults.images.quality,
  targetSizeKB: 200,
  format: engineDefaults.images.format,
  maxDim: engineDefaults.images.maxDim,
  imageEncoder: "auto",
  resampleKernel: "auto",
  linearScaling: false,
});

// ── Audio Store ───────────────────────────────────────────────
export interface AudioState {
  files: FileEntry[];
  fmt: AudioFormat;
  bitrate: number;
  sampleRate: number;
  stripMeta: boolean;
  passthrough: boolean;
}
export const audioStore = createStore<AudioState>({
  files: [],
  fmt: engineDefaults.audio.format,
  bitrate: engineDefaults.audio.bitrate,
  sampleRate: 0,
  stripMeta: true,
  passthrough: false,
});

// ── Video Store ───────────────────────────────────────────────
export interface VideoState {
  files: FileEntry[];
  mode: "crf" | "bitrate" | "targetSize";
  crfQuality: number;
  bitrate: number;
  targetSizeMB: number;
  codec: VideoCodec;
  preset: "auto" | "ultrafast" | "fast" | "medium" | "slow";
  maxWidth: number;
  fps: number;
  tenBit: boolean;
  proxy: boolean;
  audioPassthrough: boolean;
  twoPass: boolean;
  audioTrackMode: "first" | "all";
  audioDownmix: boolean;
  subtitleMode: "none" | "all";
  muteAudio?: boolean;
  trimStartSec?: number;
  trimEndSec?: number;
  editingId: string | null;
}
export const videoStore = createStore<VideoState>({
  files: [],
  mode: "crf",
  crfQuality: engineDefaults.video.crfQuality,
  bitrate: 2000,
  targetSizeMB: 10,
  codec: engineDefaults.video.codec,
  preset: engineDefaults.video.preset === "fast" ? "auto" : engineDefaults.video.preset,
  maxWidth: 0,
  fps: 0,
  tenBit: false,
  proxy: false,
  audioPassthrough: false,
  twoPass: false,
  audioTrackMode: "first",
  audioDownmix: false,
  subtitleMode: "none",
  muteAudio: false,
  trimStartSec: undefined,
  trimEndSec: undefined,
  editingId: null,
});

// ── GIF Store ─────────────────────────────────────────────────
export type GifVideoPreset = "webm-vp9" | "mp4-av1" | "webm-av1" | "mp4-h264";

export interface GifState {
  files: FileEntry[];
  quality: number;
  gifToVideo: boolean;
  gifVideoPreset: GifVideoPreset;
  maxWidth: number;
  fps: number;
}
export const gifStore = createStore<GifState>({
  files: [],
  quality: engineDefaults.gif.quality,
  gifToVideo: false,
  gifVideoPreset: "webm-vp9",
  maxWidth: 0,
  fps: 0,
});

// ── PDF Store ─────────────────────────────────────────────────
export interface PdfState {
  files: FileEntry[];
  level: PdfLevel;
  targetUnit: "MB" | "KB";
  targetInput: string;
  stripMeta: "auto" | "on" | "off";
}
export const pdfStore = createStore<PdfState>({
  files: [],
  level: engineDefaults.pdf.level,
  targetUnit: "MB",
  targetInput: "",
  stripMeta: "auto",
});

// ── Merge PDF Store ───────────────────────────────────────────
export interface MergeState {
  files: File[];
  busy: boolean;
}
export const mergeStore = createStore<MergeState>({
  files: [],
  busy: false,
});

// ── Images → PDF Store ────────────────────────────────────────
export interface ImagesToPdfState {
  files: File[];
  busy: boolean;
  pageSize: "auto" | "a4" | "letter";
  quality: number;
  maxDim: number;
}
export const imagesToPdfStore = createStore<ImagesToPdfState>({
  files: [],
  busy: false,
  pageSize: "auto",
  quality: engineDefaults.images.quality,
  maxDim: engineDefaults.images.maxDim,
});

// ── OCR Store ─────────────────────────────────────────────────
export interface OcrState {
  files: FileEntry[];
  engine: OcrEngine;
  profile: OcrProfile;
  language: OcrLanguage;
  renderDpi: number;
  overlayMode: boolean;
  extractText: boolean;
  symbolMode: boolean;
  busy: boolean;
  /** Primary download produced by the OCR run. */
  outputKind: "pdf" | "txt" | "both";
}
export const ocrStore = createStore<OcrState>({
  files: [],
  engine: "auto",
  profile: "printed",
  language: "auto",
  renderDpi: 200,
  overlayMode: true,
  extractText: true,
  symbolMode: false,
  busy: false,
  outputKind: "pdf",
});

// ── PDF → Markdown Workspace Store ────────────────────────────
export interface PdfMarkdownState {
  file: File | null;
  bundle: PdfMarkdownBundle | null;
  processing: boolean;
  progress: number;
  statusMessage: string;
  profile: "auto" | "printed" | "handwriting" | "mixed";
  language: OcrLanguage;
  includeVisuals: boolean;
  activePageIndex: number;
  editedMarkdown: string;
}
export const pdfMarkdownStore = createStore<PdfMarkdownState>({
  file: null,
  bundle: null,
  processing: false,
  progress: 0,
  statusMessage: "",
  profile: "auto",
  language: "eng",
  includeVisuals: true,
  activePageIndex: 0,
  editedMarkdown: "",
});

import {
  createStagedFileQueue,
  type UniversalStagedItem,
} from "./lib/stagedQueue";
export type { UniversalStagedItem } from "./lib/stagedQueue";

// ── Universal Staged File Store ───────────────────────────────
const { store: stagedUniversalFile, consume: consumeStagedUniversalFile } =
  createStagedFileQueue(createStore<UniversalStagedItem | null>(null));
export { stagedUniversalFile, consumeStagedUniversalFile };

if (typeof window !== "undefined") {
  (window as unknown as { __CZ_STAGED_FILE__?: typeof stagedUniversalFile }).__CZ_STAGED_FILE__ = stagedUniversalFile;
  window.addEventListener("compressz:stage-universal-file", (e: Event) => {
    const detail = (e as CustomEvent<UniversalStagedItem>).detail;
    if (detail?.file) {
      const target = (detail.targetRoute || "convert").replace(/^\/+/, "");
      const metaEnv = (import.meta as ImportMeta & { env?: { BASE_URL?: string } }).env;
      const base = metaEnv?.BASE_URL ?? "/";
      const baseNorm = base.endsWith("/") ? base : base + "/";
      history.pushState({}, "", baseNorm + target);
      currentRouteUrl.set(target.split("#")[0]);
      currentRoute.set(target.split("?")[0]);
      stagedUniversalFile.set(detail);
    }
  });
}

// ── Convert Store ─────────────────────────────────────────────
export type ConvertCategory =
  | "video"
  | "audio"
  | "image"
  | "pdf2office"
  | "pdf2img"
  | "img2pdf"
  | "office"
  | "docx"
  | "xlsx"
  | "pptx"
  | "odt"
  | "ods"
  | "odp"
  | "rtf"
  | "epub"
  | "html";

export interface ConvertState {
  activeCat: ConvertCategory;
  targetFormat: string;
  convertQuality: number;
  convertScaleDpi: number;
  convertImageMode: "quality" | "targetSize";
  convertTargetSizeKB: number;
  convertMaxDim: number;
  convertImageEncoder: ImageEncoderEngine;
  convertResampleKernel: ResampleKernel;
  convertLinearScaling: boolean;
  convertRasterizeSvg: boolean;
}

const VALID_IMAGE_ENCODERS = new Set<ImageEncoderEngine>(["auto", "mozjpeg", "oxipng", "imagequant"]);
const VALID_RESAMPLE_KERNELS = new Set<ResampleKernel>([
  "auto",
  "bilinear",
  "nearest",
  "catmull-rom",
  "mitchell",
  "lanczos2",
  "lanczos3",
]);

function loadInitialConvertProfile(): ConvertState {
  const fallback: ConvertState = {
    activeCat: "video",
    targetFormat: "mp4",
    convertQuality: engineDefaults.images.quality,
    convertScaleDpi: 150,
    convertImageMode: "quality",
    convertTargetSizeKB: 200,
    convertMaxDim: engineDefaults.images.maxDim,
    convertImageEncoder: "auto",
    convertResampleKernel: "auto",
    convertLinearScaling: false,
    convertRasterizeSvg: false,
  };
  if (typeof localStorage === "undefined") return fallback;
  try {
    const saved = localStorage.getItem("cz-convert-profile");
    if (!saved) return fallback;
    const p = JSON.parse(saved);
    const validCats = new Set<string>([
      "video",
      "audio",
      "image",
      "pdf2office",
      "pdf2img",
      "img2pdf",
      "office",
      "docx",
      "xlsx",
      "pptx",
      "odt",
      "ods",
      "odp",
      "rtf",
      "epub",
      "html",
    ]);
    const activeCat = validCats.has(p.activeCat)
      ? (p.activeCat as ConvertCategory)
      : fallback.activeCat;
    const convertQuality =
      typeof p.convertQuality === "number" && Number.isFinite(p.convertQuality)
        ? Math.max(1, Math.min(100, Math.round(p.convertQuality)))
        : fallback.convertQuality;
    const convertScaleDpi =
      typeof p.convertScaleDpi === "number" && Number.isFinite(p.convertScaleDpi)
        ? Math.max(72, Math.min(600, Math.round(p.convertScaleDpi)))
        : fallback.convertScaleDpi;
    const targetFormat =
      typeof p.targetFormat === "string" && p.targetFormat.trim()
        ? p.targetFormat.trim()
        : fallback.targetFormat;
    const convertImageMode =
      p.convertImageMode === "targetSize" ? "targetSize" : "quality";
    const convertTargetSizeKB =
      typeof p.convertTargetSizeKB === "number" && Number.isFinite(p.convertTargetSizeKB)
        ? Math.max(10, Math.min(100_000, Math.round(p.convertTargetSizeKB)))
        : fallback.convertTargetSizeKB;
    const convertMaxDim =
      typeof p.convertMaxDim === "number" && Number.isFinite(p.convertMaxDim)
        ? Math.max(0, Math.min(16_384, Math.round(p.convertMaxDim)))
        : fallback.convertMaxDim;
    const convertImageEncoder = VALID_IMAGE_ENCODERS.has(p.convertImageEncoder)
      ? (p.convertImageEncoder as ImageEncoderEngine)
      : fallback.convertImageEncoder;
    const convertResampleKernel = VALID_RESAMPLE_KERNELS.has(p.convertResampleKernel)
      ? (p.convertResampleKernel as ResampleKernel)
      : fallback.convertResampleKernel;
    const convertLinearScaling =
      typeof p.convertLinearScaling === "boolean"
        ? p.convertLinearScaling
        : fallback.convertLinearScaling;
    const convertRasterizeSvg =
      typeof p.convertRasterizeSvg === "boolean"
        ? p.convertRasterizeSvg
        : fallback.convertRasterizeSvg;
    return {
      activeCat,
      targetFormat,
      convertQuality,
      convertScaleDpi,
      convertImageMode,
      convertTargetSizeKB,
      convertMaxDim,
      convertImageEncoder,
      convertResampleKernel,
      convertLinearScaling,
      convertRasterizeSvg,
    };
  } catch {
    return fallback;
  }
}

export const convertStore = createStore<ConvertState>(loadInitialConvertProfile());

export function saveConvertProfile(state: ConvertState): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(
      "cz-convert-profile",
      JSON.stringify({
        activeCat: state.activeCat,
        targetFormat: state.targetFormat,
        convertQuality: state.convertQuality,
        convertScaleDpi: state.convertScaleDpi,
        convertImageMode: state.convertImageMode,
        convertTargetSizeKB: state.convertTargetSizeKB,
        convertMaxDim: state.convertMaxDim,
        convertImageEncoder: state.convertImageEncoder,
        convertResampleKernel: state.convertResampleKernel,
        convertLinearScaling: state.convertLinearScaling,
        convertRasterizeSvg: state.convertRasterizeSvg,
      }),
    );
  } catch {
    // storage quota or unavailable
  }
}

export interface EngineSyncScope {
  images?: boolean;
  audio?: boolean;
  video?: boolean;
  pdf?: boolean;
}

/**
 * Propagates updated engine settings (or reset defaults) into live tool stores.
 */
export function syncEngineSettingsToStores(scope?: EngineSyncScope): void {
  const current = getSettings().engines;
  if (!scope || scope.images) {
    imageStore.update((s) => ({
      ...s,
      quality: current.images.quality,
      format: current.images.format,
      maxDim: current.images.maxDim,
    }));
  }
  if (!scope || scope.audio) {
    audioStore.update((s) => ({
      ...s,
      fmt: current.audio.format,
      bitrate: current.audio.bitrate,
    }));
  }
  if (!scope || scope.video) {
    videoStore.update((s) => ({
      ...s,
      crfQuality: current.video.crfQuality,
      codec: current.video.codec,
      preset: current.video.preset === "fast" ? "auto" : current.video.preset,
    }));
  }
  if (!scope || scope.pdf) {
    pdfStore.update((s) => ({
      ...s,
      level: current.pdf.level,
    }));
  }
}
