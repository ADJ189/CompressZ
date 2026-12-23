/**
 * routePrefetch.ts — Canonical lazy route loader registry + intent prefetcher.
 *
 * Centralizes Svelte route chunk imports for AppShell and preloads chunks on
 * pointer hover, keyboard focus, or idle time (honoring Save-Data).
 */

export type RouteModuleLoader = () => Promise<{ default: any }>;

const prefetchedKeys = new Set<string>();

const ROUTE_LOADERS: Record<string, RouteModuleLoader> = {
  "compress/images": () => import("../routes/Images.svelte"),
  "compress/pdf": () => import("../routes/Pdf.svelte"),
  "compress/video": () => import("../routes/Video.svelte"),
  "compress/audio": () => import("../routes/Audio.svelte"),
  "compress/gif": () => import("../routes/Gif.svelte"),
  "compress/ocr": () => import("../routes/Ocr.svelte"),
  "compress/merge-pdf": () => import("../routes/MergePdf.svelte"),
  "compress/images-to-pdf": () => import("../routes/ImagesToPdf.svelte"),
  convert: () => import("../routes/Convert.svelte"),
  "convert/pdf-markdown": () => import("../routes/PdfMarkdown.svelte"),
  "tools/archives": () => import("../routes/Archives.svelte"),
  "tools/vault": () => import("../routes/Vault.svelte"),
  "image/exif": () => import("../routes/ExifEditor.svelte"),
  "tools/compare": () => import("../routes/Compare.svelte"),
  "tools/barcodes": () => import("../routes/Barcodes.svelte"),
  "tools/utilities": () => import("../routes/Utilities.svelte"),
  "studio/image": () => import("../routes/ImageStudio.svelte"),
  "studio/batch": () => import("../routes/LayoutLab.svelte"),
  "tools/color": () => import("../routes/ColorVectorLab.svelte"),
  "ai/images": () => import("../routes/AiVisionLab.svelte"),
  pdf: () => import("../routes/PdfSuite.svelte"),
  about: () => import("../routes/About.svelte"),
  docs: () => import("../routes/Docs.svelte"),
  privacy: () => import("../routes/Privacy.svelte"),
  settings: () => import("../routes/Settings.svelte"),
};

export function resolveRouteLoaderKey(route: string): string {
  const clean = route.replace(/^\/+/, "").split("?")[0].replace(/\/$/, "");
  if (
    clean === "pdf" ||
    clean.startsWith("pdf/") ||
    clean === "pdf-suite" ||
    clean.startsWith("pdf-suite/")
  ) {
    return "pdf";
  }
  if (clean === "archives") return "tools/archives";
  if (clean === "vault") return "tools/vault";
  if (clean === "tools/vector") return "tools/color";
  return clean;
}

function lookupRouteLoader(key: string): RouteModuleLoader | null {
  return Object.prototype.hasOwnProperty.call(ROUTE_LOADERS, key) ? ROUTE_LOADERS[key] : null;
}

export function getRouteLoader(route: string): RouteModuleLoader | null {
  return lookupRouteLoader(resolveRouteLoaderKey(route));
}

function shouldRespectSaveData(): boolean {
  if (typeof navigator === "undefined") return false;
  const conn = (navigator as Navigator & {
    connection?: { saveData?: boolean; effectiveType?: string };
  }).connection;
  if (conn?.saveData) return true;
  if (conn?.effectiveType === "slow-2g" || conn?.effectiveType === "2g" || conn?.effectiveType === "3g") {
    return true;
  }
  return false;
}

/** Prefetch a route chunk once on hover/focus intent. */
export function prefetchRoute(route: string): void {
  if (shouldRespectSaveData()) return;
  const key = resolveRouteLoaderKey(route);
  if (!key || prefetchedKeys.has(key)) return;
  const loader = lookupRouteLoader(key);
  if (!loader) return;
  prefetchedKeys.add(key);
  try {
    void Promise.resolve(loader()).catch(() => {
      prefetchedKeys.delete(key);
    });
  } catch {
    prefetchedKeys.delete(key);
  }
}

/** Preload any lazy component/dialog without risking an unhandled rejection. */
export function preloadModule(loader: () => Promise<unknown>): void {
  if (shouldRespectSaveData()) return;
  void loader().catch(() => {});
}

/** Warm up high-frequency routes during idle time after initial mount. */
export function scheduleIdlePrefetch(routes: readonly string[]): void {
  if (typeof window === "undefined" || shouldRespectSaveData()) return;
  const run = () => {
    for (const r of routes) {
      prefetchRoute(r);
    }
  };
  const ric = (
    window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    }
  ).requestIdleCallback;
  if (typeof ric === "function") {
    ric(run, { timeout: 2200 });
  } else {
    setTimeout(run, 1200);
  }
}
