/**
 * themeEasterEggs.ts — Lightweight, CSP-safe Easter egg helpers for CompressZ themes.
 *
 * Includes:
 *   - Pure Konami code sequence detector (Arcade "FREE PLAY" unlock)
 *   - Retro command matcher (`winver`, `ver`, `bios`, `dir`)
 *   - Once-per-session boot intro gate (`cz-boot-seen` in sessionStorage)
 *   - Dynamic CSP-safe SVG data-URI favicon helper
 */

import type { ColorScheme } from "./theme";
import { THEME_PERSONAS } from "./themePersona";

export const BOOT_SEEN_KEY = "cz-boot-seen";

export const KONAMI_SEQUENCE: readonly string[] = [
  "arrowup",
  "arrowup",
  "arrowdown",
  "arrowdown",
  "arrowleft",
  "arrowright",
  "arrowleft",
  "arrowright",
  "b",
  "a",
];

export interface KonamiTracker {
  pushKey: (key: string) => boolean;
  reset: () => void;
}

export function createKonamiTracker(): KonamiTracker {
  let index = 0;
  return {
    pushKey(key: string): boolean {
      const norm = key.toLowerCase();
      if (norm === KONAMI_SEQUENCE[index]) {
        index += 1;
        if (index === KONAMI_SEQUENCE.length) {
          index = 0;
          return true;
        }
        return false;
      }
      index = norm === KONAMI_SEQUENCE[0] ? 1 : 0;
      return false;
    },
    reset(): void {
      index = 0;
    },
  };
}

export type RetroCommand = "winver" | "bios" | "dir";

export function matchRetroCommand(rawQuery: string): RetroCommand | null {
  const q = rawQuery.trim().toLowerCase();
  if (q === "winver" || q === "ver") return "winver";
  if (q === "bios" || q === "boot") return "bios";
  if (q === "dir" || q === "ls") return "dir";
  return null;
}

export function hasSeenBootIntro(): boolean {
  try {
    return typeof sessionStorage !== "undefined" && sessionStorage.getItem(BOOT_SEEN_KEY) === "1";
  } catch {
    return false;
  }
}

export function markBootIntroSeen(opts: { setDomAttr?: boolean } = {}): void {
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.setItem(BOOT_SEEN_KEY, "1");
    }
  } catch {
    /* sessionStorage blocked or unavailable */
  }
  if (opts.setDomAttr !== false) {
    markBootIntroDomSeen();
  }
}

export function markBootIntroDomSeen(): void {
  if (typeof document !== "undefined") {
    document.documentElement.setAttribute("data-boot-seen", "true");
  }
}

export function shouldShowBootIntro(
  scheme: ColorScheme,
  effectsEnabled: boolean,
  reducedMotion: boolean,
  alreadySeen: boolean = hasSeenBootIntro(),
): boolean {
  if (!effectsEnabled || reducedMotion || alreadySeen) return false;
  return THEME_PERSONAS[scheme]?.hasBootIntro ?? false;
}

/** Signature CompressZ blue logo fill kept consistent across all themes. */
export const SIGNATURE_LOGO_BG = "#3b5bdb";

export function faviconDataUriForScheme(scheme: ColorScheme, effectsEnabled: boolean): string | null {
  if (!effectsEnabled) return null;
  if (
    scheme !== "christmas" &&
    scheme !== "lime" &&
    scheme !== "soft-rose" &&
    scheme !== "retro" &&
    scheme !== "arcade"
  ) {
    return null;
  }
  const rx = scheme === "retro" ? 0 : scheme === "arcade" ? 4 : 9;
  const ornament =
    scheme === "christmas"
      ? `<g transform="rotate(12 21 9)"><path d="M10 11C13 2 24 0 30 9L24 12H10Z" fill="#dc2626" stroke="#7f1d1d" stroke-width="1"/><rect x="8.5" y="9.5" width="17" height="3.6" rx="1.8" fill="#ffffff" stroke="#cbd5e1" stroke-width="0.6"/><circle cx="30" cy="10" r="2.6" fill="#ffffff" stroke="#cbd5e1" stroke-width="0.6"/></g>`
      : scheme === "lime"
        ? `<path d="M22 9C22 4 27 2.5 30 3C29.5 7.5 26.5 9.8 22 9Z" fill="#a3e635" stroke="#365314" stroke-width="0.7"/><path d="M21.5 9.5C19.5 5 15.5 4 13.5 5C15 8 18 10 21.5 9.5Z" fill="#84cc16" stroke="#365314" stroke-width="0.7"/>`
        : scheme === "soft-rose"
          ? `<g transform="translate(18 0)"><circle cx="6" cy="3" r="2.6" fill="#fda4af"/><circle cx="9" cy="6" r="2.6" fill="#fb7185"/><circle cx="6" cy="9" r="2.6" fill="#fda4af"/><circle cx="3" cy="6" r="2.6" fill="#fb7185"/><circle cx="6" cy="6" r="1.4" fill="#fff1f5"/></g>`
          : scheme === "retro"
            ? `<rect x="1" y="3.5" width="28" height="27.5" fill="none" stroke="#dfdfdf" stroke-width="1.8"/>`
            : `<rect x="18" y="0.5" width="13" height="8.5" rx="1.5" fill="#fbbf24" stroke="#090616" stroke-width="1"/>`;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect y="3" width="30" height="29" rx="${rx}" fill="${SIGNATURE_LOGO_BG}"/><path d="M7 15L11 11L15 15L19 11" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M7 20L11 16L15 20L19 16" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" opacity=".55" fill="none"/><path d="M7 25L11 21L15 25L19 21" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" opacity=".25" fill="none"/>${ornament}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export function syncThemedFavicon(scheme: ColorScheme, effectsEnabled: boolean): void {
  if (typeof document === "undefined") return;
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) return;
  const uri = faviconDataUriForScheme(scheme, effectsEnabled);
  link.setAttribute("href", uri ?? "/favicon.svg");
}
