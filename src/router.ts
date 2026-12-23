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
const BASE_NO_SLASH = BASE_NORM.length > 1 ? BASE_NORM.slice(0, -1) : "/";

let _initialized = false;

export function on(route: string, fn: Handler) {
  handlers.set(route, fn);
}

function normalizeRouteInput(route: string): string {
  const hashless = route.split("#")[0];
  const qIdx = hashless.indexOf("?");
  const rawPath = qIdx >= 0 ? hashless.slice(0, qIdx) : hashless;
  const query = qIdx >= 0 ? hashless.slice(qIdx) : "";
  const cleanSegments: string[] = [];
  for (const part of rawPath.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      cleanSegments.pop();
      continue;
    }
    cleanSegments.push(part);
  }
  return cleanSegments.join("/") + query;
}

export function navigate(route: string, opts: { replace?: boolean } = {}) {
  const clean = normalizeRouteInput(route);
  const full = BASE_NORM + clean;
  const currentFull = location.pathname + location.search;
  if (full === currentFull && !opts.replace) {
    dispatch(full);
    return;
  }
  if (opts.replace) history.replaceState({}, "", full);
  else history.pushState({}, "", full);
  dispatch(full);
}

export function getRouteFromPath(path: string): string {
  const cleanPath = path.split("?")[0].split("#")[0];
  let stripped: string;
  if (BASE_NORM !== "/" && cleanPath === BASE_NO_SLASH) {
    stripped = "";
  } else if (cleanPath.startsWith(BASE_NORM)) {
    stripped = cleanPath.slice(BASE_NORM.length);
  } else {
    stripped = cleanPath.replace(/^\/+/, "");
  }
  const parts: string[] = [];
  for (const seg of stripped.split("/")) {
    if (!seg || seg === ".") continue;
    let decoded = seg;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      /* keep raw segment if malformed percent-encoding */
    }
    if (decoded === "..") {
      parts.pop();
      continue;
    }
    parts.push(decoded);
  }
  return parts.join("/");
}

function getRouteWithQueryFromPath(path: string): string {
  const route = getRouteFromPath(path);
  const hashless = path.split("#")[0];
  const qIdx = hashless.indexOf("?");
  if (qIdx < 0) return route;
  return `${route}${hashless.slice(qIdx)}`;
}

import { getSettings } from "./lib/settings";
import { recordWorkflowUse } from "./lib/aiOrganizer";
import { getRouteLoader } from "./lib/routePrefetch";

export function dispatch(path: string) {
  const route = getRouteFromPath(path);
  const routeWithQuery = getRouteWithQueryFromPath(path);
  const isKnownRoute =
    route === "" ||
    route === "home" ||
    handlers.has(route) ||
    Boolean(getRouteLoader(route));

  currentRouteUrl.set(routeWithQuery);
  currentRoute.set(route);
  if (isKnownRoute) {
    trackRecent(routeWithQuery);
    const trackHabits = getSettings().ai.trackWorkflowHabits;
    if (trackHabits) {
      try {
        recordWorkflowUse("/" + route, true);
      } catch {
        /* ignore non-critical telemetry failure */
      }
    }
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
  if (_initialized) {
    dispatch(location.pathname + location.search);
    return;
  }
  _initialized = true;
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
    const anchor = el as HTMLAnchorElement;
    if (anchor.hasAttribute("download")) return;
    const targetAttr = anchor.getAttribute("target");
    if (targetAttr && targetAttr !== "_self") return;
    const href = anchor.getAttribute("href");
    if (href) {
      try {
        if (new URL(href, location.href).origin !== location.origin) return;
      } catch {
        return;
      }
    }
    e.preventDefault();
    const dest = el.dataset.nav ?? (href ? getRouteFromPath(new URL(href, location.href).pathname) : "");
    navigate(dest);
  });
  dispatch(location.pathname + location.search);
}
