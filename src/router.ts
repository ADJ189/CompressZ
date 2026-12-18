/**
 * router.ts — History API client router for CompressZ.
 *
 * Dispatches routes and syncs with currentRoute store for Svelte reactivity.
 */

import { currentRoute, currentRouteUrl } from "./store";
import { trackRecent } from "./lib/recents";

type Handler = (params?: Record<string, string>) => void;
const handlers = new Map<string, Handler>();

const BASE: string = (import.meta as any).env?.BASE_URL ?? "/";
const BASE_NORM = BASE.endsWith("/") ? BASE : BASE + "/";

export function on(route: string, fn: Handler) {
  handlers.set(route, fn);
}

export function navigate(route: string, opts: { replace?: boolean } = {}) {
  const clean = route.replace(/^\/+/, "");
  const full = BASE_NORM + clean;
  if (opts.replace) history.replaceState({}, "", full);
  else history.pushState({}, "", full);
  dispatch(full);
}

export function getRouteFromPath(path: string): string {
  const cleanPath = path.split("?")[0].split("#")[0];
  const stripped = cleanPath.startsWith(BASE_NORM)
    ? cleanPath.slice(BASE_NORM.length)
    : cleanPath.replace(/^\//, "");
  return stripped.replace(/\/$/, "");
}

function getRouteWithQueryFromPath(path: string): string {
  const route = getRouteFromPath(path);
  const hashless = path.split("#")[0];
  const qIdx = hashless.indexOf("?");
  if (qIdx < 0) return route;
  return route ? `${route}${hashless.slice(qIdx)}` : "";
}

import { getSettings } from "./lib/settings";

export function dispatch(path: string) {
  const route = getRouteFromPath(path);
  const routeWithQuery = getRouteWithQueryFromPath(path);
  currentRouteUrl.set(routeWithQuery);
  currentRoute.set(route);
  trackRecent(routeWithQuery);
  const trackHabits = getSettings().ai.trackWorkflowHabits;
  if (trackHabits) {
    void import("./lib/aiOrganizer").then(({ recordWorkflowUse }) => {
      recordWorkflowUse("/" + route, true);
    }).catch(() => { /* ignore non-critical telemetry failure */ });
  }

  // Validate route pattern and safely invoke registered handler (allow empty route for home)
  if ((route === "" || /^[a-zA-Z0-9_\-/]+$/.test(route)) && handlers.has(route)) {
    const handler = handlers.get(route);
    if (typeof handler === "function") {
      handler();
      return;
    }
  }

  const fallback = handlers.get("*");
  if (typeof fallback === "function") {
    fallback();
  }
}

export function init() {
  window.addEventListener("popstate", () => dispatch(location.pathname + location.search));
  document.addEventListener("click", (e) => {
    const el = (e.target as Element).closest(
      "[data-nav]",
    ) as HTMLElement | null;
    if (!el) return;
    if (
      e.defaultPrevented ||
      e.button !== 0 ||
      e.metaKey ||
      e.ctrlKey ||
      e.shiftKey ||
      e.altKey
    )
      return;
    const href = (el as HTMLAnchorElement).getAttribute("href");
    if (href) {
      try {
        if (new URL(href, location.href).origin !== location.origin) return;
      } catch {
        return;
      }
    }
    e.preventDefault();
    navigate(el.dataset.nav ?? "");
  });
  dispatch(location.pathname + location.search);
}
