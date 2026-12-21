<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { navigate } from "../router";
  import { prefetchRoute } from "../lib/routePrefetch";
  import { TOOL_MENU_CATEGORIES } from "../lib/toolRegistry";
  import UniversalUpload from "../components/UniversalUpload.svelte";
  import MacIcon from "../components/MacIcon.svelte";

  interface Props {
    open: boolean;
    onClose: () => void;
    returnFocusTo?: HTMLElement | null;
  }

  let { open, onClose, returnFocusTo }: Props = $props();

  let searchQuery = $state("");
  let selectedCategory = $state("all");
  let highlightedRoute = $state<string | null>(null);
  let searchInputEl = $state<HTMLInputElement | undefined>(undefined);
  let dialogEl = $state<HTMLElement | undefined>(undefined);
  let previousFocusEl: HTMLElement | null = null;
  let focusRestored = false;

  function restorePreviousFocus() {
    if (focusRestored) return;
    const target = returnFocusTo ?? previousFocusEl;
    previousFocusEl = null;
    if (target && target.isConnected) {
      focusRestored = true;
      void tick().then(() => target.focus?.());
    }
  }

  function closeDialog() {
    onClose();
    restorePreviousFocus();
  }

  onDestroy(() => {
    restorePreviousFocus();
  });

  $effect(() => {
    if (open) {
      focusRestored = false;
      previousFocusEl =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      void tick().then(() => {
        if (window.matchMedia?.("(pointer: fine)")?.matches) {
          searchInputEl?.focus();
        } else {
          dialogEl?.focus?.();
        }
      });
    } else {
      restorePreviousFocus();
    }
  });

  const totalToolCount = $derived(
    TOOL_MENU_CATEGORIES.reduce((acc, cat) => acc + cat.items.length, 0),
  );

  const filteredCategories = $derived.by(() => {
    const q = searchQuery.toLowerCase().trim();
    return TOOL_MENU_CATEGORIES
      .filter((cat) => selectedCategory === "all" || cat.id === selectedCategory)
      .map((cat) => ({
        ...cat,
        items: cat.items.filter((it) => {
          if (!q) return true;
          return (
            it.name.toLowerCase().includes(q) ||
            it.desc.toLowerCase().includes(q) ||
            cat.title.toLowerCase().includes(q)
          );
        }),
      }))
      .filter((cat) => cat.items.length > 0);
  });

  const flatFilteredTools = $derived(
    filteredCategories.flatMap((cat) => cat.items),
  );

  function toOptionDomId(route: string): string {
    return `cz-spotlight-${route.replace(/[^a-z0-9]/gi, "-")}`;
  }

  const highlightedOptionId = $derived(
    highlightedRoute ? toOptionDomId(highlightedRoute) : undefined,
  );

  $effect(() => {
    if (!open) {
      highlightedRoute = null;
      return;
    }
    if (
      !highlightedRoute ||
      !flatFilteredTools.some((item) => item.route === highlightedRoute)
    ) {
      highlightedRoute = flatFilteredTools[0]?.route ?? null;
    }
  });

  function scrollHighlightedIntoView(route: string) {
    void tick().then(() => {
      const target = dialogEl?.querySelector<HTMLElement>(
        `[data-spotlight-route="${CSS.escape(route)}"]`,
      );
      target?.scrollIntoView({ block: "nearest" });
    });
  }

  function isVisibleFocusable(el: HTMLElement): boolean {
    if (el.closest('[aria-hidden="true"]')) return false;
    if (el.getClientRects().length === 0) return false;
    return getComputedStyle(el).visibility !== "hidden";
  }

  function moveSpotlightHighlight(delta: number) {
    const items = flatFilteredTools;
    if (items.length === 0) return;
    const currentIdx = items.findIndex((item) => item.route === highlightedRoute);
    const nextIdx =
      currentIdx === -1
        ? delta > 0
          ? 0
          : items.length - 1
        : (currentIdx + delta + items.length) % items.length;
    const nextTool = items[nextIdx];
    highlightedRoute = nextTool.route;
    prefetchRoute(nextTool.route);
    void tick().then(() => {
      const card = dialogEl?.querySelector<HTMLElement>(
        `[data-spotlight-route="${CSS.escape(nextTool.route)}"]`,
      );
      card?.scrollIntoView({ block: "nearest" });
      if (document.activeElement !== searchInputEl) {
        card?.focus({ preventScroll: true });
      }
    });
  }

  function selectTool(route: string) {
    previousFocusEl = null;
    onClose();
    navigate(route);
  }

  function handleKeydown(e: KeyboardEvent) {
    if (!open) return;
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      closeDialog();
      return;
    }
    if (e.key === "Tab" && dialogEl) {
      const focusables = Array.from(
        dialogEl.querySelectorAll<HTMLElement>(
          "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
        ),
      ).filter(isVisibleFocusable);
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
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      moveSpotlightHighlight(1);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      moveSpotlightHighlight(-1);
      return;
    }
    if (
      e.key === "Enter" &&
      highlightedRoute &&
      (document.activeElement === searchInputEl || document.activeElement === dialogEl)
    ) {
      e.preventDefault();
      selectTool(highlightedRoute);
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open}
  <div class="cz-dialog-backdrop" onclick={closeDialog} role="presentation"></div>
  <div
    bind:this={dialogEl}
    class="cz-dialog"
    role="dialog"
    aria-modal="true"
    aria-labelledby="tools-dialog-title"
    tabindex="-1"
  >
    <!-- macOS Native Sheet Window Header -->
    <div class="cz-dialog-header">
      <div class="cz-mac-traffic-lights" aria-label="Window controls">
        <button
          type="button"
          class="cz-mac-dot cz-mac-dot-close"
          onclick={closeDialog}
          aria-label="Close window (Escape)"
          title="Close (ESC)"
        ></button>
        <span class="cz-mac-dot cz-mac-dot-min" aria-hidden="true"></span>
        <span class="cz-mac-dot cz-mac-dot-zoom" aria-hidden="true"></span>
      </div>

      <div class="cz-dialog-title-block">
        <h2 id="tools-dialog-title" class="cz-dialog-title">Tools Palette</h2>
        <span class="cz-dialog-count">{totalToolCount} local tools</span>
      </div>

      <button
        type="button"
        class="cz-mac-close-btn"
        aria-label="Close dialog (Escape)"
        title="Close (ESC)"
        onclick={closeDialog}
      >
        <MacIcon name="close" size={12} strokeWidth={2.4} />
      </button>
    </div>

    <!-- macOS Universal Upload Pill -->
    <div class="cz-dialog-universal-upload">
      <UniversalUpload
        variant="pill"
        label="Universal Drop & Route"
        onActionSelected={onClose}
      />
    </div>

    <!-- macOS Toolbar Category Segments & Spotlight Search -->
    <div class="cz-dialog-toolbar">
      <div class="cz-mac-segmented-bar" role="tablist" aria-label="Tool categories">
        <button
          type="button"
          class="cz-mac-seg-btn {selectedCategory === 'all' ? 'is-active' : ''}"
          role="tab"
          aria-selected={selectedCategory === 'all'}
          onclick={() => (selectedCategory = "all")}
        >
          <span class="cz-seg-icon"><MacIcon name="tools" size={13} /></span>
          <span>All</span>
        </button>
        {#each TOOL_MENU_CATEGORIES as cat}
          <button
            type="button"
            class="cz-mac-seg-btn {selectedCategory === cat.id ? 'is-active' : ''}"
            role="tab"
            aria-selected={selectedCategory === cat.id}
            onclick={() => (selectedCategory = cat.id)}
          >
            <span class="cz-seg-icon"><MacIcon name={cat.icon} size={13} /></span>
            <span>{cat.title.split('&')[0].trim()}</span>
          </button>
        {/each}
      </div>

      <div class="cz-dialog-search-wrap">
        <span class="cz-search-icon" aria-hidden="true">
          <MacIcon name="search" size={14} />
        </span>
        <input
          bind:this={searchInputEl}
          type="search"
          aria-label="Search tools"
          aria-activedescendant={highlightedOptionId}
          placeholder="Search tools..."
          bind:value={searchQuery}
          class="cz-dialog-input"
        />
        {#if searchQuery}
          <button
            type="button"
            class="cz-search-clear"
            aria-label="Clear search"
            onclick={() => (searchQuery = "")}
          >
            <MacIcon name="close" size={11} strokeWidth={2.5} />
          </button>
        {/if}
      </div>
    </div>

    <!-- Tool Cards Body -->
    <div class="cz-dialog-body">
      {#if filteredCategories.length === 0}
        <div class="cz-empty-state">
          <span class="cz-empty-icon">
            <MacIcon name="search" size={32} />
          </span>
          <p class="cz-empty-text">No tools matching "{searchQuery}"</p>
          <button
            type="button"
            class="cz-empty-clear-btn"
            onclick={() => { searchQuery = ""; selectedCategory = "all"; }}
          >
            Reset filter
          </button>
        </div>
      {:else}
        {#each filteredCategories as group}
          <section class="cz-tools-group" aria-label={group.title}>
            <div class="cz-tools-group-header">
              <span class="cz-tools-group-icon" aria-hidden="true">
                <MacIcon name={group.icon} size={14} />
              </span>
              <span class="cz-tools-group-title">{group.title}</span>
              <span class="cz-tools-group-badge">{group.items.length}</span>
            </div>

            <div class="cz-tools-grid">
              {#each group.items as tool}
                <button
                  id={toOptionDomId(tool.route)}
                  type="button"
                  class="cz-tool-card {highlightedRoute === tool.route ? 'is-highlighted' : ''}"
                  data-spotlight-route={tool.route}
                  onpointerenter={() => {
                    highlightedRoute = tool.route;
                    prefetchRoute(tool.route);
                  }}
                  onfocusin={() => {
                    highlightedRoute = tool.route;
                    prefetchRoute(tool.route);
                  }}
                  onclick={() => selectTool(tool.route)}
                >
                  <span class="cz-tool-icon" aria-hidden="true">
                    <MacIcon
                      name={tool.icon || "tools"}
                      variant="squircle"
                      squircleSize={38}
                    />
                  </span>
                  <div class="cz-tool-meta">
                    <div class="cz-tool-name-row">
                      <span class="cz-tool-name">{tool.name}</span>
                      {#if tool.badge}
                        <span class="cz-tool-badge cz-badge-{tool.badge.toLowerCase()}">{tool.badge}</span>
                      {/if}
                    </div>
                    <p class="cz-tool-desc">{tool.desc}</p>
                  </div>
                  <span class="cz-tool-chevron" aria-hidden="true">
                    <MacIcon name="chevron-right" size={14} />
                  </span>
                </button>
              {/each}
            </div>
          </section>
        {/each}
      {/if}
    </div>
  </div>
{/if}

<style>
  .cz-dialog-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.45);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    z-index: 1000;
  }

  .cz-dialog {
    position: fixed;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    width: 92%;
    max-width: 760px;
    max-height: 86vh;
    max-height: 86dvh;
    background: var(--material-elevated, var(--surface));
    backdrop-filter: blur(24px) saturate(180%);
    -webkit-backdrop-filter: blur(24px) saturate(180%);
    border: 1px solid var(--border);
    border-radius: var(--r-xl, 20px);
    box-shadow: var(--hairline, inset 0 1px 0 rgba(255, 255, 255, 0.08)), 0 24px 64px -12px rgba(0, 0, 0, 0.28), 0 0 0 1px rgba(255, 255, 255, 0.08);
    z-index: 1001;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  /* macOS Window Titlebar */
  .cz-dialog-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.95rem 1.25rem 0.8rem;
    border-bottom: 1px solid var(--border);
    background: var(--surface2);
  }

  .cz-mac-traffic-lights {
    display: flex;
    align-items: center;
    gap: 7px;
    width: 60px;
  }

  .cz-mac-dot {
    width: 12px;
    height: 12px;
    border-radius: 50%;
    display: inline-block;
    cursor: pointer;
    box-shadow: inset 0 1px 1px rgba(255, 255, 255, 0.4);
  }

  .cz-mac-dot-close {
    background: #ff5f57;
    border: 0.5px solid #e0443e;
  }

  .cz-mac-dot-min {
    background: #febc2e;
    border: 0.5px solid #d89e24;
  }

  .cz-mac-dot-zoom {
    background: #28c840;
    border: 0.5px solid #1aab29;
  }

  .cz-dialog-title-block {
    display: flex;
    align-items: center;
    gap: 0.65rem;
  }

  .cz-dialog-title {
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    font-size: 1.05rem;
    font-weight: 700;
    color: var(--text);
    letter-spacing: -0.015em;
    margin: 0;
  }

  .cz-dialog-count {
    font-size: 0.72rem;
    font-weight: 600;
    color: var(--text-3);
    padding: 0.12rem 0.45rem;
    border-radius: 9999px;
    background: var(--surface);
    border: 1px solid var(--border);
  }

  .cz-mac-close-btn {
    width: 26px;
    height: 26px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-2);
    cursor: pointer;
    transition: background-color 0.16s ease, color 0.16s ease, border-color 0.16s ease;
  }

  @media (hover: hover) and (pointer: fine) {
    .cz-mac-close-btn:hover {
      background: var(--surface3, var(--surface2));
      color: var(--text);
      border-color: var(--border-mid);
    }
  }

  .cz-mac-close-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  /* Universal Upload Container in Dialog */
  .cz-dialog-universal-upload {
    padding: 0.85rem 1.25rem 0.55rem;
    background: var(--surface);
  }

  /* macOS Toolbar Bar */
  .cz-dialog-toolbar {
    padding: 0.65rem 1.25rem 0.75rem;
    border-bottom: 1px solid var(--border);
    background: var(--surface2);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
  }

  .cz-mac-segmented-bar {
    display: inline-flex;
    align-items: center;
    background: var(--surface);
    padding: 3px;
    border-radius: var(--r-md, 8px);
    border: 1px solid var(--border);
    gap: 2px;
    overflow-x: auto;
    max-width: 100%;
  }

  .cz-mac-seg-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.3rem 0.6rem;
    border-radius: 6px;
    border: none;
    background: transparent;
    color: var(--text-3);
    font-size: 0.76rem;
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
    transition: background-color 0.15s ease, color 0.15s ease, box-shadow 0.15s ease;
  }

  .cz-mac-seg-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  @media (hover: hover) and (pointer: fine) {
    .cz-mac-seg-btn:hover {
      color: var(--text);
      background: var(--surface2);
    }
  }

  .cz-mac-seg-btn.is-active {
    background: var(--surface2);
    color: var(--text);
    font-weight: 600;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
  }

  .cz-seg-icon {
    display: inline-flex;
    align-items: center;
  }

  /* Spotlight Search Wrap */
  .cz-dialog-search-wrap {
    position: relative;
    display: flex;
    align-items: center;
    flex: 1;
    min-width: 200px;
  }

  .cz-search-icon {
    position: absolute;
    left: 0.65rem;
    color: var(--text-3);
    pointer-events: none;
    display: flex;
    align-items: center;
  }

  .cz-dialog-input {
    width: 100%;
    padding: 0.45rem 1.8rem 0.45rem 2rem;
    border-radius: 9999px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    font-size: 0.84rem;
    transition: border-color 0.16s ease, box-shadow 0.16s ease;
  }

  .cz-dialog-input:focus-visible {
    outline: none;
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-soft, rgba(59, 91, 219, 0.15));
  }

  .cz-search-clear {
    position: absolute;
    right: 0.55rem;
    width: 18px;
    height: 18px;
    border-radius: 50%;
    border: none;
    background: var(--surface3, var(--border));
    color: var(--text-2);
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }

  /* Dialog Body */
  .cz-dialog-body {
    padding: 1.15rem 1.25rem 1.5rem;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 1.45rem;
  }

  .cz-tools-group-header {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    margin-bottom: 0.65rem;
  }

  .cz-tools-group-icon {
    color: var(--text-3);
    display: flex;
    align-items: center;
  }

  .cz-tools-group-title {
    font-size: 0.78rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-3);
  }

  .cz-tools-group-badge {
    font-size: 0.68rem;
    font-weight: 600;
    color: var(--text-3);
    background: var(--surface2);
    padding: 0.05rem 0.35rem;
    border-radius: 4px;
  }

  /* Grid of Mac-like Cards */
  .cz-tools-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 280px), 1fr));
    gap: 0.75rem;
  }

  .cz-tool-card {
    display: flex;
    align-items: center;
    gap: 0.85rem;
    padding: 0.75rem 0.95rem;
    border: 1px solid var(--border);
    border-radius: var(--r-md, 12px);
    background: var(--surface);
    text-align: left;
    cursor: pointer;
    outline: none;
    position: relative;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.03);
    transition: transform 0.16s cubic-bezier(0.16, 1, 0.3, 1),
                border-color 0.16s cubic-bezier(0.16, 1, 0.3, 1),
                background-color 0.16s cubic-bezier(0.16, 1, 0.3, 1),
                box-shadow 0.16s cubic-bezier(0.16, 1, 0.3, 1);
  }

  @media (hover: hover) and (pointer: fine) {
    .cz-tool-card:hover {
      transform: translateY(-2px);
      border-color: var(--accent);
      background: var(--surface2);
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.08);
    }
    .cz-tool-card:hover .cz-tool-chevron {
      transform: translateX(2px);
      color: var(--accent);
    }
  }

  .cz-tool-card.is-highlighted {
    border-color: var(--accent);
    background: var(--surface2);
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.08);
  }
  .cz-tool-card.is-highlighted .cz-tool-chevron {
    transform: translateX(2px);
    color: var(--accent);
  }

  .cz-tool-card:active {
    transform: translateY(0) scale(0.985);
  }

  .cz-tool-card:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
    border-color: var(--accent);
  }

  .cz-tool-icon {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .cz-tool-meta {
    flex: 1;
    min-width: 0;
  }

  .cz-tool-name-row {
    display: flex;
    align-items: center;
    gap: 0.45rem;
  }

  .cz-tool-name {
    font-size: 0.9rem;
    font-weight: 600;
    color: var(--text);
    letter-spacing: -0.01em;
  }

  .cz-tool-badge {
    padding: 0.05rem 0.35rem;
    border-radius: 4px;
    font-size: 0.66rem;
    font-weight: 700;
    letter-spacing: 0.01em;
  }

  .cz-badge-studio {
    background: rgba(196, 40, 31, 0.12);
    color: #b42318;
  }

  .cz-badge-new {
    background: rgba(0, 96, 199, 0.12);
    color: #0056b3;
  }

  .cz-badge-office {
    background: rgba(12, 124, 52, 0.12);
    color: #0a6c2d;
  }

  .cz-badge-advanced {
    background: rgba(124, 42, 232, 0.12);
    color: #6921c7;
  }

  .cz-badge-security {
    background: rgba(12, 124, 52, 0.12);
    color: #0a6c2d;
  }

  .cz-badge-ai, .cz-badge-trocr {
    background: rgba(124, 42, 232, 0.12);
    color: #6921c7;
  }

  :global(:root[data-theme="dark"]) .cz-badge-studio {
    background: rgba(255, 107, 96, 0.16);
    color: #ff7a70;
  }
  :global(:root[data-theme="dark"]) .cz-badge-new {
    background: rgba(90, 168, 255, 0.16);
    color: #6bb3ff;
  }
  :global(:root[data-theme="dark"]) .cz-badge-office,
  :global(:root[data-theme="dark"]) .cz-badge-security {
    background: rgba(74, 222, 128, 0.16);
    color: #5ee694;
  }
  :global(:root[data-theme="dark"]) .cz-badge-advanced,
  :global(:root[data-theme="dark"]) .cz-badge-ai,
  :global(:root[data-theme="dark"]) .cz-badge-trocr {
    background: rgba(216, 150, 255, 0.16);
    color: #dc9eff;
  }
  @media (prefers-color-scheme: dark) {
    :global(:root:not([data-theme="light"])) .cz-badge-studio {
      background: rgba(255, 107, 96, 0.16);
      color: #ff7a70;
    }
    :global(:root:not([data-theme="light"])) .cz-badge-new {
      background: rgba(90, 168, 255, 0.16);
      color: #6bb3ff;
    }
    :global(:root:not([data-theme="light"])) .cz-badge-office,
    :global(:root:not([data-theme="light"])) .cz-badge-security {
      background: rgba(74, 222, 128, 0.16);
      color: #5ee694;
    }
    :global(:root:not([data-theme="light"])) .cz-badge-advanced,
    :global(:root:not([data-theme="light"])) .cz-badge-ai,
    :global(:root:not([data-theme="light"])) .cz-badge-trocr {
      background: rgba(216, 150, 255, 0.16);
      color: #dc9eff;
    }
  }

  .cz-tool-desc {
    font-size: 0.77rem;
    color: var(--text-3);
    margin: 0.2rem 0 0 0;
    line-height: 1.3;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  .cz-tool-chevron {
    color: var(--text-3);
    opacity: 0.6;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    transition: transform 0.16s ease, color 0.16s ease;
  }

  /* Empty State */
  .cz-empty-state {
    padding: 3rem 1rem;
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.75rem;
  }

  .cz-empty-icon {
    color: var(--text-3);
    opacity: 0.5;
  }

  .cz-empty-text {
    font-size: 0.95rem;
    color: var(--text-2);
    margin: 0;
  }

  .cz-empty-clear-btn {
    padding: 0.35rem 0.85rem;
    font-size: 0.8rem;
    font-weight: 600;
    border-radius: var(--r-sm, 6px);
    border: 1px solid var(--border);
    background: var(--surface2);
    color: var(--text);
    cursor: pointer;
  }

  /* Mobile sheet responsiveness */
  @media (max-width: 680px) {
    .cz-dialog {
      top: auto;
      bottom: 0;
      left: 0;
      right: 0;
      transform: none;
      width: 100%;
      max-width: 100%;
      height: 92dvh;
      max-height: 92dvh;
      border-radius: 20px 20px 0 0;
      border-bottom: none;
      margin: 0;
    }
    .cz-mac-traffic-lights {
      display: none;
    }
    .cz-dialog-header {
      padding: max(0.85rem, env(safe-area-inset-top, 0px)) max(1rem, env(safe-area-inset-right, 0px)) 0.85rem max(1rem, env(safe-area-inset-left, 0px));
    }
    .cz-mac-segmented-bar {
      width: 100%;
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
      scrollbar-width: none;
    }
    .cz-mac-segmented-bar::-webkit-scrollbar {
      display: none;
    }
    .cz-mac-close-btn {
      width: 42px;
      height: 42px;
      min-width: 42px;
      min-height: 42px;
    }
    .cz-dialog-universal-upload :global(.cz-universal-pill-shortcut) {
      display: none;
    }
    .cz-dialog-universal-upload :global(.cz-universal-hint) {
      white-space: normal;
      line-height: 1.3;
    }
  }

  @media (max-width: 520px) {
    .cz-dialog-header {
      padding: 0.75rem 0.85rem;
    }
    .cz-dialog-title {
      font-size: 0.98rem;
    }
    .cz-dialog-count {
      font-size: 0.68rem;
      padding: 0.1rem 0.35rem;
    }
    .cz-dialog-universal-upload {
      padding: 0.55rem 0.85rem 0.35rem;
    }
    .cz-dialog-toolbar {
      padding: 0.5rem 0.85rem;
      gap: 0.5rem;
    }
    .cz-mac-segmented-bar {
      width: 100%;
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
      scrollbar-width: none;
      padding: 3px 2px;
    }
    .cz-mac-segmented-bar::-webkit-scrollbar {
      display: none;
    }
    .cz-mac-seg-btn {
      flex: 0 0 auto;
      min-height: 36px;
      padding: 0.35rem 0.65rem;
      font-size: 0.78rem;
    }
    .cz-dialog-search-wrap {
      width: 100%;
      min-width: 0;
    }
    .cz-dialog-input {
      font-size: 16px; /* Prevents iOS auto-zoom on input focus */
      padding: 0.45rem 1.8rem 0.45rem 2rem;
    }
    .cz-dialog-body {
      padding: 0.85rem 0.85rem calc(1.25rem + env(safe-area-inset-bottom, 0px));
      overflow-x: hidden;
      overscroll-behavior: contain;
      -webkit-overflow-scrolling: touch;
      gap: 1.15rem;
    }
    .cz-tools-grid {
      grid-template-columns: 1fr;
      gap: 0.55rem;
      width: 100%;
    }
    .cz-tool-card {
      padding: 0.75rem 0.85rem;
      min-height: 52px;
    }
    .cz-tool-name {
      font-size: 0.88rem;
    }
    .cz-tool-desc {
      font-size: 0.75rem;
    }
  }

  @media (max-width: 360px) {
    .cz-dialog-header {
      padding: 0.65rem 0.65rem;
    }
    .cz-dialog-title-block {
      gap: 0.35rem;
    }
    .cz-dialog-count {
      display: none;
    }
  }

  /* Reduced motion */
  @media (prefers-reduced-motion: reduce) {
    .cz-tool-card,
    .cz-mac-seg-btn,
    .cz-tool-chevron,
    .cz-mac-close-btn {
      transition: none;
      transform: none !important;
    }
  }
</style>
