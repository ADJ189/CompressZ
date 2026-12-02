<script lang="ts">
  import Header from "./Header.svelte";
  import Navigation from "./Navigation.svelte";
  import ToolsDialog from "./ToolsDialog.svelte";
  import SettingsDialog from "./SettingsDialog.svelte";
  import MacIcon from "../components/MacIcon.svelte";
  import { currentRoute } from "../store";
  import { navigate } from "../router";
  import Home from "../routes/Home.svelte";

  const lazyImages = () => import("../routes/Images.svelte");
  const lazyPdf = () => import("../routes/Pdf.svelte");
  const lazyVideo = () => import("../routes/Video.svelte");
  const lazyAudio = () => import("../routes/Audio.svelte");
  const lazyGif = () => import("../routes/Gif.svelte");
  const lazyOcr = () => import("../routes/Ocr.svelte");
  const lazyMergePdf = () => import("../routes/MergePdf.svelte");
  const lazyImagesToPdf = () => import("../routes/ImagesToPdf.svelte");
  const lazyConvert = () => import("../routes/Convert.svelte");
  const lazyPdfMarkdown = () => import("../routes/PdfMarkdown.svelte");
  const lazyAbout = () => import("../routes/About.svelte");
  const lazyDocs = () => import("../routes/Docs.svelte");
  const lazyPrivacy = () => import("../routes/Privacy.svelte");
  const lazySettings = () => import("../routes/Settings.svelte");
  const lazyPdfSuite = () => import("../routes/PdfSuite.svelte");
  const lazyArchives = () => import("../routes/Archives.svelte");
  const lazyVault = () => import("../routes/Vault.svelte");

  let activeRoute = $state("");
  let routeRetryNonce = $state(0);
  let toolsOpen = $state(false);
  let settingsOpen = $state(false);
  let settingsReturnFocusEl = $state<HTMLElement | null>(null);

  type LazyRouteLoader = () => Promise<{ default: any }>;

  function getLazyRouteLoader(current: string): LazyRouteLoader | null {
    if (current === "compress/images") return lazyImages;
    if (current === "compress/pdf") return lazyPdf;
    if (current === "compress/video") return lazyVideo;
    if (current === "compress/audio") return lazyAudio;
    if (current === "compress/gif") return lazyGif;
    if (current === "compress/ocr") return lazyOcr;
    if (current === "compress/merge-pdf") return lazyMergePdf;
    if (current === "compress/images-to-pdf") return lazyImagesToPdf;
    if (current === "convert") return lazyConvert;
    if (current === "convert/pdf-markdown") return lazyPdfMarkdown;
    if (current === "tools/archives" || current === "archives") return lazyArchives;
    if (current === "tools/vault" || current === "vault") return lazyVault;
    if (current === "about") return lazyAbout;
    if (current === "docs") return lazyDocs;
    if (current === "privacy") return lazyPrivacy;
    if (current === "settings") return lazySettings;
    if (
      current === "pdf" ||
      current.startsWith("pdf/") ||
      current.startsWith("pdf-suite/") ||
      current === "pdf-suite"
    ) {
      return lazyPdfSuite;
    }
    return null;
  }

  const activeLazyPromise = $derived.by(() => {
    void routeRetryNonce;
    // Keep explicit route checks legible for static route-exposure assertions
    const loader =
      activeRoute === "tools/archives"
        ? lazyArchives
        : activeRoute === "tools/vault"
          ? lazyVault
          : getLazyRouteLoader(activeRoute);
    return loader ? loader() : null;
  });

  function openSettings(opener?: HTMLElement | null) {
    toolsOpen = false;
    settingsReturnFocusEl =
      opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    settingsOpen = true;
  }

  $effect(() => {
    const unsub = currentRoute.subscribe((r) => {
      if (r === "settings") {
        openSettings();
        history.replaceState({}, "", import.meta.env.BASE_URL || "/");
        activeRoute = "";
        return;
      }
      activeRoute = r;
      window.scrollTo(0, 0);
    });
    return unsub;
  });
</script>

