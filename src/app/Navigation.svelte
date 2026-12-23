<script lang="ts">
  import { currentRoute } from "../store";
  import { navigate } from "../router";
  import { onMount, tick } from "svelte";
  import MacIcon from "../components/MacIcon.svelte";
  import { prefetchRoute, preloadModule } from "../lib/routePrefetch";

  const loadToolsMegaMenu = () => import("../components/ToolsMegaMenu.svelte");

  interface Props {
    verticalMode?: boolean;
    navCollapsed?: boolean;
    navSide?: "left" | "right";
  }

  let { verticalMode = false, navCollapsed = false, navSide = "left" }: Props = $props();

  let activeRoute = $state("");
  let scrollContainer: HTMLElement;
  let thumbEl: HTMLElement;
  let megaMenuOpen = $state(false);
  let megaOpenerEl = $state<HTMLElement | null>(null);
  let thumbRafId = 0;
  let thumbTickPending = false;
  let destroyed = false;
  let hasPositionedThumb = false;

  $effect(() => {
    const unsub = currentRoute.subscribe((r) => {
      activeRoute = r;
      megaMenuOpen = false;
      scheduleUpdateThumb();
    });
    return unsub;
  });

  interface TabItem {
    route: string;
    label: string;
    icon: string;
    group: "Workspace" | "Workbenches" | "Resources";
    badge?: string;
    isDropdown?: boolean;
    isNew?: boolean;
  }

  const TABS: TabItem[] = [
    { route: "", label: "Home", icon: "home", group: "Workspace" },
    { route: "tools", label: "Tools", icon: "tools", group: "Workspace", isDropdown: true },
    { route: "pdf", label: "PDF Suite", icon: "pdf", group: "Workbenches", badge: "Studio" },
    { route: "compress/images", label: "Compress", icon: "compress", group: "Workbenches" },
    { route: "convert", label: "Convert", icon: "convert", group: "Workbenches" },
    { route: "studio/image", label: "Studio & Labs", icon: "studio", group: "Workbenches", isNew: true },
    { route: "tools/archives", label: "Archives", icon: "archive", group: "Workbenches" },
    { route: "compress/ocr", label: "AI & OCR", icon: "ocr", group: "Workbenches" },
    { route: "docs", label: "Docs", icon: "docs", group: "Resources" },
  ];

  function isRouteActive(tabRoute: string, current: string): boolean {
    if (tabRoute === "tools") return megaMenuOpen;
    const norm = (current === "" || current === "home") ? "" : current;
    if (tabRoute === "") return norm === "";
    if (norm === tabRoute) return true;

    // Archives & Vault Hub matching
    if (tabRoute === "tools/archives") {
      if (
        norm === "tools/archives" ||
        norm === "archives" ||
        norm === "tools/vault" ||
        norm === "vault"
      ) {
        return true;
      }
    }

    // PDF Suite Hub matching
    if (tabRoute === "pdf") {
      if (
        norm === "pdf" ||
        norm.startsWith("pdf/") ||
        norm.startsWith("pdf-suite") ||
        norm === "compress/pdf"
      ) {
        return true;
      }
    }

    // Convert Hub matching
    if (tabRoute === "convert") {
      if (norm === "convert" || norm.startsWith("convert/")) {
        return true;
      }
    }

    // Studio & Labs Hub matching
    if (tabRoute === "studio/image") {
      if (
        norm === "studio/image" ||
        norm === "studio/batch" ||
        norm === "tools/color" ||
        norm === "tools/vector" ||
        norm === "image/exif" ||
        norm === "tools/compare" ||
        norm === "tools/barcodes" ||
        norm === "tools/utilities"
      ) {
        return true;
      }
    }

    // Compress Hub matching
    if (tabRoute === "compress/images") {
      if (
        norm === "compress/images" ||
        norm === "compress/video" ||
        norm === "compress/audio" ||
        norm === "compress/gif" ||
        norm === "compress"
      ) {
        return true;
      }
    }

    // AI & OCR Hub matching
    if (tabRoute === "compress/ocr") {
      if (norm === "compress/ocr" || norm === "ai/images") {
        return true;
      }
    }

    // Docs & Privacy Hub matching
    if (tabRoute === "docs") {
      if (norm === "docs" || norm === "about" || norm === "privacy") {
        return true;
      }
    }

    if (norm.startsWith(tabRoute + "/")) {
      return true;
    }
    return false;
  }

  function scheduleUpdateThumb() {
    if (typeof window === "undefined" || destroyed) return;
    if (thumbRafId) {
      cancelAnimationFrame(thumbRafId);
      thumbRafId = 0;
    }
    if (thumbTickPending) return;
    thumbTickPending = true;
    tick().then(
      () => {
        thumbTickPending = false;
        if (destroyed) return;
        if (thumbRafId) cancelAnimationFrame(thumbRafId);
        thumbRafId = requestAnimationFrame(() => {
          thumbRafId = 0;
          if (!destroyed) updateThumb();
        });
      },
      () => {
        thumbTickPending = false;
      },
    );
  }

  function updateThumb() {
    if (!scrollContainer || !thumbEl) return;
    const activeLink = scrollContainer.querySelector<HTMLElement>(".cz-tab.is-active");
    if (!activeLink) {
      if (isVerticalDesktop()) {
        thumbEl.style.height = "0px";
      } else {
        thumbEl.style.width = "0px";
      }
      thumbEl.style.opacity = "0";
      return;
    }
    const scrollRect = scrollContainer.getBoundingClientRect();
    const linkRect = activeLink.getBoundingClientRect();

    if (isVerticalDesktop()) {
      const scrollTop = scrollContainer.scrollTop;
      const top = linkRect.top - scrollRect.top + scrollTop;
      thumbEl.style.width = "";
      thumbEl.style.height = `${Math.max(18, linkRect.height - 10)}px`;
      thumbEl.style.transform = `translateY(${top + 5}px)`;
      thumbEl.style.opacity = "1";
      hasPositionedThumb = true;
      return;
    }

    // Batch all geometry reads before any style/scroll writes to avoid forced reflow.
    const scrollLeft = scrollContainer.scrollLeft;
    const containerWidth = scrollContainer.clientWidth;
    const scrollWidth = scrollContainer.scrollWidth;

    const left = linkRect.left - scrollRect.left + scrollLeft;
    const targetScroll = Math.max(0, left - (containerWidth - linkRect.width) / 2);

    thumbEl.style.height = "";
    thumbEl.style.transform = `translateX(${left}px)`;
    thumbEl.style.width = `${linkRect.width}px`;
    thumbEl.style.opacity = "1";

    if (scrollWidth > containerWidth && Math.abs(scrollLeft - targetScroll) > 1) {
      scrollContainer.scrollTo({
        left: targetScroll,
        behavior: hasPositionedThumb ? "smooth" : "auto",
      });
    }
    hasPositionedThumb = true;
  }

  function isVerticalDesktop(): boolean {
    return verticalMode && typeof window !== "undefined" && window.innerWidth > 768;
  }

  $effect(() => {
    void verticalMode;
    void navCollapsed;
    void navSide;
    scheduleUpdateThumb();
  });

  function handleTabClick(tab: TabItem, e: MouseEvent) {
    if (tab.isDropdown) {
      e.preventDefault();
      megaOpenerEl = e.currentTarget instanceof HTMLElement ? e.currentTarget : null;
      megaMenuOpen = !megaMenuOpen;
      scheduleUpdateThumb();
      return;
    }

    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    megaMenuOpen = false;
    navigate(tab.route);
  }

  onMount(() => {
    window.addEventListener("resize", scheduleUpdateThumb, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && scrollContainer) {
      ro = new ResizeObserver(() => scheduleUpdateThumb());
      ro.observe(scrollContainer);
    }
    return () => {
      destroyed = true;
      ro?.disconnect();
      window.removeEventListener("resize", scheduleUpdateThumb);
      if (thumbRafId) {
        cancelAnimationFrame(thumbRafId);
        thumbRafId = 0;
      }
    };
  });
  function portal(node: HTMLElement) {
    document.body.appendChild(node);
    return {
      destroy() {
        node.parentNode?.removeChild(node);
      },
    };
  }
