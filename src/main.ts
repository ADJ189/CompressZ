import "./style.css";
import "./styles/workbench.css";
import { mount } from "svelte";
import App from "./App.svelte";
import { init as initRouter, navigate } from "./router";
import { initTheme } from "./lib/theme";
import { initTelemetry } from "./lib/telemetry";
import {
  applyAppearanceSettingsDom,
  getSettings,
  onSettingsChange,
  resolveExecutionProfile,
} from "./lib/settings";
import { applyBrowserProfileDom } from "./lib/browserProfile";
import { initResponsiveLayoutEngine } from "./lib/responsiveLayout";

// Anonymous error diagnostics are enabled by default to detect software crashes and issues,
// with safe storage checks and a live opt-out mechanism in Settings.
initTelemetry();

// Initialize theme preference from localStorage/system
initTheme();

// Apply browser optimization profile and appearance attributes/tokens to documentElement
const initialSettings = getSettings();
const initialProfile = resolveExecutionProfile(initialSettings);
applyBrowserProfileDom(initialProfile.browserProfile, initialProfile.deviceClass);
applyAppearanceSettingsDom(initialSettings);
initResponsiveLayoutEngine();
onSettingsChange(() => {
  const nextSettings = getSettings();
  const nextProfile = resolveExecutionProfile(nextSettings);
  applyBrowserProfileDom(nextProfile.browserProfile, nextProfile.deviceClass);
  applyAppearanceSettingsDom(nextSettings);
});

// Initialize History API router
initRouter();

// Export navigate for any global callers or inline references
(window as any).navigate = navigate;

// Mount Svelte 5 application shell
const appTarget = document.getElementById("app");
if (appTarget) {
  mount(App, { target: appTarget });
}

// Fade out and remove initial splash screen if present
const splash = document.getElementById("splash");
if (splash) {
  setTimeout(() => splash.classList.add("done"), 600);
}
