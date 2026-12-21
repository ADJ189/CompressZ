/**
 * assetCache.ts — Unified offline & engine asset pre-cache manager.
 *
 * Manages the `compressz-engines-v1` CacheStorage bucket for engine runtimes
 * and self-hosted Rust/WASM modules. AI model weights (`cz-ai-models-v1`) are
 * owned and cleared separately in AI Vision Lab (`verifiedModelFetch.ts`).
 * Remote fetches always route via `fetchViaPagesOrCdn()` (`/cf-cdn/`).
 */

import { fetchViaPagesOrCdn } from "./cfCdn";
import { CDN_ASSET_PINS, sha256Base64 } from "./cdnIntegrity";
import { appendEngineLog } from "./engineLog";
import { getTesseractTrainedDataUrl } from "./tesseractUrls";
import type { TrustedWasmUrl } from "./wasm/wasmChecksums";
import {
  getTrustedWasmVersionedUrl,
  selectTrustedWasmUrl,
  verifyTrustedWasmPayloadBytes,
} from "./wasm/verifiedWasm";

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
  /** Original unversioned URL key in `WASM_SHA256` for self-hosted Rust/WASM entries. */
  wasmBaseUrl?: TrustedWasmUrl;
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

function buildWasmEntry(
  simdUrl: TrustedWasmUrl,
  baselineUrl: TrustedWasmUrl,
  label: string,
  approxBytes: number,
): AssetCacheEntry {
  const baseUrl = selectTrustedWasmUrl(simdUrl, baselineUrl);
  const versionedUrl = getTrustedWasmVersionedUrl(baseUrl) ?? baseUrl;
  return {
    url: versionedUrl,
    label,
    approxBytes,
    verified: Boolean(getTrustedWasmVersionedUrl(baseUrl)),
    wasmBaseUrl: baseUrl,
  };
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
    url: getTesseractTrainedDataUrl(lang),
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
      archEntries.push({
        url,
        label: pin.label,
        approxBytes: pin.bytes || 1_800_000,
        verified: Boolean(pin.sha256),
      });
    } else {
      pdfEntries.push({
        url,
        label: pin.label,
        approxBytes: pin.bytes || 900_000,
        verified: Boolean(pin.sha256),
      });
    }
  }

  const wasmEntries: AssetCacheEntry[] = [
    buildWasmEntry(
      "/wasm/compressz_imaging_simd.wasm",
      "/wasm/compressz_imaging.wasm",
      "Imaging WASM",
      1_200_000,
    ),
    buildWasmEntry(
      "/wasm/compressz_core_simd.wasm",
      "/wasm/compressz_core.wasm",
      "Core WASM",
      1_200_000,
    ),
    buildWasmEntry(
      "/wasm/compressz_crypto_simd.wasm",
      "/wasm/compressz_crypto.wasm",
      "Crypto WASM",
      800_000,
    ),
    buildWasmEntry(
      "/wasm/compressz_codecs_simd.wasm",
      "/wasm/compressz_codecs.wasm",
      "Codecs WASM",
      1_600_000,
    ),
    buildWasmEntry(
      "/wasm/compressz_ai_ocr_simd.wasm.gz",
      "/wasm/compressz_ai_ocr.wasm.gz",
      "AI OCR WASM",
      1_200_000,
    ),
  ];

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
      approxBytes: wasmEntries.reduce((s, e) => s + e.approxBytes, 0),
      entries: wasmEntries,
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
  cancelled: boolean;
}

