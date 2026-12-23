<script lang="ts">
  import { onMount } from "svelte";
  import { navigate } from "../router";
  import { mountWorkbench, matchesWorkbenchTool } from "../lib/workbench";
  import { getWorkflowInsights, onWorkflowMemoryChange, type WorkflowInsight } from "../lib/aiOrganizer";
  import { HOME_TOOL_ENTRIES, getRouteLoadingMeta } from "../lib/toolRegistry";
  import { prefetchRoute } from "../lib/routePrefetch";
  import { getColorScheme } from "../lib/theme";
  import { matchRetroCommand } from "../lib/themeEasterEggs";
  import { toast } from "../toast";
  import MacIcon from "../components/MacIcon.svelte";
  import UniversalUpload from "../components/UniversalUpload.svelte";

  let rootEl: HTMLElement;
  let activeCategory = $state<
    "all" | "compress" | "pdf" | "convert" | "studio" | "archives" | "ai"
  >("all");
  let searchQuery = $state("");
  let catTabEls = $state<Array<HTMLButtonElement | undefined>>([]);

  const CATEGORIES = [
    { id: "all", label: "All Tools" },
    { id: "compress", label: "Compress" },
    { id: "pdf", label: "PDF Suite" },
    { id: "convert", label: "Convert" },
    { id: "studio", label: "Studio & Labs" },
    { id: "archives", label: "Archives & Vault" },
    { id: "ai", label: "AI & Docs" },
  ] as const;

  function setCategory(next: typeof activeCategory) {
    activeCategory = next;
  }

  function handleCatTabKeydown(e: KeyboardEvent, idx: number) {
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % CATEGORIES.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + CATEGORIES.length) % CATEGORIES.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = CATEGORIES.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    setCategory(CATEGORIES[nextIdx].id);
    catTabEls[nextIdx]?.focus();
  }

  let insights = $state<WorkflowInsight>(getWorkflowInsights());

  onMount(() => {
    insights = getWorkflowInsights();
    const unsubWorkflow = onWorkflowMemoryChange(() => {
      insights = getWorkflowInsights();
    });
    const unmountWorkbench = rootEl ? mountWorkbench(rootEl) : undefined;
    return () => {
      unsubWorkflow();
      unmountWorkbench?.();
    };
  });

  function handleNav(route: string, e: MouseEvent) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(route);
  }

  function scrollToHowItWorks() {
    const el = document.getElementById("how-it-works");
    if (el) {
      el.scrollIntoView({ behavior: "smooth" });
    }
  }

  const visibleTools = $derived(
    HOME_TOOL_ENTRIES.filter((tool) =>
      matchesWorkbenchTool(tool.category, activeCategory, tool.name, tool.keywords, searchQuery),
    ),
  );
  const visibleToolIds = $derived(new Set(visibleTools.map((tool) => tool.id)));
</script>