<div class="cz-shell">
  <a class="cz-skip-link" href="#page-view">Skip to content</a>
  <Header
    onOpenTools={() => (toolsOpen = true)}
    onOpenSettings={openSettings}
  />

  <Navigation />

  <main id="page-view" class="cz-main-outlet">
    {#if activeRoute === "" || activeRoute === "home"}
      <Home />
    {:else if activeLazyPromise}
      {#await activeLazyPromise}
        <div class="cz-route-loading" role="status" aria-live="polite">Loading tool…</div>
      {:then mod}
        <mod.default />
      {:catch err}
        <div class="cz-route-error" role="alert">
          <h2>Failed to load tool</h2>
          <p>{err instanceof Error ? err.message : "Could not load this page module. Check your connection and try again."}</p>
          <div class="cz-route-error-actions">
            <button
              type="button"
              class="cz-btn cz-btn-primary cz-btn-sm cz-btn-pill"
              onclick={() => (routeRetryNonce += 1)}
            >
              Retry
            </button>
            <button
              type="button"
              class="cz-btn cz-btn-ghost cz-btn-sm cz-btn-pill"
              onclick={() => window.location.reload()}
            >
              Reload page
            </button>
          </div>
        </div>
      {/await}
    {:else}
      <Home />
    {/if}
  </main>

  <footer class="cz-footer">
    <div class="cz-footer-inner">
      <div class="cz-footer-left">
        <span class="cz-footer-brand">CompressZ</span>
        <span class="cz-footer-copy">All file processing remains local to your browser.</span>
      </div>
      <div class="cz-footer-links">
        <a href="/about" data-nav="about" onclick={(e) => { e.preventDefault(); navigate("about"); }}>About</a>
        <a href="/docs" data-nav="docs" onclick={(e) => { e.preventDefault(); navigate("docs"); }}>Docs</a>
        <a href="/privacy" data-nav="privacy" onclick={(e) => { e.preventDefault(); navigate("privacy"); }}>Privacy</a>
        <a href="https://github.com/ADJ189/compressz" target="_blank" rel="noopener noreferrer">GitHub</a>
      </div>
    </div>
  </footer>

  <ToolsDialog open={toolsOpen} onClose={() => (toolsOpen = false)} />
  <SettingsDialog
    open={settingsOpen}
    returnFocusTo={settingsReturnFocusEl}
    onClose={() => (settingsOpen = false)}
  />

  <!-- Mobile Bottom Navigation Dock (visible only on <=768px) -->
  <nav class="cz-mobile-dock" aria-label="Mobile quick navigation">
    <button
      type="button"
      class="cz-dock-item {activeRoute === '' || activeRoute === 'home' ? 'is-active' : ''}"
      aria-label="Home"
      onclick={() => { toolsOpen = false; settingsOpen = false; navigate(""); }}
    >
      <MacIcon name="home" size={18} />
      <span>Home</span>
    </button>
    <button
      type="button"
      class="cz-dock-item {toolsOpen ? 'is-active' : ''}"
      aria-label="All tools"
      onclick={() => { settingsOpen = false; toolsOpen = true; }}
    >
      <MacIcon name="tools" size={18} />
      <span>Tools</span>
    </button>
    <button
      type="button"
      class="cz-dock-item {activeRoute === 'pdf' || activeRoute.startsWith('pdf/') || activeRoute === 'compress/pdf' ? 'is-active' : ''}"
      aria-label="PDF Suite"
      onclick={() => { toolsOpen = false; settingsOpen = false; navigate("pdf"); }}
    >
      <MacIcon name="pdf" size={18} />
      <span>PDF</span>
    </button>
    <button
      type="button"
      class="cz-dock-item {activeRoute === 'convert' || activeRoute.startsWith('convert/') ? 'is-active' : ''}"
      aria-label="Convert"
      onclick={() => { toolsOpen = false; settingsOpen = false; navigate("convert"); }}
    >
      <MacIcon name="convert" size={18} />
      <span>Convert</span>
    </button>
    <button
      type="button"
      class="cz-dock-item {settingsOpen ? 'is-active' : ''}"
      aria-label="Settings"
      onclick={(e) => openSettings(e.currentTarget)}
    >
      <MacIcon name="settings" size={18} />
      <span>Settings</span>
    </button>
  </nav>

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
  .cz-skip-link {
    position: absolute;
    left: -9999px;
    top: 0;
    z-index: 9999;
    padding: 0.5rem 0.9rem;
    background: var(--accent);
    color: #fff;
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
  .cz-route-loading {
    max-width: 640px;
    margin: 3rem auto;
    padding: 1.25rem;
    text-align: center;
    color: var(--text-3);
    font-size: 0.9rem;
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
    max-width: 1060px;
    margin: 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 1rem;
    font-size: 0.84rem;
  }
  .cz-footer-left {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }
  .cz-footer-brand {
    font-family: var(--display);
    font-weight: 700;
    color: var(--text);
  }
  .cz-footer-copy {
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
  }
  .cz-footer-links a:hover {
    color: var(--accent-ink, var(--accent));
  }
  .cz-mobile-dock {
    display: none;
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
  @media (max-width: 768px) {
    .cz-footer {
      padding: 1.25rem 1rem calc(5.25rem + env(safe-area-inset-bottom, 0px));
    }
    .cz-footer-left {
      flex-direction: column;
      align-items: flex-start;
      gap: 0.25rem;
    }
    .cz-mobile-dock {
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      z-index: 150;
      display: grid;
      grid-template-columns: repeat(5, 1fr);
      align-items: stretch;
      background: var(--material-chrome, var(--surface));
      backdrop-filter: blur(var(--chrome-blur, 20px)) saturate(180%);
      -webkit-backdrop-filter: blur(var(--chrome-blur, 20px)) saturate(180%);
      border-top: 1px solid var(--border);
      padding: 0.3rem max(0.25rem, env(safe-area-inset-right, 0px)) calc(0.3rem + env(safe-area-inset-bottom, 0px)) max(0.25rem, env(safe-area-inset-left, 0px));
      box-shadow: 0 -4px 20px rgba(0, 0, 0, 0.08);
    }
    .cz-dock-item {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 0.18rem;
      min-height: 46px;
      padding: 0.2rem 0.15rem;
      border-radius: var(--r-sm);
      color: var(--text-3);
      font-size: 0.68rem;
      font-weight: 600;
      background: transparent;
      border: none;
      cursor: pointer;
      -webkit-tap-highlight-color: transparent;
      transition: color var(--t), background-color var(--t);
    }
    .cz-dock-item.is-active {
      color: var(--accent-ink, var(--accent));
      background: var(--accent-soft);
    }
    .cz-toast-container {
      bottom: calc(74px + env(safe-area-inset-bottom, 0px));
      left: max(0.75rem, env(safe-area-inset-left, 0px));
      right: max(0.75rem, env(safe-area-inset-right, 0px));
    }
  }
</style>
