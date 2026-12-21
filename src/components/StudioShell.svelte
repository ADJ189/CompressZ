<script lang="ts">
  import type { Snippet } from "svelte";
  import { onMount } from "svelte";
  import HubHeader, { type HubToolItem } from "./HubHeader.svelte";
  import BrowserCapabilityNotice from "./BrowserCapabilityNotice.svelte";
  import MacIcon from "./MacIcon.svelte";
  import {
    getSettings,
    onSettingsChange,
    resolveExecutionProfile,
    updateSettings,
    type WorkspaceWidth,
  } from "../lib/settings";

  export interface StudioTabItem {
    id: string;
    label: string;
    badge?: string;
  }

  interface Props {
    title: string;
    description: string;
    icon: string;
    tools: readonly HubToolItem[];
    activeToolId: string;
    onSelectTool: (toolId: string) => void;
    capabilityTool?: "studio" | "ai" | "pdf";
    tabs?: readonly StudioTabItem[];
    activeTab?: string;
    onSelectTab?: (tabId: string) => void;
    statusText?: string;
    badgeText?: string;
    layout?: "split" | "single";
    stageFirstOnMobile?: boolean;
    intake?: Snippet;
    toolbarActions?: Snippet;
    controls?: Snippet;
    stage?: Snippet;
    bottomDock?: Snippet;
    children?: Snippet;
  }

  let {
    title,
    description,
    icon,
    tools,
    activeToolId,
    onSelectTool,
    capabilityTool,
    tabs = [],
    activeTab = "",
    onSelectTab,
    statusText = "",
    badgeText = "",
    layout = "split",
    stageFirstOnMobile = true,
    intake,
    toolbarActions,
    controls,
    stage,
    bottomDock,
    children,
  }: Props = $props();

  let workspaceWidth = $state<WorkspaceWidth>(getSettings().appearance.workspaceWidth);
  let zenCompact = $state<boolean>(getSettings().appearance.zenCompactChrome);
  let inspectorCollapsed = $state(false);
  let profileLabel = $state(resolveExecutionProfile().browserProfile.shortLabel);
  let dockEl = $state<HTMLElement | null>(null);

  onMount(() => {
    const sync = () => {
      const s = getSettings();
      workspaceWidth = s.appearance.workspaceWidth;
      zenCompact = s.appearance.zenCompactChrome;
      profileLabel = resolveExecutionProfile(s).browserProfile.shortLabel;
    };
    sync();
    const unsub = onSettingsChange(sync);
    return () => {
      unsub();
    };
  });

  $effect(() => {
    if (typeof document === "undefined" || !bottomDock) return;
    const currentDock = dockEl;
    if (!currentDock) {
      document.documentElement.style.removeProperty("--cz-toast-bottom");
      return;
    }

    let rafId: number | null = null;
    const syncToastOffset = () => {
      const vh = window.visualViewport?.height ?? window.innerHeight;
      let minTop = vh;
      const dockStyle = getComputedStyle(currentDock);
      const dockRect = currentDock.getBoundingClientRect();
      if (
        dockStyle.display !== "none" &&
        dockRect.height > 0 &&
        dockRect.bottom > 0 &&
        dockRect.top < vh
      ) {
        minTop = Math.min(minTop, dockRect.top);
      }
      const footer = document.querySelector<HTMLElement>(".cz-footer");
      if (footer) {
        const footerRect = footer.getBoundingClientRect();
        if (footerRect.height > 0 && footerRect.bottom > 0 && footerRect.top < vh) {
          minTop = Math.min(minTop, footerRect.top);
        }
      }
      if (minTop < vh) {
        const gapPx = 12;
        const offsetPx = Math.max(16, Math.ceil(window.innerHeight - minTop) + gapPx);
        document.documentElement.style.setProperty("--cz-toast-bottom", `${offsetPx}px`);
      } else {
        document.documentElement.style.removeProperty("--cz-toast-bottom");
      }
    };

    const scheduleSync = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        syncToastOffset();
      });
    };

    syncToastOffset();
    window.addEventListener("resize", scheduleSync, { passive: true });
    window.addEventListener("scroll", scheduleSync, { passive: true });
    window.visualViewport?.addEventListener("resize", scheduleSync, { passive: true });
    window.visualViewport?.addEventListener("scroll", scheduleSync, { passive: true });

    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleSync) : null;
    observer?.observe(currentDock);
    const footerEl = document.querySelector<HTMLElement>(".cz-footer");
    if (footerEl) observer?.observe(footerEl);

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      window.removeEventListener("resize", scheduleSync);
      window.removeEventListener("scroll", scheduleSync);
      window.visualViewport?.removeEventListener("resize", scheduleSync);
      window.visualViewport?.removeEventListener("scroll", scheduleSync);
      observer?.disconnect();
      document.documentElement.style.removeProperty("--cz-toast-bottom");
    };
  });

  function toggleFullscreenWorkspace() {
    const next: WorkspaceWidth = workspaceWidth === "fullscreen" ? "standard" : "fullscreen";
    updateSettings((s) => {
      s.appearance.workspaceWidth = next;
    });
  }

  function toggleZenChrome() {
    updateSettings((s) => {
      s.appearance.zenCompactChrome = !s.appearance.zenCompactChrome;
    });
  }

  function handleTabKeydown(e: KeyboardEvent, index: number) {
    if (tabs.length === 0) return;
    let nextIndex = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      nextIndex = (index + 1) % tabs.length;
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      nextIndex = (index - 1 + tabs.length) % tabs.length;
    } else if (e.key === "Home") {
      nextIndex = 0;
    } else if (e.key === "End") {
      nextIndex = tabs.length - 1;
    }
    if (nextIndex < 0) return;
    e.preventDefault();
    const targetTab = tabs[nextIndex];
    onSelectTab?.(targetTab.id);
    const tablist = (e.currentTarget as HTMLElement | null)?.closest('[role="tablist"]');
    const buttons = tablist?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons?.[nextIndex]?.focus();
  }
