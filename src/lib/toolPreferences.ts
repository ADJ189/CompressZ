/**
 * toolPreferences.ts — Persistent per-tool quality, bitrate, DPI, and format memory.
 *
 * Stored under `cz-tool-prefs-v1` (gated by `settings.engines.rememberPerToolQuality`).
 * Stores ONLY numeric parameters and short codec/format enums — never filenames or file bytes.
 */

export type ToolPrefId =
  | "images"
  | "pdf"
  | "video"
  | "audio"
  | "gif"
  | "imagesToPdf"
  | "ocr"
  | "convert";

export interface ToolPreferenceEntry {
  quality?: number;
  format?: string;
  preset?: string;
  videoCodec?: string;
  videoBitrateKbps?: number;
  audioFormat?: string;
  audioBitrate?: number;
  maxWidth?: number | null;
  maxHeight?: number | null;
  targetSizeKB?: number | null;
  ocrEngine?: string;
  ocrDpi?: number;
  fps?: number;
  updatedAt: number;
}

export type ToolPreferencesMap = Partial<Record<ToolPrefId, ToolPreferenceEntry>>;

export const TOOL_PREFS_STORAGE_KEY = "cz-tool-prefs-v1";

const VALID_IDS: ReadonlySet<ToolPrefId> = new Set([
  "images",
  "pdf",
  "video",
  "audio",
  "gif",
  "imagesToPdf",
  "ocr",
  "convert",
]);

function clampFinite(val: unknown, min: number, max: number): number | undefined {
  if (typeof val !== "number" || !Number.isFinite(val)) return undefined;
  return Math.max(min, Math.min(max, Math.round(val)));
}

function sanitizeString(val: unknown, maxLen = 32, allowSlash = false): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  const pattern = allowSlash
    ? /^[a-z0-9._+-]+(?:\/[a-z0-9._+-]+)?$/i
    : /^[a-z0-9._+-]+$/i;
  if (!pattern.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizeEntry(raw: unknown): ToolPreferenceEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const entry: ToolPreferenceEntry = {
    updatedAt: typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt) ? r.updatedAt : Date.now(),
  };
  const q = clampFinite(r.quality, 1, 100);
  if (q !== undefined) entry.quality = q;
  const fmt = sanitizeString(r.format, 32, true);
  if (fmt) entry.format = fmt;
  const preset = sanitizeString(r.preset, 32);
  if (preset) entry.preset = preset;
  const vc = sanitizeString(r.videoCodec, 24);
  if (vc) entry.videoCodec = vc;
  const vb = clampFinite(r.videoBitrateKbps, 64, 50_000);
  if (vb !== undefined) entry.videoBitrateKbps = vb;
  const af = sanitizeString(r.audioFormat, 24);
  if (af) entry.audioFormat = af;
  const ab = clampFinite(r.audioBitrate, 32, 1024);
  if (ab !== undefined) entry.audioBitrate = ab;
  if (r.maxWidth === null) entry.maxWidth = null;
  else {
    const mw = clampFinite(r.maxWidth, 32, 16_384);
    if (mw !== undefined) entry.maxWidth = mw;
  }
  if (r.maxHeight === null) entry.maxHeight = null;
  else {
    const mh = clampFinite(r.maxHeight, 32, 16_384);
    if (mh !== undefined) entry.maxHeight = mh;
  }
  if (r.targetSizeKB === null) entry.targetSizeKB = null;
  else {
    const ts = clampFinite(r.targetSizeKB, 1, 1_000_000);
    if (ts !== undefined) entry.targetSizeKB = ts;
  }
  const oe = sanitizeString(r.ocrEngine, 24);
  if (oe) entry.ocrEngine = oe;
  const dpi = clampFinite(r.ocrDpi, 72, 600);
  if (dpi !== undefined) entry.ocrDpi = dpi;
  const fps = clampFinite(r.fps, 1, 120);
  if (fps !== undefined) entry.fps = fps;
  return entry;
}

export function loadToolPreferences(): ToolPreferencesMap {
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage;
    if (!ls) return {};
    const raw = ls.getItem(TOOL_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    const clean: ToolPreferencesMap = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (!VALID_IDS.has(k as ToolPrefId)) continue;
      const entry = sanitizeEntry(v);
      if (entry) clean[k as ToolPrefId] = entry;
    }
    return clean;
  } catch {
    return {};
  }
}

export function getToolPreference(tool: ToolPrefId): ToolPreferenceEntry | null {
  const all = loadToolPreferences();
  return all[tool] ?? null;
}

export function saveToolPreference(
  tool: ToolPrefId,
  patch: Omit<ToolPreferenceEntry, "updatedAt">,
  enabled = true,
): ToolPreferencesMap {
  if (!enabled || !VALID_IDS.has(tool)) return loadToolPreferences();
  const current = loadToolPreferences();
  const prev = current[tool] ?? { updatedAt: 0 };
  const merged = sanitizeEntry({ ...prev, ...patch, updatedAt: Date.now() });
  if (!merged) return current;
  const next: ToolPreferencesMap = { ...current, [tool]: merged };
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage;
    ls?.setItem(TOOL_PREFS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* ignore storage quota failures */
  }
  return next;
}

export function clearToolPreferences(): void {
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage;
    ls?.removeItem(TOOL_PREFS_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}
