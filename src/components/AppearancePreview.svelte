<script lang="ts">
  import { SCHEME_LABELS, type ColorScheme } from "../lib/theme";
  import type { NavLayout, NavSide, WorkspaceWidth } from "../lib/settings";

  interface Props {
    theme: "light" | "dark";
    colorScheme: ColorScheme;
    density: "comfortable" | "compact";
    reduceTransparency: boolean;
    highContrastAccents: boolean;
    workspaceWidth?: WorkspaceWidth;
    navLayout?: NavLayout;
    navSide?: NavSide;
    navCollapsed?: boolean;
  }

  let {
    theme,
    colorScheme,
    density,
    reduceTransparency,
    highContrastAccents,
    workspaceWidth = "standard",
    navLayout = "horizontal",
    navSide = "left",
    navCollapsed = false,
  }: Props = $props();

  const schemeLabel = $derived(SCHEME_LABELS[colorScheme]);

  const widthLabel = $derived(
    workspaceWidth === "fullscreen"
      ? "Full Screen"
      : workspaceWidth === "wide"
        ? "Wide"
        : "Standard",
  );
</script>

<div
  class="cz-preview-mock"
  class:is-vertical={navLayout === "vertical"}
  class:is-right={navLayout === "vertical" && navSide === "right"}
  class:is-collapsed={navLayout === "vertical" && navCollapsed}
  data-testid="appearance-preview"
  data-theme={theme}
  data-color-scheme={colorScheme}
  data-nav-layout={navLayout}
  data-density={density}
  data-reduce-transparency={reduceTransparency ? "true" : "false"}
  data-high-contrast={highContrastAccents ? "true" : "false"}
  aria-hidden="true"
>
  <div class="cz-pm-frame">
    <div class="cz-pm-chrome">
      <div class="cz-pm-brand">
        <span class="cz-pm-logo"></span>
        <span class="cz-pm-title">CompressZ</span>
      </div>
      <div class="cz-pm-pills">
        <span class="cz-pm-pill is-active">Home</span>
        <span class="cz-pm-pill">PDF</span>
        <span class="cz-pm-pill">Convert</span>
      </div>
    </div>

    <div class="cz-pm-body">
      <div class="cz-pm-drop">
        <span class="cz-pm-drop-icon"></span>
        <div class="cz-pm-drop-lines">
          <span class="cz-pm-line cz-pm-line-strong"></span>
          <span class="cz-pm-line cz-pm-line-sub"></span>
        </div>
        <span class="cz-pm-cta">Compress</span>
      </div>

      <div class="cz-pm-cards">
        <div class="cz-pm-card is-selected">
          <span class="cz-pm-swatch"></span>
          <span class="cz-pm-line"></span>
        </div>
        <div class="cz-pm-card">
          <span class="cz-pm-swatch is-muted"></span>
          <span class="cz-pm-line"></span>
        </div>
        <div class="cz-pm-card">
          <span class="cz-pm-swatch is-muted"></span>
          <span class="cz-pm-line"></span>
        </div>
      </div>
    </div>
  </div>

  <div class="cz-pm-footer">
    <span>{theme === "dark" ? "Dark" : "Light"} · {schemeLabel}</span>
    <span>{navLayout === "vertical" ? (navCollapsed ? "Rail" : "Sidebar") : "Top Tabs"} · {widthLabel}</span>
  </div>
</div>

