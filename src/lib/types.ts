// ── Types ─────────────────────────────────────────────────────

export type FileType =
  | "image"
  | "pdf"
  | "video"
  | "audio"
  | "gif"
  | "svg"
  | "unknown";
export type ImageFormat =
  | "image/jpeg"
  | "image/png"
  | "image/webp"
  | "image/avif"
  | "image/jxl"
  | "image/qoi"
  | "image/tiff"
  | "image/bmp"
  | "image/x-icon";
export type ImageEncoderEngine = "auto" | "mozjpeg" | "oxipng" | "imagequant";
export type ResampleKernel =
  | "auto"
  | "bilinear"
  | "nearest"
  | "catmull-rom"
  | "mitchell"
  | "lanczos2"
  | "lanczos3";
export type AudioFormat = "mp3" | "aac" | "ogg" | "opus" | "flac" | "wav";
export type VideoCodec = "h264" | "h265" | "vp9" | "vp8" | "av1";
export type PdfLevel = "low" | "recommended" | "extreme";

export type VideoHardwareAcceleration = "no-preference" | "prefer-hardware" | "prefer-software";
export type VideoContainerPreference = "mp4" | "webm" | "mkv";

export interface CompressOptions {
  // Image
  quality?: number;
  targetSizeKB?: number;
  format?: ImageFormat;
  maxWidth?: number;
  maxHeight?: number;
  stripMetadata?: boolean;
  imageEncoder?: ImageEncoderEngine;
  resampleKernel?: ResampleKernel;
  linearScaling?: boolean;
  icoSizes?: number[];
  // Video
  videoBitrate?: number;
  videoCodec?: VideoCodec;
  videoContainer?: VideoContainerPreference;
  hardwareAcceleration?: VideoHardwareAcceleration;
  videoPreset?: "ultrafast" | "fast" | "medium" | "slow";
  fps?: number;
  videoTenBit?: boolean; // 10-bit (yuv420p10le) — only meaningful for h265/av1
  videoProxy?: boolean; // edit proxy: all-intra (GOP=1), locked fps, small size
  videoTwoPass?: boolean; // 2-pass encode — only applies when a bitrate target is set (bitrate/targetSize mode)
  muteAudio?: boolean; // strip audio tracks cleanly during video encode/convert
  trimStartSec?: number; // clip trim start time in seconds (>= 0)
  trimEndSec?: number; // clip trim end time in seconds (> trimStartSec)
  // Audio
  audioFormat?: AudioFormat;
  audioBitrate?: number;
  audioSampleRate?: number;
  audioPassthrough?: boolean; // remux only (-c:a copy) — preserves lossless/surround tracks untouched
  audioTrackMode?: "first" | "all"; // video only: keep just the default audio track, or every audio track present
  audioDownmixStereo?: boolean; // video only: force included (transcoded, not copied) tracks to stereo
  subtitleMode?: "none" | "all"; // video only: drop subtitles, or passthrough every subtitle track (no burn-in)
  // PDF
  pdfCompressionLevel?: PdfLevel;
  pdfRenderScale?: number;
  // GIF
  gifToVideo?: boolean;
  // Cancellation
  signal?: AbortSignal;
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === "AbortError"
    : err instanceof Error && err.name === "AbortError";
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const reason = (signal as AbortSignal & { reason?: unknown }).reason;
    if (reason instanceof Error) throw reason;
    throw new DOMException(typeof reason === "string" ? reason : "Operation cancelled", "AbortError");
  }
}

export function assertNonEmptyOutput(
  data: Blob | ArrayBuffer | ArrayBufferView | null | undefined,
  label = "Output",
): void {
  const size = !data
    ? 0
    : data instanceof Blob
      ? data.size
      : data instanceof ArrayBuffer
        ? data.byteLength
        : data.byteLength;
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error(`${label} produced empty output (0 bytes).`);
  }
}

export type WarningSeverity = "warn" | "info";

