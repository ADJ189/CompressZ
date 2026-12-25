<script lang="ts">
  import Header from "./Header.svelte";
  import Navigation from "./Navigation.svelte";
  import MacIcon from "../components/MacIcon.svelte";
  import ToolLoadingView from "../components/ToolLoadingView.svelte";
  import { currentRoute, currentRouteUrl } from "../store";
  import { navigate } from "../router";
  import { onMount } from "svelte";
  import { getSettings, onSettingsChange, resolveExecutionProfile, updateSettings, type NavLayout, type NavSide } from "../lib/settings";
  import { getColorScheme, normalizeColorScheme, COLOR_SCHEME_EVENT, schemeHasEffects, type ColorScheme } from "../lib/theme";
  import { createKonamiTracker, syncThemedFavicon } from "../lib/themeEasterEggs";
  import { toast } from "../toast";
  import { getRouteLoader, prefetchRoute, preloadModule, scheduleIdlePrefetch } from "../lib/routePrefetch";
  import Home from "../routes/Home.svelte";
  import NotFound from "../routes/NotFound.svelte";
  import { getRouteLoadingMeta } from "../lib/toolRegistry";

  const loadToolsDialog = () => import("./ToolsDialog.svelte");
  const loadSettingsDialog = () => import("./SettingsDialog.svelte");
  const loadActionPalette = () => import("../components/ActionPalette.svelte");
  const loadShortcutsDialog = () => import("./ShortcutsDialog.svelte");
  const loadSeasonalEffects = () => import("../components/SeasonalEffects.svelte");
  const loadQuickAppearance = () => import("../components/QuickAppearancePopover.svelte");
  const loadThemeBootScreen = () => import("../components/ThemeBootScreen.svelte");
  const loadRetroWinverDialog = () => import("../components/RetroWinverDialog.svelte");

  let activeRoute = $state("");
  let toolsOpen = $state(false);
  let settingsOpen = $state(false);
  let shortcutsOpen = $state(false);
  let quickAppearanceOpen = $state(false);
  let bootReplayOpen = $state(false);
  let winverOpen = $state(false);
  let freePlayUnlocked = $state(false);
  const konamiTracker = createKonamiTracker();
  let toolsReturnFocusEl = $state<HTMLElement | null>(null);
  let settingsReturnFocusEl = $state<HTMLElement | null>(null);
  let shortcutsReturnFocusEl = $state<HTMLElement | null>(null);
  let paletteReturnFocusEl = $state<HTMLElement | null>(null);
  let routeLoadNonce = $state(0);
  let toolsLoadNonce = $state(0);
  let settingsLoadNonce = $state(0);
  let shortcutsLoadNonce = $state(0);
  let paletteLoadNonce = $state(0);
  let quickAppearanceLoadNonce = $state(0);
  let bootReplayLoadNonce = $state(0);
  let winverLoadNonce = $state(0);
  let closeSettingsOnBoot = $state(false);
  let closeSettingsOnWinver = $state(false);
  let settingsChildReturnFocusEl = $state<HTMLElement | null>(null);
  const settingsChildModalOpen = $derived(settingsOpen && (bootReplayOpen || winverOpen));
  let zenCompact = $state(getSettings().appearance.zenCompactChrome);
  let workspaceWidth = $state(getSettings().appearance.workspaceWidth);
  let navLayout = $state<NavLayout>(getSettings().appearance.navLayout);
  let navSide = $state<NavSide>(getSettings().appearance.navSide);
  let navCollapsed = $state(getSettings().appearance.navCollapsed);
  let navExpandOnHover = $state(getSettings().appearance.navExpandOnHover);
  let mobileScrollCompact = $state(getSettings().appearance.mobileScrollCompact);
  let themeEffects = $state(getSettings().appearance.themeEffects);
  let colorScheme = $state<ColorScheme>(getColorScheme());
  let railPeekOpen = $state(false);
  let railHoverOpen = $state(false);
  let railLeaveTimer: ReturnType<typeof setTimeout> | null = null;
  let scrollCompact = $state(false);
  let globalDropFiles = $state<File[]>([]);
  let globalDropPaletteOpen = $state(false);
  let globalDragActive = $state(false);
  let dragEnterDepth = 0;

  function isLocalDropTarget(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false;
    return Boolean(
      target.closest(".cz-dropzone, .dz, .cz-universal-upload-btn, [role='dialog']"),
    );
  }

  function hasFilePayload(e: DragEvent): boolean {
    const types = e.dataTransfer?.types;
    return Boolean(types && Array.from(types).includes("Files"));
  }

  function isTypingTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
  }

  function openTools(opener?: HTMLElement | null) {
    closeSettings();
    shortcutsOpen = false;
    toolsReturnFocusEl =
      opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    toolsOpen = true;
  }

  function openShortcuts(opener?: HTMLElement | null) {
    toolsOpen = false;
    closeSettings();
    shortcutsReturnFocusEl =
      opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    shortcutsOpen = true;
  }

  function handleWindowKeydown(e: KeyboardEvent) {
    if (colorScheme === "arcade" && themeEffects && !isTypingTarget(e.target)) {
      if (konamiTracker.pushKey(e.key)) {
        freePlayUnlocked = true;
        toast("FREE PLAY UNLOCKED · CREDIT 99", "success");
      }
    }
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (toolsOpen) {
        toolsOpen = false;
        toolsReturnFocusEl?.focus?.();
      } else {
        openTools();
      }
      return;
    }
    if (
      e.key === "?" &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !isTypingTarget(e.target)
    ) {
      e.preventDefault();
      if (shortcutsOpen) {
        shortcutsOpen = false;
        shortcutsReturnFocusEl?.focus?.();
      } else {
        openShortcuts();
      }
      return;
    }
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === "\\") {
      e.preventDefault();
      updateSettings((s) => {
        s.appearance.zenCompactChrome = !s.appearance.zenCompactChrome;
      });
      return;
    }
    if (
      e.altKey &&
      e.shiftKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      (e.code === "KeyF" || e.key.toLowerCase() === "f") &&
      !isTypingTarget(e.target)
    ) {
      e.preventDefault();
      updateSettings((s) => {
        s.appearance.workspaceWidth = s.appearance.workspaceWidth === "fullscreen" ? "standard" : "fullscreen";
      });
      return;
    }
    if (
      e.altKey &&
      e.shiftKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      (e.code === "KeyV" || e.key.toLowerCase() === "v") &&
      !isTypingTarget(e.target)
    ) {
      e.preventDefault();
      updateSettings((s) => {
        s.appearance.navLayout = s.appearance.navLayout === "vertical" ? "horizontal" : "vertical";
      });
    }
  }

  function handleRailEnter() {
    if (railLeaveTimer) {
      clearTimeout(railLeaveTimer);
      railLeaveTimer = null;
    }
    if (navLayout === "vertical" && navCollapsed && navExpandOnHover) {
      railHoverOpen = true;
    }
  }

  function handleRailLeave() {
    if (railLeaveTimer) clearTimeout(railLeaveTimer);
    railLeaveTimer = setTimeout(() => {
      railHoverOpen = false;
      if (zenCompact) railPeekOpen = false;
      railLeaveTimer = null;
    }, 120);
  }

  function toggleNavCollapse() {
    updateSettings((s) => {
      s.appearance.navCollapsed = !s.appearance.navCollapsed;
    });
  }

  function handleWindowDragEnter(e: DragEvent) {
    if (!hasFilePayload(e) || isLocalDropTarget(e.target)) return;
    dragEnterDepth++;
    globalDragActive = true;
  }

  function handleWindowDragOver(e: DragEvent) {
    if (!hasFilePayload(e) || isLocalDropTarget(e.target)) {
      if (globalDragActive && isLocalDropTarget(e.target)) {
        globalDragActive = false;
      }
      return;
    }
    e.preventDefault();
    globalDragActive = true;
  }

  function handleWindowDragLeave(e: DragEvent) {
    if (!globalDragActive) return;
    dragEnterDepth = Math.max(0, dragEnterDepth - 1);
    if (dragEnterDepth === 0 || e.relatedTarget === null) {
      dragEnterDepth = 0;
      globalDragActive = false;
    }
  }

  function handleWindowDrop(e: DragEvent) {
    dragEnterDepth = 0;
    const hadOverlay = globalDragActive;
    globalDragActive = false;
    if (!hasFilePayload(e) || isLocalDropTarget(e.target)) return;
    if (!hadOverlay && !e.dataTransfer?.files?.length) return;
    const dropped = Array.from(e.dataTransfer?.files ?? []);
    if (dropped.length === 0) return;
    e.preventDefault();
    paletteReturnFocusEl =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    globalDropFiles = dropped;
    globalDropPaletteOpen = true;
  }

  const activeLazyPromise = $derived.by(() => {
    void routeLoadNonce;
    // Keep explicit route checks legible for static route-exposure assertions
    const loader =
      activeRoute === "tools/archives"
        ? getRouteLoader("tools/archives")
        : activeRoute === "tools/vault"
          ? getRouteLoader("tools/vault")
          : getRouteLoader(activeRoute);
    return loader ? loader() : null;
  });

  const palettePromise = $derived.by(() => {
    void paletteLoadNonce;
    return globalDropPaletteOpen && globalDropFiles.length > 0 ? loadActionPalette() : null;
  });

  const toolsPromise = $derived.by(() => {
    void toolsLoadNonce;
    return toolsOpen ? loadToolsDialog() : null;
  });

  const settingsPromise = $derived.by(() => {
    void settingsLoadNonce;
    return settingsOpen ? loadSettingsDialog() : null;
  });

  const shortcutsPromise = $derived.by(() => {
    void shortcutsLoadNonce;
    return shortcutsOpen ? loadShortcutsDialog() : null;
  });

  const effectsPromise = $derived(
    themeEffects && schemeHasEffects(colorScheme) ? loadSeasonalEffects() : null,
  );
  const quickAppearancePromise = $derived.by(() => {
    void quickAppearanceLoadNonce;
    return quickAppearanceOpen ? loadQuickAppearance() : null;
  });
  const bootReplayPromise = $derived.by(() => {
    void bootReplayLoadNonce;
    return bootReplayOpen ? loadThemeBootScreen() : null;
  });
  const winverPromise = $derived.by(() => {
    void winverLoadNonce;
    return winverOpen ? loadRetroWinverDialog() : null;
  });

  $effect(() => {
    syncThemedFavicon(colorScheme, themeEffects);
  });

  $effect(() => {
    const p = bootReplayPromise;
    if (!p || !closeSettingsOnBoot) return;
    let cancelled = false;
    p.then(() => {
      if (!cancelled && bootReplayOpen && closeSettingsOnBoot) {
        closeSettings();
        closeSettingsOnBoot = false;
      }
    }).catch(() => {
      // Keep Settings open while the error fallback is shown so users can retry or cancel.
    });
    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    const p = winverPromise;
    if (!p || !closeSettingsOnWinver) return;
    let cancelled = false;
    p.then(() => {
      if (!cancelled && winverOpen && closeSettingsOnWinver) {
        closeSettings();
        closeSettingsOnWinver = false;
      }
    }).catch(() => {
      // Keep Settings open while the error fallback is shown so users can retry or cancel.
    });
    return () => {
      cancelled = true;
    };
  });

  function restoreSettingsChildFocus() {
    const target =
      settingsChildReturnFocusEl && settingsChildReturnFocusEl.isConnected
        ? settingsChildReturnFocusEl
        : document.getElementById("settings-dialog");
    settingsChildReturnFocusEl = null;
    queueMicrotask(() => target?.focus?.());
  }

  function dismissBootReplay() {
    const restoreToSettings = settingsOpen;
    bootReplayOpen = false;
    closeSettingsOnBoot = false;
    if (restoreToSettings) restoreSettingsChildFocus();
  }

  function dismissWinver() {
    const restoreToSettings = settingsOpen;
    winverOpen = false;
    closeSettingsOnWinver = false;
    if (restoreToSettings) restoreSettingsChildFocus();
  }

  function focusModalPanel(node: HTMLElement) {
    queueMicrotask(() => {
      if (!node.isConnected) return;
      const first = node.querySelector<HTMLElement>(
        "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
      );
      (first ?? node).focus();
    });
  }

  function trapModalKeydown(e: KeyboardEvent, onDismiss: () => void) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onDismiss();
      return;
    }
    if (e.key !== "Tab") return;
    const container = e.currentTarget as HTMLElement | null;
    if (!container) return;
    const focusables = Array.from(
      container.querySelectorAll<HTMLElement>(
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
    } else if (!container.contains(document.activeElement)) {
      e.preventDefault();
      first.focus();
    }
  }

  function handleOpenWinver() {
    closeSettingsOnWinver = settingsOpen;
    settingsChildReturnFocusEl =
      settingsOpen && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    winverOpen = true;
  }

  function handleReplayIntro() {
    closeSettingsOnBoot = settingsOpen;
    settingsChildReturnFocusEl =
      settingsOpen && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    bootReplayOpen = true;
  }

  function syncRouteMetadata(route: string, routeUrl?: string) {
    const origin = "https://compressly26.pages.dev";
    let title: string;
    let canonicalPath: string;
    if (route === "" || route === "home") {
      title = "CompressZ — Private Browser-Native Compression, OCR & Document Extraction";
      canonicalPath = "/";
    } else if (getRouteLoader(route)) {
      const meta = getRouteLoadingMeta(routeUrl || route);
      title = `${meta.name} — CompressZ`;
      canonicalPath = `/${(routeUrl || route).replace(/^\/+/, "")}`;
    } else {
      title = "Page Not Found — CompressZ";
      const encodedPath = route
        .replace(/^\/+/, "")
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/");
      canonicalPath = `/${encodedPath}`;
    }
    document.title = title;
    const canonicalUrl = `${origin}${canonicalPath}`;
    const canonicalEl = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
    if (canonicalEl) canonicalEl.href = canonicalUrl;
    const ogUrlEl = document.querySelector<HTMLMetaElement>('meta[property="og:url"]');
    if (ogUrlEl) ogUrlEl.content = canonicalUrl;
  }

  function closeSettings() {
    const wasOpen = settingsOpen;
    settingsOpen = false;
    if (wasOpen) {
      syncRouteMetadata(activeRoute, currentRouteUrl.get());
    }
  }

  function openSettings(opener?: HTMLElement | null) {
    toolsOpen = false;
    shortcutsOpen = false;
    settingsReturnFocusEl =
      opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    settingsOpen = true;
  }

  onMount(() => {
    scheduleIdlePrefetch([
      "compress/images",
      "compress/pdf",
      "pdf",
      "convert",
    ]);

    const handleNavHoverOrFocus = (e: Event) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      const navEl = target.closest("[data-nav]");
      const route = navEl?.getAttribute("data-nav");
      if (route) prefetchRoute(route);
    };

    const handleOpenWinverEvent = () => {
      winverOpen = true;
    };
    const handleReplayBootEvent = () => {
      bootReplayOpen = true;
    };
    document.addEventListener("cz-open-winver", handleOpenWinverEvent);
    document.addEventListener("cz-replay-boot", handleReplayBootEvent);
    document.addEventListener("pointerenter", handleNavHoverOrFocus, true);
    document.addEventListener("focusin", handleNavHoverOrFocus, true);

    let lastScrollY = window.scrollY;
    let scrollTicking = false;
    const handleScroll = () => {
      if (scrollTicking) return;
      scrollTicking = true;
      requestAnimationFrame(() => {
        scrollTicking = false;
        const threshold = resolveExecutionProfile().browserProfile.ui.scrollCompactThresholdPx;
        const y = window.scrollY;
        if (!mobileScrollCompact || threshold <= 0 || window.innerWidth > 768) {
          if (scrollCompact) scrollCompact = false;
        } else if (y <= 24) {
          scrollCompact = false;
        } else if (y > threshold && y - lastScrollY > 6) {
          scrollCompact = true;
        } else if (lastScrollY - y > 6) {
          scrollCompact = false;
        }
        lastScrollY = y;
      });
    };
    window.addEventListener("scroll", handleScroll, { passive: true });

    return () => {
      document.removeEventListener("cz-open-winver", handleOpenWinverEvent);
      document.removeEventListener("cz-replay-boot", handleReplayBootEvent);
      document.removeEventListener("pointerenter", handleNavHoverOrFocus, true);
      document.removeEventListener("focusin", handleNavHoverOrFocus, true);
      window.removeEventListener("scroll", handleScroll);
      if (railLeaveTimer) clearTimeout(railLeaveTimer);
    };
  });

  $effect(() => {
    const syncColorScheme = (e?: Event) => {
      const detailScheme = (e as CustomEvent<{ scheme?: unknown }> | undefined)?.detail?.scheme;
      if (detailScheme !== undefined) {
        colorScheme = normalizeColorScheme(detailScheme);
        return;
      }
      const domScheme = document.documentElement.getAttribute("data-color-scheme");
      colorScheme = domScheme !== null ? normalizeColorScheme(domScheme) : getColorScheme();
    };
    document.addEventListener(COLOR_SCHEME_EVENT, syncColorScheme);
    const unsubSettings = onSettingsChange(() => {
      const next = getSettings();
      zenCompact = next.appearance.zenCompactChrome;
      workspaceWidth = next.appearance.workspaceWidth;
      navLayout = next.appearance.navLayout;
      navSide = next.appearance.navSide;
      navCollapsed = next.appearance.navCollapsed;
      navExpandOnHover = next.appearance.navExpandOnHover;
      mobileScrollCompact = next.appearance.mobileScrollCompact;
      if (!mobileScrollCompact) scrollCompact = false;
      themeEffects = next.appearance.themeEffects;
      if (!zenCompact) railPeekOpen = false;
      if (!navExpandOnHover || !navCollapsed) railHoverOpen = false;
    });
    const unsub = currentRoute.subscribe((r) => {
      if (r === "settings") {
        openSettings();
        history.replaceState({}, "", import.meta.env.BASE_URL || "/");
        activeRoute = "";
        document.title = "Settings — CompressZ";
        return;
      }
      activeRoute = r;
      syncRouteMetadata(r, currentRouteUrl.get());
      scrollCompact = false;
      window.scrollTo(0, 0);
    });
    const unsubUrl = currentRouteUrl.subscribe((url) => {
      if (activeRoute && activeRoute !== "settings" && url) {
        syncRouteMetadata(activeRoute, url);
      }
    });
    return () => {
      document.removeEventListener(COLOR_SCHEME_EVENT, syncColorScheme);
      unsubSettings();
      unsub();
      unsubUrl();
    };
  });
