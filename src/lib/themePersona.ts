/**
 * themePersona.ts — Pure TypeScript metadata registry for all 7 CompressZ themes.
 *
 * Defines each scheme's brand mark ornament, progress bar visual language,
 * Settings window personality, boot intro timing, and subtle Easter egg hints.
 * Zero DOM dependencies so it stays 100% unit-testable.
 */

import type { ColorScheme } from "./theme";

export type LogoOrnament =
  | "prism"
  | "blueprint"
  | "sprout"
  | "blossom"
  | "santa-cap"
  | "retro-bevel"
  | "arcade-1up";

export type ProgressStyle =
  | "hairline"
  | "linear"
  | "dotted"
  | "silk"
  | "festive-trim"
  | "win98-blocks"
  | "arcade-led";

export type ThemeGroup = "classic" | "themed";

export interface ThemePersona {
  id: ColorScheme;
  group: ThemeGroup;
  logoOrnament: LogoOrnament;
  progressStyle: ProgressStyle;
  settingsTitle: string;
  settingsBadge: string;
  bootDurationMs: number;
  hasBootIntro: boolean;
  readyLabel: string;
  busyLabel: string;
  doneLabel: string;
  easterEggHint: string;
  shortSubtitle: string;
}

export const THEME_PERSONAS: Record<ColorScheme, ThemePersona> = {
  polished: {
    id: "polished",
    group: "classic",
    logoOrnament: "prism",
    progressStyle: "hairline",
    settingsTitle: "Settings",
    settingsBadge: "Glass",
    bootDurationMs: 250,
    hasBootIntro: false,
    readyLabel: "Ready",
    busyLabel: "Processing…",
    doneLabel: "Done",
    easterEggHint: "Clean emerald glass with subtle specular highlight",
    shortSubtitle: "Emerald glass",
  },
  origin: {
    id: "origin",
    group: "classic",
    logoOrnament: "blueprint",
    progressStyle: "linear",
    settingsTitle: "Settings",
    settingsBadge: "Heritage",
    bootDurationMs: 250,
    hasBootIntro: false,
    readyLabel: "Ready",
    busyLabel: "Processing…",
    doneLabel: "Done",
    easterEggHint: "Click the logo 5× for a CompressF heritage nod",
    shortSubtitle: "Classic indigo",
  },
  lime: {
    id: "lime",
    group: "classic",
    logoOrnament: "sprout",
    progressStyle: "dotted",
    settingsTitle: "Settings",
    settingsBadge: "Botanical",
    bootDurationMs: 250,
    hasBootIntro: false,
    readyLabel: "Ready",
    busyLabel: "Processing…",
    doneLabel: "Done",
    easterEggHint: "Minimalist leaf sprout tucked on the brand mark",
    shortSubtitle: "Botanical sage",
  },
  "soft-rose": {
    id: "soft-rose",
    group: "classic",
    logoOrnament: "blossom",
    progressStyle: "silk",
    settingsTitle: "Settings",
    settingsBadge: "Editorial",
    bootDurationMs: 250,
    hasBootIntro: false,
    readyLabel: "Ready",
    busyLabel: "Processing…",
    doneLabel: "Done",
    easterEggHint: "Delicate petal glint & silk progress beam",
    shortSubtitle: "Airy blush",
  },
  christmas: {
    id: "christmas",
    group: "themed",
    logoOrnament: "santa-cap",
    progressStyle: "festive-trim",
    settingsTitle: "Holiday Workshop Settings",
    settingsBadge: "Seasonal",
    bootDurationMs: 900,
    hasBootIntro: true,
    readyLabel: "Ready to wrap",
    busyLabel: "Wrapping…",
    doneLabel: "All wrapped!",
    easterEggHint: "Santa cap logo, festive favicon & gentle snow",
    shortSubtitle: "Pine & holly",
  },
  retro: {
    id: "retro",
    group: "themed",
    logoOrnament: "retro-bevel",
    progressStyle: "win98-blocks",
    settingsTitle: "Display Properties — Settings",
    settingsBadge: "98 / BIOS",
    bootDurationMs: 1150,
    hasBootIntro: true,
    readyLabel: "READY.",
    busyLabel: "WORKING…",
    doneLabel: "OK.",
    easterEggHint: "Type 'winver', 'ver', or 'bios' in tool search",
    shortSubtitle: "98 / DOS BIOS",
  },
  arcade: {
    id: "arcade",
    group: "themed",
    logoOrnament: "arcade-1up",
    progressStyle: "arcade-led",
    settingsTitle: "TEST MODE // SETTINGS",
    settingsBadge: "Coin-Op",
    bootDurationMs: 1150,
    hasBootIntro: true,
    readyLabel: "READY!",
    busyLabel: "LOADING STAGE…",
    doneLabel: "STAGE CLEAR!",
    easterEggHint: "Try the Konami code (↑↑↓↓←→←→BA)",
    shortSubtitle: "8-bit cabinet",
  },
};

export function getThemePersona(scheme: ColorScheme): ThemePersona {
  return THEME_PERSONAS[scheme] ?? THEME_PERSONAS.polished;
}
