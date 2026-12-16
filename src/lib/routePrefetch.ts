/**
 * routePrefetch.ts — Intent-based & idle route module prefetcher.
 *
 * Preloads lazy Svelte route chunks on pointer hover / keyboard focus and
 * warms top routes during browser idle time (honoring Save-Data).
 */

type RouteModuleLoader = () => Promise<unknown>;

const prefetchedKeys = new Set<string>();

function resolveLoaderKey(route: string): string {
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

function loadRouteKey(key: string): RouteModuleLoader | null {
  switch (key) {
    case "compress/images":
      return () => import("../routes/Images.svelte");
    case "compress/pdf":
      return () => import("../routes/Pdf.svelte");
    case "compress/video":
      return () => import("../routes/Video.svelte");
    case "compress/audio":
      return () => import("../routes/Audio.svelte");
    case "compress/gif":
      return () => import("../routes/Gif.svelte");
    case "compress/ocr":
      return () => import("../routes/Ocr.svelte");
    case "compress/merge-pdf":
      return () => import("../routes/MergePdf.svelte");
    case "compress/images-to-pdf":
      return () => import("../routes/ImagesToPdf.svelte");
    case "convert":
      return () => import("../routes/Convert.svelte");
    case "convert/pdf-markdown":
      return () => import("../routes/PdfMarkdown.svelte");
    case "tools/archives":
      return () => import("../routes/Archives.svelte");
    case "tools/vault":
      return () => import("../routes/Vault.svelte");
    case "image/exif":
      return () => import("../routes/ExifEditor.svelte");
    case "tools/compare":
      return () => import("../routes/Compare.svelte");
    case "tools/barcodes":
      return () => import("../routes/Barcodes.svelte");
    case "tools/utilities":
      return () => import("../routes/Utilities.svelte");
    case "studio/image":
      return () => import("../routes/ImageStudio.svelte");
    case "studio/batch":
      return () => import("../routes/LayoutLab.svelte");
    case "tools/color":
      return () => import("../routes/ColorVectorLab.svelte");
    case "ai/images":
      return () => import("../routes/AiVisionLab.svelte");
    case "pdf":
      return () => import("../routes/PdfSuite.svelte");
    case "about":
      return () => import("../routes/About.svelte");
    case "docs":
      return () => import("../routes/Docs.svelte");
    case "privacy":
      return () => import("../routes/Privacy.svelte");
    case "settings":
      return () => import("../app/SettingsDialog.svelte");
    default:
      return null;
  }
}

function shouldRespectSaveData(): boolean {
  if (typeof navigator === "undefined") return false;
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  return Boolean(conn?.saveData);
}

/** Prefetch a route chunk once on hover/focus intent. */
export function prefetchRoute(route: string): void {
  if (shouldRespectSaveData()) return;
  const key = resolveLoaderKey(route);
  if (!key || prefetchedKeys.has(key)) return;
  const loader = loadRouteKey(key);
  if (!loader) return;
  prefetchedKeys.add(key);
  void loader().catch(() => {
    prefetchedKeys.delete(key);
  });
}

/** Warm up high-frequency routes during idle time after initial mount. */
export function scheduleIdlePrefetch(routes: readonly string[]): void {
  if (typeof window === "undefined" || shouldRespectSaveData()) return;
  const run = () => {
    for (const r of routes) {
      prefetchRoute(r);
    }
  };
  const ric = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
  if (typeof ric === "function") {
    ric(run, { timeout: 2200 });
  } else {
    setTimeout(run, 1200);
  }
}
