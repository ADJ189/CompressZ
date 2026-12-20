/**
 * ocrPipeline.ts — Pure orchestration helpers for huge-PDF OCR & batch optimization.
 *
 * Includes:
 *   - Strict page range parsing (`"1-5, 10, 20-30"`)
 *   - Hybrid native-text fast path detection (skip expensive raster OCR on digital pages)
 *   - Batch queue ordering (language grouping + small-first priority to prevent starvation)
 *   - Safe elapsed / ETA formatting helper
 */

export interface NativeTextItemLike {
  str: string;
  transform?: number[];
  width?: number;
  height?: number;
}

export function parsePageRange(raw: string, totalPages: number): number[] {
  const max = Math.max(0, Math.floor(totalPages));
  if (max === 0) return [];
  const trimmed = raw.trim();
  if (!trimmed) {
    return Array.from({ length: max }, (_, i) => i + 1);
  }
  const pages = new Set<number>();
  const parts = trimmed.split(",").map((s) => s.trim()).filter(Boolean);
  for (const part of parts) {
    const rangeMatch = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      const a = Number.parseInt(rangeMatch[1], 10);
      const b = Number.parseInt(rangeMatch[2], 10);
      if (!Number.isFinite(a) || !Number.isFinite(b) || a < 1 || b < 1) {
        throw new Error(`Invalid page range "${part}".`);
      }
      const start = Math.min(a, b);
      const end = Math.min(Math.max(a, b), max);
      for (let p = start; p <= end; p++) pages.add(p);
      continue;
    }
    const singleMatch = part.match(/^\d+$/);
    if (!singleMatch) {
      throw new Error(`Invalid page number "${part}". Use formats like "1-5, 8, 12-20".`);
    }
    const n = Number.parseInt(part, 10);
    if (n < 1 || n > max) {
      throw new Error(`Page ${n} is out of range (1–${max}).`);
    }
    pages.add(n);
  }
  return Array.from(pages).sort((a, b) => a - b);
}

export function evaluateNativePageText(
  items: readonly NativeTextItemLike[],
  minNonWhitespaceChars = 40,
): { isNative: boolean; text: string; nonWsChars: number } {
  const parts: string[] = [];
  let nonWs = 0;
  for (const item of items) {
    const s = item.str ?? "";
    if (!s) continue;
    parts.push(s);
    for (let i = 0; i < s.length; i++) {
      const ch = s.charCodeAt(i);
      if (ch > 32) nonWs++;
    }
  }
  const text = parts.join(" ").replace(/\s+/g, " ").trim();
  return {
    isNative: nonWs >= minNonWhitespaceChars,
    text,
    nonWsChars: nonWs,
  };
}

export interface OcrQueueItem {
  id: string;
  originalSize: number;
  lang?: string;
}

export function orderOcrBatchQueue<T extends OcrQueueItem>(
  items: readonly T[],
  preferredLang = "eng",
): T[] {
  // Group by OCR language to keep warm worker slots reused, and sort smaller
  // jobs ahead of massive PDFs within each group so quick jobs finish fast.
  return [...items].sort((a, b) => {
    const la = a.lang ?? preferredLang;
    const lb = b.lang ?? preferredLang;
    if (la !== lb) {
      if (la === preferredLang) return -1;
      if (lb === preferredLang) return 1;
      return la.localeCompare(lb);
    }
    return a.originalSize - b.originalSize;
  });
}

export function estimateRemainingMs(
  elapsedMs: number,
  completedUnits: number,
  totalUnits: number,
): number | undefined {
  if (elapsedMs <= 0 || completedUnits <= 0 || totalUnits <= completedUnits) {
    return undefined;
  }
  const rate = elapsedMs / completedUnits;
  return Math.round(rate * (totalUnits - completedUnits));
}
