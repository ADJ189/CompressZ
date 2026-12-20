<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { navigate } from "../router";
  import { prefetchRoute } from "../lib/routePrefetch";
  import { TOOL_MENU_CATEGORIES } from "../lib/toolRegistry";
  import MacIcon from "./MacIcon.svelte";

  interface Props {
    open: boolean;
    onClose: () => void;
    returnFocusTo?: HTMLElement | null;
  }

  let { open, onClose, returnFocusTo }: Props = $props();

  let searchQuery = $state("");
  let trayEl: HTMLElement | undefined = $state();
  let searchInputEl: HTMLInputElement | undefined = $state();
  let previousFocusEl: HTMLElement | null = null;
  let focusRestored = false;

  function restoreFocus() {
    if (focusRestored) return;
    const target = returnFocusTo ?? previousFocusEl;
    previousFocusEl = null;
    if (target && target.isConnected) {
      focusRestored = true;
      void tick().then(() => target.focus?.());
    }
  }

  function closeMenu() {
    onClose();
    restoreFocus();
  }

  onDestroy(() => {
    restoreFocus();
  });

  $effect(() => {
    if (open) {
      focusRestored = false;
      previousFocusEl =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      void tick().then(() => {
        // Avoid popping the virtual keyboard on touch phones/tablets when opening.
        if (window.matchMedia?.("(pointer: fine)")?.matches) {
          searchInputEl?.focus();
        } else {
          trayEl?.focus?.();
        }
      });
    } else {
      restoreFocus();
    }
  });

  const MEGA_CATEGORIES = TOOL_MENU_CATEGORIES.filter((cat) => cat.id !== "resources");

  const filtered = $derived.by(() => {
    const q = searchQuery.toLowerCase().trim();
    if (!q) return MEGA_CATEGORIES;
    return MEGA_CATEGORIES.map((cat) => ({
      ...cat,
      items: cat.items.filter(
        (it) =>
          it.name.toLowerCase().includes(q) ||
          it.desc.toLowerCase().includes(q) ||
          it.route.toLowerCase().includes(q) ||
          cat.title.toLowerCase().includes(q),
      ),
    })).filter((cat) => cat.items.length > 0);
  });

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
      closeMenu();
      return;
    }
    if (e.key === "Tab" && trayEl) {
      const focusables = Array.from(
        trayEl.querySelectorAll<HTMLElement>(
          "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
        ),
      ).filter(
        (el) =>
          !el.closest('[aria-hidden="true"]') &&
          el.getClientRects().length > 0 &&
          getComputedStyle(el).visibility !== "hidden",
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      } else if (!trayEl.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    }
  }
  function portal(node: HTMLElement) {
    document.body.appendChild(node);
    return {
      destroy() {
        node.parentNode?.removeChild(node);
      },
    };
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open}
  <div class="cz-mega-portal" use:portal>
    <div
      class="cz-mega-backdrop"
      onclick={closeMenu}
      role="presentation"
    ></div>

    <div
      bind:this={trayEl}
      class="cz-mega-tray"
    role="dialog"
    aria-modal="true"
    aria-label="All Tools & Features"
    tabindex="-1"
  >
    <!-- Tray Header with Search & Counter -->
    <div class="cz-mega-header">
      <div class="cz-mega-search-wrap">
        <MacIcon name="search" size={16} color="var(--text-3)" />
        <input
          bind:this={searchInputEl}
          type="search"
          class="cz-mega-search"
          placeholder="Search features (e.g. Split, Word, WebP, Markdown)..."
          bind:value={searchQuery}
          aria-label="Search tools and features"
        />
        {#if searchQuery}
          <button
            type="button"
            class="cz-mega-clear-btn"
            onclick={() => (searchQuery = "")}
            aria-label="Clear search"
          >
            <MacIcon name="close" size={12} color="var(--text-3)" />
          </button>
        {/if}
      </div>

      <button
        type="button"
        class="cz-mega-close"
        onclick={closeMenu}
        aria-label="Close menu"
      >
        <MacIcon name="close" size={16} color="var(--text-2)" />
      </button>
    </div>

    <!-- Mega Categories Grid -->
    <div class="cz-mega-scroll">
      {#each filtered as cat}
        <div class="cz-mega-section">
          <div class="cz-mega-sec-title">
            <MacIcon name={cat.icon} size={15} color="var(--accent)" />
            <span>{cat.title}</span>
            <span class="cz-mega-count">{cat.items.length}</span>
          </div>

          <div class="cz-mega-cards-grid">
            {#each cat.items as item}
              <button
                type="button"
                class="cz-tool-box"
                onpointerenter={() => prefetchRoute(item.route)}
                onfocusin={() => prefetchRoute(item.route)}
                onclick={() => selectTool(item.route)}
              >
                <div class="cz-tool-box-icon">
                  <MacIcon name={item.icon} variant="squircle" squircleSize={38} />
                </div>
                <div class="cz-tool-box-info">
                  <div class="cz-tool-box-row">
                    <span class="cz-tool-box-name">{item.name}</span>
                    {#if item.badge}
                      <span class="cz-tool-box-badge">{item.badge}</span>
                    {/if}
                  </div>
                  <p class="cz-tool-box-desc">{item.desc}</p>
                </div>
              </button>
            {/each}
          </div>
        </div>
      {/each}

      {#if filtered.length === 0}
        <div class="cz-mega-empty">
          <p>No features found matching "{searchQuery}"</p>
        </div>
      {/if}
    </div>
    </div>
  </div>
{/if}

<style>
  .cz-mega-portal {
    display: contents;
  }
  .cz-mega-backdrop {
    position: fixed;
    inset: 0;
    z-index: 180;
    background: rgba(0, 0, 0, 0.42);
    backdrop-filter: blur(6px);
    -webkit-backdrop-filter: blur(6px);
    transition: opacity 0.2s cubic-bezier(0.16, 1, 0.3, 1);
  }

  .cz-mega-tray {
    position: fixed;
    top: calc(var(--header-h) + var(--tabbar-h) + 6px);
    left: 50%;
    transform: translateX(-50%);
    width: min(1080px, calc(100vw - 24px));
    max-height: calc(100vh - var(--header-h) - var(--tabbar-h) - 28px);
    max-height: calc(100dvh - var(--header-h) - var(--tabbar-h) - 28px);
    z-index: 190;
    background: var(--material-elevated, var(--surface));
    backdrop-filter: blur(var(--chrome-blur, 24px)) saturate(var(--cz-backdrop-saturate, 180%));
    -webkit-backdrop-filter: blur(var(--chrome-blur, 24px)) saturate(var(--cz-backdrop-saturate, 180%));
    border: 1px solid var(--border-mid);
    border-radius: 20px;
    box-shadow: var(--hairline, inset 0 1px 0 rgba(255, 255, 255, 0.15)), 0 24px 64px rgba(0, 0, 0, 0.24), 0 4px 16px rgba(0, 0, 0, 0.1);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    animation: czTraySlide 0.24s cubic-bezier(0.22, 1, 0.36, 1) forwards;
  }
  @media (min-width: 769px) {
    :global(:root[data-nav-layout="vertical"]) .cz-mega-tray {
      top: 12px;
      left: calc(var(--cz-sidebar-w, 228px) + 12px);
      transform: none;
      width: min(1040px, calc(100vw - var(--cz-sidebar-w, 228px) - 24px));
      max-height: calc(100dvh - 24px);
      animation: czTraySlideRail 0.22s cubic-bezier(0.22, 1, 0.36, 1) forwards;
    }
    :global(:root[data-nav-layout="vertical"][data-nav-side="right"]) .cz-mega-tray {
      left: auto;
      right: calc(var(--cz-sidebar-w, 228px) + 12px);
    }
  }
  @keyframes czTraySlideRail {
    from {
      opacity: 0;
      transform: translateY(-6px) scale(0.985);
    }
    to {
      opacity: 1;
      transform: translateY(0) scale(1);
    }
  }

  @keyframes czTraySlide {
    from {
      opacity: 0;
      transform: translate(-50%, -10px) scale(0.98);
    }
    to {
      opacity: 1;
      transform: translate(-50%, 0) scale(1);
    }
  }

  .cz-mega-header {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.85rem 1.25rem;
    border-bottom: 1px solid var(--border);
    background: var(--surface2);
  }

  .cz-mega-search-wrap {
    flex: 1;
    display: flex;
    align-items: center;
    gap: 0.6rem;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 0.45rem 0.85rem;
    transition: border-color 0.16s ease, box-shadow 0.16s ease;
  }

  .cz-mega-search-wrap:focus-within {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px var(--accent-glow);
  }

  .cz-mega-search {
    flex: 1;
    background: transparent;
    border: none;
    outline: none;
    color: var(--text);
    font-size: 0.9rem;
  }

  .cz-mega-clear-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: var(--bg2);
    color: var(--text-3);
    transition: background 0.16s ease, color 0.16s ease;
  }
  .cz-mega-clear-btn:hover {
    background: var(--border-strong);
    color: var(--text);
  }

  .cz-mega-close {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border-radius: 10px;
    background: var(--bg2);
    color: var(--text-2);
    transition: background 0.16s ease, color 0.16s ease, transform 0.16s ease;
  }
  .cz-mega-close:hover {
    background: var(--border-mid);
    color: var(--text);
    transform: scale(1.05);
  }

  .cz-mega-scroll {
    overflow-y: auto;
    padding: 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
  }

  .cz-mega-sec-title {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.85rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-3);
    margin-bottom: 0.75rem;
    padding-left: 0.25rem;
  }

  .cz-mega-count {
    font-size: 0.75rem;
    background: var(--bg2);
    color: var(--text-3);
    padding: 0.1rem 0.45rem;
    border-radius: 100px;
    font-weight: 600;
  }

  .cz-mega-cards-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
    gap: 0.75rem;
  }

  /* Animated macOS Squircle Feature Cards */
  .cz-tool-box {
    display: flex;
    align-items: flex-start;
    gap: 0.85rem;
    padding: 0.75rem 0.9rem;
    background: var(--surface2);
    border: 1px solid var(--border);
    border-radius: 14px;
    text-align: left;
    transition: transform 0.18s cubic-bezier(0.16, 1, 0.3, 1), box-shadow 0.18s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.18s cubic-bezier(0.16, 1, 0.3, 1), background 0.18s cubic-bezier(0.16, 1, 0.3, 1);
    cursor: pointer;
  }

  @media (hover: hover) and (pointer: fine) {
    .cz-tool-box:hover {
      transform: translateY(-2px);
      background: var(--surface);
      border-color: var(--border-strong, var(--accent));
      box-shadow: var(--hairline, inset 0 1px 0 rgba(255, 255, 255, 0.4)), 0 8px 24px rgba(0, 0, 0, 0.08), 0 2px 6px rgba(0, 0, 0, 0.04);
    }
    .cz-tool-box:hover .cz-tool-box-icon :global(.cz-squircle) {
      transform: translateY(-1px) scale(1.03);
    }
  }

  .cz-tool-box:active {
    transform: translateY(0) scale(0.985);
  }

  .cz-tool-box-icon {
    flex-shrink: 0;
    margin-top: 1px;
  }

  .cz-tool-box-info {
    flex: 1;
    min-width: 0;
  }

  .cz-tool-box-row {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    margin-bottom: 0.2rem;
  }

  .cz-tool-box-name {
    font-size: 0.88rem;
    font-weight: 600;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .cz-tool-box-badge {
    font-size: 0.67rem;
    font-weight: 600;
    padding: 0.1rem 0.42rem;
    border-radius: 6px;
    background: var(--accent-soft);
    color: var(--accent-ink, var(--accent));
    border: 1px solid color-mix(in oklab, var(--accent) 22%, transparent);
    flex-shrink: 0;
  }

  .cz-tool-box-desc {
    font-size: 0.76rem;
    color: var(--text-3);
    line-height: 1.35;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  .cz-mega-empty {
    text-align: center;
    padding: 3rem 1rem;
    color: var(--text-3);
    font-size: 0.95rem;
  }

  @media (max-width: 680px) {
    .cz-mega-backdrop {
      z-index: 970;
    }
    .cz-mega-tray {
      top: 0;
      left: 0;
      right: 0;
      bottom: 0;
      transform: none;
      width: 100%;
      max-width: 100%;
      height: 100vh;
      height: 100dvh;
      max-height: 100dvh;
      border-radius: 0;
      border: none;
      z-index: 980;
      animation: czTraySlideMobile 0.2s cubic-bezier(0.16, 1, 0.3, 1) forwards;
    }
    .cz-mega-header {
      padding: max(0.75rem, env(safe-area-inset-top, 0px)) max(0.9rem, env(safe-area-inset-right, 0px)) 0.75rem max(0.9rem, env(safe-area-inset-left, 0px));
      gap: 0.5rem;
    }
    .cz-mega-search-wrap {
      padding: 0.45rem 0.75rem;
      min-width: 0;
    }
    .cz-mega-search {
      font-size: 16px;
      min-width: 0;
    }
    .cz-mega-close {
      width: 40px;
      height: 40px;
      flex-shrink: 0;
    }
    .cz-mega-scroll {
      padding: 0.9rem 0.9rem calc(1.5rem + env(safe-area-inset-bottom, 0px));
      gap: 1.15rem;
    }
    .cz-mega-cards-grid {
      grid-template-columns: 1fr;
      gap: 0.55rem;
    }
    .cz-tool-box {
      min-height: 48px;
      padding: 0.75rem 0.85rem;
    }
  }

  @keyframes czTraySlideMobile {
    from {
      opacity: 0;
      transform: translateY(12px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .cz-mega-tray,
    .cz-tool-box,
    .cz-mega-close,
    .cz-mega-clear-btn {
      animation: none;
      transition: none;
    }
    .cz-tool-box:hover,
    .cz-tool-box:active,
    .cz-tool-box:hover .cz-tool-box-icon :global(.cz-squircle),
    .cz-mega-close:hover {
      transform: none;
    }
  }
</style>