</script>

<nav
  id="tabbar"
  class="cz-tabbar"
  class:is-vertical={verticalMode}
  class:is-collapsed={navCollapsed}
  class:is-right={navSide === "right"}
  aria-label="Tool navigation"
>
  <div class="cz-tabbar-center">
    <div class="cz-tabbar-scroll" bind:this={scrollContainer}>
      <span class="cz-tabbar-thumb" bind:this={thumbEl} aria-hidden="true"></span>

      {#each TABS as tab, i}
        {@const active = isRouteActive(tab.route, activeRoute)}
        {#if verticalMode && !navCollapsed && (i === 0 || TABS[i - 1].group !== tab.group)}
          <div class="cz-nav-group-label" aria-hidden="true">{tab.group}</div>
        {/if}
        {#if tab.isDropdown}
          <button
            type="button"
            class="cz-tab cz-tab-dropdown cz-tab-hide-vertical {active ? 'is-active active' : ''}"
            aria-label="All features & tools"
            title={navCollapsed ? "Tools" : undefined}
            aria-expanded={megaMenuOpen}
            aria-haspopup="dialog"
            onpointerenter={() => preloadModule(loadToolsMegaMenu)}
            onfocusin={() => preloadModule(loadToolsMegaMenu)}
            onclick={(e) => handleTabClick(tab, e)}
          >
            <span class="cz-tab-icon"><MacIcon name={tab.icon} size={15} /></span>
            <span class="cz-tab-label">{tab.label}</span>
            <span class="cz-tab-chevron" class:is-open={megaMenuOpen}>
              <MacIcon name="chevron-down" size={11} />
            </span>
          </button>
        {:else}
          <a
            href="/{tab.route}"
            class="cz-tab {active ? 'is-active active' : ''}"
            data-tab
            data-nav={tab.route}
            aria-label={navCollapsed ? tab.label : undefined}
            title={navCollapsed ? tab.label : undefined}
            aria-current={active ? "page" : undefined}
            onpointerenter={() => prefetchRoute(tab.route)}
            onfocusin={() => prefetchRoute(tab.route)}
            onclick={(e) => handleTabClick(tab, e)}
          >
            <span class="cz-tab-icon"><MacIcon name={tab.icon} size={15} /></span>
            <span class="cz-tab-label">{tab.label}</span>
            {#if tab.badge}
              <span class="cz-tab-badge">{tab.badge}</span>
            {/if}
          </a>
        {/if}
      {/each}
    </div>
  </div>
</nav>

{#if megaMenuOpen}
  {#await loadToolsMegaMenu()}
    <div class="cz-mega-loading-pill" role="status" aria-live="polite" use:portal>Loading tools…</div>
  {:then MegaMod}
    <MegaMod.default
      open={megaMenuOpen}
      returnFocusTo={megaOpenerEl}
      onClose={() => { megaMenuOpen = false; scheduleUpdateThumb(); }}
    />
  {:catch}
    <div class="cz-mega-loading-pill" role="alert" use:portal>Could not load tools menu.</div>
  {/await}
{/if}

<style>
  .cz-tabbar {
    position: sticky;
    top: calc(var(--header-h) + env(safe-area-inset-top, 0px));
    z-index: 90;
    background: var(--material-chrome, var(--surface));
    border-bottom: 1px solid var(--border);
    height: var(--tabbar-h);
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    overflow: hidden;
    backdrop-filter: blur(var(--chrome-blur, 20px)) saturate(var(--cz-backdrop-saturate, 180%));
    -webkit-backdrop-filter: blur(var(--chrome-blur, 20px)) saturate(var(--cz-backdrop-saturate, 180%));
    transition: top var(--t2), transform var(--t2);
  }
  .cz-mega-loading-pill {
    position: fixed;
    top: calc(var(--header-h) + var(--tabbar-h) + 12px);
    left: 50%;
    transform: translateX(-50%);
    z-index: 195;
    padding: 0.45rem 0.9rem;
    border-radius: 9999px;
    background: var(--surface);
    border: 1px solid var(--border-mid);
    color: var(--text-2);
    font-size: 0.8rem;
    box-shadow: var(--shadow-md);
  }
  .cz-nav-group-label {
    display: none;
  }
  @media (min-width: 769px) {
    .cz-tabbar.is-vertical .cz-nav-group-label {
      display: block;
      padding: 0.65rem 0.72rem 0.2rem;
      font-size: 0.66rem;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--text-3);
    }
    .cz-tabbar.is-vertical .cz-tab-hide-vertical {
      display: none !important;
    }
    .cz-tabbar.is-vertical {
      order: 2;
      position: static;
      flex: 1;
      height: auto;
      min-height: 0;
      width: 100%;
      border-bottom: none;
      background: transparent;
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
      align-items: stretch;
      justify-content: flex-start;
    }
    .cz-tabbar.is-vertical .cz-tabbar-center {
      max-width: none;
      padding: 0;
      height: 100%;
      justify-content: stretch;
    }
    .cz-tabbar.is-vertical .cz-tabbar-scroll {
      flex-direction: column;
      align-items: stretch;
      justify-content: flex-start;
      width: 100%;
      height: 100%;
      overflow-x: hidden;
      overflow-y: auto;
      padding: 0.55rem 0.55rem;
      gap: 0.25rem;
      scrollbar-width: thin;
    }
    .cz-tabbar.is-vertical .cz-tabbar-thumb {
      top: 0;
      bottom: auto;
      left: 0;
      width: 3px;
      height: 24px;
      border-radius: 0 3px 3px 0;
      background: linear-gradient(180deg, var(--accent), var(--accent-2));
      transition: transform var(--t2), height var(--t2), opacity var(--t);
    }
    .cz-tabbar.is-vertical.is-right .cz-tabbar-thumb {
      left: auto;
      right: 0;
      border-radius: 3px 0 0 3px;
    }
    .cz-tabbar.is-vertical .cz-tab {
      width: 100%;
      height: 38px;
      justify-content: flex-start;
      padding: 0 0.72rem;
      border-radius: var(--r-tab, var(--r-sm));
      flex-shrink: 0;
    }
    .cz-tabbar.is-vertical .cz-tab-badge {
      margin-left: auto;
    }
    .cz-tabbar.is-vertical .cz-tab-chevron {
      margin-left: auto;
    }
    .cz-tabbar.is-vertical.is-collapsed .cz-tab {
      justify-content: center;
      padding: 0;
    }
    .cz-tabbar.is-vertical.is-collapsed .cz-tab-label,
    .cz-tabbar.is-vertical.is-collapsed .cz-tab-badge,
    .cz-tabbar.is-vertical.is-collapsed .cz-tab-chevron {
      display: none;
    }
  }
  @media (max-width: 768px) {
    :global(.cz-shell.is-scroll-compact) .cz-tabbar {
      top: env(safe-area-inset-top, 0px);
    }
  }
  .cz-tabbar-center {
    width: 100%;
    max-width: min(100%, max(1180px, var(--cz-workbench-max-w, 1180px)));
    display: flex;
    justify-content: center;
    padding: 0 0.75rem;
    transition: max-width var(--t2);
  }
  .cz-tabbar-scroll {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: flex-start;
    max-width: 100%;
    gap: 0.22rem;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
    -ms-overflow-style: none;
    height: 100%;
  }
  .cz-tabbar-scroll::-webkit-scrollbar {
    display: none;
  }
  .cz-tabbar-thumb {
    position: absolute;
    bottom: 0;
    left: 0;
    height: 2.5px;
    background: linear-gradient(90deg, var(--accent), var(--accent-2));
    border-radius: 3px 3px 0 0;
    box-shadow: 0 0 8px var(--accent-glow);
    transition: transform var(--t2), width var(--t2), opacity var(--t);
    pointer-events: none;
    z-index: 2;
  }
  .cz-tab {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.35rem 0.68rem;
    height: 33px;
    font-size: 0.85rem;
    font-weight: 500;
    color: var(--text-2);
    white-space: nowrap;
    border-radius: var(--r-tab, 100px);
    transition: color var(--t), background var(--t), border-color var(--t), box-shadow var(--t), transform var(--t);
    text-decoration: none;
    border: 1px solid transparent;
    cursor: pointer;
    background: transparent;
  }
  @media (hover: hover) and (pointer: fine) {
    .cz-tab:hover {
      color: var(--text);
      background: var(--bg2);
    }
  }
  .cz-tab:active {
    transform: scale(0.97);
  }
  .cz-tab.cz-tab-dropdown {
    background: var(--surface2, rgba(255, 255, 255, 0.06));
    border: 1px solid color-mix(in oklab, var(--brand) 40%, var(--border));
    color: var(--accent-ink, var(--accent));
    font-weight: 600;
    box-shadow: var(--hairline, inset 0 1px 0 rgba(255, 255, 255, 0.15)), var(--shadow-xs);
  }
  @media (hover: hover) and (pointer: fine) {
    .cz-tab.cz-tab-dropdown:hover {
      background: var(--surface3, var(--surface2));
      border-color: var(--brand);
      box-shadow: 0 0 0 1px color-mix(in oklab, var(--brand) 30%, transparent), var(--shadow-xs);
      color: var(--accent-ink, var(--accent));
    }
  }
  .cz-tab.cz-tab-dropdown.is-active {
    background: var(--accent-soft);
    border-color: var(--brand);
    box-shadow: 0 0 0 1px color-mix(in oklab, var(--brand) 35%, transparent);
  }
  .cz-tab.is-active {
    color: var(--accent-ink, var(--accent));
    background: var(--accent-soft);
    border-color: color-mix(in oklab, var(--accent) 28%, transparent);
    font-weight: 600;
    box-shadow: var(--hairline, inset 0 1px 0 rgba(255, 255, 255, 0.15)), 0 1px 4px var(--accent-glow);
  }
  .cz-tab-icon {
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .cz-tab-chevron {
    display: flex;
    align-items: center;
    transition: transform var(--t);
    opacity: 0.7;
    margin-left: -0.1rem;
  }
  .cz-tab-chevron.is-open {
    transform: rotate(180deg);
    opacity: 1;
  }
  .cz-tab-badge {
    padding: 0.08rem 0.42rem;
    border-radius: 6px;
    font-size: 0.68rem;
    font-weight: 600;
    background: var(--accent-soft);
    color: var(--accent-ink, var(--accent));
    border: 1px solid color-mix(in oklab, var(--accent) 24%, transparent);
  }
  @media (prefers-reduced-motion: reduce) {
    .cz-tabbar-thumb,
    .cz-tab,
    .cz-tab-chevron {
      transition: none;
    }
    .cz-tab:active {
      transform: none;
    }
  }
  @media (max-width: 920px) {
    .cz-tabbar-center {
      justify-content: flex-start;
      padding: 0 0.25rem;
      mask-image: linear-gradient(to right, transparent 0, black 12px, black calc(100% - 20px), transparent 100%);
      -webkit-mask-image: linear-gradient(to right, transparent 0, black 12px, black calc(100% - 20px), transparent 100%);
    }
    .cz-tabbar-scroll {
      justify-content: flex-start;
      width: 100%;
      scroll-snap-type: x proximity;
      padding: 0 0.65rem;
      gap: 0.3rem;
      touch-action: manipulation;
      overscroll-behavior-x: contain;
      -webkit-overflow-scrolling: touch;
    }
    .cz-tab {
      min-height: 36px;
      padding: 0.32rem 0.68rem;
      gap: 0.35rem;
      font-size: 0.8rem;
      scroll-snap-align: center;
    }
    .cz-tab-badge {
      display: none;
    }
  }
  @media (pointer: coarse) {
    .cz-tab {
      min-height: 44px;
    }
  }
</style>
