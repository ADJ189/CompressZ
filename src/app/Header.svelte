<script lang="ts">
  import { toggleTheme, resolveThemePreference, getThemePreference, THEME_EVENT } from "../lib/theme";
  import { getSettings, onSettingsChange, updateSettings, type WorkspaceWidth } from "../lib/settings";
  import UniversalUpload from "../components/UniversalUpload.svelte";
  import MacIcon from "../components/MacIcon.svelte";
  import { onMount } from "svelte";

  interface Props {
    onOpenTools: (opener?: HTMLElement | null) => void;
    onOpenSettings: (opener?: HTMLElement | null) => void;
    onOpenShortcuts?: (opener?: HTMLElement | null) => void;
    onPrefetchTools?: () => void;
    onPrefetchSettings?: () => void;
    verticalMode?: boolean;
    navCollapsed?: boolean;
    navPinnedCollapsed?: boolean;
    navSide?: "left" | "right";
    onToggleNavCollapse?: () => void;
  }

  let {
    onOpenTools,
    onOpenSettings,
    onOpenShortcuts,
    onPrefetchTools,
    onPrefetchSettings,
    verticalMode = false,
    navCollapsed = false,
    navPinnedCollapsed = undefined,
    navSide = "left",
    onToggleNavCollapse,
  }: Props = $props();

  const isPinnedCollapsed = $derived(navPinnedCollapsed ?? navCollapsed);
  const collapseBtnLabel = $derived(
    isPinnedCollapsed
      ? navCollapsed
        ? "Expand sidebar"
        : "Pin sidebar open"
      : "Collapse sidebar to icon rail",
  );
  const collapseBtnTitle = $derived(
    isPinnedCollapsed
      ? navCollapsed
        ? "Expand sidebar"
        : "Pin sidebar open"
      : "Collapse sidebar",
  );

  let resolvedTheme = $state<"light" | "dark">("light");
  let prefTheme = $state<"light" | "dark" | "system">("system");
  let workspaceWidth = $state<WorkspaceWidth>(getSettings().appearance.workspaceWidth);

  function syncTheme() {
    resolvedTheme = resolveThemePreference();
    prefTheme = getThemePreference();
  }

  onMount(() => {
    syncTheme();
    document.addEventListener(THEME_EVENT, syncTheme);
    const unsubSettings = onSettingsChange(() => {
      workspaceWidth = getSettings().appearance.workspaceWidth;
    });
    return () => {
      document.removeEventListener(THEME_EVENT, syncTheme);
      unsubSettings();
    };
  });

  function handleThemeToggle() {
    toggleTheme();
    syncTheme();
  }

  function handleToggleFullscreenWidth() {
    const next: WorkspaceWidth = workspaceWidth === "fullscreen" ? "standard" : "fullscreen";
    updateSettings((s) => {
      s.appearance.workspaceWidth = next;
    });
    workspaceWidth = next;
  }
</script>

