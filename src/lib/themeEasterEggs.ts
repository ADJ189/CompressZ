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

export function markBootIntroSeen(): void {
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.setItem(BOOT_SEEN_KEY, "1");
    }
  } catch {
    /* sessionStorage blocked or unavailable */
  }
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

const FAVICON_BG: Record<ColorScheme, string> = {
  polished: "#047857",
  origin: "#4347b5",
  lime: "#3f6212",
  "soft-rose": "#be185d",
  christmas: "#b91c1c",
  retro: "#000080",
  arcade: "#0891b2",
};

export function faviconDataUriForScheme(scheme: ColorScheme, effectsEnabled: boolean): string | null {
  if (!effectsEnabled) return null;
  if (scheme !== "christmas" && scheme !== "lime" && scheme !== "retro" && scheme !== "arcade") {
    return null;
  }
  const bg = FAVICON_BG[scheme];
  const rx = scheme === "retro" ? 0 : scheme === "arcade" ? 3 : 8;
  const ornament =
    scheme === "christmas"
      ? `<path d="M12 7C16 1 25 2 29 9L24 11H12Z" fill="#dc2626"/><rect x="11" y="9" width="15" height="3.2" rx="1.6" fill="#ffffff"/><circle cx="29" cy="10" r="2.6" fill="#ffffff"/>`
      : scheme === "lime"
        ? `<path d="M23 9C23 4 28 3 30 3C30 8 27 10 23 9Z" fill="#a3e635"/><path d="M22 9C20 5 16 4 14 5C15 8 18 10 22 9Z" fill="#84cc16"/>`
        : scheme === "retro"
          ? `<rect x="1" y="1" width="30" height="30" fill="none" stroke="#dfdfdf" stroke-width="2"/>`
          : `<rect x="19" y="1" width="12" height="8" rx="1" fill="#fbbf24"/>`;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect y="3" width="30" height="29" rx="${rx}" fill="${bg}"/><path d="M7 15L11 11L15 15L19 11" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M7 20L11 16L15 20L19 16" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" opacity=".55" fill="none"/><path d="M7 25L11 21L15 25L19 21" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" opacity=".25" fill="none"/>${ornament}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export function syncThemedFavicon(scheme: ColorScheme, effectsEnabled: boolean): void {
  if (typeof document === "undefined") return;
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) return;
  const uri = faviconDataUriForScheme(scheme, effectsEnabled);
  link.setAttribute("href", uri ?? "/favicon.svg");
}