<style>
  .cz-preview-mock {
    display: flex;
    flex-direction: column;
    aspect-ratio: 16 / 10;
    width: 100%;
    overflow: hidden;
    border-radius: var(--r, 16px);
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--text);
    box-shadow: var(--shadow-sm);
    font-size: 10px;
    user-select: none;
  }
  .cz-preview-mock[data-theme="light"] {
    --bg: #f4f4f2;
    --bg2: #ebebe8;
    --surface: #ffffff;
    --surface2: #f9f9f7;
    --material-chrome: rgba(255, 255, 255, 0.78);
    --border: #e0e0da;
    --border-strong: #b0b0a8;
    --text: #18181b;
    --text-3: #68686f;
  }
  .cz-preview-mock[data-theme="dark"] {
    --bg: #0c0c0f;
    --bg2: #111115;
    --surface: #141418;
    --surface2: #1c1c22;
    --material-chrome: rgba(20, 20, 26, 0.78);
    --border: #21212a;
    --border-strong: #3a3a48;
    --text: #fafafa;
    --text-3: #a1a1aa;
  }
  .cz-pm-frame {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .cz-preview-mock.is-vertical .cz-pm-frame {
    flex-direction: row;
  }
  .cz-preview-mock.is-vertical.is-right .cz-pm-frame {
    flex-direction: row-reverse;
  }
  .cz-preview-mock.is-vertical .cz-pm-chrome {
    flex-direction: column;
    align-items: stretch;
    justify-content: flex-start;
    width: 28%;
    border-bottom: none;
    border-right: 1px solid var(--border);
    gap: 0.7em;
  }
  .cz-preview-mock.is-vertical.is-right .cz-pm-chrome {
    border-right: none;
    border-left: 1px solid var(--border);
  }
  .cz-preview-mock.is-vertical.is-collapsed .cz-pm-chrome {
    width: 14%;
    align-items: center;
    padding: 0.55em 0.25em;
  }
  .cz-preview-mock.is-vertical.is-collapsed .cz-pm-title {
    display: none;
  }
  .cz-preview-mock.is-vertical .cz-pm-pills {
    flex-direction: column;
    align-items: stretch;
  }
  .cz-preview-mock.is-vertical.is-collapsed .cz-pm-pill {
    font-size: 0;
    width: 14px;
    height: 14px;
    padding: 0;
    margin: 0 auto;
    border-radius: 4px;
    background: var(--border-mid);
  }
  .cz-preview-mock.is-vertical.is-collapsed .cz-pm-pill.is-active {
    background: var(--accent);
  }
  .cz-preview-mock[data-color-scheme="christmas"] .cz-pm-chrome {
    border-bottom-color: #b91c1c;
  }
  .cz-preview-mock[data-color-scheme="retro"] {
    border-radius: 3px;
  }
  .cz-preview-mock[data-color-scheme="arcade"] {
    border-radius: 6px;
    border-width: 2px;
    border-color: var(--accent);
  }
  .cz-preview-mock[data-high-contrast="true"] {
    --border: var(--border-strong);
  }
  .cz-pm-chrome {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.6em;
    padding: 0.65em 0.85em;
    background: var(--material-chrome);
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
    border-bottom: 1px solid var(--border);
  }
  .cz-preview-mock[data-reduce-transparency="true"] .cz-pm-chrome {
    background: var(--surface);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  .cz-pm-brand {
    display: flex;
    align-items: center;
    gap: 0.45em;
  }
  .cz-pm-logo {
    width: 1.25em;
    height: 1.25em;
    border-radius: 0.35em;
    background: var(--accent);
    display: block;
  }
  .cz-pm-title {
    font-family: var(--display);
    font-weight: 700;
    font-size: 0.95em;
    letter-spacing: -0.02em;
  }
  .cz-pm-pills {
    display: flex;
    align-items: center;
    gap: 0.3em;
  }
  .cz-pm-pill {
    padding: 0.25em 0.55em;
    border-radius: 999px;
    font-size: 0.78em;
    font-weight: 600;
    color: var(--text-3);
  }
  .cz-pm-pill.is-active {
    background: var(--accent-soft);
    color: var(--accent-ink, var(--accent));
    border: 1px solid var(--accent-glow);
  }
  .cz-preview-mock[data-high-contrast="true"] .cz-pm-pill.is-active {
    border-color: var(--accent);
  }
  .cz-pm-body {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 0.7em;
    padding: 0.85em;
  }
  .cz-preview-mock[data-density="compact"] .cz-pm-body {
    gap: 0.45em;
    padding: 0.6em;
  }
  .cz-pm-drop {
    display: flex;
    align-items: center;
    gap: 0.65em;
    padding: 0.75em 0.85em;
    border-radius: 0.75em;
    background: var(--surface);
    border: 1px dashed var(--accent);
  }
  .cz-preview-mock[data-density="compact"] .cz-pm-drop {
    padding: 0.52em 0.7em;
  }
  .cz-pm-drop-icon {
    width: 1.8em;
    height: 1.8em;
    border-radius: 0.5em;
    background: var(--accent-soft);
    border: 1px solid var(--accent-glow);
    flex-shrink: 0;
  }
  .cz-pm-drop-lines {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 0.35em;
  }
  .cz-pm-line {
    display: block;
    height: 0.48em;
    width: 72%;
    border-radius: 999px;
    background: var(--border-strong);
    opacity: 0.55;
  }
  .cz-pm-line-strong {
    width: 58%;
    background: var(--text);
    opacity: 0.78;
  }
  .cz-pm-line-sub {
    width: 82%;
    height: 0.4em;
    opacity: 0.45;
  }
  .cz-pm-cta {
    padding: 0.38em 0.75em;
    border-radius: 999px;
    background: var(--accent);
    color: var(--accent-fg, #ffffff);
    font-weight: 700;
    font-size: 0.8em;
    flex-shrink: 0;
  }
  .cz-pm-cards {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 0.55em;
  }
  .cz-pm-card {
    display: flex;
    flex-direction: column;
    gap: 0.5em;
    padding: 0.65em;
    border-radius: 0.65em;
    background: var(--surface);
    border: 1px solid var(--border);
  }
  .cz-preview-mock[data-density="compact"] .cz-pm-card {
    padding: 0.45em;
  }
  .cz-pm-card.is-selected {
    border-color: var(--accent);
    background: var(--surface2);
  }
  .cz-pm-swatch {
    width: 1.35em;
    height: 1.35em;
    border-radius: 0.4em;
    background: var(--accent);
  }
  .cz-pm-swatch.is-muted {
    background: var(--bg2);
    border: 1px solid var(--border);
  }
  .cz-pm-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.4em 0.85em;
    border-top: 1px solid var(--border);
    background: var(--surface2);
    font-size: 0.76em;
    color: var(--text-3);
    font-family: var(--mono);
  }
</style>