function isAbortError(err: unknown): boolean {
  return (
    (typeof DOMException !== "undefined" && err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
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
  const summary: PrecacheRunSummary = {
    succeeded: 0,
    failed: 0,
    skipped: 0,
    cancelled: false,
  };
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

  let completed = 0;
  for (let i = 0; i < queue.length; i++) {
    if (opts?.signal?.aborted) {
      summary.cancelled = true;
      break;
    }
    const item = queue[i];
    const pct = Math.round((i / queue.length) * 100);
    opts?.onProgress?.(pct, `Caching ${item.label} (${i + 1}/${queue.length})…`);

    try {
      if (!opts?.forceRedownload) {
        const hit = await cache.match(item.url);
        if (hit) {
          summary.skipped++;
          completed++;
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

      const bytes = new Uint8Array(await res.arrayBuffer());
      if (opts?.signal?.aborted) {
        summary.cancelled = true;
        break;
      }

      // Never overwrite a valid pinned cache entry with unverified bytes.
      const cdnPin = CDN_ASSET_PINS[item.url];
      if (cdnPin) {
        const observed = await sha256Base64(bytes);
        if (observed !== cdnPin.sha256) {
          throw new Error(`SHA-256 mismatch for ${item.label}`);
        }
      } else if (item.wasmBaseUrl) {
        if (!verifyTrustedWasmPayloadBytes(bytes, item.wasmBaseUrl)) {
          throw new Error(`SHA-256 mismatch for ${item.label}`);
        }
      }

      const contentType = res.headers.get("content-type") || "application/octet-stream";
      await cache.put(
        item.url,
        new Response(bytes, {
          status: 200,
          headers: { "content-type": contentType },
        }),
      );
      summary.succeeded++;
      completed++;
      appendEngineLog({
        scope: "cache",
        engine: "asset-cache",
        level: "info",
        message: `Cached ${item.label}`,
      });
    } catch (err) {
      if (opts?.signal?.aborted || isAbortError(err)) {
        summary.cancelled = true;
        break;
      }
      summary.failed++;
      completed++;
      appendEngineLog({
        scope: "cache",
        engine: "asset-cache",
        level: "warn",
        message: `Failed to cache ${item.label}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  if (summary.cancelled) {
    const partialPct = Math.round((completed / queue.length) * 100);
    const msg = `Cancelled — ${summary.succeeded} cached, ${summary.skipped} kept${summary.failed > 0 ? `, ${summary.failed} failed` : ""}`;
    opts?.onProgress?.(partialPct, msg);
    appendEngineLog({
      scope: "cache",
      engine: "asset-cache",
      level: "info",
      message: msg,
    });
    return summary;
  }

  opts?.onProgress?.(
    100,
    `Done — ${summary.succeeded} cached, ${summary.skipped} kept, ${summary.failed} failed`,
  );
  return summary;
}

export async function requestPersistentStorage(): Promise<boolean> {
  try {
    return Boolean(await navigator.storage?.persist?.());
  } catch {
    return false;
  }
}

export async function clearAllEngineCaches(): Promise<{
  ok: boolean;
  removedCaches: string[];
  failedCaches: string[];
}> {
  const removedCaches: string[] = [];
  const failedCaches: string[] = [];
  if (typeof caches === "undefined") {
    return { ok: false, removedCaches, failedCaches: [ENGINE_CACHE_NAME] };
  }
  // Scoped strictly to ENGINE_CACHE_NAME; AI model caches (`cz-ai-models-v1`)
  // are inventoried and cleared separately in AI Vision Lab.
  for (const name of [ENGINE_CACHE_NAME]) {
    try {
      const exists = typeof caches.has === "function" ? await caches.has(name) : true;
      if (!exists) continue;
      const deleted = await caches.delete(name);
      if (deleted) {
        removedCaches.push(name);
      } else {
        failedCaches.push(name);
      }
    } catch {
      failedCaches.push(name);
    }
  }
  appendEngineLog({
    scope: "cache",
    engine: "asset-cache",
    level: failedCaches.length > 0 ? "warn" : "info",
    message:
      failedCaches.length > 0
        ? `Cleared ${removedCaches.length} engine cache bucket(s); failed: ${failedCaches.join(", ")}.`
        : `Cleared ${removedCaches.length} engine cache bucket(s).`,
  });
  return { ok: failedCaches.length === 0, removedCaches, failedCaches };
}

// ── Shared active precache task controller (survives panel unmount/remount) ──

export interface AssetCacheTaskSnapshot {
  running: boolean;
  progressPct: number;
  statusMsg: string;
  lastSummary: PrecacheRunSummary | null;
  completionId: number;
}

let taskSnapshot: AssetCacheTaskSnapshot = {
  running: false,
  progressPct: 0,
  statusMsg: "",
  lastSummary: null,
  completionId: 0,
};
let activeTaskAbort: AbortController | null = null;
const taskListeners = new Set<(snap: AssetCacheTaskSnapshot) => void>();

function emitTaskSnapshot(): void {
  const copy = { ...taskSnapshot };
  for (const fn of taskListeners) {
    try {
      fn(copy);
    } catch {
      /* ignore listener errors */
    }
  }
}

export function getAssetCacheTaskSnapshot(): AssetCacheTaskSnapshot {
  return { ...taskSnapshot };
}

export function subscribeAssetCacheTask(
  fn: (snap: AssetCacheTaskSnapshot) => void,
): () => void {
  taskListeners.add(fn);
  fn({ ...taskSnapshot });
  return () => {
    taskListeners.delete(fn);
  };
}

export function cancelAssetCacheDownload(): void {
  activeTaskAbort?.abort();
}

export async function startAssetCacheDownload(
  categoryIds: readonly AssetCacheCategoryId[],
  opts: {
    ocrLang?: string;
    forceRedownload?: boolean;
  },
): Promise<PrecacheRunSummary> {
  activeTaskAbort?.abort();
  const controller = new AbortController();
  activeTaskAbort = controller;

  taskSnapshot = {
    running: true,
    progressPct: 0,
    statusMsg: opts.forceRedownload ? "Re-downloading selected engines…" : "Preparing offline cache…",
    lastSummary: null,
    completionId: taskSnapshot.completionId,
  };
  emitTaskSnapshot();

  try {
    const summary = await precacheAssets(categoryIds, {
      ocrLang: opts.ocrLang,
      forceRedownload: opts.forceRedownload,
      signal: controller.signal,
      onProgress: (pct, label) => {
        if (activeTaskAbort !== controller) return;
        taskSnapshot = {
          ...taskSnapshot,
          progressPct: pct,
          statusMsg: label,
        };
        emitTaskSnapshot();
      },
    });
    if (activeTaskAbort === controller) {
      taskSnapshot = {
        ...taskSnapshot,
        running: false,
        lastSummary: summary,
        completionId: taskSnapshot.completionId + 1,
      };
      activeTaskAbort = null;
      emitTaskSnapshot();
    }
    return summary;
  } catch (err) {
    const fallback: PrecacheRunSummary = {
      succeeded: 0,
      failed: 1,
      skipped: 0,
      cancelled: isAbortError(err) || controller.signal.aborted,
    };
    if (activeTaskAbort === controller) {
      taskSnapshot = {
        ...taskSnapshot,
        running: false,
        statusMsg: fallback.cancelled ? "Cancelled" : `Failed: ${err instanceof Error ? err.message : String(err)}`,
        lastSummary: fallback,
        completionId: taskSnapshot.completionId + 1,
      };
      activeTaskAbort = null;
      emitTaskSnapshot();
    }
    return fallback;
  }
}
