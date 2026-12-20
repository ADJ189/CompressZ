/**
 * assetCache.ts — Unified offline & engine asset pre-cache manager.
 *
 * Uses existing CacheStorage buckets (`compressz-engines-v1` and
 * `cz-ai-models-v1`) so zero new undocumented storage buckets are introduced.
 * Remote fetches always route via `fetchViaPagesOrCdn()` (`/cf-cdn/`).
 */

import { fetchViaPagesOrCdn } from "./cfCdn";
import { CDN_ASSET_PINS } from "./cdnIntegrity";
import { appendEngineLog } from "./engineLog";

export const ENGINE_CACHE_NAME = "compressz-engines-v1";
export const AI_MODEL_CACHE_NAME = "cz-ai-models-v1";

export type AssetCacheCategoryId =
  | "ocr-tesseract"
  | "pdf-docs"
  | "archives-utils"
  | "core-wasm";

export interface AssetCacheEntry {
  url: string;
  label: string;
  approxBytes: number;
  verified: boolean;
}

export interface AssetCacheCategory {
  id: AssetCacheCategoryId;
  title: string;
  description: string;
  defaultSelected: boolean;
  approxBytes: number;
  entries: AssetCacheEntry[];
}

export interface AssetCacheCategoryStatus {
  id: AssetCacheCategoryId;
  status: "cached" | "partial" | "missing";
  cachedCount: number;
  totalCount: number;
}

export interface AssetCacheInspection {
  supported: boolean;
  persisted: boolean;
  usageBytes: number;
  quotaBytes: number;
  categories: AssetCacheCategoryStatus[];
}

export function getAssetCacheCatalog(opts?: { ocrLang?: string }): AssetCacheCategory[] {
  const lang = (opts?.ocrLang ?? "eng").trim() || "eng";
  const tessEntries: AssetCacheEntry[] = [];
  for (const [url, pin] of Object.entries(CDN_ASSET_PINS)) {
    const lower = `${pin.label} ${url}`.toLowerCase();
    if (lower.includes("tesseract")) {
      tessEntries.push({
        url,
        label: pin.label,
        approxBytes: pin.bytes || 1_500_000,
        verified: Boolean(pin.sha256),
      });
    }
  }
  tessEntries.push({
    url: `https://tessdata.projectnaptha.com/4.0.0_fast/${lang}.traineddata.gz`,
    label: `Tesseract traineddata (${lang})`,
    approxBytes: 4_000_000,
    verified: false,
  });

  const pdfEntries: AssetCacheEntry[] = [];
  const archEntries: AssetCacheEntry[] = [];
  for (const [url, pin] of Object.entries(CDN_ASSET_PINS)) {
    const lower = `${pin.label} ${url}`.toLowerCase();
    if (lower.includes("tesseract")) continue;
    if (lower.includes("7z") || lower.includes("zxing")) {
      archEntries.push({ url, label: pin.label, approxBytes: pin.bytes || 1_800_000, verified: Boolean(pin.sha256) });
    } else {
      pdfEntries.push({ url, label: pin.label, approxBytes: pin.bytes || 900_000, verified: Boolean(pin.sha256) });
    }
  }

  return [
    {
      id: "ocr-tesseract",
      title: "OCR Engine (Tesseract.js 5)",
      description: `Core runtime, workers & ${lang} language traineddata`,
      defaultSelected: true,
      approxBytes: tessEntries.reduce((s, e) => s + e.approxBytes, 0),
      entries: tessEntries,
    },
    {
      id: "pdf-docs",
      title: "PDF & Office Engines",
      description: "PDF.js worker, QPDF WASM, mammoth.js & html2canvas",
      defaultSelected: true,
      approxBytes: pdfEntries.reduce((s, e) => s + e.approxBytes, 0),
      entries: pdfEntries,
    },
    {
      id: "archives-utils",
      title: "Archives & Barcodes",
      description: "7z-wasm & ZXing barcode scanner WASM",
      defaultSelected: false,
      approxBytes: archEntries.reduce((s, e) => s + e.approxBytes, 0),
      entries: archEntries,
    },
    {
      id: "core-wasm",
      title: "Self-Hosted Rust/WASM Pack",
      description: "Local imaging, codec, crypto & OCR WASM modules",
      defaultSelected: false,
      approxBytes: 6_000_000,
      entries: [
        { url: "/wasm/compressz_imaging.wasm.gz", label: "Imaging WASM", approxBytes: 1_200_000, verified: false },
        { url: "/wasm/compressz_core.wasm.gz", label: "Core WASM", approxBytes: 1_200_000, verified: false },
        { url: "/wasm/compressz_crypto.wasm.gz", label: "Crypto WASM", approxBytes: 800_000, verified: false },
        { url: "/wasm/compressz_codecs.wasm.gz", label: "Codecs WASM", approxBytes: 1_600_000, verified: false },
        { url: "/wasm/compressz_ai_ocr.wasm.gz", label: "AI OCR WASM", approxBytes: 1_200_000, verified: false },
      ],
    },
  ];
}