<header class="cz-header" class:is-vertical={verticalMode} class:is-collapsed={navCollapsed}>
  <div class="cz-logo-row">
    <a class="cz-logo" href="/" data-nav="" aria-label="CompressZ — home" title={navCollapsed ? "CompressZ — home" : undefined}>
      <div class="cz-logo-icon">
        <svg width="24" height="24" viewBox="0 0 32 32">
          <rect width="32" height="32" rx="8" fill="#3b5bdb"/>
          <path d="M8 13.5L12.5 9L17 13.5L21.5 9" stroke="white" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
          <path d="M8 18.5L12.5 14L17 18.5L21.5 14" stroke="white" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" opacity="0.55" fill="none"/>
          <path d="M8 23L12.5 18.5L17 23L21.5 18.5" stroke="white" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" opacity="0.22" fill="none"/>
        </svg>
      </div>
      <span class="cz-logo-text">CompressZ</span>
    </a>

    {#if verticalMode && onToggleNavCollapse}
      <button
        type="button"
        class="cz-hdr-btn cz-rail-collapse-btn"
        aria-label={collapseBtnLabel}
        title={collapseBtnTitle}
        onclick={onToggleNavCollapse}
      >
        <MacIcon
          name={isPinnedCollapsed ? (navSide === "right" ? "chevron-left" : "chevron-right") : (navSide === "right" ? "chevron-right" : "chevron-left")}
          size={15}
        />
      </button>
    {/if}
  </div>

  <div class="cz-header-actions">
    <div class="cz-hdr-upload">
      <UniversalUpload compact={true} />
    </div>

    <button
      id="tools-btn"
      class="cz-hdr-btn cz-hdr-btn-labeled"
      type="button"
      aria-label="Browse all tools"
      title="All tools (⌘K / Ctrl+K)"
      onpointerenter={() => onPrefetchTools?.()}
      onfocusin={() => onPrefetchTools?.()}
      onclick={(e) => onOpenTools(e.currentTarget)}
    >
      <MacIcon name="tools" size={16} />
      <span class="cz-hdr-btn-label">Tools</span>
    </button>

    <button
      id="fullscreen-btn"
      class="cz-hdr-btn cz-hdr-desktop-only {workspaceWidth === 'fullscreen' ? 'is-active' : ''}"
      type="button"
      aria-label={workspaceWidth === "fullscreen" ? "Restore standard workspace width" : "Expand workspace to full screen"}
      aria-pressed={workspaceWidth === "fullscreen"}
      title={workspaceWidth === "fullscreen" ? "Standard width (Alt+Shift+F)" : "Full-screen workspace (Alt+Shift+F)"}
      onclick={handleToggleFullscreenWidth}
    >
      {#if workspaceWidth === "fullscreen"}
        <MacIcon name="minimize" size={16} />
      {:else}
        <MacIcon name="expand" size={16} />
      {/if}
    </button>

    <button
      id="theme-btn"
      class="cz-hdr-btn"
      type="button"
      aria-label={resolvedTheme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
      title="Toggle color theme"
      onclick={handleThemeToggle}
    >
      {#if resolvedTheme === "dark"}
        <MacIcon name="sun" size={16} />
      {:else}
        <MacIcon name="moon" size={16} />
      {/if}
    </button>

    {#if onOpenShortcuts}
      <button
        id="shortcuts-btn"
        class="cz-hdr-btn cz-hdr-desktop-only"
        type="button"
        aria-label="Keyboard shortcuts"
        title="Keyboard shortcuts (?)"
        onclick={(e) => onOpenShortcuts(e.currentTarget)}
      >
        <MacIcon name="help-circle" size={16} />
      </button>
    {/if}

    <button
      id="settings-btn"
      class="cz-hdr-btn"
      type="button"
      aria-label="Open settings"
      title="Settings"
      onpointerenter={() => onPrefetchSettings?.()}
      onfocusin={() => onPrefetchSettings?.()}
      onclick={(e) => onOpenSettings(e.currentTarget)}
    >
      <MacIcon name="settings" size={16} />
    </button>

    <a
      class="cz-hdr-btn cz-hdr-github"
      href="https://github.com/ADJ189/compressz"
      target="_blank"
      rel="noopener"
      aria-label="GitHub repository"
    >
      <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
        <path d="M12 0C5.37 0 0 5.37 0 12c0 5.3 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 21.795 24 17.295 24 12c0-6.63-5.37-12-12-12"/>
      </svg>
    </a>
  </div>
</header>

<style>
  .cz-header {
    min-height: calc(var(--header-h) + env(safe-area-inset-top, 0px));
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: env(safe-area-inset-top, 0px) 1.25rem 0;
    background: var(--material-chrome, var(--surface));
    backdrop-filter: blur(var(--chrome-blur, 20px)) saturate(var(--cz-backdrop-saturate, 180%));
    -webkit-backdrop-filter: blur(var(--chrome-blur, 20px)) saturate(var(--cz-backdrop-saturate, 180%));
    border-bottom: 1px solid var(--border);
    box-shadow: var(--hairline, inset 0 1px 0 rgba(255, 255, 255, 0.5));
    position: sticky;
    top: 0;
    z-index: 100;
    max-width: 100%;
    box-sizing: border-box;
    transition: transform var(--t2), opacity var(--t2), min-height var(--t2);
  }
  .cz-logo-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
    flex-shrink: 1;
  }
  .cz-rail-collapse-btn {
    display: none;
  }
  @media (min-width: 769px) {
    .cz-header.is-vertical {
      display: contents;
    }
    .cz-header.is-vertical .cz-logo-row {
      order: 1;
      display: flex;
      align-items: center;
      justify-content: space-between;
      width: 100%;
      padding: 0.75rem 0.75rem 0.6rem;
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
      box-sizing: border-box;
    }
    .cz-header.is-vertical .cz-rail-collapse-btn {
      display: inline-flex;
      width: 28px;
      height: 28px;
      flex-shrink: 0;
    }
    .cz-header.is-vertical.is-collapsed .cz-logo-row {
      flex-direction: column;
      justify-content: center;
      gap: 0.45rem;
      padding: 0.75rem 0.35rem 0.6rem;
    }
    .cz-header.is-vertical.is-collapsed .cz-logo-text {
      display: none;
    }
    .cz-header.is-vertical .cz-header-actions {
      order: 3;
      width: 100%;
      padding: 0.6rem 0.65rem 0.75rem;
      border-top: 1px solid var(--border);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.35rem;
      box-sizing: border-box;
      flex-shrink: 0;
      background: color-mix(in oklab, var(--surface2) 72%, transparent);
    }
    .cz-header.is-vertical .cz-hdr-upload {
      width: 100%;
      order: -1;
    }
    .cz-header.is-vertical .cz-hdr-upload :global(.cz-universal-upload-btn.is-compact) {
      width: 100%;
      justify-content: center;
    }
    .cz-header.is-vertical.is-collapsed .cz-header-actions {
      flex-direction: column;
      padding: 0.55rem 0.35rem 0.75rem;
      gap: 0.3rem;
    }
    .cz-header.is-vertical.is-collapsed .cz-hdr-upload :global(.cz-universal-label),
    .cz-header.is-vertical.is-collapsed .cz-hdr-upload :global(.cz-universal-hint),
    .cz-header.is-vertical.is-collapsed .cz-hdr-btn-label {
      display: none;
    }
    .cz-header.is-vertical.is-collapsed .cz-hdr-btn-labeled,
    .cz-header.is-vertical.is-collapsed .cz-hdr-upload :global(.cz-universal-upload-btn.is-compact) {
      width: 38px;
      height: 36px;
      padding: 0;
      justify-content: center;
    }
  }
  @media (max-width: 768px) {
    :global(.cz-shell.is-scroll-compact) .cz-header {
      transform: translateY(-100%);
      opacity: 0.92;
    }
    :global(.cz-shell.is-scroll-compact) .cz-header:focus-within {
      transform: translateY(0);
      opacity: 1;
    }
  }
  .cz-logo {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    color: var(--text);
    min-width: 0;
    flex-shrink: 1;
  }
  .cz-logo-icon {
    display: flex;
    align-items: center;
    flex-shrink: 0;
  }
  .cz-logo-text {
    font-family: var(--display);
    font-size: 1.15rem;
    font-weight: 800;
    letter-spacing: -0.02em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .cz-header-actions {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    flex-shrink: 0;
  }
  .cz-hdr-upload {
    display: flex;
    align-items: center;
  }
  .cz-hdr-btn {
    width: 34px;
    height: 34px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--r-sm);
    color: var(--text-2);
    border: 1px solid transparent;
    transition: background var(--t), color var(--t), border-color var(--t), transform var(--t);
  }
  .cz-hdr-btn-labeled {
    width: auto;
    padding: 0 0.65rem;
    gap: 0.38rem;
    background: var(--surface2);
    border-color: var(--border);
    color: var(--text);
  }
  .cz-hdr-btn-label {
    font-size: 0.8rem;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
  }
  .cz-hdr-btn.is-active,
  .cz-hdr-btn.is-active:hover {
    background: var(--accent-soft);
    border-color: color-mix(in oklab, var(--accent) 32%, transparent);
    color: var(--accent-ink, var(--accent));
  }
  @media (max-width: 680px) {
    .cz-hdr-desktop-only {
      display: none;
    }
  }
  @media (hover: hover) and (pointer: fine) {
    .cz-hdr-btn:hover {
      background: var(--bg2);
      border-color: var(--border);
      color: var(--text);
    }
  }
  .cz-hdr-btn:active {
    transform: scale(0.95);
  }
  @media (prefers-reduced-motion: reduce) {
    .cz-hdr-btn {
      transition: none;
    }
    .cz-hdr-btn:active {
      transform: none;
    }
  }
  @media (max-width: 680px) {
    .cz-header {
      padding: env(safe-area-inset-top, 0px) max(0.75rem, env(safe-area-inset-right, 0px)) 0 max(0.75rem, env(safe-area-inset-left, 0px));
    }
    .cz-hdr-upload :global(.cz-universal-label),
    .cz-hdr-upload :global(.cz-universal-hint) {
      display: none;
    }
    .cz-hdr-upload :global(.cz-universal-upload-btn.is-compact) {
      width: 42px;
      height: 42px;
      min-height: 42px;
      padding: 0;
      justify-content: center;
      border-radius: var(--r-sm);
    }
    .cz-hdr-btn {
      width: 42px;
      height: 42px;
      background: var(--surface2);
      border-color: var(--border);
      border-radius: var(--r-sm);
      touch-action: manipulation;
      -webkit-tap-highlight-color: transparent;
    }
    .cz-hdr-btn-labeled {
      width: auto;
      padding: 0 0.68rem;
      gap: 0.35rem;
    }
    .cz-hdr-github {
      display: none;
    }
  }
  @media (max-width: 420px) {
    .cz-header {
      padding: env(safe-area-inset-top, 0px) max(0.5rem, env(safe-area-inset-right, 0px)) 0 max(0.5rem, env(safe-area-inset-left, 0px));
      gap: 0.35rem;
    }
    .cz-logo {
      gap: 0.4rem;
    }
    .cz-logo-text {
      font-size: 0.96rem;
    }
    .cz-header-actions {
      gap: 0.25rem;
    }
    .cz-hdr-btn {
      width: 38px;
      height: 38px;
    }
    .cz-hdr-upload :global(.cz-universal-upload-btn.is-compact) {
      width: 38px;
      height: 38px;
      min-height: 38px;
      padding: 0;
    }
    .cz-hdr-btn-labeled {
      width: auto;
      padding: 0 0.5rem;
      gap: 0.28rem;
    }
    .cz-hdr-btn-label {
      font-size: 0.75rem;
    }
  }
  @media (max-width: 350px) {
    .cz-header {
      padding: env(safe-area-inset-top, 0px) max(0.35rem, env(safe-area-inset-right, 0px)) 0 max(0.35rem, env(safe-area-inset-left, 0px));
      gap: 0.25rem;
    }
    .cz-logo {
      gap: 0.3rem;
    }
    .cz-logo-text {
      font-size: 0.85rem;
    }
    .cz-header-actions {
      gap: 0.18rem;
    }
    .cz-hdr-btn {
      width: 34px;
      height: 36px;
    }
    .cz-hdr-upload :global(.cz-universal-upload-btn.is-compact) {
      width: 34px;
      height: 36px;
      min-height: 36px;
      padding: 0;
    }
    .cz-hdr-btn-labeled {
      width: auto;
      padding: 0 0.42rem;
      gap: 0.2rem;
    }
    .cz-hdr-btn-label {
      font-size: 0.75rem;
    }
  }
  @media (pointer: coarse) {
    .cz-hdr-btn,
    .cz-hdr-upload :global(.cz-universal-upload-btn.is-compact) {
      min-width: 44px;
      min-height: 44px;
    }
    @media (max-width: 380px) {
      .cz-hdr-btn,
      .cz-hdr-upload :global(.cz-universal-upload-btn.is-compact) {
        min-width: 36px;
        min-height: 44px;
      }
      .cz-hdr-btn-labeled {
        min-width: auto;
        padding: 0 0.45rem;
      }
    }
  }
</style>