</script>

<div class="cz-page cz-studio-shell" class:is-fullscreen={workspaceWidth === "fullscreen"}>
  <HubHeader
    {title}
    {description}
    {icon}
    {tools}
    {activeToolId}
    {onSelectTool}
  />

  {#if capabilityTool}
    <BrowserCapabilityNotice tool={capabilityTool} />
  {/if}

  {#if intake}
    <div class="cz-studio-intake">
      {@render intake()}
    </div>
  {/if}

  <!-- Unified Zen / macOS / Metrolist Studio Window Bar -->
  <div class="cz-studio-window-bar">
    <div class="cz-studio-meta-cluster">
      {#if layout === "split"}
        <button
          type="button"
          class="cz-studio-icon-pill cz-desktop-only-btn"
          aria-pressed={inspectorCollapsed}
          title={inspectorCollapsed ? "Show inspector panel" : "Collapse inspector for full-stage view"}
          onclick={() => (inspectorCollapsed = !inspectorCollapsed)}
        >
          <MacIcon name="sidebar" size={14} />
          <span>{inspectorCollapsed ? "Inspector" : "Hide Panel"}</span>
        </button>
      {/if}

      {#if statusText}
        <span class="cz-studio-status-pill" title={statusText}>{statusText}</span>
      {/if}
      {#if badgeText}
        <span class="cz-studio-accent-pill">{badgeText}</span>
      {/if}
      <span class="cz-studio-profile-pill">{profileLabel}</span>
    </div>

    <div class="cz-studio-action-cluster">
      {#if toolbarActions}
        {@render toolbarActions()}
      {/if}

      <button
        type="button"
        class="cz-studio-icon-pill cz-desktop-only-btn {zenCompact ? 'is-active' : ''}"
        aria-pressed={zenCompact}
        title="Zen Compact Chrome (Ctrl/Cmd+\)"
        onclick={toggleZenChrome}
      >
        <MacIcon name="sparkles" size={14} />
        <span>Zen</span>
      </button>

      <button
        type="button"
        class="cz-studio-icon-pill cz-desktop-only-btn {workspaceWidth === 'fullscreen' ? 'is-active' : ''}"
        aria-pressed={workspaceWidth === "fullscreen"}
        title={workspaceWidth === "fullscreen" ? "Standard width (Alt+Shift+F)" : "Full-screen canvas (Alt+Shift+F)"}
        onclick={toggleFullscreenWorkspace}
      >
        <MacIcon name={workspaceWidth === "fullscreen" ? "minimize" : "expand"} size={14} />
        <span>{workspaceWidth === "fullscreen" ? "Standard" : "Full Screen"}</span>
      </button>
    </div>
  </div>

  {#if tabs.length > 0}
    {@const activeIdx = Math.max(0, tabs.findIndex((t) => t.id === activeTab))}
    <div class="cz-studio-tabs-wrap">
      <div class="cz-tabs cz-studio-tabs" role="tablist" aria-label="{title} modes">
        {#each tabs as tab, idx (tab.id)}
          {@const isSelected = idx === activeIdx}
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            tabindex={isSelected ? 0 : -1}
            class="cz-tab cz-studio-tab"
            class:active={activeTab === tab.id}
            onclick={() => onSelectTab?.(tab.id)}
            onkeydown={(e) => handleTabKeydown(e, idx)}
          >
            <span>{tab.label}</span>
            {#if tab.badge}
              <span class="cz-studio-tab-badge">{tab.badge}</span>
            {/if}
          </button>
        {/each}
      </div>
    </div>
  {/if}

  {#if layout === "split"}
    <div
      class="cz-studio-workspace"
      class:is-inspector-collapsed={inspectorCollapsed}
      class:is-stage-first-mobile={stageFirstOnMobile}
    >
      {#if !inspectorCollapsed && controls}
        <aside class="cz-card cz-studio-inspector" aria-label="Tool controls">
          {@render controls()}
        </aside>
      {/if}

      {#if stage}
        <section class="cz-card cz-studio-stage-shell" aria-label="Interactive stage">
          {@render stage()}
        </section>
      {/if}
    </div>
  {/if}

  {#if children}
    <div class="cz-studio-extra">
      {@render children()}
    </div>
  {/if}

  {#if bottomDock}
    <div bind:this={dockEl} class="cz-studio-mobile-dock" role="region" aria-label="Quick actions">
      {@render bottomDock()}
    </div>
  {/if}
</div>

<style>
  .cz-studio-shell {
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }
  .cz-studio-intake {
    min-width: 0;
  }
  .cz-studio-window-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.65rem;
    padding: 0.6rem 0.85rem;
    border-radius: var(--r-lg, 20px);
    background: var(--material-chrome, var(--surface2));
    backdrop-filter: blur(var(--chrome-blur, 18px)) saturate(var(--cz-backdrop-saturate, 160%));
    -webkit-backdrop-filter: blur(var(--chrome-blur, 18px)) saturate(var(--cz-backdrop-saturate, 160%));
    border: 1px solid var(--border);
    box-shadow: var(--hairline), var(--shadow-xs);
  }
  .cz-studio-meta-cluster,
  .cz-studio-action-cluster {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.45rem;
    min-width: 0;
  }
  .cz-studio-status-pill {
    font-family: var(--mono);
    font-size: 0.76rem;
    color: var(--text-2);
    padding: 0.24rem 0.62rem;
    border-radius: 9999px;
    background: var(--surface);
    border: 1px solid var(--border);
    max-width: 34ch;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cz-studio-accent-pill {
    font-size: 0.74rem;
    font-weight: 700;
    padding: 0.22rem 0.58rem;
    border-radius: 9999px;
    background: var(--highlight-bg, var(--accent-soft));
    color: var(--highlight-fg, var(--accent-ink));
    border: 1px solid var(--highlight-border, var(--accent));
  }
  .cz-studio-profile-pill {
    font-family: var(--mono);
    font-size: 0.7rem;
    color: var(--text-3);
    padding: 0.2rem 0.5rem;
    border-radius: 9999px;
    background: var(--bg2);
    border: 1px solid var(--border);
  }
  .cz-studio-icon-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.34rem 0.72rem;
    border-radius: 9999px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-2);
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
    transition: background var(--t), border-color var(--t), color var(--t), transform var(--t);
  }
  @media (hover: hover) and (pointer: fine) {
    .cz-studio-icon-pill:hover {
      background: var(--surface2);
      border-color: var(--border-mid);
      color: var(--text);
    }
  }
  .cz-studio-icon-pill.is-active {
    background: var(--highlight-bg, var(--accent-soft));
    border-color: var(--highlight-border, var(--accent));
    color: var(--highlight-fg, var(--accent-ink));
  }
  .cz-studio-icon-pill:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .cz-studio-tabs-wrap {
    min-width: 0;
    max-width: 100%;
  }
  .cz-studio-tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
    padding: 0.25rem;
    border-radius: var(--r-lg, 18px);
    background: var(--surface2);
    border: 1px solid var(--border);
  }
  .cz-studio-tab {
    display: inline-flex;
    align-items: center;
    gap: 0.38rem;
    padding: 0.44rem 0.88rem;
    border-radius: 9999px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--text-2);
    cursor: pointer;
    font-size: 0.82rem;
    font-weight: 600;
    white-space: nowrap;
    transition: background var(--t), color var(--t), border-color var(--t), box-shadow var(--t);
  }
  @media (hover: hover) and (pointer: fine) {
    .cz-studio-tab:hover {
      color: var(--text);
      background: var(--surface);
    }
  }
  .cz-studio-tab.active {
    background: var(--highlight-bg, var(--accent-soft));
    color: var(--highlight-fg, var(--accent-ink));
    border-color: var(--highlight-border, var(--accent));
    box-shadow: var(--shadow-xs);
    font-weight: 700;
  }
  .cz-studio-tab:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .cz-studio-tab-badge {
    font-family: var(--mono);
    font-size: 0.68rem;
    padding: 0.06rem 0.38rem;
    border-radius: 9999px;
    background: var(--surface);
    border: 1px solid var(--border);
    color: var(--text-3);
  }
  .cz-studio-workspace {
    display: grid;
    grid-template-columns: minmax(300px, 375px) minmax(0, 1fr);
    gap: 1rem;
    align-items: start;
  }
  .cz-studio-shell.is-fullscreen .cz-studio-workspace {
    grid-template-columns: minmax(330px, 410px) minmax(0, 1fr);
  }
  .cz-studio-workspace.is-inspector-collapsed {
    grid-template-columns: minmax(0, 1fr);
  }
  .cz-studio-inspector {
    padding: 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
    min-width: 0;
    max-width: 100%;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--r-xl, 20px);
    box-shadow: var(--hairline), var(--shadow-sm);
  }
  .cz-studio-stage-shell {
    position: relative;
    min-height: 440px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 1.15rem;
    border-radius: var(--r-xl, 20px);
    border: 1px solid var(--border);
    background:
      radial-gradient(ellipse at 50% 0%, color-mix(in oklab, var(--accent) 10%, transparent), transparent 65%),
      repeating-conic-gradient(var(--bg2) 0% 25%, var(--surface2) 0% 50%) 50% / 16px 16px;
    box-shadow: var(--hairline), var(--shadow-sm);
    overflow: hidden;
  }
  .cz-studio-shell.is-fullscreen .cz-studio-stage-shell {
    min-height: 64dvh;
  }
  .cz-studio-extra {
    min-width: 0;
  }
  .cz-studio-mobile-dock {
    display: none;
  }

  @media (max-width: 900px) {
    .cz-studio-workspace {
      grid-template-columns: minmax(0, 1fr);
    }
    .cz-studio-workspace.is-stage-first-mobile .cz-studio-stage-shell {
      order: -1;
      min-height: 280px;
      padding: 0.85rem;
    }
    .cz-desktop-only-btn {
      display: none;
    }
  }

  @media (max-width: 680px) {
    .cz-studio-window-bar {
      padding: 0.55rem 0.7rem;
      border-radius: var(--r-lg, 16px);
    }
    .cz-studio-tabs {
      flex-wrap: nowrap;
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
      scrollbar-width: none;
      scroll-snap-type: x proximity;
    }
    .cz-studio-tabs::-webkit-scrollbar {
      display: none;
    }
    .cz-studio-tab {
      scroll-snap-align: start;
      min-height: 38px;
    }
    .cz-studio-mobile-dock {
      position: sticky;
      bottom: 0;
      z-index: 45;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      margin-top: 0.25rem;
      padding: 0.65rem 0.85rem calc(0.65rem + env(safe-area-inset-bottom, 0px));
      border-radius: var(--r-lg, 14px) var(--r-lg, 14px) 0 0;
      background: var(--surface);
      border: 1px solid var(--border-mid);
      border-bottom: none;
      box-shadow: 0 -4px 16px rgba(0, 0, 0, 0.08);
    }
  }

  :global(:root[data-reduce-transparency="true"]) .cz-studio-window-bar,
  :global(:root[data-reduce-transparency="true"]) .cz-studio-mobile-dock {
    -webkit-backdrop-filter: none !important;
    backdrop-filter: none !important;
    background: var(--surface) !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .cz-studio-icon-pill,
    .cz-studio-tab {
      transition: none;
    }
  }
</style>