export interface EngineWarning {
  code: string;
  engine: string;
  message: string;
  severity?: WarningSeverity;
  detail?: string;
}

export interface CompressResult {
  blob: Blob;
  originalSize: number;
  compressedSize: number;
  compressionRatio: number;
  format: string;
  width?: number;
  height?: number;
  duration?: number;
  warnings?: EngineWarning[];
}

export interface FileEntry {
  id: string;
  file: File;
  name: string;
  originalSize: number;
  type: FileType;
  status: "idle" | "compressing" | "done" | "error";
  progress?: number;
  statusMessage?: string;
  engineLog?: string[];
  startedAtMs?: number;
  pageCurrent?: number;
  pageTotal?: number;
  result?: CompressResult;
  compressedBlob?: Blob;
  compressedSize?: number;
  /** Secondary artefact from a run that produces two files (e.g. OCR pdf + txt). */
  extraBlob?: Blob;
  extraName?: string;
  thumbUrl?: string;
  error?: string;
  /** Bounded engine log for an error, shown behind a "Details" disclosure. */
  errorLog?: string[];
  /** Non-fatal fallback or fidelity warnings produced during processing. */
  warnings?: EngineWarning[];
  options?: CompressOptions;
  aiLabel?: string; // set by the local AI engine's "Smart Analyze" (see lib/aiEngine.ts) — undefined until run
}

// ── Helpers ───────────────────────────────────────────────────

/** Cryptographically strong random base-36 string of `len` characters. */
export function randomToken(len: number): string {
  let out = "";
  const buf = new Uint8Array(len * 2);
  while (out.length < len) {
    crypto.getRandomValues(buf);
    // Reject bytes >= 252 (252 = 36 * 7) so every symbol is equally likely.
    for (const b of buf) {
      if (b < 252 && out.length < len) out += (b % 36).toString(36);
    }
  }
  return out;
}

export function uid(): string {
  return randomToken(8);
}

