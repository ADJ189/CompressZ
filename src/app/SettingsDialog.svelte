<script lang="ts">
  const appVersion = typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "1.16.5";

  import {
    getSettings,
    mergeSettings,
    updateSettings,
    resetSettings,
    defaultSettings,
    deviceDefaultSettings,
    resolveExecutionProfile,
    resolvedConcurrency,
    type AppSettings as Settings,
    type ResourceMode,
  } from "../lib/settings";
  import { clearToolPreferences } from "../lib/toolPreferences";
  import { clearWorkflowMemory } from "../lib/aiOrganizer";
  import {
    BROWSER_PROFILES,
    BROWSER_PROFILE_IDS,
    detectBrowserProfileId,
    supportsWasmSimd,
    supportsWebpCanvasEncode,
    type BrowserProfileSetting,
  } from "../lib/browserProfile";
  import { detectPlatform } from "../lib/platform";
  import { syncEngineSettingsToStores, type EngineSyncScope } from "../store";
  import { ffHasMT, resetFFmpegWorkerIfIdle } from "../lib/ffmpeg";
  import {
    onHardwareCapabilitiesChange,
    probeHardwareCapabilities,
    type HardwareCapabilityReport,
  } from "../lib/hardwareProbe";
  import { isAv1WasmAvailable } from "../lib/wasm/av1Wasm";
  import {
    getThemePreference,
    resolveThemePreference,
    setThemePreference,
    THEME_EVENT,
    getColorScheme,
    setColorScheme,
    normalizeColorScheme,
    COLOR_SCHEME_META,
    SCHEME_LABELS,
    schemeHasEffects,
    type ColorScheme,
    type ResolvedTheme,
    COLOR_SCHEME_EVENT,
  } from "../lib/theme";
  import { getThemePersona } from "../lib/themePersona";
  import {
    clearDismissedRecommendations,
    dismissedRecommendationCount,
  } from "../lib/recommendations";
  import { copyTextWithToast, toast } from "../toast";
  import { onMount, tick, untrack } from "svelte";
  import MacIcon from "../components/MacIcon.svelte";
  import AppearancePreview from "../components/AppearancePreview.svelte";
  import BrandMark from "../components/BrandMark.svelte";
  import ThemePickerPills from "../components/ThemePickerPills.svelte";
  import OfflineCachePanel from "../components/OfflineCachePanel.svelte";
  import {
    getResourceSnapshot,
    subscribeResource,
    type ResourceSnapshot,
  } from "../lib/resourceManager";
  import {
    isTelemetryOptedOut,
    isTelemetryActive,
    isTelemetryLocallySuppressed,
    setTelemetryOptOut,
    disableTelemetry,
    enableTelemetryAsync,
    clearStoragePreservingTelemetry,
  } from "../lib/telemetry";

  interface Props {
    open: boolean;
    onClose: () => void;
    returnFocusTo?: HTMLElement | null;
    suspended?: boolean;
    onReplayIntro?: () => void;
    onOpenWinver?: () => void;
  }

  let { open, onClose, returnFocusTo = null, suspended = false, onReplayIntro, onOpenWinver }: Props = $props();

  let settings = $state<Settings>(getSettings());
  let themePref = $state<"light" | "dark" | "system">(getThemePreference());
  let resolvedTheme = $state<ResolvedTheme>(resolveThemePreference());
  let systemTheme = $state<ResolvedTheme>(resolveThemePreference("system"));
  let colorScheme = $state<ColorScheme>(getColorScheme());
  type SectionId =
    | "general"
    | "appearance"
    | "performance"
    | "ai"
    | "suggestions"
    | "compression"
    | "privacy"
    | "offline"
    | "diagnostics"
    | "support";

  interface SectionMeta {
    id: SectionId;
    label: string;
    hint: string;
    icon: string;
    group: "Workspace" | "Engines & Tuning" | "Data & System";
    widthTier: "compact" | "medium" | "wide";
  }

  const SECTIONS: SectionMeta[] = [
    {
      id: "general",
      label: "General",
      hint: "App info, version, and reset controls",
      icon: "settings",
      group: "Workspace",
      widthTier: "compact",
    },
    {
      id: "appearance",
      label: "Appearance",
      hint: "Theme mode, color scheme, density & live preview",
      icon: "studio",
      group: "Workspace",
      widthTier: "wide",
    },
    {
      id: "performance",
      label: "Performance",
      hint: "Resource guard, concurrency, GPU & browser profile",
      icon: "zap",
      group: "Engines & Tuning",
      widthTier: "medium",
    },
    {
      id: "ai",
      label: "AI engine",
      hint: "Local Rust/WASM inference tier & workflow memory",
      icon: "cpu",
      group: "Engines & Tuning",
      widthTier: "compact",
    },
    {
      id: "suggestions",
      label: "Suggestions",
      hint: "Contextual workflow hints and dismissals",
      icon: "docs",
      group: "Engines & Tuning",
      widthTier: "compact",
    },
    {
      id: "compression",
      label: "Compression",
      hint: "Default codecs, resampling kernels, DPI & bitrates",
      icon: "sliders",
      group: "Engines & Tuning",
      widthTier: "medium",
    },
    {
      id: "privacy",
      label: "Privacy & data",
      hint: "Zero-upload guarantee, diagnostics opt-out & JSON backup",
      icon: "shield",
      group: "Data & System",
      widthTier: "compact",
    },
    {
      id: "offline",
      label: "Cache & Offline",
      hint: "Pre-download & re-verify WASM/OCR engines on disk",
      icon: "download",
      group: "Data & System",
      widthTier: "medium",
    },
    {
      id: "diagnostics",
      label: "Diagnostics",
      hint: "Hardware capabilities, browser limits & UI profile",
      icon: "monitor",
      group: "Data & System",
      widthTier: "medium",
    },
    {
      id: "support",
      label: "Support & Issues",
      hint: "Bug reporting, context export & troubleshooting",
      icon: "arrow-up-right",
      group: "Data & System",
      widthTier: "compact",
    },
  ];

  const SECTION_GROUPS: Array<SectionMeta["group"]> = [
    "Workspace",
    "Engines & Tuning",
    "Data & System",
  ];

  let activeSection = $state<SectionId>("general");
  let mobileView = $state<"nav" | "detail">("nav");
  const currentSectionMeta = $derived(
    SECTIONS.find((s) => s.id === activeSection) ?? SECTIONS[0],
  );

  let resetArmed = $state(false);
  let clearArmed = $state(false);
  let optOutArmed = $state(false);
  let telemetrySuppressed = $state(isTelemetryLocallySuppressed());
  let telemetryEnabled = $state(isTelemetryActive());
  let dismissedCount = $state(0);
  let resourceSnap = $state<ResourceSnapshot>(getResourceSnapshot());
  let hwReport = $state<HardwareCapabilityReport | null>(null);
  let dialogEl: HTMLElement | undefined = $state();

  function readDomColorScheme(): ColorScheme {
    if (typeof document !== "undefined") {
      const attr = document.documentElement.getAttribute("data-color-scheme");
      if (attr !== null) return normalizeColorScheme(attr);
    }
    return getColorScheme();
  }

  function readDomResolvedTheme(nextPref: "light" | "dark" | "system"): ResolvedTheme {
    if (typeof document !== "undefined") {
      const attr = document.documentElement.getAttribute("data-theme");
      if (attr === "light" || attr === "dark") return attr;
    }
    return resolveThemePreference(nextPref);
  }

  function syncTheme(e?: Event) {
    const detail = (
      e as CustomEvent<{ preference?: "light" | "dark" | "system"; resolved?: ResolvedTheme }> | undefined
    )?.detail;
    const nextPref = detail?.preference ?? getThemePreference();
    themePref = nextPref;
    resolvedTheme = detail?.resolved ?? readDomResolvedTheme(nextPref);
    systemTheme =
      nextPref === "system" && detail?.resolved
        ? detail.resolved
        : resolveThemePreference("system");
  }

  function reloadSettings() {
    settings = getSettings();
    syncTheme();
    colorScheme = readDomColorScheme();
    dismissedCount = dismissedRecommendationCount();
    telemetrySuppressed = isTelemetryLocallySuppressed();
    telemetryEnabled = isTelemetryActive();
    optOutArmed = false;
    void probeHardwareCapabilities().then((r) => {
      hwReport = r;
    });
  }

  const activePersona = $derived(getThemePersona(colorScheme));

  let telemetryTransitionId = 0;

  async function handleConfirmOptOut() {
    telemetryEnabled = false;
    optOutArmed = false;
    const currentId = ++telemetryTransitionId;
    const saved = setTelemetryOptOut(true);
    await disableTelemetry();
    if (currentId !== telemetryTransitionId || telemetryEnabled) return;
    if (saved) {
      toast("Anonymous error diagnostics disabled", "info");
    } else {
      toast("Diagnostics disabled for session (storage unavailable)", "info");
    }
  }

  async function handleEnableTelemetry() {
    const currentId = ++telemetryTransitionId;
    optOutArmed = false;
    const saved = setTelemetryOptOut(false);
    const active = await enableTelemetryAsync();
    if (currentId !== telemetryTransitionId) return;
    telemetrySuppressed = isTelemetryLocallySuppressed();
    telemetryEnabled = active || isTelemetryActive();
    if (telemetrySuppressed) {
      toast("Error diagnostics suppressed on local preview origin", "info");
    } else if (!telemetryEnabled) {
      toast("Anonymous error diagnostics could not be initialized", "warn");
    } else if (saved) {
      toast("Anonymous error diagnostics enabled", "success");
    } else {
      toast("Diagnostics enabled for session (storage unavailable)", "success");
    }
  }

  function getDiagnosticReport(): string {
    const isIsolated = typeof crossOriginIsolated !== "undefined" && crossOriginIsolated;
    const hasWebCodecs = typeof VideoEncoder !== "undefined";
    const hasWebGpu = typeof navigator !== "undefined" && "gpu" in navigator;
    const ua = typeof navigator !== "undefined" ? navigator.userAgent : "Unknown";
    const cores = typeof navigator !== "undefined" ? navigator.hardwareConcurrency : "Unknown";
    const screenRes = typeof window !== "undefined" ? `${window.screen.width}x${window.screen.height} (DPR ${window.devicePixelRatio})` : "N/A";
    const activeProfile = resolveExecutionProfile(settings);

    return [
      `### CompressZ Diagnostic Information`,
      `- **App Version:** ${appVersion}`,
      `- **Browser Profile:** ${activeProfile.browserProfile.label} (${activeProfile.browserProfileSource})`,
      `- **Navigation Layout:** ${settings.appearance.navLayout} (${settings.appearance.navSide}${settings.appearance.navCollapsed ? ", collapsed" : ""})`,
      `- **Color Scheme:** ${colorScheme} (effects ${settings.appearance.themeEffects ? "on" : "off"})`,
      `- **User Agent:** ${ua}`,
      `- **Screen:** ${screenRes}`,
      `- **Hardware Cores:** ${cores}`,
      `- **Cross-Origin Isolation:** ${isIsolated ? "Enabled (COOP/COEP active)" : "Disabled"}`,
      `- **WebCodecs Support:** ${hasWebCodecs ? "Available" : "Unavailable (Fallback to WASM)"}`,
      `- **WebGPU Support:** ${hwReport ? (hwReport.webgpu.adapterAvailable ? (hwReport.webgpu.isFallbackAdapter ? "Software fallback adapter" : "Hardware adapter active") : "Unavailable (Fallback to WebGL2/WASM)") : hasWebGpu ? "Available" : "Unavailable (Fallback to CPU/WASM)"}${hwReport?.webgpu.shaderF16 ? " · shader-f16" : ""}`,
      `- **WebGPU WGSL Compute Mode:** ${settings.webGpuCompute ?? "auto"} (${activeProfile.webGpuComputeEnabled ? "enabled" : "disabled"})`,
      `- **Self-Hosted AV1 WASM (rav1e):** ${isAv1WasmAvailable() ? "Available" : "Not built"}`,
      ...(hwReport
        ? [
            `- **Video Codec Encode Matrix:** ${hwReport.videoCodecs.map((c) => `${c.codec.toUpperCase()}=${c.hwEncode ? "HW" : c.swEncode ? "SW" : "No"}`).join(", ")}`,
          ]
        : []),
      `- **WASM SIMD / WebP Encode:** ${supportsWasmSimd() ? "SIMD ✓" : "Non-SIMD"} · ${supportsWebpCanvasEncode() ? "WebP ✓" : "JPEG fallback"}`,
      `- **Resource Mode:** ${settings.resourceMode} (${resolvedConcurrency(settings)} concurrent jobs)`,
      `- **Anonymous Diagnostics:** ${telemetrySuppressed ? "Suppressed (Local preview)" : telemetryEnabled ? "Active" : isTelemetryOptedOut() ? "Opted out (Disabled)" : "Inactive"}`,
    ].join("\n");
  }

  async function handleCopyDiagnostics() {
    await copyTextWithToast(
      getDiagnosticReport(),
      "Diagnostic information copied to clipboard",
    );
  }

  onMount(() => {
    reloadSettings();
    const unsubRes = subscribeResource(() => {
      resourceSnap = getResourceSnapshot();
    });
    document.addEventListener(THEME_EVENT, syncTheme);
    document.addEventListener(COLOR_SCHEME_EVENT, reloadSettings);
    return () => {
      unsubRes();
      document.removeEventListener(THEME_EVENT, syncTheme);
      document.removeEventListener(COLOR_SCHEME_EVENT, reloadSettings);
    };
  });

  $effect(() => {
    if (open) {
      untrack(() => reloadSettings());
      const unsubHw = onHardwareCapabilitiesChange((r) => {
        if (r) hwReport = r;
      });
      mobileView = "nav";
      resetArmed = false;
      clearArmed = false;
      void tick().then(() => {
        const focusTarget = dialogEl?.querySelector<HTMLElement>(
          "#settings-nav button, button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])",
        );
        focusTarget?.focus();
      });
      return unsubHw;
    }
  });

  function selectSection(id: SectionId) {
    activeSection = id;
    mobileView = "detail";
    if (typeof window !== "undefined" && window.matchMedia?.("(max-width: 680px)")?.matches) {
      void tick().then(() => {
        dialogEl?.querySelector<HTMLElement>("#settings-back-btn")?.focus();
      });
    }
  }

  function handleMobileBack() {
    mobileView = "nav";
    void tick().then(() => {
      dialogEl
        ?.querySelector<HTMLElement>(`#settings-nav button[data-section-id="${activeSection}"]`)
        ?.focus();
    });
  }

  function saveChanges(patch: Partial<Settings>, engineSyncScope?: EngineSyncScope | false) {
    const prevThreads = settings.resourceLimits.ffmpegThreads;
    updateSettings((s) => {
      if (patch.resourceMode !== undefined) s.resourceMode = patch.resourceMode;
      if (patch.browserProfile !== undefined) s.browserProfile = patch.browserProfile;
      if (patch.webGpuCompute !== undefined) s.webGpuCompute = patch.webGpuCompute;
      if (patch.resourceLimits !== undefined) {
        s.resourceLimits = { ...s.resourceLimits, ...patch.resourceLimits };
      }
      if (patch.appearance !== undefined) {
        s.appearance = { ...s.appearance, ...patch.appearance };
      }
      if (patch.gpu !== undefined) {
        s.gpu = { ...s.gpu, ...patch.gpu };
      }
      if (patch.ai !== undefined) {
        s.ai = { ...s.ai, ...patch.ai };
      }
      if (patch.recommendations !== undefined) {
        s.recommendations = { ...s.recommendations, ...patch.recommendations };
      }
      if (patch.engines !== undefined) {
        s.engines = {
          ...s.engines,
          ...patch.engines,
          images: { ...s.engines.images, ...(patch.engines.images ?? {}) },
          pdf: { ...s.engines.pdf, ...(patch.engines.pdf ?? {}) },
          video: { ...s.engines.video, ...(patch.engines.video ?? {}) },
          audio: { ...s.engines.audio, ...(patch.engines.audio ?? {}) },
          ocr: { ...s.engines.ocr, ...(patch.engines.ocr ?? {}) },
        };
        if (engineSyncScope !== false) {
          syncEngineSettingsToStores(engineSyncScope);
        }
      }
    });
    settings = getSettings();
    const hadMT = ffHasMT();
    const nextThreads = settings.resourceLimits.ffmpegThreads;
    if (patch.resourceLimits?.ffmpegThreads !== undefined && nextThreads !== prevThreads) {
      const resetNow = resetFFmpegWorkerIfIdle();
      if (!resetNow && hadMT && nextThreads === "single") {
        toast("Single-thread FFmpeg will apply on the next media job", "info");
        return;
      }
    }
    toast("Settings updated", "success");
  }

  let importInputEl = $state<HTMLInputElement | undefined>(undefined);

  function exportSettingsJson() {
    const blob = new Blob([JSON.stringify(getSettings(), null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "compressz-settings.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast("Exported settings JSON", "success");
  }

  async function importSettingsJson(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Invalid JSON");
      }
      const normalized = mergeSettings(getSettings(), parsed);
      const parsedObj = parsed as Record<string, unknown>;
      const rawEngines =
        parsedObj.engines &&
        typeof parsedObj.engines === "object" &&
        !Array.isArray(parsedObj.engines)
          ? (parsedObj.engines as Record<string, unknown>)
          : null;
      const syncScope: EngineSyncScope | false = rawEngines
        ? {
            images: "images" in rawEngines,
            audio: "audio" in rawEngines,
            video: "video" in rawEngines,
            pdf: "pdf" in rawEngines,
          }
        : false;
      saveChanges(normalized, syncScope);
      toast("Imported settings JSON", "success");
    } catch {
      toast("Could not parse settings JSON file", "error");
    }
  }

  function handleThemeChange(val: "light" | "dark" | "system") {
    setThemePreference(val);
    themePref = val;
    resolvedTheme = resolveThemePreference(val);
    toast(`Theme set to ${val}`, "success");
  }

  function handleColorSchemeChange(val: ColorScheme) {
    setColorScheme(val);
    colorScheme = val;
    toast(`Color scheme set to ${SCHEME_LABELS[val]}`, "success");
  }

  function handleClose() {
    const target =
      returnFocusTo && returnFocusTo.isConnected
        ? returnFocusTo
        : document.getElementById("settings-btn");
    onClose();
    setTimeout(() => {
      target?.focus();
    }, 0);
  }

  function handleKeydown(e: KeyboardEvent) {
    if (!open || suspended) return;
    if (e.key === "Escape") {
      if (
        mobileView === "detail" &&
        typeof window !== "undefined" &&
        window.matchMedia?.("(max-width: 680px)")?.matches
      ) {
        e.preventDefault();
        handleMobileBack();
        return;
      }
      handleClose();
      return;
    }
    if (e.key === "Tab" && dialogEl) {
      const focusables = Array.from(
        dialogEl.querySelectorAll<HTMLElement>(
          "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
        ),
      ).filter((el) => el.offsetParent !== null);
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      } else if (!dialogEl.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  const profile = $derived(resolveExecutionProfile(settings));
  const detectedProfileLabel = $derived.by(() => {
    try {
      return BROWSER_PROFILES[detectBrowserProfileId(detectPlatform())].shortLabel;
    } catch {
      return "Blink Desktop";
    }
  });
  const detectedCores = $derived.by(() => {
    try {
      return detectPlatform().cores || 0;
    } catch {
      return 0;
    }
  });
  const autoConcurrency = $derived(
    resolvedConcurrency({
      ...settings,
      resourceLimits: { ...settings.resourceLimits, concurrency: "auto" },
    })
  );

  const resolvedThemeLabel = $derived(systemTheme === "dark" ? "Dark" : "Light");

  const resolvedPreviewTheme = $derived<ResolvedTheme>(
    themePref === "system" ? resolvedTheme : themePref,
  );

  const imagePathLabel = $derived.by(() => {
    const hasOffscreen = typeof OffscreenCanvas !== "undefined";
    if (!settings.gpu.images) {
      return hasOffscreen
        ? "Canvas/OffscreenCanvas only (no WebGL2 resize)"
        : "DOM canvas only";
    }
    return "Canvas/OffscreenCanvas + WebGL2 resize";
  });
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open}
  <div class="cz-dialog-stage">
    <div class="cz-dialog-backdrop" onclick={handleClose} role="presentation"></div>
    <div
      bind:this={dialogEl}
      id="settings-dialog"
      class="cz-dialog cz-settings-dialog is-width-{currentSectionMeta.widthTier}"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-dialog-title"
    >
    <div class="cz-dialog-header">
      <div class="cz-dialog-title-group">
        <div class="cz-dialog-title-row">
          <BrandMark size={20} scheme={colorScheme} effects={settings.appearance.themeEffects} decorative />
          <h2 id="settings-dialog-title" class="cz-dialog-title">{activePersona.settingsTitle}</h2>
        </div>
        <span class="cz-dialog-sub">Adaptive workspace &amp; engine configuration</span>
      </div>
      <div class="cz-dialog-header-right">
        <button
          type="button"
          class="cz-settings-themes-pill"
          aria-label="Jump to themes and appearance"
          title="Switch theme ({SCHEME_LABELS[colorScheme]})"
          onclick={() => selectSection("appearance")}
        >
          <span class="cz-stp-dot" style="background: {COLOR_SCHEME_META.find((m) => m.id === colorScheme)?.swatch};" aria-hidden="true"></span>
          <span>Themes: {SCHEME_LABELS[colorScheme]}</span>
        </button>
        {#if colorScheme === "christmas" && settings.appearance.themeEffects}
          <svg class="cz-holly-sprig" width="22" height="18" viewBox="0 0 24 20" fill="none" aria-hidden="true">
            <path d="M12 10C9 4 4 3 1 6C4 8 6 12 12 10Z" fill="#15803d"/>
            <path d="M12 10C15 4 20 3 23 6C20 8 18 12 12 10Z" fill="#166534"/>
            <circle cx="10.2" cy="11.2" r="2.2" fill="#dc2626"/>
            <circle cx="13.8" cy="11.2" r="2.2" fill="#dc2626"/>
            <circle cx="12" cy="8.8" r="2.1" fill="#b91c1c"/>
          </svg>
        {/if}
        <button
          type="button"
          class="cz-dialog-close"
          aria-label="Close dialog"
          onclick={handleClose}
        >
          <MacIcon name="close" size={15} strokeWidth={2.2} />
        </button>
      </div>
    </div>

    <div class="cz-settings-body" data-mobile-view={mobileView}>
      <!-- Left Category Navigation (Desktop rail / Mobile Metrolist-style grouped home list) -->
      <nav id="settings-nav" class="cz-settings-nav" aria-label="Settings categories">
        {#each SECTION_GROUPS as groupName}
          <div class="cz-settings-nav-group">
            <div class="cz-settings-nav-group-label">{groupName}</div>
            <div class="cz-settings-nav-group-items">
              {#each SECTIONS.filter((s) => s.group === groupName) as sec (sec.id)}
                <button
                  type="button"
                  data-section-id={sec.id}
                  class="cz-settings-nav-btn cz-settings__nav-btn {activeSection === sec.id ? 'is-active' : ''}"
                  aria-label={sec.label}
                  aria-current={activeSection === sec.id ? "true" : undefined}
                  onclick={() => selectSection(sec.id)}
                >
                  <span class="cz-nav-btn-icon" aria-hidden="true">
                    <MacIcon name={sec.icon} size={16} />
                  </span>
                  <span class="cz-nav-btn-copy">
                    <span class="cz-nav-btn-title">{sec.label}</span>
                    <span class="cz-nav-btn-desc">{sec.hint}</span>
                  </span>
                  <span class="cz-nav-btn-chevron" aria-hidden="true">
                    <MacIcon name="chevron-right" size={14} />
                  </span>
                </button>
              {/each}
            </div>
          </div>
        {/each}
      </nav>

      <!-- Right Inset Content -->
      <div id="settings-panel" class="cz-settings-content">
        <div class="cz-settings-pane-header">
          <button
            id="settings-back-btn"
            type="button"
            class="cz-settings-back-btn"
            aria-label="Back to settings categories"
            onclick={handleMobileBack}
          >
            <span aria-hidden="true"><MacIcon name="arrow-left" size={14} /></span>
            <span>Settings</span>
          </button>
          <div class="cz-settings-pane-heading">
            <h3 class="cz-settings-pane-title">{currentSectionMeta.label}</h3>
            <p class="cz-settings-pane-hint">{currentSectionMeta.hint}</p>
          </div>
          <span class="cz-tier-tag cz-settings-pane-profile">{profile.browserProfile.shortLabel}</span>
        </div>

        {#key activeSection}
          <div class="cz-settings-pane-body">
        {#if activeSection === "general"}
          <div class="cz-settings-group">
            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">About CompressZ</div>
                <div class="cz-settings-desc">Client-side document and media suite</div>
              </div>
              <span class="cz-tier-tag">v{appVersion}</span>
            </div>
            <div class="cz-settings-row device-info-row">
              <div>
                <div class="cz-settings-label">Version</div>
                <div class="cz-settings-desc">CompressZ release stream</div>
              </div>
              <span class="cz-tier-tag device-info-val">{appVersion}</span>
            </div>
            <div class="cz-settings-row device-info-row">
              <div>
                <div class="cz-settings-label">UI Framework</div>
                <div class="cz-settings-desc">Svelte 5 Runes</div>
              </div>
              <span class="cz-tier-tag device-info-val">Reactive Native</span>
            </div>
          </div>

          <div class="cz-settings-group">
            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Reset Settings</div>
                <div class="cz-settings-desc">Restore defaults for all engine toggles</div>
              </div>
              {#if !resetArmed}
                <button
                  type="button"
                  class="cz-btn cz-btn-secondary cz-btn-sm cz-btn-pill"
                  onclick={() => (resetArmed = true)}
                >
                  Reset all settings
                </button>
              {:else}
                <button
                  type="button"
                  class="cz-btn cz-btn-danger cz-btn-sm cz-btn-pill"
                  onclick={() => {
                    resetSettings();
                    syncEngineSettingsToStores();
                    settings = getSettings();
                    resetArmed = false;
                    toast("All settings reset to defaults", "success");
                  }}
                >
                  Confirm reset — click again
                </button>
              {/if}
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Clear Local Cache</div>
                <div class="cz-settings-desc">Delete stored recents and dismissals</div>
              </div>
              {#if !clearArmed}
                <button
                  type="button"
                  class="cz-btn cz-btn-ghost cz-btn-sm cz-btn-pill"
                  onclick={() => (clearArmed = true)}
                >
                  Clear Data
                </button>
              {:else}
                <button
                  type="button"
                  class="cz-btn cz-btn-danger cz-btn-sm cz-btn-pill"
                  onclick={() => {
                    try {
                      localStorage.removeItem("cz-recent-tools");
                      localStorage.removeItem("cz-favourite-tools");
                      localStorage.removeItem("cz-recommendations-v1");
                      clearToolPreferences();
                      clearWorkflowMemory();
                    } catch {
                      /* storage access restricted */
                    }
                    dismissedCount = 0;
                    clearArmed = false;
                    toast("Local cache cleared", "success");
                  }}
                >
                  Confirm Clear
                </button>
              {/if}
            </div>
          </div>

        {:else if activeSection === "appearance"}
          <div class="cz-appearance-split">
          <div class="cz-appearance-controls">
          <div class="cz-settings-group">
            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Theme Mode</div>
                <div class="cz-settings-desc">Currently: {resolvedTheme === "dark" ? "Dark" : "Light"}</div>
              </div>
              <div class="cz-segmented-track" role="group" aria-label="Theme selection">
                <button
                  type="button"
                  class="cz-segmented-item {themePref === 'system' ? 'is-active' : ''}"
                  aria-pressed={themePref === "system" ? "true" : "false"}
                  onclick={() => handleThemeChange("system")}
                >
                  System ({resolvedThemeLabel})
                </button>
                <button
                  type="button"
                  class="cz-segmented-item {themePref === 'light' ? 'is-active' : ''}"
                  aria-pressed={themePref === "light" ? "true" : "false"}
                  onclick={() => handleThemeChange("light")}
                >
                  Light
                </button>
                <button
                  type="button"
                  class="cz-segmented-item {themePref === 'dark' ? 'is-active' : ''}"
                  aria-pressed={themePref === "dark" ? "true" : "false"}
                  onclick={() => handleThemeChange("dark")}
                >
                  Dark
                </button>
              </div>
            </div>

            <div class="cz-settings-row cz-settings-row-stack">
              <ThemePickerPills
                {colorScheme}
                effectsEnabled={settings.appearance.themeEffects}
                onSelect={handleColorSchemeChange}
                {onReplayIntro}
                {onOpenWinver}
              />
            </div>

            {#if schemeHasEffects(colorScheme)}
              <div class="cz-settings-row">
                <div>
                  <div class="cz-settings-label">Decorative Theme Effects</div>
                  <div class="cz-settings-desc">
                    {colorScheme === "christmas"
                      ? "Lightweight snowfall & garland trim (auto-disabled for reduced motion)"
                      : colorScheme === "retro"
                        ? "Subtle CRT scanlines & vignette in dark mode"
                        : "Subtle arcade cabinet micro-grid backdrop"}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="Decorative theme effects"
                  class="cz-btn cz-btn-sm cz-btn-pill {settings.appearance.themeEffects ? 'cz-btn-primary' : 'cz-btn-secondary'}"
                  aria-checked={settings.appearance.themeEffects ? "true" : "false"}
                  onclick={() => saveChanges({ appearance: { ...settings.appearance, themeEffects: !settings.appearance.themeEffects } })}
                >
                  {settings.appearance.themeEffects ? "Enabled" : "Off"}
                </button>
              </div>
            {/if}

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Interface Density</div>
                <div class="cz-settings-desc">Adjust card padding and control rhythm across screens</div>
              </div>
              <div class="cz-segmented-track" role="group" aria-label="Interface density">
                <button
                  type="button"
                  class="cz-segmented-item {settings.appearance.density === 'comfortable' ? 'is-active' : ''}"
                  aria-pressed={settings.appearance.density === "comfortable" ? "true" : "false"}
                  onclick={() => saveChanges({ appearance: { ...settings.appearance, density: "comfortable" } })}
                >
                  Comfortable
                </button>
                <button
                  type="button"
                  class="cz-segmented-item {settings.appearance.density === 'compact' ? 'is-active' : ''}"
                  aria-pressed={settings.appearance.density === "compact" ? "true" : "false"}
                  onclick={() => saveChanges({ appearance: { ...settings.appearance, density: "compact" } })}
                >
                  Compact
                </button>
              </div>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Reduce Transparency</div>
                <div class="cz-settings-desc">Replace frosted glass backdrops with solid surfaces</div>
              </div>
              <button
                type="button"
                role="switch"
                class="cz-btn cz-btn-sm cz-btn-pill {settings.appearance.reduceTransparency ? 'cz-btn-primary' : 'cz-btn-secondary'}"
                aria-checked={settings.appearance.reduceTransparency ? "true" : "false"}
                onclick={() => saveChanges({ appearance: { ...settings.appearance, reduceTransparency: !settings.appearance.reduceTransparency } })}
              >
                {settings.appearance.reduceTransparency ? "Enabled" : "Off"}
              </button>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">High-Contrast Highlights</div>
                <div class="cz-settings-desc">Boost active tool borders and badge legibility</div>
              </div>
              <button
                type="button"
                role="switch"
                class="cz-btn cz-btn-sm cz-btn-pill {settings.appearance.highContrastAccents ? 'cz-btn-primary' : 'cz-btn-secondary'}"
                aria-checked={settings.appearance.highContrastAccents ? "true" : "false"}
                onclick={() => saveChanges({ appearance: { ...settings.appearance, highContrastAccents: !settings.appearance.highContrastAccents } })}
              >
                {settings.appearance.highContrastAccents ? "Enabled" : "Off"}
              </button>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Workspace Width</div>
                <div class="cz-settings-desc">Expand tools across wide or full-screen desktop displays (Alt+Shift+F)</div>
              </div>
              <div class="cz-segmented-track" role="group" aria-label="Workspace width">
                <button
                  type="button"
                  class="cz-segmented-item {settings.appearance.workspaceWidth === 'standard' ? 'is-active' : ''}"
                  aria-pressed={settings.appearance.workspaceWidth === "standard" ? "true" : "false"}
                  onclick={() => saveChanges({ appearance: { ...settings.appearance, workspaceWidth: "standard" } })}
                >
                  Standard
                </button>
                <button
                  type="button"
                  class="cz-segmented-item {settings.appearance.workspaceWidth === 'wide' ? 'is-active' : ''}"
                  aria-pressed={settings.appearance.workspaceWidth === "wide" ? "true" : "false"}
                  onclick={() => saveChanges({ appearance: { ...settings.appearance, workspaceWidth: "wide" } })}
                >
                  Wide
                </button>
                <button
                  type="button"
                  class="cz-segmented-item {settings.appearance.workspaceWidth === 'fullscreen' ? 'is-active' : ''}"
                  aria-pressed={settings.appearance.workspaceWidth === "fullscreen" ? "true" : "false"}
                  onclick={() => saveChanges({ appearance: { ...settings.appearance, workspaceWidth: "fullscreen" } })}
                >
                  Full Screen
                </button>
              </div>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Navigation Layout</div>
                <div class="cz-settings-desc">Switch top tabs into a Zen-style vertical sidebar on desktop &amp; tablet (Alt+Shift+V)</div>
              </div>
              <div class="cz-segmented-track" role="group" aria-label="Navigation layout">
                <button
                  type="button"
                  class="cz-segmented-item {settings.appearance.navLayout === 'horizontal' ? 'is-active' : ''}"
                  aria-pressed={settings.appearance.navLayout === "horizontal" ? "true" : "false"}
                  onclick={() => saveChanges({ appearance: { ...settings.appearance, navLayout: "horizontal" } })}
                >
                  Top Tabs
                </button>
                <button
                  type="button"
                  class="cz-segmented-item {settings.appearance.navLayout === 'vertical' ? 'is-active' : ''}"
                  aria-pressed={settings.appearance.navLayout === "vertical" ? "true" : "false"}
                  onclick={() => saveChanges({ appearance: { ...settings.appearance, navLayout: "vertical" } })}
                >
                  Vertical Sidebar
                </button>
              </div>
            </div>

            {#if settings.appearance.navLayout === "vertical"}
              <div class="cz-settings-row">
                <div>
                  <div class="cz-settings-label">Sidebar Position</div>
                  <div class="cz-settings-desc">Anchor vertical rail to the left or right edge</div>
                </div>
                <div class="cz-segmented-track" role="group" aria-label="Sidebar position">
                  <button
                    type="button"
                    class="cz-segmented-item {settings.appearance.navSide === 'left' ? 'is-active' : ''}"
                    aria-pressed={settings.appearance.navSide === "left" ? "true" : "false"}
                    onclick={() => saveChanges({ appearance: { ...settings.appearance, navSide: "left" } })}
                  >
                    Left
                  </button>
                  <button
                    type="button"
                    class="cz-segmented-item {settings.appearance.navSide === 'right' ? 'is-active' : ''}"
                    aria-pressed={settings.appearance.navSide === "right" ? "true" : "false"}
                    onclick={() => saveChanges({ appearance: { ...settings.appearance, navSide: "right" } })}
                  >
                    Right
                  </button>
                </div>
              </div>

              <div class="cz-settings-row">
                <div>
                  <div class="cz-settings-label">Compact Icon Rail</div>
                  <div class="cz-settings-desc">Collapse sidebar to 68 px icons for extra workspace width</div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="Compact icon rail"
                  class="cz-btn cz-btn-sm cz-btn-pill {settings.appearance.navCollapsed ? 'cz-btn-primary' : 'cz-btn-secondary'}"
                  aria-checked={settings.appearance.navCollapsed ? "true" : "false"}
                  onclick={() => saveChanges({ appearance: { ...settings.appearance, navCollapsed: !settings.appearance.navCollapsed } })}
                >
                  {settings.appearance.navCollapsed ? "Enabled" : "Off"}
                </button>
              </div>

              {#if settings.appearance.navCollapsed}
                <div class="cz-settings-row">
                  <div>
                    <div class="cz-settings-label">Expand on Hover</div>
                    <div class="cz-settings-desc">Float the full sidebar open when hovering or focusing the icon rail</div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-label="Expand sidebar on hover"
                    class="cz-btn cz-btn-sm cz-btn-pill {settings.appearance.navExpandOnHover ? 'cz-btn-primary' : 'cz-btn-secondary'}"
                    aria-checked={settings.appearance.navExpandOnHover ? "true" : "false"}
                    onclick={() => saveChanges({ appearance: { ...settings.appearance, navExpandOnHover: !settings.appearance.navExpandOnHover } })}
                  >
                    {settings.appearance.navExpandOnHover ? "Enabled" : "Off"}
                  </button>
                </div>
              {/if}
            {/if}

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Compact Mobile Header</div>
                <div class="cz-settings-desc">Hide the top header bar while scrolling down on phones (Metrolist-style)</div>
              </div>
              <button
                type="button"
                role="switch"
                aria-label="Compact mobile header on scroll"
                class="cz-btn cz-btn-sm cz-btn-pill {settings.appearance.mobileScrollCompact ? 'cz-btn-primary' : 'cz-btn-secondary'}"
                aria-checked={settings.appearance.mobileScrollCompact ? "true" : "false"}
                onclick={() => saveChanges({ appearance: { ...settings.appearance, mobileScrollCompact: !settings.appearance.mobileScrollCompact } })}
              >
                {settings.appearance.mobileScrollCompact ? "Enabled" : "Off"}
              </button>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Zen Compact Chrome</div>
                <div class="cz-settings-desc">Collapse top header &amp; tab bar into a floating pill (Ctrl/Cmd+\)</div>
              </div>
              <button
                type="button"
                role="switch"
                aria-label="Zen Compact Chrome"
                class="cz-btn cz-btn-sm cz-btn-pill {settings.appearance.zenCompactChrome ? 'cz-btn-primary' : 'cz-btn-secondary'}"
                aria-checked={settings.appearance.zenCompactChrome ? "true" : "false"}
                onclick={() => saveChanges({ appearance: { ...settings.appearance, zenCompactChrome: !settings.appearance.zenCompactChrome } })}
              >
                {settings.appearance.zenCompactChrome ? "Enabled" : "Off"}
              </button>
            </div>
          </div>
          </div>
          <aside class="cz-appearance-aside" aria-label="Live appearance preview">
            <div class="cz-appearance-aside-label">Live preview</div>
            <AppearancePreview
              theme={resolvedPreviewTheme}
              {colorScheme}
              density={settings.appearance.density}
              reduceTransparency={settings.appearance.reduceTransparency}
              highContrastAccents={settings.appearance.highContrastAccents}
              workspaceWidth={settings.appearance.workspaceWidth}
              navLayout={settings.appearance.navLayout}
              navSide={settings.appearance.navSide}
              navCollapsed={settings.appearance.navCollapsed}
              themeEffects={settings.appearance.themeEffects}
            />
            <p class="cz-appearance-aside-hint">
              Updates immediately for theme mode, palette, density, transparency, and high-contrast borders.
            </p>
          </aside>
          </div>

        {:else if activeSection === "performance"}
          <div class="cz-settings-group">
            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Adaptive Resource Guard</div>
                <div class="cz-settings-desc">Concurrency and admission guard</div>
              </div>
              <div class="cz-segmented-track" role="group" aria-label="Resource mode selection">
                {#each ["auto", "memory-saver", "balanced", "maximum"] as mode}
                  <button
                    type="button"
                    class="cz-segmented-item {settings.resourceMode === mode ? 'is-active' : ''}"
                    aria-pressed={settings.resourceMode === mode ? "true" : "false"}
                    onclick={() => saveChanges({ resourceMode: mode as ResourceMode })}
                  >
                    {mode === "auto" ? "Auto" : mode === "memory-saver" ? "Saver" : mode === "balanced" ? "Balanced" : "Maximum"}
                  </button>
                {/each}
              </div>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Batch Concurrency</div>
                <div class="cz-settings-desc">
                  Simultaneous files &amp; codec workers{detectedCores ? ` (${detectedCores} CPU cores detected)` : ""}
                </div>
              </div>
              <div class="cz-segmented-track" role="group" aria-label="Files processed at once (batches)">
                <button
                  type="button"
                  class="cz-segmented-item {settings.resourceLimits.concurrency === 'auto' ? 'is-active' : ''}"
                  onclick={() => saveChanges({ resourceLimits: { ...settings.resourceLimits, concurrency: "auto" } })}
                >
                  Auto ({autoConcurrency})
                </button>
                {#each [1, 2, 4, 6, 8] as count}
                  <button
                    type="button"
                    class="cz-segmented-item {settings.resourceLimits.concurrency === count ? 'is-active' : ''}"
                    onclick={() => saveChanges({ resourceLimits: { ...settings.resourceLimits, concurrency: count } })}
                  >
                    {count}
                  </button>
                {/each}
                <select
                  class="cz-select-pill"
                  aria-label="Custom batch worker count"
                  value={settings.resourceLimits.concurrency === "auto" ? "auto" : String(settings.resourceLimits.concurrency)}
                  onchange={(e) => {
                    const v = (e.target as HTMLSelectElement).value;
                    saveChanges({
                      resourceLimits: {
                        ...settings.resourceLimits,
                        concurrency: v === "auto" ? "auto" : Math.max(1, Math.min(16, Number.parseInt(v, 10) || 1)),
                      },
                    });
                  }}
                >
                  <option value="auto">Auto</option>
                  {#each [1, 2, 3, 4, 6, 8, 10, 12, 16] as n}
                    <option value={String(n)}>{n} workers</option>
                  {/each}
                </select>
              </div>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">WebGL2 / WebGPU Image Resize</div>
                <div class="cz-settings-desc">Hardware-accelerated bilinear &amp; WGSL Lanczos-3 resampling</div>
              </div>
              <button
                type="button"
                role="switch"
                class="cz-btn cz-btn-sm cz-btn-pill {settings.gpu.images ? 'cz-btn-primary' : 'cz-btn-secondary'}"
                aria-label="GPU acceleration for Images"
                aria-checked={settings.gpu.images ? "true" : "false"}
                onclick={() => saveChanges({ gpu: { ...settings.gpu, images: !settings.gpu.images } })}
              >
                {settings.gpu.images ? "Enabled" : "Disabled"}
              </button>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">GPU Acceleration — PDF, OCR &amp; Video</div>
                <div class="cz-settings-desc">Per-engine toggles: XObject resize (PDF), WGSL preproc (OCR), and canvas hint (Video MediaRecorder / GIF frames)</div>
              </div>
              <div class="cz-segmented-track" role="group" aria-label="Per-engine GPU toggles">
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.gpu.pdf ? "true" : "false"}
                  class="cz-segmented-item {settings.gpu.pdf ? 'is-active' : ''}"
                  onclick={() => saveChanges({ gpu: { ...settings.gpu, pdf: !settings.gpu.pdf } })}
                >
                  PDF
                </button>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.gpu.ocr ? "true" : "false"}
                  class="cz-segmented-item {settings.gpu.ocr ? 'is-active' : ''}"
                  onclick={() => saveChanges({ gpu: { ...settings.gpu, ocr: !settings.gpu.ocr } })}
                >
                  OCR
                </button>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.gpu.video ? "true" : "false"}
                  class="cz-segmented-item {settings.gpu.video ? 'is-active' : ''}"
                  onclick={() => saveChanges({ gpu: { ...settings.gpu, video: !settings.gpu.video } })}
                >
                  Video
                </button>
              </div>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">WebGPU WGSL Compute</div>
                <div class="cz-settings-desc">Auto enables only on non-fallback desktop GPU adapters (resize, blur, LUT, bokeh, alpha matte)</div>
              </div>
              <div class="cz-segmented-track" role="group" aria-label="WebGPU compute mode">
                <button
                  type="button"
                  class="cz-segmented-item {(settings.webGpuCompute ?? 'auto') === 'auto' ? 'is-active' : ''}"
                  onclick={() => saveChanges({ webGpuCompute: 'auto' })}
                >
                  Auto
                </button>
                <button
                  type="button"
                  class="cz-segmented-item {settings.webGpuCompute === 'on' ? 'is-active' : ''}"
                  onclick={() => saveChanges({ webGpuCompute: 'on' })}
                >
                  On
                </button>
                <button
                  type="button"
                  class="cz-segmented-item {settings.webGpuCompute === 'off' ? 'is-active' : ''}"
                  onclick={() => saveChanges({ webGpuCompute: 'off' })}
                >
                  Off
                </button>
              </div>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Browser Optimization Profile</div>
                <div class="cz-settings-desc">{profile.browserProfile.summary}</div>
              </div>
              <select
                class="cz-select-pill"
                aria-label="Browser optimization profile"
                value={settings.browserProfile ?? "auto"}
                onchange={(e) =>
                  saveChanges({
                    browserProfile: (e.target as HTMLSelectElement).value as BrowserProfileSetting,
                  })}
              >
                <option value="auto">Auto ({detectedProfileLabel})</option>
                {#each BROWSER_PROFILE_IDS as id}
                  <option value={id}>{BROWSER_PROFILES[id].label}</option>
                {/each}
              </select>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">FFmpeg Worker Threading</div>
                <div class="cz-settings-desc">Force single-thread FFmpeg to minimize peak RAM on phones</div>
              </div>
              <div class="cz-segmented-track" role="group" aria-label="FFmpeg worker threading">
                <button
                  type="button"
                  class="cz-segmented-item {settings.resourceLimits.ffmpegThreads === 'auto' ? 'is-active' : ''}"
                  onclick={() => saveChanges({ resourceLimits: { ...settings.resourceLimits, ffmpegThreads: "auto" } })}
                >
                  Auto
                </button>
                <button
                  type="button"
                  class="cz-segmented-item {settings.resourceLimits.ffmpegThreads === 'single' ? 'is-active' : ''}"
                  onclick={() => saveChanges({ resourceLimits: { ...settings.resourceLimits, ffmpegThreads: "single" } })}
                >
                  Single-thread
                </button>
              </div>
            </div>
          </div>

          <div data-testid="resource-status" class="cz-sidebar-card">
            <div class="cz-sidebar-header">
              <span class="cz-sidebar-title">Resource Guard Status</span>
              <span class="cz-tier-tag">Active</span>
            </div>
            <div class="cz-sidebar-meta">
              {resourceSnap.activeHeavy + resourceSnap.activeLight} running · {resourceSnap.queued} queued · admission: safe heuristics · not a memory meter
            </div>
          </div>

        {:else if activeSection === "ai"}
          <div class="cz-settings-group">
            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">AI engine — local Rust/WASM</div>
                <div class="cz-settings-desc">Isolated Rust/WASM neural inference (Candle Safetensors &amp; RTen ONNX)</div>
              </div>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Model Tier</div>
                <div class="cz-settings-desc">MobileNetV2 q8 (~4 MB) vs ViT-Base Safetensors (~330 MB)</div>
              </div>
              <div class="cz-segmented-track" role="group" aria-label="Model tier selection">
                <button
                  type="button"
                  class="cz-segmented-item {settings.ai?.modelTier !== 'powerful' ? 'is-active' : ''}"
                  aria-pressed={settings.ai?.modelTier !== 'powerful'}
                  onclick={() => saveChanges({ ai: { ...settings.ai, modelTier: "efficient" } })}
                >
                  <MacIcon name="zap" size={13} />
                  <span>Efficient</span>
                </button>
                <button
                  type="button"
                  class="cz-segmented-item {settings.ai?.modelTier === 'powerful' ? 'is-active' : ''}"
                  aria-pressed={settings.ai?.modelTier === 'powerful'}
                  onclick={() => saveChanges({ ai: { ...settings.ai, modelTier: "powerful" } })}
                >
                  <MacIcon name="cpu" size={13} />
                  <span>Powerful</span>
                </button>
              </div>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Inference Backend</div>
                <div class="cz-settings-desc">Neural classification and Vision Lab models run strictly in isolated CPU Rust/WASM</div>
              </div>
              <span class="cz-badge">Rust/WASM (CPU)</span>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">AI Workflow Habit Learning</div>
                <div class="cz-settings-desc">Rank your frequent tools & multi-step chains locally (zero uploads)</div>
              </div>
              <button
                type="button"
                role="switch"
                class="cz-btn cz-btn-sm cz-btn-pill {settings.ai.trackWorkflowHabits ? 'cz-btn-primary' : 'cz-btn-secondary'}"
                aria-checked={settings.ai.trackWorkflowHabits ? "true" : "false"}
                onclick={() => saveChanges({ ai: { ...settings.ai, trackWorkflowHabits: !settings.ai.trackWorkflowHabits } })}
              >
                {settings.ai.trackWorkflowHabits ? "Learning" : "Paused"}
              </button>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Smart File Organizer Hints</div>
                <div class="cz-settings-desc">Inspect dropped files via Rust WASM to suggest optimal quality & route</div>
              </div>
              <button
                type="button"
                role="switch"
                class="cz-btn cz-btn-sm cz-btn-pill {settings.ai.showFileAnalysisTips ? 'cz-btn-primary' : 'cz-btn-secondary'}"
                aria-checked={settings.ai.showFileAnalysisTips ? "true" : "false"}
                onclick={() => saveChanges({ ai: { ...settings.ai, showFileAnalysisTips: !settings.ai.showFileAnalysisTips } })}
              >
                {settings.ai.showFileAnalysisTips ? "Enabled" : "Hidden"}
              </button>
            </div>
          </div>

        {:else if activeSection === "suggestions"}
          <div class="cz-settings-group">
            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Contextual suggestions</div>
                <div class="cz-settings-desc">Workflow hints and smart format optimizations</div>
              </div>
            </div>
            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Dismissed Hints</div>
                <div class="cz-settings-desc">{dismissedCount} dismissed suggestion{dismissedCount === 1 ? "" : "s"}</div>
              </div>
              <button
                type="button"
                class="cz-btn cz-btn-secondary cz-btn-sm cz-btn-pill"
                onclick={() => {
                  clearDismissedRecommendations();
                  dismissedCount = 0;
                  toast("Cleared dismissed suggestions", "success");
                }}
              >
                Clear dismissed suggestions
              </button>
            </div>
          </div>

        {:else if activeSection === "compression"}
          <div class="cz-settings-group">
            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Engine Configurations & Defaults</div>
                <div class="cz-settings-desc">Fine-tune encoding parameters across images, documents, video, and audio</div>
              </div>
              <button
                type="button"
                class="cz-btn cz-btn-secondary cz-btn-sm cz-btn-pill"
                onclick={() => {
                  const def = deviceDefaultSettings();
                  saveChanges({ engines: def.engines });
                  syncEngineSettingsToStores();
                  toast("Reset engine configurations to device defaults", "success");
                }}
              >
                Reset to Defaults
              </button>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Remember Per-Tool Quality</div>
                <div class="cz-settings-desc">Save your last quality, bitrate, and format choice per tool</div>
              </div>
              <button
                type="button"
                role="switch"
                class="cz-btn cz-btn-sm cz-btn-pill {settings.engines.rememberPerToolQuality ? 'cz-btn-primary' : 'cz-btn-secondary'}"
                aria-checked={settings.engines.rememberPerToolQuality ? "true" : "false"}
                onclick={() => saveChanges({ engines: { ...settings.engines, rememberPerToolQuality: !settings.engines.rememberPerToolQuality } })}
              >
                {settings.engines.rememberPerToolQuality ? "Remembering" : "Off"}
              </button>
            </div>

            <!-- Image Settings -->
            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Preferred Image Codec Path</div>
                <div class="cz-settings-desc">Auto lets platform + format choose Browser Canvas vs Rust WASM</div>
              </div>
              <select
                class="cz-select-pill"
                aria-label="Preferred image encoder path"
                value={settings.engines.images.defaultEncoder}
                onchange={(e) => saveChanges({ engines: { ...settings.engines, images: { ...settings.engines.images, defaultEncoder: (e.target as HTMLSelectElement).value as any } } })}
              >
                <option value="auto">Auto (Best available)</option>
                <option value="browser">Browser Canvas / OffscreenCanvas</option>
                <option value="rust-wasm">Rust WASM Codecs (OxiPNG / MozJPEG)</option>
              </select>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Resampling Kernel</div>
                <div class="cz-settings-desc">Downscaling sharpness vs smoothness filter</div>
              </div>
              <select
                class="cz-select-pill"
                aria-label="Default resampling kernel"
                value={settings.engines.images.defaultKernel}
                onchange={(e) => saveChanges({ engines: { ...settings.engines, images: { ...settings.engines.images, defaultKernel: (e.target as HTMLSelectElement).value as any } } })}
              >
                <option value="lanczos3">Lanczos3 (Crisp photos)</option>
                <option value="mitchell">Mitchell-Netravali (Balanced UI)</option>
                <option value="catmullrom">Catmull-Rom (High detail)</option>
                <option value="bilinear">Bilinear (Fastest)</option>
              </select>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Default Image Format</div>
                <div class="cz-settings-desc">Primary compression format for photos and graphics</div>
              </div>
              <select
                class="cz-select-pill"
                value={settings.engines.images.format}
                onchange={(e) => saveChanges({ engines: { ...settings.engines, images: { ...settings.engines.images, format: (e.target as HTMLSelectElement).value as any } } })}
              >
                <option value="image/webp">WebP (Modern & Compact)</option>
                <option value="image/jpeg">JPEG (Universal Compatibility)</option>
                <option value="image/png">PNG (Lossless & Alpha)</option>
                <option value="image/avif">AVIF (Ultra High Compression)</option>
              </select>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Default Image Quality ({settings.engines.images.quality}%)</div>
                <div class="cz-settings-desc">Baseline encoding quality; best-effort SSIM guard targets 0.90 and warns if lower</div>
              </div>
              <div class="cz-settings-range-wrap">
                <input
                  type="range"
                  min="30"
                  max="100"
                  value={settings.engines.images.quality}
                  oninput={(e) => saveChanges({ engines: { ...settings.engines, images: { ...settings.engines.images, quality: parseInt((e.target as HTMLInputElement).value, 10) } } })}
                />
                <span class="cz-tier-tag">{settings.engines.images.quality}%</span>
              </div>
            </div>

            <!-- PDF Settings -->
            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Default PDF Compression Level</div>
                <div class="cz-settings-desc">Balances vector fidelity against downsampled raster size</div>
              </div>
              <div class="cz-segmented-track">
                <button
                  type="button"
                  class="cz-segmented-item {settings.engines.pdf.level === 'low' ? 'is-active' : ''}"
                  onclick={() => saveChanges({ engines: { ...settings.engines, pdf: { ...settings.engines.pdf, level: 'low' } } })}
                >
                  Low
                </button>
                <button
                  type="button"
                  class="cz-segmented-item {settings.engines.pdf.level === 'recommended' ? 'is-active' : ''}"
                  onclick={() => saveChanges({ engines: { ...settings.engines, pdf: { ...settings.engines.pdf, level: 'recommended' } } })}
                >
                  Recommended ⭐
                </button>
                <button
                  type="button"
                  class="cz-segmented-item {settings.engines.pdf.level === 'extreme' ? 'is-active' : ''}"
                  onclick={() => saveChanges({ engines: { ...settings.engines, pdf: { ...settings.engines.pdf, level: 'extreme' } } })}
                >
                  Extreme
                </button>
              </div>
            </div>

            <!-- Video Settings -->
            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Video Encoder Preset</div>
                <div class="cz-settings-desc">FFmpeg WebAssembly encoding speed and CPU load</div>
              </div>
              <div class="cz-segmented-track">
                <button
                  type="button"
                  class="cz-segmented-item {settings.engines.video.preset === 'ultrafast' ? 'is-active' : ''}"
                  onclick={() => saveChanges({ engines: { ...settings.engines, video: { ...settings.engines.video, preset: 'ultrafast' } } })}
                >
                  Ultrafast
                </button>
                <button
                  type="button"
                  class="cz-segmented-item {settings.engines.video.preset === 'fast' ? 'is-active' : ''}"
                  onclick={() => saveChanges({ engines: { ...settings.engines, video: { ...settings.engines.video, preset: 'fast' } } })}
                >
                  Fast (Default)
                </button>
                <button
                  type="button"
                  class="cz-segmented-item {settings.engines.video.preset === 'medium' ? 'is-active' : ''}"
                  onclick={() => saveChanges({ engines: { ...settings.engines, video: { ...settings.engines.video, preset: 'medium' } } })}
                >
                  Medium
                </button>
              </div>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">WebCodecs Hardware Acceleration</div>
                <div class="cz-settings-desc">Auto probes hardware encoding first and falls back cleanly to software</div>
              </div>
              <div class="cz-segmented-track" role="group" aria-label="WebCodecs hardware acceleration">
                <button
                  type="button"
                  class="cz-segmented-item {(settings.engines.video.hardwareAcceleration ?? 'auto') === 'auto' ? 'is-active' : ''}"
                  onclick={() => saveChanges({ engines: { ...settings.engines, video: { ...settings.engines.video, hardwareAcceleration: 'auto' } } })}
                >
                  Auto
                </button>
                <button
                  type="button"
                  class="cz-segmented-item {settings.engines.video.hardwareAcceleration === 'prefer-hardware' ? 'is-active' : ''}"
                  onclick={() => saveChanges({ engines: { ...settings.engines, video: { ...settings.engines.video, hardwareAcceleration: 'prefer-hardware' } } })}
                >
                  Hardware
                </button>
                <button
                  type="button"
                  class="cz-segmented-item {settings.engines.video.hardwareAcceleration === 'prefer-software' ? 'is-active' : ''}"
                  onclick={() => saveChanges({ engines: { ...settings.engines, video: { ...settings.engines.video, hardwareAcceleration: 'prefer-software' } } })}
                >
                  Software
                </button>
              </div>
            </div>

            <!-- Audio Settings -->
            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Audio Bitrate Preset</div>
                <div class="cz-settings-desc">Target audio bitrate for MP3, AAC, and Opus</div>
              </div>
              <div class="cz-segmented-track">
                <button
                  type="button"
                  class="cz-segmented-item {settings.engines.audio.bitrate === 96 ? 'is-active' : ''}"
                  onclick={() => saveChanges({ engines: { ...settings.engines, audio: { ...settings.engines.audio, bitrate: 96 } } })}
                >
                  96k
                </button>
                <button
                  type="button"
                  class="cz-segmented-item {settings.engines.audio.bitrate === 128 ? 'is-active' : ''}"
                  onclick={() => saveChanges({ engines: { ...settings.engines, audio: { ...settings.engines.audio, bitrate: 128 } } })}
                >
                  128k
                </button>
                <button
                  type="button"
                  class="cz-segmented-item {settings.engines.audio.bitrate === 192 ? 'is-active' : ''}"
                  onclick={() => saveChanges({ engines: { ...settings.engines, audio: { ...settings.engines.audio, bitrate: 192 } } })}
                >
                  192k ⭐
                </button>
                <button
                  type="button"
                  class="cz-segmented-item {settings.engines.audio.bitrate === 320 ? 'is-active' : ''}"
                  onclick={() => saveChanges({ engines: { ...settings.engines, audio: { ...settings.engines.audio, bitrate: 320 } } })}
                >
                  320k
                </button>
              </div>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Default PDF Redact DPI</div>
                <div class="cz-settings-desc">Raster burn-in resolution when flattening redacted PDF pages</div>
              </div>
              <div class="cz-segmented-track" role="group" aria-label="PDF redact DPI">
                {#each [150, 300, 600] as dpi}
                  <button
                    type="button"
                    class="cz-segmented-item {settings.engines.pdf.defaultRedactDpi === dpi ? 'is-active' : ''}"
                    onclick={() => saveChanges({ engines: { ...settings.engines, pdf: { ...settings.engines.pdf, defaultRedactDpi: dpi as 150 | 300 | 600 } } })}
                  >
                    {dpi} DPI
                  </button>
                {/each}
              </div>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Default OCR Render DPI</div>
                <div class="cz-settings-desc">Page raster resolution fed into Tesseract / TrOCR</div>
              </div>
              <div class="cz-segmented-track" role="group" aria-label="OCR default DPI">
                {#each [150, 200, 300] as dpi}
                  <button
                    type="button"
                    class="cz-segmented-item {settings.engines.ocr.defaultDpi === dpi ? 'is-active' : ''}"
                    onclick={() => saveChanges({ engines: { ...settings.engines, ocr: { ...settings.engines.ocr, defaultDpi: dpi as 150 | 200 | 300 } } })}
                  >
                    {dpi} DPI
                  </button>
                {/each}
              </div>
            </div>
          </div>

        {:else if activeSection === "privacy"}
          <div class="cz-settings-group">
            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Zero Server Uploads</div>
                <div class="cz-settings-desc">All processing in browser memory · Stored in this browser</div>
              </div>
              <span class="cz-status-pill is-done">Guaranteed</span>
            </div>
            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">LocalStorage Key</div>
                <div class="cz-settings-desc">cz-settings-v2</div>
              </div>
              <span class="cz-tier-tag">Client Only</span>
            </div>
            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Anonymous Error Diagnostics</div>
                <div class="cz-settings-desc">
                  Detects application crashes and errors to improve stability. Strips all file names, URLs, and personal data.
                </div>
              </div>
              {#if telemetrySuppressed}
                <span class="cz-tier-tag">Suppressed (Local preview)</span>
              {:else if telemetryEnabled}
                {#if !optOutArmed}
                  <button
                    type="button"
                    class="cz-btn cz-btn-ghost cz-btn-sm cz-btn-pill"
                    onclick={() => (optOutArmed = true)}
                  >
                    Active · Opt out
                  </button>
                {:else}
                  <button
                    type="button"
                    class="cz-btn cz-btn-danger cz-btn-sm cz-btn-pill"
                    onclick={handleConfirmOptOut}
                  >
                    Confirm Opt-Out
                  </button>
                {/if}
              {:else}
                <button
                  type="button"
                  class="cz-btn cz-btn-primary cz-btn-sm cz-btn-pill"
                  onclick={handleEnableTelemetry}
                >
                  Disabled · Enable
                </button>
              {/if}
            </div>
            {#if optOutArmed}
              <div class="cz-warning-banner" role="alert">
                <MacIcon name="warning" size={14} strokeWidth={2.2} /> <strong>Warning:</strong> Disabling anonymous error diagnostics stops crash reports from being sent. Bugs and unexpected failures you encounter cannot be automatically detected or fixed by the team.
              </div>
            {/if}

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Quality & Workflow Memory</div>
                <div class="cz-settings-desc">Clear remembered per-tool quality presets or learned frequent tool habits</div>
              </div>
              <div style="display:flex;gap:0.4rem;flex-wrap:wrap;">
                <button
                  type="button"
                  class="cz-btn cz-btn-secondary cz-btn-sm cz-btn-pill"
                  onclick={() => {
                    clearToolPreferences();
                    toast("Cleared per-tool quality memory", "success");
                  }}
                >
                  Clear Quality Memory
                </button>
                <button
                  type="button"
                  class="cz-btn cz-btn-secondary cz-btn-sm cz-btn-pill"
                  onclick={() => {
                    clearWorkflowMemory();
                    toast("Cleared AI workflow history", "success");
                  }}
                >
                  Clear Workflow Habits
                </button>
              </div>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">Backup & Restore Settings</div>
                <div class="cz-settings-desc">Export or import all preferences as portable JSON</div>
              </div>
              <div style="display:flex;gap:0.4rem;flex-wrap:wrap;">
                <button type="button" class="cz-btn cz-btn-secondary cz-btn-sm cz-btn-pill" onclick={exportSettingsJson}>
                  Export JSON
                </button>
                <button type="button" class="cz-btn cz-btn-secondary cz-btn-sm cz-btn-pill" onclick={() => importInputEl?.click()}>
                  Import JSON
                </button>
                <input
                  bind:this={importInputEl}
                  type="file"
                  accept="application/json,.json"
                  style="display:none;"
                  onchange={importSettingsJson}
                />
              </div>
            </div>
          </div>

        {:else if activeSection === "diagnostics"}
          <div class="cz-settings-group">
            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">This Device & Capabilities</div>
                <div class="cz-settings-desc">Hardware, memory, and engine diagnostics</div>
              </div>
            </div>
            <div class="cz-settings-row device-info-row">
              <div>
                <div class="cz-settings-label">Image path</div>
                <div class="cz-settings-desc">OffscreenCanvas & WebGL2 pipeline</div>
              </div>
              <span class="cz-tier-tag device-info-val">{imagePathLabel}</span>
            </div>
            <div class="cz-settings-row device-info-row">
              <div>
                <div class="cz-settings-label">Batch concurrency</div>
                <div class="cz-settings-desc">Parallel worker execution</div>
              </div>
              <span class="cz-tier-tag device-info-val">{resolvedConcurrency(settings)} files at once</span>
            </div>
            <div class="cz-settings-row device-info-row">
              <div>
                <div class="cz-settings-label">Video path</div>
                <div class="cz-settings-desc">WebCodecs + Mediabunny (browser selects HW/SW)</div>
              </div>
              <span class="cz-tier-tag device-info-val">WebCodecs + Mediabunny (FFmpeg fallback)</span>
            </div>
            <div class="cz-settings-row device-info-row">
              <div>
                <div class="cz-settings-label">Browser profile</div>
                <div class="cz-settings-desc">Active engine & form-factor optimization profile</div>
              </div>
              <span class="cz-tier-tag device-info-val">
                {profile.browserProfile.label} ({profile.browserProfileSource === "auto" ? "Auto" : "Manual"})
              </span>
            </div>
            <div class="cz-settings-row device-info-row">
              <div>
                <div class="cz-settings-label">Profile limits & capabilities</div>
                <div class="cz-settings-desc">Canvas cap, ONNX WASM threads, WebP encode & SIMD</div>
              </div>
              <span class="cz-tier-tag device-info-val">
                ≤{profile.browserProfile.canvas.maxCanvasDim}px · {profile.browserProfile.wasm.onnxMaxThreads} threads · {supportsWebpCanvasEncode() ? "WebP ✓" : "JPEG fallback"} · {supportsWasmSimd() ? "SIMD ✓" : "Non-SIMD"}
              </span>
            </div>
            <div class="cz-settings-row device-info-row">
              <div>
                <div class="cz-settings-label">Image quality guard</div>
                <div class="cz-settings-desc">SSIM quality protection</div>
              </div>
              <span class="cz-tier-tag device-info-val">Active (never silently rescales)</span>
            </div>
            <div class="cz-settings-row device-info-row">
              <div>
                <div class="cz-settings-label">UI &amp; motion profile</div>
                <div class="cz-settings-desc">Chrome blur, adaptive width animation &amp; pointer mode</div>
              </div>
              <span class="cz-tier-tag device-info-val">
                {profile.browserProfile.ui.chromeStyle} · blur {profile.browserProfile.ui.backdropBlurPx}px · width {profile.browserProfile.ui.animateLayoutWidth ? "animated" : "instant"} · {profile.browserProfile.ui.hoverMode}
              </span>
            </div>
            <div class="cz-settings-row device-info-row">
              <div>
                <div class="cz-settings-label">WebGPU &amp; Self-Hosted AV1 WASM</div>
                <div class="cz-settings-desc">Adapter type, shader-f16, max buffer &amp; Rust rav1e/ravif status</div>
              </div>
              <span class="cz-tier-tag device-info-val">
                {#if hwReport}
                  {hwReport.webgpu.adapterAvailable ? (hwReport.webgpu.isFallbackAdapter ? "WebGPU SW Fallback" : "WebGPU HW ✓") : "WebGPU ✗"}{hwReport.webgpu.shaderF16 ? " · f16" : ""} · {isAv1WasmAvailable() ? "rav1e WASM ✓" : "rav1e pending"}
                {:else}
                  Probing…
                {/if}
              </span>
            </div>
            {#if hwReport}
              <div class="cz-settings-row device-info-row">
                <div>
                  <div class="cz-settings-label">Video Codec Encode Matrix</div>
                  <div class="cz-settings-desc">Probed 1280×720@30fps via WebCodecs</div>
                </div>
                <span class="cz-tier-tag device-info-val">
                  {hwReport.videoCodecs.map((c) => `${c.codec.toUpperCase()}: ${c.hwEncode ? "HW" : c.swEncode ? "SW" : "—"}`).join(" · ")}
                </span>
              </div>
              <div class="cz-settings-row device-info-row">
                <div>
                  <div class="cz-settings-label">Native Accelerators</div>
                  <div class="cz-settings-desc">AudioEncoder, ImageDecoder, BarcodeDetector, Crypto &amp; Memory64</div>
                </div>
                <span class="cz-tier-tag device-info-val">
                  Audio {hwReport.audioCodecs.aac ? "AAC" : ""}{hwReport.audioCodecs.opus ? "/Opus" : ""} · ImgDec {hwReport.imageDecoder.gif ? "✓" : "✗"} · Barcode {hwReport.barcodeDetector ? "✓" : "✗"} · Crypto {hwReport.webCrypto ? "✓" : "✗"} · M64 {hwReport.wasm64 ? "✓" : "✗"}
                </span>
              </div>
              {#if hwReport.ffmpegEncoders.length > 0}
                <div class="cz-settings-row device-info-row">
                  <div>
                    <div class="cz-settings-label">Loaded FFmpeg AV1 Encoders</div>
                    <div class="cz-settings-desc">Runtime -encoders probe on active core</div>
                  </div>
                  <span class="cz-tier-tag device-info-val">
                    {hwReport.ffmpegEncoders.filter((e) => /av1|rav1e/i.test(e)).join(", ") || "None in loaded core"}
                  </span>
                </div>
              {/if}
            {/if}
          </div>

        {:else if activeSection === "offline"}
          <OfflineCachePanel ocrLang={settings.engines.ocr.lang} />

        {:else if activeSection === "support"}
          <div class="cz-settings-group">
            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">GitHub Issue Tracker</div>
                <div class="cz-settings-desc">Found a bug, crash, or unexpected behavior? Report it on GitHub.</div>
              </div>
              <a
                href="https://github.com/ADJ189/CompressZ/issues/new"
                target="_blank"
                rel="noopener noreferrer"
                class="cz-btn cz-btn-primary cz-btn-sm cz-btn-pill cz-github-pill"
              >
                Report Issue on GitHub ↗
              </a>
            </div>

            <div class="cz-settings-row">
              <div>
                <div class="cz-settings-label">System Context & Troubleshooting Info</div>
                <div class="cz-settings-desc">Diagnostic details to include in your bug report for faster triage</div>
              </div>
              <button
                type="button"
                class="cz-btn cz-btn-ghost cz-btn-sm cz-btn-pill"
                onclick={handleCopyDiagnostics}
              >
                Copy Diagnostics
              </button>
            </div>

            <div class="cz-settings-row device-info-row">
              <div>
                <div class="cz-settings-label">App version</div>
                <div class="cz-settings-desc">Current shipped build</div>
              </div>
              <span class="cz-tier-tag device-info-val">v{appVersion}</span>
            </div>

            <div class="cz-settings-row device-info-row">
              <div>
                <div class="cz-settings-label">Cross-Origin Isolation</div>
                <div class="cz-settings-desc">COOP/COEP for multithreaded WASM & SharedArrayBuffer</div>
              </div>
              <span class="cz-tier-tag device-info-val">
                {typeof crossOriginIsolated !== "undefined" && crossOriginIsolated ? "Enabled" : "Disabled"}
              </span>
            </div>

            <div class="cz-settings-row device-info-row">
              <div>
                <div class="cz-settings-label">Hardware WebCodecs & WebGPU</div>
                <div class="cz-settings-desc">Hardware encoding and GPU pipeline support</div>
              </div>
              <span class="cz-tier-tag device-info-val">
                {typeof VideoEncoder !== "undefined" ? "WebCodecs ✓" : "WebCodecs ✗"} ·
                {typeof navigator !== "undefined" && "gpu" in navigator ? "WebGPU ✓" : "WebGPU ✗"}
              </span>
            </div>

            <div class="cz-settings-row device-info-row">
              <div>
                <div class="cz-settings-label">Error Diagnostics Status</div>
                <div class="cz-settings-desc">Automated crash and stability reporting</div>
              </div>
              <span class="cz-tier-tag device-info-val">
                {telemetrySuppressed
                  ? "Suppressed (Local preview)"
                  : telemetryEnabled
                    ? "Active (Anonymous)"
                    : isTelemetryOptedOut()
                      ? "Opted out (Disabled)"
                      : "Inactive"}
              </span>
            </div>

            <div class="cz-settings-row device-info-row">
              <div>
                <div class="cz-settings-label">Troubleshooting Tips</div>
                <div class="cz-settings-desc">
                  • <strong>Video slow/failing:</strong> WebCodecs hardware encoding depends on browser codec support. Try WebM (VP9) for broad browser compatibility.<br />
                  • <strong>Out of memory on large files:</strong> Switch Resource Guard to "Memory Saver" in the Performance tab.<br />
                  • <strong>Multithreaded WASM issues:</strong> Verify that your browser or network does not strip COOP/COEP isolation headers.
                </div>
              </div>
            </div>
          </div>
        {/if}
          </div>
        {/key}
      </div>
    </div>
    </div>
  </div>
{/if}

<style>
  .cz-dialog-stage {
    position: fixed;
    inset: 0;
    z-index: 999;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1rem;
    pointer-events: none;
  }
  .cz-dialog-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.45);
    backdrop-filter: blur(4px);
    -webkit-backdrop-filter: blur(4px);
    z-index: 999;
    pointer-events: auto;
  }
  .cz-settings-dialog {
    position: relative;
    width: 100%;
    max-width: 740px;
    height: min(620px, 84vh);
    max-height: 88vh;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--r-xl);
    z-index: 1000;
    display: flex;
    flex-direction: column;
    box-shadow: var(--shadow-xl);
    overflow: hidden;
    pointer-events: auto;
    transition: max-width var(--cz-settings-width-transition, 0ms);
  }
  .cz-settings-dialog.is-width-compact {
    max-width: min(740px, calc(100vw - 2rem));
  }
  .cz-settings-dialog.is-width-medium {
    max-width: min(840px, calc(100vw - 2rem));
  }
  .cz-settings-dialog.is-width-wide {
    max-width: min(980px, calc(100vw - 2rem));
  }
  .cz-dialog-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 0.95rem 1.4rem;
    border-bottom: 1px solid var(--border);
    background: var(--surface2);
    flex-shrink: 0;
  }
  .cz-dialog-title-row {
    display: flex;
    align-items: center;
    gap: 0.55rem;
  }
  .cz-dialog-header-right {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-shrink: 0;
  }
  .cz-settings-themes-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.38rem;
    padding: 0.28rem 0.68rem;
    min-height: 30px;
    border-radius: var(--r-chip, 9999px);
    background: var(--surface);
    border: 1px solid var(--border);
    color: var(--text-2);
    font-size: 0.74rem;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
  }
  .cz-settings-themes-pill:hover {
    border-color: var(--accent);
    color: var(--accent-ink, var(--accent));
  }
  .cz-stp-dot {
    width: 8px;
    height: 8px;
    border-radius: 9999px;
    flex-shrink: 0;
  }
  .cz-holly-sprig {
    flex-shrink: 0;
  }
  /* ── Theme-Native Settings Dialog Chrome ─────────────────── */
  :global(:root[data-color-scheme="christmas"]) .cz-dialog-header {
    border-bottom: 2px solid color-mix(in oklab, var(--accent) 52%, var(--accent-2));
  }
  :global(:root[data-color-scheme="retro"][data-theme="light"]) .cz-settings-dialog {
    background: #d4d0c8;
    border: 2px solid #0a0a0a;
    border-radius: 0;
    box-shadow: inset -1px -1px #0a0a0a, inset 1px 1px #dfdfdf, inset -2px -2px #808080, inset 2px 2px #fff, 4px 4px 0 rgba(0, 0, 0, 0.35);
    padding: 3px;
  }
  :global(:root[data-color-scheme="retro"][data-theme="light"]) .cz-dialog-header {
    background: #000080;
    color: #ffffff;
    border-bottom: 1px solid #0a0a0a;
  }
  :global(:root[data-color-scheme="retro"][data-theme="light"]) .cz-dialog-title,
  :global(:root[data-color-scheme="retro"][data-theme="light"]) .cz-dialog-sub {
    color: #ffffff;
  }
  :global(:root[data-color-scheme="retro"][data-theme="light"]) .cz-dialog-close {
    background: #d4d0c8;
    color: #0a0a0a;
    border-radius: 0;
    box-shadow: inset -1px -1px #0a0a0a, inset 1px 1px #fff, inset -2px -2px #808080, inset 2px 2px #dfdfdf;
  }
  :global(:root[data-color-scheme="retro"][data-theme="light"]) .cz-settings-nav,
  :global(:root[data-color-scheme="retro"][data-theme="light"]) .cz-settings-pane-header {
    background: #d4d0c8;
  }
  :global(:root[data-color-scheme="retro"][data-theme="light"]) .cz-settings-group {
    border-radius: 0;
    background: #eceae4;
    border: 1px solid #808080;
    box-shadow: inset 1px 1px #fff, inset -1px -1px #dfdfdf;
  }
  :global(:root[data-color-scheme="retro"][data-theme="dark"]) .cz-settings-dialog {
    border: 2px solid #4ade80;
    outline: 1px solid #166534;
    outline-offset: -5px;
    border-radius: 0;
  }
  :global(:root[data-color-scheme="retro"][data-theme="dark"]) .cz-dialog-header {
    background: #14532d;
    border-bottom: 1px solid #4ade80;
  }
  :global(:root[data-color-scheme="retro"][data-theme="dark"]) .cz-dialog-title {
    font-family: var(--mono);
    letter-spacing: 0.04em;
    color: #ecfdf5;
  }
  :global(:root[data-color-scheme="retro"][data-theme="dark"]) .cz-settings-nav-btn.is-active::before {
    content: "►";
    font-size: 0.68rem;
    margin-right: 0.1rem;
  }
  :global(:root[data-color-scheme="arcade"]) .cz-settings-dialog {
    border: 2px solid var(--border-strong);
    border-radius: 4px;
    box-shadow: 6px 6px 0 var(--border-strong);
  }
  :global(:root[data-color-scheme="arcade"]) .cz-dialog-header {
    border-bottom: 2px solid var(--accent);
  }
  :global(:root[data-color-scheme="arcade"]) .cz-dialog-title {
    font-family: var(--mono);
    letter-spacing: 0.06em;
  }
  :global(:root[data-color-scheme="arcade"]) .cz-settings-nav {
    counter-reset: cz-arc-nav;
  }
  :global(:root[data-color-scheme="arcade"]) .cz-settings-nav-btn {
    counter-increment: cz-arc-nav;
  }
  :global(:root[data-color-scheme="arcade"]) .cz-settings-nav-btn.is-active {
    border: 1px solid var(--accent);
    box-shadow: 2px 2px 0 var(--border-strong);
  }
  :global(:root[data-color-scheme="arcade"]) .cz-settings-themes-pill,
  :global(:root[data-color-scheme="retro"]) .cz-settings-themes-pill {
    border-radius: 2px;
  }
  @media (max-width: 680px) {
    .cz-settings-themes-pill {
      display: none;
    }
    .cz-nav-btn-desc {
      white-space: normal;
      display: -webkit-box;
      line-clamp: 2;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }
  }
  .cz-dialog-title {
    font-family: var(--display);
    font-size: 1.15rem;
    font-weight: 700;
    color: var(--text);
  }
  .cz-dialog-sub {
    font-size: 0.76rem;
    color: var(--text-3);
  }
  .cz-dialog-close {
    border: none;
    background: transparent;
    color: var(--text-3);
    cursor: pointer;
    font-size: 1rem;
    padding: 0.35rem;
    border-radius: 9999px;
  }
  .cz-dialog-close:hover {
    color: var(--text);
    background: var(--bg2);
  }
  .cz-settings-body {
    display: flex;
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }
  .cz-settings-nav {
    width: 178px;
    border-right: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    padding: 0.65rem 0.5rem;
    gap: 0.2rem;
    background: var(--surface2);
    overflow-y: auto;
    flex-shrink: 0;
  }
  .cz-settings-nav-group {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }
  .cz-settings-nav-group-label {
    display: none;
  }
  .cz-settings-nav-group-items {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }
  .cz-settings-nav-btn {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    text-align: left;
    padding: 0.45rem 0.7rem;
    border-radius: var(--r-sm);
    border: none;
    background: transparent;
    color: var(--text-2);
    font-size: 0.82rem;
    font-weight: 500;
    cursor: pointer;
    transition: background var(--t), color var(--t);
  }
  .cz-nav-btn-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--text-3);
    flex-shrink: 0;
  }
  .cz-nav-btn-copy {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1;
  }
  .cz-nav-btn-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cz-nav-btn-desc,
  .cz-nav-btn-chevron {
    display: none;
  }
  .cz-settings-nav-btn:hover {
    background: var(--bg2);
    color: var(--text);
  }
  .cz-settings-nav-btn.is-active {
    background: var(--surface);
    color: var(--accent);
    font-weight: 600;
    box-shadow: var(--shadow-xs);
  }
  .cz-settings-nav-btn.is-active .cz-nav-btn-icon {
    color: var(--accent);
  }
  .cz-settings-content {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    overflow-y: auto;
    overflow-x: hidden;
    background: var(--bg);
  }
  .cz-settings-pane-header {
    position: sticky;
    top: 0;
    z-index: 4;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.85rem 1.25rem;
    border-bottom: 1px solid var(--border);
    background: var(--surface);
    flex-shrink: 0;
  }
  .cz-settings-back-btn {
    display: none;
  }
  .cz-settings-pane-heading {
    min-width: 0;
    flex: 1;
  }
  .cz-settings-pane-title {
    margin: 0;
    font-size: 0.94rem;
    font-weight: 700;
    color: var(--text);
    line-height: 1.25;
  }
  .cz-settings-pane-hint {
    margin: 0.12rem 0 0;
    font-size: 0.76rem;
    color: var(--text-3);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cz-settings-pane-body {
    padding: 1.15rem 1.25rem 1.25rem;
    animation: czPanelEnter calc(150ms * var(--cz-motion-scale, 1)) var(--ease) both;
  }
  @keyframes czPanelEnter {
    from {
      opacity: 0;
      transform: translateY(4px);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }
  .cz-appearance-split {
    display: flex;
    align-items: flex-start;
    gap: 1.15rem;
  }
  .cz-appearance-controls {
    flex: 1;
    min-width: 0;
  }
  .cz-appearance-aside {
    width: 280px;
    flex-shrink: 0;
    position: sticky;
    top: 4.5rem;
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
    padding: 0.85rem;
    border-radius: var(--r);
    background: var(--surface);
    border: 1px solid var(--border);
  }
  .cz-appearance-aside-label {
    font-size: 0.72rem;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--text-3);
  }
  .cz-appearance-aside-hint {
    font-size: 0.75rem;
    line-height: 1.4;
    color: var(--text-3);
    margin: 0;
  }
  @media (max-width: 860px) {
    .cz-appearance-split {
      flex-direction: column-reverse;
      align-items: stretch;
    }
    .cz-appearance-controls {
      width: 100%;
    }
    .cz-appearance-aside {
      width: 100%;
      position: static;
    }
  }
  .cz-settings-group {
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--r);
    padding: 1rem 1.15rem;
    margin-bottom: 1rem;
  }
  .cz-settings-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    flex-wrap: wrap;
    min-width: 0;
  }
  .cz-settings-row > div:first-child {
    flex: 1 1 200px;
    min-width: 0;
  }
  .cz-settings-label {
    font-size: 0.92rem;
    font-weight: 600;
    color: var(--text);
    line-height: 1.3;
    overflow-wrap: break-word;
  }
  .cz-settings-desc {
    font-size: 0.8rem;
    color: var(--text-3);
    margin-top: 0.2rem;
    line-height: 1.4;
    overflow-wrap: break-word;
  }
  .cz-segmented-track {
    display: inline-flex;
    align-items: center;
    background: var(--bg2);
    padding: 3px;
    border-radius: var(--r-sm);
    border: 1px solid var(--border);
    gap: 2px;
    flex-shrink: 0;
  }
  .cz-segmented-item {
    padding: 0.35rem 0.75rem;
    font-size: 0.8rem;
    font-weight: 500;
    color: var(--text-3);
    border-radius: calc(var(--r-sm) - 2px);
    background: transparent;
    border: none;
    cursor: pointer;
    transition: background var(--t), color var(--t);
    white-space: nowrap;
  }
  @media (hover: hover) and (pointer: fine) {
    .cz-segmented-item:hover {
      color: var(--text);
    }
  }
  .cz-segmented-item.is-active {
    background: var(--surface);
    color: var(--accent);
    font-weight: 600;
    box-shadow: var(--shadow-xs);
  }
  .cz-tier-tag {
    display: inline-flex;
    align-items: center;
    padding: 0.25rem 0.65rem;
    border-radius: 100px;
    font-size: 0.75rem;
    font-family: var(--mono);
    font-weight: 600;
    background: var(--surface2);
    color: var(--text-2);
    border: 1px solid var(--border);
    flex-shrink: 0;
  }
  .cz-status-pill {
    display: inline-flex;
    align-items: center;
    padding: 0.25rem 0.65rem;
    border-radius: 100px;
    font-size: 0.75rem;
    font-weight: 600;
    flex-shrink: 0;
  }
  .cz-status-pill.is-done {
    background: var(--green-soft);
    color: var(--green);
    border: 1px solid var(--green-border);
  }
  .cz-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 0.82rem;
    font-weight: 600;
    padding: 0.4rem 0.85rem;
    border-radius: var(--r-sm);
    cursor: pointer;
    transition: background var(--t), color var(--t), border-color var(--t);
    flex-shrink: 0;
  }
  .cz-settings-row-stack {
    flex-direction: column;
    align-items: flex-start;
    gap: 0.65rem;
  }
  .cz-settings-row-stack > div:first-child {
    flex-basis: auto;
    width: 100%;
  }
  .cz-scheme-track {
    flex-wrap: wrap;
    max-width: 100%;
    width: 100%;
  }
  .cz-scheme-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
  }
  .cz-scheme-tag {
    font-size: 0.75rem;
    font-weight: 700;
    padding: 0.08rem 0.3rem;
    border-radius: 4px;
    background: var(--accent-soft);
    color: var(--accent-ink, var(--accent));
    border: 1px solid color-mix(in oklab, var(--accent) 26%, transparent);
  }
  .cz-scheme-swatch {
    width: 10px;
    height: 10px;
    border-radius: 9999px;
    flex-shrink: 0;
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.35);
  }
  .cz-btn-primary {
    background: var(--accent);
    color: var(--accent-fg, #ffffff);
    border: 1px solid var(--accent);
  }
  .cz-btn-primary:hover {
    background: var(--accent-2);
    border-color: var(--accent-2);
  }
  .cz-btn-secondary {
    background: var(--surface2);
    color: var(--text);
    border: 1px solid var(--border);
  }
  .cz-btn-secondary:hover {
    background: var(--bg2);
    border-color: var(--border-mid);
  }
  .cz-btn-danger {
    background: rgba(244, 63, 94, 0.12);
    color: var(--rose);
    border: 1px solid rgba(244, 63, 94, 0.25);
  }
  .cz-btn-danger:hover {
    background: rgba(244, 63, 94, 0.2);
  }
  .cz-btn-ghost {
    background: transparent;
    color: var(--text-3);
    border: 1px solid var(--border);
  }
  .cz-btn-ghost:hover {
    color: var(--text);
    background: var(--surface2);
  }
  .cz-btn-pill {
    border-radius: 9999px;
  }
  .cz-settings-range-wrap {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }
  .cz-select-pill {
    border: 1px solid var(--border);
    background: var(--surface2);
    color: var(--text);
    border-radius: var(--r-sm);
    padding: 0.4rem 0.7rem;
    font-size: 0.82rem;
    font-family: inherit;
    max-width: 100%;
  }
  .cz-warning-banner {
    padding: 0.75rem 1rem;
    border-radius: var(--r-sm);
    background: rgba(239, 68, 68, 0.12);
    border: 1px solid rgba(239, 68, 68, 0.35);
    color: var(--text);
    font-size: 0.8rem;
    line-height: 1.4;
    margin-top: 0.35rem;
  }
  .cz-github-pill {
    text-decoration: none;
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
  }
  .cz-sidebar-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--r);
    padding: 0.95rem 1.1rem;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .cz-sidebar-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }
  .cz-sidebar-title {
    font-size: 0.86rem;
    font-weight: 700;
    color: var(--text);
  }
  .cz-sidebar-meta {
    font-size: 0.78rem;
    color: var(--text-3);
    line-height: 1.45;
  }

  @media (max-width: 680px) {
    .cz-dialog-stage {
      padding: 0;
    }
    .cz-settings-dialog,
    .cz-settings-dialog.is-width-compact,
    .cz-settings-dialog.is-width-medium,
    .cz-settings-dialog.is-width-wide {
      width: 100%;
      max-width: 100%;
      height: 100vh;
      height: 100dvh;
      max-height: 100dvh;
      border-radius: 0;
      border: none;
      transition: none;
    }
    .cz-dialog-header {
      padding: calc(0.8rem + env(safe-area-inset-top, 0px)) max(1rem, env(safe-area-inset-right, 0px)) 0.8rem max(1rem, env(safe-area-inset-left, 0px));
    }
    .cz-dialog-sub {
      display: none;
    }
    .cz-dialog-close {
      width: 42px;
      height: 42px;
      display: flex;
      align-items: center;
      justify-content: center;
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .cz-settings-body {
      flex-direction: column;
      min-height: 0;
      max-height: none;
      flex: 1;
    }
    .cz-settings-body[data-mobile-view="nav"] #settings-panel {
      display: none;
    }
    .cz-settings-body[data-mobile-view="detail"] #settings-nav {
      display: none;
    }
    .cz-settings-nav {
      width: 100%;
      flex: 1;
      flex-direction: column;
      flex-wrap: nowrap;
      overflow-y: auto;
      overflow-x: hidden;
      border-right: none;
      background: var(--bg);
      padding: 0.9rem 0.9rem calc(1.5rem + env(safe-area-inset-bottom, 0px));
      gap: 1.05rem;
      scrollbar-width: none;
    }
    .cz-settings-nav::-webkit-scrollbar {
      display: none;
    }
    .cz-settings-nav-group {
      gap: 0.35rem;
    }
    .cz-settings-nav-group-label {
      display: block;
      padding: 0 0.35rem;
      font-size: 0.7rem;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--accent-ink, var(--accent));
    }
    .cz-settings-nav-group-items {
      gap: 3px;
    }
    .cz-settings-nav-btn {
      width: 100%;
      min-height: 54px;
      padding: 0.7rem 0.9rem;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--surface);
      gap: 0.75rem;
      font-size: 0.88rem;
      touch-action: manipulation;
    }
    .cz-settings-nav-btn:first-child {
      border-top-left-radius: var(--r-lg, 18px);
      border-top-right-radius: var(--r-lg, 18px);
    }
    .cz-settings-nav-btn:last-child {
      border-bottom-left-radius: var(--r-lg, 18px);
      border-bottom-right-radius: var(--r-lg, 18px);
    }
    .cz-nav-btn-icon {
      width: 34px;
      height: 34px;
      border-radius: 10px;
      background: var(--surface2);
      border: 1px solid var(--border);
      color: var(--accent-ink, var(--accent));
    }
    .cz-nav-btn-title {
      font-weight: 600;
      color: var(--text);
    }
    .cz-nav-btn-desc {
      display: block;
      font-size: 0.74rem;
      font-weight: 400;
      color: var(--text-3);
      line-height: 1.3;
      margin-top: 0.1rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .cz-nav-btn-chevron {
      display: inline-flex;
      align-items: center;
      color: var(--text-3);
      flex-shrink: 0;
    }
    .cz-settings-nav-btn.is-active {
      border-color: var(--accent-glow);
      background: var(--surface);
      box-shadow: none;
    }
    .cz-settings-pane-header {
      padding: 0.7rem 0.85rem;
      gap: 0.6rem;
    }
    .cz-settings-back-btn {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      min-height: 38px;
      padding: 0.35rem 0.7rem;
      border-radius: 9999px;
      border: 1px solid var(--border);
      background: var(--surface2);
      color: var(--text);
      font-size: 0.8rem;
      font-weight: 600;
      flex-shrink: 0;
      touch-action: manipulation;
    }
    .cz-settings-pane-profile {
      display: none;
    }
    .cz-settings-pane-body {
      padding: 0.85rem 0.85rem calc(1.5rem + env(safe-area-inset-bottom, 0px));
    }
    .cz-settings-content {
      padding: 0;
      scrollbar-width: none;
    }
    .cz-settings-content::-webkit-scrollbar {
      display: none;
    }
    .cz-settings-group {
      padding: 0.85rem;
      gap: 0.85rem;
    }
    .cz-settings-row {
      flex-direction: column;
      align-items: stretch;
      gap: 0.55rem;
    }
    .cz-settings-row > div:first-child {
      flex: 0 0 auto;
      width: 100%;
    }
    .cz-segmented-track {
      width: 100%;
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(92px, 1fr));
      gap: 3px;
      border-radius: var(--r-sm);
    }
    .cz-segmented-item {
      width: 100%;
      min-height: 40px;
      padding: 0.35rem 0.45rem;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.3rem;
      text-align: center;
      white-space: normal;
      line-height: 1.2;
      font-size: 0.78rem;
    }
    .cz-tier-tag {
      align-self: flex-start;
      max-width: 100%;
      white-space: normal;
      border-radius: var(--r-sm);
      line-height: 1.35;
    }
    .device-info-val {
      text-align: left;
    }
    .cz-select-pill {
      width: 100%;
      font-size: 16px;
    }
    .cz-settings-range-wrap {
      width: 100%;
    }
    .cz-settings-range-wrap input[type="range"] {
      flex: 1;
      min-width: 0;
    }
    .cz-btn {
      width: 100%;
      min-height: 40px;
    }
  }

  @media (max-height: 580px) and (min-width: 681px) {
    .cz-settings-dialog {
      height: min(620px, 94dvh);
      max-height: 94dvh;
    }
  }
</style>
