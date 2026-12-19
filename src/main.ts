import "./style.css";
import "./styles/workbench.css";
import { mount } from "svelte";
import App from "./App.svelte";
import { init as initRouter, navigate } from "./router";
import { initTheme } from "./lib/theme";
import { initTelemetry, installEarlyErrorCapture, isTelemetryOptedOut } from "./lib/telemetry";
import {
  applyAppearanceSettingsDom,
  getSettings,
  onSettingsChange,
  resolveExecutionProfile,
} from "./lib/settings";
import { applyBrowserProfileDom } from "./lib/browserProfile";
import { initResponsiveLayoutEngine } from "./lib/responsiveLayout";

const startupStartMs = typeof performance !== "undefined" ? performance.now() : Date.now();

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
declare global {
  interface Window {
    navigate?: typeof navigate;
  }
}
window.navigate = navigate;

// Capture synchronous startup/mount exceptions before mount runs
installEarlyErrorCapture();

// Mount Svelte 5 application shell
const appTarget = document.getElementById("app");
if (appTarget) {
  try {
    mount(App, { target: appTarget });
  } catch (err) {
    // The rethrown error reaches the early window "error" listener, which queues it once.
    initTelemetry();
    throw err;
  }
}

// Defer Sentry telemetry initialization until after first paint (skip if opted out)
if (!isTelemetryOptedOut()) {
  const scheduleTelemetry = () => {
    if (!isTelemetryOptedOut()) initTelemetry();
  };
  if (typeof window !== "undefined" && "requestIdleCallback" in window) {
    (window as Window & { requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback(
      scheduleTelemetry,
      { timeout: 1500 },
    );
  } else {
    setTimeout(scheduleTelemetry, 1);
  }
}

// Dismiss initial splash after a crisp Apple-calibrated 250ms minimum beat
const splash = document.getElementById("splash");
if (splash) {
  const elapsed = (typeof performance !== "undefined" ? performance.now() : Date.now()) - startupStartMs;
  const remaining = Math.max(0, 250 - elapsed);
  setTimeout(() => {
    requestAnimationFrame(() => splash.classList.add("done"));
  }, remaining);
}