export async function inspectAssetCache(opts?: { ocrLang?: string }): Promise<AssetCacheInspection> {
  const catalog = getAssetCacheCatalog(opts);
  const supported = typeof caches !== "undefined";
  let usageBytes = 0;
  let quotaBytes = 0;
  let persisted = false;

  try {
    const est = await navigator.storage?.estimate?.();
    usageBytes = est?.usage ?? 0;
    quotaBytes = est?.quota ?? 0;
    persisted = Boolean(await navigator.storage?.persisted?.());
  } catch {
    /* storage API unavailable */
  }

  if (!supported) {
    return {
      supported: false,
      persisted,
      usageBytes,
      quotaBytes,
      categories: catalog.map((c) => ({
        id: c.id,
        status: "missing",
        cachedCount: 0,
        totalCount: c.entries.length,
      })),
    };
  }

  const cache = await caches.open(ENGINE_CACHE_NAME);
  const statuses: AssetCacheCategoryStatus[] = [];
  for (const cat of catalog) {
    let cachedCount = 0;
    for (const entry of cat.entries) {
      try {
        const hit = await cache.match(entry.url);
        if (hit) cachedCount++;
      } catch {
        /* ignore single match failure */
      }
    }
    statuses.push({
      id: cat.id,
      status:
        cachedCount === 0
          ? "missing"
          : cachedCount >= cat.entries.length
            ? "cached"
            : "partial",
      cachedCount,
      totalCount: cat.entries.length,
    });
  }

  return { supported: true, persisted, usageBytes, quotaBytes, categories: statuses };
}

export interface PrecacheRunSummary {
  succeeded: number;
  failed: number;
  skipped: number;
}

export async function precacheAssets(
  categoryIds: readonly AssetCacheCategoryId[],
  opts?: {
    ocrLang?: string;
    forceRedownload?: boolean;
    signal?: AbortSignal;
    onProgress?: (pct: number, label: string) => void;
  },
): Promise<PrecacheRunSummary> {
  const summary: PrecacheRunSummary = { succeeded: 0, failed: 0, skipped: 0 };
  if (typeof caches === "undefined") {
    appendEngineLog({
      scope: "cache",
      engine: "asset-cache",
      level: "warn",
      message: "CacheStorage is unavailable in this browser context.",
    });
    return summary;
  }

  const catalog = getAssetCacheCatalog({ ocrLang: opts?.ocrLang });
  const selected = catalog.filter((c) => categoryIds.includes(c.id));
  const queue = selected.flatMap((c) => c.entries);
  if (queue.length === 0) return summary;

  const cache = await caches.open(ENGINE_CACHE_NAME);
  appendEngineLog({
    scope: "cache",
    engine: "asset-cache",
    level: "info",
    message: `${opts?.forceRedownload ? "Re-downloading" : "Caching"} ${queue.length} asset(s) to disk…`,
  });

  for (let i = 0; i < queue.length; i++) {
    if (opts?.signal?.aborted) break;
    const item = queue[i];
    const pct = Math.round((i / queue.length) * 100);
    opts?.onProgress?.(pct, `Caching ${item.label} (${i + 1}/${queue.length})…`);

    try {
      if (!opts?.forceRedownload) {
        const hit = await cache.match(item.url);
        if (hit) {
          summary.skipped++;
          appendEngineLog({
            scope: "cache",
            engine: "asset-cache",
            level: "debug",
            message: `Cache hit: ${item.label}`,
          });
          continue;
        }
      }

      const fetchInit: RequestInit = {
        cache: opts?.forceRedownload ? "reload" : "default",
        signal: opts?.signal,
      };
      const res = item.url.startsWith("/")
        ? await fetch(item.url, fetchInit)
        : await fetchViaPagesOrCdn(item.url, { init: fetchInit });

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      await cache.put(item.url, res.clone());
      summary.succeeded++;
      appendEngineLog({
        scope: "cache",
        engine: "asset-cache",
        level: "info",
        message: `Cached ${item.label}`,
      });
    } catch (err) {
      summary.failed++;
      appendEngineLog({
        scope: "cache",
        engine: "asset-cache",
        level: "warn",
        message: `Failed to cache ${item.label}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  opts?.onProgress?.(100, `Done — ${summary.succeeded} cached, ${summary.skipped} kept, ${summary.failed} failed`);
  return summary;
}

export async function requestPersistentStorage(): Promise<boolean> {
  try {
    return Boolean(await navigator.storage?.persist?.());
  } catch {
    return false;
  }
}

export async function clearAllEngineCaches(): Promise<{ ok: boolean; removedCaches: string[] }> {
  const removedCaches: string[] = [];
  if (typeof caches === "undefined") return { ok: false, removedCaches };
  for (const name of [ENGINE_CACHE_NAME, AI_MODEL_CACHE_NAME, "transformers-cache"]) {
    try {
      const deleted = await caches.delete(name);
      if (deleted) removedCaches.push(name);
    } catch {
      /* ignore individual delete failure */
    }
  }
  appendEngineLog({
    scope: "cache",
    engine: "asset-cache",
    level: "info",
    message: `Cleared ${removedCaches.length} engine cache bucket(s).`,
  });
  return { ok: true, removedCaches };
}