<div class="home-wrap page-enter cz-workbench" bind:this={rootEl}>
  <div id="wb-queue" style="display: none;">Idle — nothing is being processed</div>

  <div class="home-hero">
    <div class="home-eyebrow">
      <span class="ey-pill">New</span>
      Client-side · Zero uploads · WASM & WebCodecs accelerated
    </div>

    <h1 class="home-title">
      <span class="ht-plain">Compress anything.</span>
      <span class="ht-grad">Stay private.</span>
    </h1>

    <p class="home-sub">
      Compress images, PDFs, video, audio, and GIFs — and extract structured documents to Markdown — locally in your browser. Your files never leave your device. Anonymous crash diagnostics are on by default and can be turned off in Settings.
    </p>

    <div class="home-actions">
      <a
        href="/compress/images"
        class="btn-primary"
        onpointerenter={() => prefetchRoute("compress/images")}
        onfocusin={() => prefetchRoute("compress/images")}
        onclick={(e) => handleNav("compress/images", e)}
      >
        <span>Start compressing</span>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M5 12h14M12 5l7 7-7 7"/>
        </svg>
      </a>
      <UniversalUpload label="Drop or Pick Any File" />
      <button
        type="button"
        class="btn-ghost"
        onclick={scrollToHowItWorks}
      >
        How it works
      </button>
    </div>

    <div class="trust-row">
      <div class="trust-chip">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12"/>
        </svg>
        No uploads
      </div>
      <div class="trust-chip">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12"/>
        </svg>
        No accounts
      </div>
      <div class="trust-chip">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12"/>
        </svg>
        No ads or behavioral tracking
      </div>
      <div class="trust-chip">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12"/>
        </svg>
        Open source
      </div>
    </div>
  </div>

  <div id="wb-pinned" class="cz-wb-pinned" style="display: flex; gap: 0.5rem; flex-wrap: wrap;"></div>

  {#if insights.frequentTools.length > 0 || insights.nextToolSuggestions.length > 0}
    <div class="cz-ai-habits-bar" role="region" aria-label="Frequent and recommended workflows">
      {#if insights.frequentTools.length > 0}
        <div class="cz-ai-habits-group">
          <span class="cz-ai-habits-label">Frequent:</span>
          {#each insights.frequentTools.slice(0, 4) as item}
            {@const cleanRoute = item.route.replace(/^\//, "")}
            {@const meta = getRouteLoadingMeta(cleanRoute)}
            <button
              type="button"
              class="cz-habit-chip"
              data-nav={cleanRoute}
              title={`Open ${meta.name} (used ${item.count} ${item.count === 1 ? "time" : "times"})`}
              onclick={(e) => { e.preventDefault(); navigate(cleanRoute); }}
            >
              <MacIcon name={meta.iconName} size={13} />
              <span>{meta.name}</span>
              <span class="cz-habit-count">×{item.count}</span>
            </button>
          {/each}
        </div>
      {/if}
      {#if insights.nextToolSuggestions.length > 0}
        <div class="cz-ai-habits-group">
          <span class="cz-ai-habits-label">Next step:</span>
          {#each insights.nextToolSuggestions.slice(0, 3) as next}
            {@const cleanRoute = next.route.replace(/^\//, "")}
            {@const meta = getRouteLoadingMeta(cleanRoute)}
            <button
              type="button"
              class="cz-habit-chip is-next"
              data-nav={cleanRoute}
              title={next.reason}
              onclick={(e) => { e.preventDefault(); navigate(cleanRoute); }}
            >
              <MacIcon name={meta.iconName} size={13} />
              <span>{meta.name}</span>
              <MacIcon name="arrow-right" size={11} />
            </button>
          {/each}
        </div>
      {/if}
    </div>
  {/if}

  <div class="home-tools-bar">
    <div class="home-tools-head">
      <div class="home-tools-title">Tools</div>
      <div class="cz-home-cat-pills" role="tablist" aria-label="Filter tools by category">
        {#each CATEGORIES as cat, idx (cat.id)}
          <button
            bind:this={catTabEls[idx]}
            id="wb-cat-tab-{cat.id}"
            type="button"
            role="tab"
            aria-selected={activeCategory === cat.id}
            aria-controls="wb-all"
            tabindex={activeCategory === cat.id ? 0 : -1}
            class="cz-home-cat-pill {activeCategory === cat.id ? 'is-active' : ''}"
            onclick={() => setCategory(cat.id)}
            onkeydown={(e) => handleCatTabKeydown(e, idx)}
          >
            {cat.label}
          </button>
        {/each}
      </div>
    </div>
    <div class="cz-wb-search">
      <input
        id="wb-search"
        type="search"
        bind:value={searchQuery}
        oninput={(e) => {
          const val = (e.currentTarget as HTMLInputElement).value;
          if (val.trim().length > 0) setCategory("all");
        }}
        onkeydown={(e) => {
          if (e.key !== "Enter") return;
          if (getColorScheme() === "retro") {
            const cmd = matchRetroCommand(searchQuery);
            if (cmd === "winver") {
              e.preventDefault();
              document.dispatchEvent(new CustomEvent("cz-open-winver"));
              return;
            }
            if (cmd === "bios") {
              e.preventDefault();
              document.dispatchEvent(new CustomEvent("cz-replay-boot"));
              return;
            }
            if (cmd === "dir") {
              e.preventDefault();
              toast(`Directory of C:\\COMPRESSZ — ${HOME_TOOL_ENTRIES.length} local tool(s), 0 byte(s) uploaded`, "info");
              return;
            }
          }
          const first = visibleTools[0];
          if (!first) return;
          e.preventDefault();
          navigate(first.route);
        }}
        placeholder="Filter tools (e.g. 7z, SVG, PDF, WebP)..."
        aria-label="Filter tools"
      />
    </div>
  </div>

  <div
    id="wb-all"
    role="tabpanel"
    aria-labelledby="wb-cat-tab-{activeCategory}"
    data-active-category={activeCategory}
    class="home-tools-grid cz-wb-quick"
  >
    {#each HOME_TOOL_ENTRIES as tool}
      <div
        class="htc cz-wb-quick__card cz-wb-all__card"
        hidden={!visibleToolIds.has(tool.id)}
        data-t={tool.id}
        data-category={tool.category}
        data-nav={tool.route}
        data-label={tool.name}
        data-icon={tool.iconName}
        data-icon-name={tool.iconName}
        data-keywords={tool.keywords}
        data-wb-tool
        data-wb-quick
      >
        <div class="htc-head">
          <div class="htc-icon">
            <MacIcon name={tool.iconName} variant="squircle" squircleSize={40} />
          </div>
          <button
            type="button"
            class="cz-wb-all__fav"
            data-wb-fav
            aria-label="Pin {tool.name}"
            onclick={(e) => { e.stopPropagation(); }}
          >☆</button>
          <svg class="htc-arrow" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <path d="M7 17L17 7M7 7h10v10"/>
          </svg>
        </div>
        <a
          href="/{tool.route}"
          class="htc-name cz-wb-quick__name htc-link"
          data-nav={tool.route}
          onpointerenter={() => prefetchRoute(tool.route)}
          onfocusin={() => prefetchRoute(tool.route)}
          onclick={(e) => handleNav(tool.route, e)}
        >{tool.name}</a>
        <div class="htc-desc cz-wb-quick__desc">{tool.desc}</div>
        <div class="htc-tags">
          {#each tool.tags as tag}
            <span class="htc-tag">{tag}</span>
          {/each}
        </div>
      </div>
    {/each}
  </div>

  <div id="how-it-works" class="how-row">
    <div class="how-card">
      <div class="how-num">01</div>
      <div class="how-title">Drop your file</div>
      <div class="how-desc">Drag & drop or click to browse. All file processing starts immediately in your browser memory.</div>
    </div>
    <div class="how-card">
      <div class="how-num">02</div>
      <div class="how-title">Set options</div>
      <div class="how-desc">Choose quality, format, target size, codec, or use the intelligent device-aware defaults.</div>
    </div>
    <div class="how-card">
      <div class="how-num">03</div>
      <div class="how-title">Compress</div>
      <div class="how-desc">WebAssembly, Canvas API, and WebCodecs handle everything locally at native speed.</div>
    </div>
    <div class="how-card">
      <div class="how-num">04</div>
      <div class="how-title">Download</div>
      <div class="how-desc">Save your file. Nothing was uploaded. Nothing was logged. Your data is yours alone.</div>
    </div>
  </div>

  <div class="priv-highlight">
    <div class="ph-title" style="display:flex;align-items:center;justify-content:center;gap:0.45rem;"><MacIcon name="shield" size={18} /> Your files never leave your device</div>
    <p class="ph-sub">
      CompressZ has no backend servers. All compression, transcoding, and OCR processing takes place 100% locally using WebAssembly, WebCodecs, and HTML5 Web APIs. Files never leave your device, with zero ad tracking. When anonymous error diagnostics are enabled, crash reports are sent to Sentry (which receives the user's public IP address with HTTP requests) without any file contents.
    </p>
    <div class="ph-actions">
      <a
        href="/privacy"
        class="btn-white"
        onclick={(e) => handleNav("privacy", e)}
      >
        Read Privacy Policy
      </a>
      <a
        class="btn-white-ghost"
        href="https://github.com/ADJ189/compressz"
        target="_blank"
        rel="noopener"
      >
        View Source Code ↗
      </a>
    </div>
  </div>

  <!-- Progressive-enhancement settings quick link -->
  <div class="cz-wb-panel__head cz-wb-quick-settings">
    <button type="button" data-nav="settings" onclick={(e) => handleNav("settings", e)}>Settings</button>
  </div>
</div>

<style>
  .home-tools-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.75rem 1rem;
  }
</style>