export function formatBytes(bytes: number, decimals = 2): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB", "PB"];
  const i = Math.min(sizes.length - 1, Math.max(0, Math.floor(Math.log(bytes) / Math.log(k))));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(Math.max(0, decimals)))} ${sizes[i]}`;
}

export function detectFileType(file: File): FileType {
  const mime = file.type.toLowerCase();
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (mime === "image/gif" || ext === "gif") return "gif";
  if (mime === "image/svg+xml" || ext === "svg") return "svg";
  if (
    mime.startsWith("image/") ||
    [
      "jpg",
      "jpeg",
      "png",
      "webp",
      "avif",
      "jxl",
      "qoi",
      "bmp",
      "tiff",
      "tif",
      "heic",
      "heif",
      "ico",
      "apng",
    ].includes(ext)
  )
    return "image";
  if (mime === "application/pdf" || ext === "pdf") return "pdf";
  if (
    mime.startsWith("video/") ||
    [
      "mp4",
      "webm",
      "mov",
      "avi",
      "mkv",
      "m4v",
      "flv",
      "wmv",
      "ogv",
      "3gp",
    ].includes(ext)
  )
    return "video";
  if (
    mime.startsWith("audio/") ||
    [
      "mp3",
      "aac",
      "ogg",
      "opus",
      "flac",
      "wav",
      "m4a",
      "wma",
      "aiff",
      "aif",
    ].includes(ext)
  )
    return "audio";
  return "unknown";
}

export function getOutputExtension(result: CompressResult): string {
  // Primary: derive from the actual blob MIME type — always authoritative.
  const detected = extensionForMime(result.blob.type);
  if (detected) return detected;

  // Fallback: parse the human-readable format string (lower-cased).
  const fmt = result.format.toLowerCase();
  if (fmt.includes("webp")) return "webp";
  if (fmt.includes("jpeg xl") || fmt.includes("jxl")) return "jxl";
  if (fmt.includes("jpeg") || fmt.includes("jpg")) return "jpg";
  if (fmt.includes("png")) return "png";
  if (fmt.includes("avif")) return "avif";
  if (fmt.includes("qoi")) return "qoi";
  if (fmt.includes("tiff") || fmt.includes("tif")) return "tiff";
  if (fmt.includes("bmp")) return "bmp";
  if (fmt.includes("ico") || fmt.includes("icon")) return "ico";
  if (fmt.includes("pdf")) return "pdf";
  if (fmt.includes("webm")) return "webm";
  if (fmt.includes("mp4")) return "mp4";
  if (fmt.includes("mp3")) return "mp3";
  if (fmt.includes("aac")) return "m4a";
  if (fmt.includes("opus")) return "opus";
  if (fmt.includes("flac")) return "flac";
  if (fmt.includes("wav")) return "wav";
  if (fmt.includes("ogg")) return "ogg";
  if (fmt.includes("gif")) return "gif";
  if (fmt.includes("svg")) return "svg";
  return "bin";
}

/**
 * Map a MIME type to a safe file extension. Returns null when the type is
 * empty or unrecognised so callers can fall back to a requested format.
 * Parameter suffixes (`audio/ogg; codecs=opus`) are ignored.
 */
export interface MammothLibrary {
  convertToHtml: (input: { arrayBuffer: ArrayBuffer }) => Promise<{ value: string }>;
  extractRawText: (input: { arrayBuffer: ArrayBuffer }) => Promise<{ value: string }>;
}

export type Html2CanvasRenderer = (
  element: HTMLElement,
  options?: Record<string, unknown>,
) => Promise<HTMLCanvasElement>;

const MIME_EXT_SPECS: Record<string, string> = {
  webp: "image/webp",
  jpg: "image/jpeg",
  png: "image/png",
  avif: "image/avif",
  jxl: "image/jxl",
  qoi: "image/qoi",
  tiff: "image/tiff",
  gif: "image/gif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon image/vnd.microsoft.icon",
  pdf: "application/pdf",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  rtf: "application/rtf text/rtf",
  epub: "application/epub+zip",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  csv: "text/csv",
  zip: "application/zip application/x-zip-compressed",
  txt: "text/plain",
  html: "text/html",
  md: "text/markdown",
  webm: "video/webm audio/webm",
  mp4: "video/mp4",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  mp3: "audio/mpeg",
  m4a: "audio/mp4", // AAC in an MP4 container
  opus: "audio/opus",
  flac: "audio/flac",
  wav: "audio/wav audio/x-wav",
  ogg: "audio/ogg",
  mka: "audio/x-matroska",
};

const MIME_TO_EXTENSION: Record<string, string> = Object.create(null);
for (const [ext, mimes] of Object.entries(MIME_EXT_SPECS)) {
  for (const mime of mimes.split(" ")) {
    MIME_TO_EXTENSION[mime] = ext;
  }
}

export function extensionForMime(type: string): string | null {
  const mime = type.toLowerCase().split(";")[0].trim();
  return Object.hasOwn(MIME_TO_EXTENSION, mime) ? MIME_TO_EXTENSION[mime] : null;
}

/**
 * Build a download filename from the *actual* output blob, not the format the
 * user asked for. Canvas encoders can fall back (AVIF → WebP), GIF conversion
 * writes WebM, and MP4 containers carry AAC — trusting the request would
 * mislabel the bytes. `fallbackExt` is used only when the blob type is opaque.
 */
export function outputFilename(
  originalName: string,
  blob: Blob,
  opts: { suffix?: string; fallbackExt?: string } = {},
): string {
  const base = originalName.replace(/\.[^/.]+$/, "") || "file";
  const ext =
    extensionForMime(blob.type) ??
    (opts.fallbackExt ? opts.fallbackExt.replace(/^\./, "") : "bin");
  return `${base}${opts.suffix ?? ""}.${ext}`;
}