</script>

<svelte:window
  onkeydown={handleWindowKeydown}
  ondragenter={handleWindowDragEnter}
  ondragover={handleWindowDragOver}
  ondragleave={handleWindowDragLeave}
  ondrop={handleWindowDrop}
/>

<div
  class="cz-shell"
  class:is-vertical={navLayout === "vertical"}
  class:is-rail-right={navLayout === "vertical" && navSide === "right"}
  class:is-rail-collapsed={navLayout === "vertical" && navCollapsed}
  class:is-rail-hover-open={navLayout === "vertical" && railHoverOpen}
  class:is-rail-peek={zenCompact && navLayout === "vertical" && railPeekOpen}
  class:is-scroll-compact={scrollCompact && !zenCompact}
>
  <a class="cz-skip-link" href="#page-view">Skip to content</a>

  {#if zenCompact && navLayout === "vertical"}
    <div
      class="cz-zen-edge-trigger"
      class:is-right={navSide === "right"}
      aria-hidden="true"
      onpointerenter={() => { railPeekOpen = true; }}
    ></div>
  {/if}

  <div
    class="cz-chrome-rail"
    role="presentation"
    onpointerenter={handleRailEnter}
    onpointerleave={handleRailLeave}
    onfocusin={handleRailEnter}
    onfocusout={(e) => {
      if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) {
        handleRailLeave();
      }
    }}
  >
    <Header
      onOpenTools={openTools}
      onOpenSettings={openSettings}
      onOpenShortcuts={openShortcuts}
      onPrefetchTools={() => preloadModule(loadToolsDialog)}
      onPrefetchSettings={() => preloadModule(loadSettingsDialog)}
      verticalMode={navLayout === "vertical"}
      navCollapsed={navCollapsed && !railHoverOpen}
      navPinnedCollapsed={navCollapsed}
      {navSide}
      onToggleNavCollapse={toggleNavCollapse}
      onOpenQuickAppearance={() => (quickAppearanceOpen = !quickAppearanceOpen)}
      {freePlayUnlocked}
    />

    <Navigation
      verticalMode={navLayout === "vertical"}
      navCollapsed={navCollapsed && !railHoverOpen}
      {navSide}
    />
  </div>

  <div class="cz-shell-content">

  {#if zenCompact}
    <div class="cz-zen-float-bar" role="region" aria-label="Zen compact workspace controls">
      <button
        type="button"
        class="cz-zen-pill-btn"
        onclick={() => {
          updateSettings((s) => {
            s.appearance.zenCompactChrome = false;
          });
        }}
        title="Restore top bar (Ctrl/Cmd + \)"
      >
        <MacIcon name="sidebar" size={14} />
        <span>Show Bar</span>
      </button>
      <button
        type="button"
        class="cz-zen-pill-btn"
        onclick={() => (toolsOpen = true)}
        title="Tools Palette (Ctrl/Cmd + K)"
      >
        <MacIcon name="tools" size={14} />
        <span>Tools</span>
      </button>
      <button
        type="button"
        class="cz-zen-pill-btn"
        onclick={() => {
          updateSettings((s) => {
            s.appearance.workspaceWidth = workspaceWidth === "fullscreen" ? "standard" : "fullscreen";
          });
        }}
        title="Toggle full-screen width (Alt+Shift+F)"
      >
        <MacIcon name={workspaceWidth === "fullscreen" ? "minimize" : "expand"} size={14} />
        <span>{workspaceWidth === "fullscreen" ? "Standard" : "Full Screen"}</span>
      </button>
    </div>
  {/if}

  <main id="page-view" class="cz-main-outlet">
    {#if activeRoute === "" || activeRoute === "home"}
      <Home />
    {:else if activeLazyPromise}
      {#await activeLazyPromise}
        <ToolLoadingView route={activeRoute} />
      {:then mod}
        <div class="cz-route-enter">
          <mod.default />
        </div>
      {:catch err}
        <div class="cz-route-error" role="alert">
          <h2>Failed to load tool</h2>
          <p>{err instanceof Error ? err.message : "Could not load this page module. Check your connection and try again."}</p>
          <div class="cz-route-error-actions">
            <button
              type="button"
              class="cz-btn cz-btn-primary cz-btn-sm cz-btn-pill"
              onclick={() => (routeLoadNonce += 1)}
            >
              Retry
            </button>
            <button
              type="button"
              class="cz-btn cz-btn-ghost cz-btn-sm cz-btn-pill"
              onclick={() => navigate("")}
            >
              Go home
            </button>
          </div>
        </div>
      {/await}
    {:else}
      <NotFound />
    {/if}
  </main>

  <footer class="cz-footer">
    <div class="cz-footer-inner">
      <div class="cz-footer-left">
        <a
          class="cz-footer-brand"
          href="https://github.com/ADJ189/compressz"
          target="_blank"
          rel="noopener noreferrer"
        >
          CompressZ<span class="cz-footer-handle">@ADJ189</span>
        </a>
        <span class="cz-footer-sep" aria-hidden="true">·</span>
        <span class="cz-footer-love">
          Made with <span class="cz-footer-heart" aria-label="love">♥</span>
        </span>
        <span class="cz-footer-copy">· 100% client-side, zero uploads</span>
      </div>
      <div class="cz-footer-links">
        <a href="/about" data-nav="about" onclick={(e) => { e.preventDefault(); navigate("about"); }}>About</a>
        <a href="/docs" data-nav="docs" onclick={(e) => { e.preventDefault(); navigate("docs"); }}>Docs</a>
        <a href="/privacy" data-nav="privacy" onclick={(e) => { e.preventDefault(); navigate("privacy"); }}>Privacy</a>
        <a href="https://github.com/ADJ189/compressz" target="_blank" rel="noopener noreferrer">GitHub</a>
      </div>
    </div>
  </footer>
  </div>

  {#if effectsPromise}
    {#await effectsPromise then EffectsMod}
      <EffectsMod.default scheme={colorScheme} enabled={themeEffects} />
    {/await}
  {/if}

  {#if quickAppearancePromise}
    {#await quickAppearancePromise}
      {@render lazyModalLoading("Opening appearance menu…", () => {
        quickAppearanceOpen = false;
      })}
    {:then QaMod}
      <QaMod.default
        open={quickAppearanceOpen}
        {colorScheme}
        effectsEnabled={themeEffects}
        onClose={() => (quickAppearanceOpen = false)}
        onOpenSettings={() => openSettings()}
      />
    {:catch err}
      {@render lazyModalFallback(
        "Failed to load appearance menu",
        err,
        () => (quickAppearanceLoadNonce += 1),
        () => {
          quickAppearanceOpen = false;
        },
      )}
    {/await}
  {/if}

  {#if bootReplayPromise}
    {#await bootReplayPromise}
      {@render lazyModalLoading("Opening boot intro…", dismissBootReplay)}
    {:then BootMod}
      <BootMod.default
        open={bootReplayOpen}
        scheme={colorScheme}
        onClose={() => (bootReplayOpen = false)}
      />
    {:catch err}
      {@render lazyModalFallback(
        "Failed to load boot intro",
        err,
        () => (bootReplayLoadNonce += 1),
        dismissBootReplay,
      )}
    {/await}
  {/if}

  {#if winverPromise}
    {#await winverPromise}
      {@render lazyModalLoading("Opening winver…", dismissWinver)}
    {:then WinverMod}
      <WinverMod.default open={winverOpen} onClose={() => (winverOpen = false)} />
    {:catch err}
      {@render lazyModalFallback(
        "Failed to load winver dialog",
        err,
        () => (winverLoadNonce += 1),
        dismissWinver,
      )}
    {/await}
  {/if}

  {#if globalDragActive}
    <div class="cz-global-drop-overlay" aria-hidden="true">
      <div class="cz-global-drop-card">
        <MacIcon name="upload" variant="squircle" squircleSize={44} />
        <strong>Drop anywhere to open Universal Router</strong>
        <span>Auto-detects format and picks the right local tool</span>
      </div>
    </div>
  {/if}

  {#snippet lazyModalFallback(title: string, err: unknown, onRetry: () => void, onDismiss: () => void)}
    <div
      class="cz-modal-fallback-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      tabindex="-1"
      {@attach focusModalPanel}
      onkeydown={(e) => trapModalKeydown(e, onDismiss)}
    >
      <div class="cz-modal-fallback-card" role="alert">
        <h2>{title}</h2>
        <p>{err instanceof Error ? err.message : "Could not load this panel module. Check your connection and try again."}</p>
        <div class="cz-route-error-actions">
          <button type="button" class="cz-btn cz-btn-primary cz-btn-sm cz-btn-pill" onclick={onRetry}>
            Retry
          </button>
          <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm cz-btn-pill" onclick={onDismiss}>
            Close
          </button>
        </div>
      </div>
    </div>
  {/snippet}

  {#snippet lazyModalLoading(label: string, onDismiss: () => void)}
    <div
      class="cz-modal-fallback-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={label}
      tabindex="-1"
      {@attach focusModalPanel}
      onkeydown={(e) => trapModalKeydown(e, onDismiss)}
    >
      <div class="cz-modal-fallback-card cz-modal-fallback-card--pending" role="status" aria-live="polite">
        <span class="cz-spinner" aria-hidden="true"></span>
        <span>{label}</span>
        <button type="button" class="cz-btn cz-btn-ghost cz-btn-xs cz-btn-pill" onclick={onDismiss}>
          Cancel
        </button>
      </div>
    </div>
  {/snippet}

  {#if palettePromise}
    {#await palettePromise}
      {@render lazyModalLoading("Opening file router…", () => {
        globalDropPaletteOpen = false;
        globalDropFiles = [];
        paletteReturnFocusEl?.focus?.();
      })}
    {:then PaletteMod}
      <PaletteMod.default
        file={globalDropFiles[0]}
        files={globalDropFiles}
        open={globalDropPaletteOpen}
        onClose={() => {
          globalDropPaletteOpen = false;
          globalDropFiles = [];
          paletteReturnFocusEl?.focus?.();
        }}
      />
    {:catch err}
      {@render lazyModalFallback(
        "Failed to load file router",
        err,
        () => (paletteLoadNonce += 1),
        () => {
          globalDropPaletteOpen = false;
          globalDropFiles = [];
          paletteReturnFocusEl?.focus?.();
        },
      )}
    {/await}
  {/if}

  {#if toolsPromise}
    {#await toolsPromise}
      {@render lazyModalLoading("Opening tools palette…", () => {
        toolsOpen = false;
        toolsReturnFocusEl?.focus?.();
      })}
    {:then ToolsMod}
      <ToolsMod.default
        open={toolsOpen}
        returnFocusTo={toolsReturnFocusEl}
        onClose={() => {
          toolsOpen = false;
          toolsReturnFocusEl?.focus?.();
        }}
      />
    {:catch err}
      {@render lazyModalFallback(
        "Failed to load tools palette",
        err,
        () => (toolsLoadNonce += 1),
        () => {
          toolsOpen = false;
          toolsReturnFocusEl?.focus?.();
        },
      )}
    {/await}
  {/if}

  {#if settingsPromise}
    {#await settingsPromise}
      {@render lazyModalLoading("Opening settings…", () => {
        closeSettings();
        settingsReturnFocusEl?.focus?.();
      })}
    {:then SettingsMod}
      <SettingsMod.default
        open={settingsOpen}
        suspended={settingsChildModalOpen}
        returnFocusTo={settingsReturnFocusEl}
        onClose={closeSettings}
        onReplayIntro={handleReplayIntro}
        onOpenWinver={handleOpenWinver}
      />
    {:catch err}
      {@render lazyModalFallback(
        "Failed to load settings",
        err,
        () => (settingsLoadNonce += 1),
        () => {
          closeSettings();
          settingsReturnFocusEl?.focus?.();
        },
      )}
    {/await}
  {/if}

  {#if shortcutsPromise}
    {#await shortcutsPromise}
      {@render lazyModalLoading("Opening keyboard shortcuts…", () => {
        shortcutsOpen = false;
        shortcutsReturnFocusEl?.focus?.();
      })}
    {:then ShortcutsMod}
      <ShortcutsMod.default
        open={shortcutsOpen}
        returnFocusTo={shortcutsReturnFocusEl}
        onClose={() => {
          shortcutsOpen = false;
          shortcutsReturnFocusEl?.focus?.();
        }}
      />
    {:catch err}
      {@render lazyModalFallback(
        "Failed to load keyboard shortcuts",
        err,
        () => (shortcutsLoadNonce += 1),
        () => {
          shortcutsOpen = false;
          shortcutsReturnFocusEl?.focus?.();
        },
      )}
    {/await}
  {/if}

  <!-- Global toast notifications host -->
  <div id="toast" class="cz-toast-container" aria-live="polite"></div>
</div>

<style>
  .cz-shell {
    min-height: 100vh;
    min-height: 100dvh;
    display: flex;
    flex-direction: column;
    background: var(--bg);
    color: var(--text);
  }
  .cz-chrome-rail {
    display: contents;
  }
  .cz-shell-content {
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .cz-zen-edge-trigger {
    display: none;
  }
  @media (min-width: 769px) {
    .cz-shell.is-vertical {
      display: grid;
      grid-template-columns: var(--cz-sidebar-w, 228px) minmax(0, 1fr);
      align-items: start;
    }
    .cz-shell.is-vertical.is-rail-right {
      grid-template-columns: minmax(0, 1fr) var(--cz-sidebar-w, 228px);
    }
    .cz-shell.is-vertical .cz-chrome-rail {
      display: flex;
      flex-direction: column;
      position: sticky;
      top: 0;
      height: 100vh;
      height: 100dvh;
      width: var(--cz-sidebar-w, 228px);
      z-index: 110;
      background: var(--material-chrome, var(--surface));
      backdrop-filter: blur(var(--chrome-blur, 20px)) saturate(var(--cz-backdrop-saturate, 180%));
      -webkit-backdrop-filter: blur(var(--chrome-blur, 20px)) saturate(var(--cz-backdrop-saturate, 180%));
      border-right: 1px solid var(--border);
      box-shadow: var(--hairline, inset 0 1px 0 rgba(255, 255, 255, 0.5));
      overflow: hidden;
      transition: width var(--t2), transform var(--t2), box-shadow var(--t2);
    }
    .cz-shell.is-vertical.is-rail-right .cz-chrome-rail {
      order: 2;
      border-right: none;
      border-left: 1px solid var(--border);
    }
    .cz-shell.is-vertical.is-rail-right .cz-shell-content {
      order: 1;
    }
    .cz-shell.is-vertical .cz-shell-content {
      min-height: 100vh;
      min-height: 100dvh;
    }
    .cz-shell.is-vertical:not(.is-rail-right) .cz-shell-content {
      grid-column: 2;
    }
    .cz-shell.is-vertical.is-rail-collapsed.is-rail-hover-open .cz-chrome-rail {
      width: 228px;
      position: fixed;
      top: 0;
      bottom: 0;
      left: 0;
      box-shadow: var(--shadow-xl);
      z-index: 130;
    }
    .cz-shell.is-vertical.is-rail-collapsed.is-rail-hover-open.is-rail-right .cz-chrome-rail {
      left: auto;
      right: 0;
    }
    :global(:root[data-zen-compact="true"]) .cz-shell.is-vertical {
      grid-template-columns: minmax(0, 1fr);
    }
    :global(:root[data-zen-compact="true"]) .cz-shell.is-vertical:not(.is-rail-right) .cz-shell-content {
      grid-column: 1;
    }
    :global(:root[data-zen-compact="true"]) .cz-shell.is-vertical .cz-chrome-rail {
      position: fixed;
      top: 0;
      bottom: 0;
      left: 0;
      width: 228px;
      transform: translateX(-102%);
      z-index: 135;
      box-shadow: var(--shadow-xl);
    }
    :global(:root[data-zen-compact="true"]) .cz-shell.is-vertical.is-rail-right .cz-chrome-rail {
      left: auto;
      right: 0;
      transform: translateX(102%);
    }
    :global(:root[data-zen-compact="true"]) .cz-shell.is-vertical.is-rail-peek .cz-chrome-rail,
    :global(:root[data-zen-compact="true"]) .cz-shell.is-vertical .cz-chrome-rail:focus-within {
      transform: translateX(0);
    }
    .cz-zen-edge-trigger {
      display: block;
      position: fixed;
      top: 0;
      bottom: 0;
      left: 0;
      width: 10px;
      z-index: 134;
    }
    .cz-zen-edge-trigger.is-right {
      left: auto;
      right: 0;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .cz-shell.is-vertical .cz-chrome-rail {
      transition: none;
    }
  }
  .cz-skip-link {
    position: absolute;
    left: -9999px;
    top: 0;
    z-index: 9999;
    padding: 0.5rem 0.9rem;
    background: var(--accent);
    color: var(--accent-fg, #fff);
    border-radius: 0.5rem;
    font-weight: 600;
    text-decoration: none;
  }
  .cz-skip-link:focus {
    left: 0.75rem;
    top: 0.75rem;
  }
  .cz-main-outlet {
    flex: 1;
    min-height: 0;
  }
  .cz-route-error {
    max-width: 520px;
    margin: 3rem auto;
    padding: 1.5rem;
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    background: var(--surface);
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }
  .cz-route-error h2 {
    margin: 0;
    font-size: 1.05rem;
    color: var(--text);
  }
  .cz-route-error p {
    margin: 0;
    font-size: 0.85rem;
    color: var(--text-2);
    line-height: 1.5;
  }
  .cz-route-error-actions {
    display: flex;
    gap: 0.5rem;
    flex-wrap: wrap;
    margin-top: 0.25rem;
  }
  .cz-footer {
    border-top: 1px solid var(--border);
    background: var(--surface);
    padding: 1.5rem;
    margin-top: auto;
  }
  .cz-footer-inner {
    max-width: var(--cz-workbench-max-w, 1060px);
    margin: 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 1rem;
    font-size: 0.84rem;
  }
  .cz-zen-float-bar {
    position: fixed;
    top: max(0.55rem, env(safe-area-inset-top, 0px));
    left: 50%;
    transform: translateX(-50%);
    z-index: 140;
    max-width: calc(100vw - 1rem);
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.28rem 0.45rem;
    border-radius: 9999px;
    background: var(--material-elevated, var(--surface));
    backdrop-filter: blur(var(--chrome-blur, 20px)) saturate(var(--cz-backdrop-saturate, 180%));
    -webkit-backdrop-filter: blur(var(--chrome-blur, 20px)) saturate(var(--cz-backdrop-saturate, 180%));
    border: 1px solid var(--border-mid);
    box-shadow: var(--hairline), var(--shadow-md);
    opacity: 0.82;
    transition: opacity var(--t), transform var(--t);
  }
  .cz-zen-float-bar:focus-within {
    opacity: 1;
  }
  @media (hover: hover) and (pointer: fine) {
    .cz-zen-float-bar:hover {
      opacity: 1;
    }
    .cz-zen-pill-btn:hover {
      background: var(--accent-soft);
      color: var(--accent-ink, var(--accent));
    }
  }
  .cz-zen-pill-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.32rem 0.68rem;
    border-radius: 9999px;
    font-size: 0.76rem;
    font-weight: 600;
    color: var(--text-2);
    background: transparent;
    white-space: nowrap;
    transition: background var(--t), color var(--t);
  }
  :global(:root[data-zen-compact="true"]) .cz-shell:not(.is-vertical) :global(.cz-header),
  :global(:root[data-zen-compact="true"]) .cz-shell:not(.is-vertical) :global(#tabbar) {
    display: none;
  }
  @media (max-width: 768px) {
    :global(:root[data-zen-compact="true"]) .cz-shell :global(.cz-header),
    :global(:root[data-zen-compact="true"]) .cz-shell :global(#tabbar) {
      display: none;
    }
  }
  :global(:root[data-zen-compact="true"]) .cz-main-outlet {
    padding-top: calc(2.35rem + env(safe-area-inset-top, 0px));
  }
  @media (pointer: coarse) {
    .cz-zen-float-bar {
      opacity: 0.94;
    }
    .cz-zen-pill-btn {
      min-height: 40px;
      padding: 0.4rem 0.68rem;
    }
    :global(:root[data-zen-compact="true"]) .cz-main-outlet {
      padding-top: calc(3.25rem + env(safe-area-inset-top, 0px));
    }
  }
  .cz-footer-left {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.45rem;
  }
  .cz-footer-brand {
    font-family: var(--display);
    font-weight: 700;
    color: var(--text);
    text-decoration: none;
    transition: color var(--t);
    display: inline-flex;
    align-items: center;
    min-height: 28px;
  }
  @media (hover: hover) and (pointer: fine) {
    .cz-footer-brand:hover {
      color: var(--accent-ink, var(--accent));
    }
  }
  .cz-footer-handle {
    font-family: var(--mono);
    font-weight: 500;
    color: var(--accent-ink, var(--accent));
  }
  .cz-footer-sep {
    color: var(--text-4);
  }
  .cz-footer-love {
    color: var(--text-2);
    font-weight: 500;
  }
  .cz-footer-heart {
    color: var(--rose, #fb7185);
    display: inline-block;
  }
  .cz-footer-copy {
    color: var(--text-3);
  }
  .cz-global-drop-overlay {
    position: fixed;
    inset: 0;
    z-index: 1500;
    background: rgba(12, 12, 15, 0.55);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1.5rem;
    pointer-events: none;
  }
  .cz-global-drop-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.55rem;
    text-align: center;
    padding: 2rem 2.5rem;
    border-radius: var(--r-xl, 20px);
    background: var(--material-elevated, var(--surface));
    border: 2px dashed var(--accent);
    box-shadow: var(--shadow-xl);
    color: var(--text);
  }
  .cz-global-drop-card span {
    font-size: 0.84rem;
    color: var(--text-3);
  }
  .cz-footer-links {
    display: flex;
    align-items: center;
    gap: 1.25rem;
  }
  .cz-footer-links a {
    color: var(--text-2);
    transition: color var(--t);
    display: inline-flex;
    align-items: center;
    min-height: 28px;
    padding: 0 0.2rem;
  }
  @media (hover: hover) and (pointer: fine) {
    .cz-footer-links a:hover {
      color: var(--accent-ink, var(--accent));
    }
  }
  .cz-toast-container {
    position: fixed;
    bottom: 1.5rem;
    right: 1.5rem;
    z-index: 2000;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    pointer-events: none;
  }
  :global(.cz-toast-container > *) {
    pointer-events: auto;
  }
  .cz-modal-fallback-backdrop {
    position: fixed;
    inset: 0;
    z-index: 1200;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1rem;
    background: var(--modal-backdrop, rgba(0, 0, 0, 0.45));
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
  }
  .cz-modal-fallback-card {
    width: min(440px, 100%);
    padding: 1.35rem;
    border-radius: var(--r-lg, 14px);
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    box-shadow: var(--shadow-xl);
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }
  .cz-modal-fallback-card h2 {
    margin: 0;
    font-size: 1rem;
    color: var(--text);
  }
  .cz-modal-fallback-card p {
    margin: 0;
    font-size: 0.85rem;
    color: var(--text-2);
    line-height: 1.5;
  }
  .cz-modal-fallback-card--pending {
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    width: min(360px, 100%);
    padding: 1rem 1.25rem;
    font-size: 0.875rem;
    font-weight: 500;
  }
  .cz-spinner {
    width: 18px;
    height: 18px;
    flex-shrink: 0;
    border-radius: 999px;
    border: 2px solid var(--border-strong);
    border-top-color: var(--accent);
    animation: cz-spin 0.8s linear infinite;
  }
  @keyframes cz-spin {
    to {
      transform: rotate(360deg);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .cz-spinner {
      animation: none;
    }
  }
  @media (max-width: 768px) {
    .cz-footer {
      padding: 1.25rem 1rem calc(1.5rem + env(safe-area-inset-bottom, 0px));
    }
    .cz-footer-left {
      flex-direction: column;
      align-items: flex-start;
      gap: 0.25rem;
    }
    .cz-toast-container {
      bottom: var(--cz-toast-bottom, calc(1rem + env(safe-area-inset-bottom, 0px)));
      left: max(0.75rem, env(safe-area-inset-left, 0px));
      right: max(0.75rem, env(safe-area-inset-right, 0px));
    }
  }
</style>
