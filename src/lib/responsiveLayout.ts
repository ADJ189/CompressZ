/**
 * responsiveLayout.ts — Viewport tier & ergonomics engine for CompressZ.
 *
 * Classifies active viewport width & pointer precision so complex studios,
 * grids, and modals adapt cleanly on `360px` phones through wide desktops.
 */

export type ViewportTier = "phone-compact" | "phone" | "tablet" | "desktop";
export type PointerKind = "coarse" | "fine";

export interface ResponsiveMetrics {
  width: number;
  height: number;
  tier: ViewportTier;
  pointer: PointerKind;
  isCompactPhone: boolean;
  isMobile: boolean;
  recommendedThumbColumns: number;
}

export function classifyViewportTier(width: number): ViewportTier {
  if (!Number.isFinite(width) || width <= 390) return "phone-compact";
  if (width <= 680) return "phone";
  if (width <= 1024) return "tablet";
  return "desktop";
}

export function measureResponsiveMetrics(): ResponsiveMetrics {
  const win = typeof window !== "undefined" ? window : null;
  const width = win?.innerWidth ?? 1280;
  const height = win?.innerHeight ?? 800;
  const tier = classifyViewportTier(width);
  const coarse = Boolean(win?.matchMedia?.("(pointer: coarse)")?.matches);
  const pointer: PointerKind = coarse ? "coarse" : "fine";
  const isCompactPhone = tier === "phone-compact";
  const isMobile = tier === "phone-compact" || tier === "phone";
  const recommendedThumbColumns =
    tier === "phone-compact" ? 2 : tier === "phone" ? 3 : tier === "tablet" ? 4 : 6;
  return {
    width,
    height,
    tier,
    pointer,
    isCompactPhone,
    isMobile,
    recommendedThumbColumns,
  };
}

/**
 * Syncs `data-viewport-tier` and `data-pointer-kind` onto `document.documentElement`
 * and attaches resize/media listeners returning a cleanup function.
 */
export function initResponsiveLayoutEngine(onChange?: (metrics: ResponsiveMetrics) => void): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }
  const apply = () => {
    const metrics = measureResponsiveMetrics();
    const root = document.documentElement;
    root.dataset.viewportTier = metrics.tier;
    root.dataset.pointerKind = metrics.pointer;
    root.style.setProperty("--cz-thumb-cols", String(metrics.recommendedThumbColumns));
    onChange?.(metrics);
  };
  apply();
  const mq = window.matchMedia?.("(pointer: coarse)");
  window.addEventListener("resize", apply, { passive: true });
  mq?.addEventListener?.("change", apply);
  return () => {
    window.removeEventListener("resize", apply);
    mq?.removeEventListener?.("change", apply);
  };
}
