<script lang="ts">
  import {
    COLOR_SCHEME_META,
    getThemePreference,
    setColorScheme,
    setThemePreference,
    type ColorScheme,
    type ThemePreference,
  } from "../lib/theme";
  import { getSettings, onSettingsChange, updateSettings, type NavLayout, type NavSide } from "../lib/settings";
  import BrandMark from "./BrandMark.svelte";
  import MacIcon from "./MacIcon.svelte";

  interface Props {
    open: boolean;
    colorScheme: ColorScheme;
    effectsEnabled: boolean;
    onClose: () => void;
    onOpenSettings: () => void;
  }

  let { open, colorScheme, effectsEnabled, onClose, onOpenSettings }: Props = $props();

  let themePref = $state<ThemePreference>(getThemePreference());
  let navLayout = $state<NavLayout>(getSettings().appearance.navLayout);
  let navSide = $state<NavSide>(getSettings().appearance.navSide);
  let navCollapsed = $state<boolean>(getSettings().appearance.navCollapsed);

  function syncAppearanceFromSettings() {
    const app = getSettings().appearance;
    navLayout = app.navLayout;
    navSide = app.navSide;
    navCollapsed = app.navCollapsed;
  }

  $effect(() => {
    if (open) {
      themePref = getThemePreference();
      syncAppearanceFromSettings();
    }
  });

  $effect(() => {
    const unsub = onSettingsChange(() => {
      syncAppearanceFromSettings();
    });
    return unsub;
  });

  function pickTheme(next: ThemePreference) {
    themePref = next;
    setThemePreference(next);
  }

  function pickScheme(next: ColorScheme) {
    setColorScheme(next);
  }

  function toggleLayout() {
    let next: NavLayout = "horizontal";
    updateSettings((s) => {
      next = s.appearance.navLayout === "vertical" ? "horizontal" : "vertical";
      s.appearance.navLayout = next;
    });
    navLayout = next;
  }

  function toggleSide() {
    let next: NavSide = "left";
    updateSettings((s) => {
      next = s.appearance.navSide === "left" ? "right" : "left";
      s.appearance.navSide = next;
    });
    navSide = next;
  }

  function toggleCollapse() {
    let next = false;
    updateSettings((s) => {
      next = !s.appearance.navCollapsed;
      s.appearance.navCollapsed = next;
    });
    navCollapsed = next;
  }

  function handleKeydown(e: KeyboardEvent) {
    if (open && e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open}
  <div class="cz-qa-backdrop" role="presentation" onclick={onClose}></div>
  <div class="cz-qa-popover" role="dialog" aria-label="Quick appearance controls">
    <div class="cz-qa-header">
      <span class="cz-qa-title">Quick Appearance</span>
      <button type="button" class="cz-qa-close" aria-label="Close appearance menu" onclick={onClose}>
        <MacIcon name="close" size={14} />
      </button>
    </div>

    <div class="cz-qa-seg" role="group" aria-label="Color mode">
      <button type="button" class={themePref === "system" ? "is-active" : ""} aria-pressed={themePref === "system"} onclick={() => pickTheme("system")}>System</button>
      <button type="button" class={themePref === "light" ? "is-active" : ""} aria-pressed={themePref === "light"} onclick={() => pickTheme("light")}>Light</button>
      <button type="button" class={themePref === "dark" ? "is-active" : ""} aria-pressed={themePref === "dark"} onclick={() => pickTheme("dark")}>Dark</button>
    </div>

    <div class="cz-qa-schemes" role="group" aria-label="Quick theme swatches">
      {#each COLOR_SCHEME_META as meta (meta.id)}
        <button
          type="button"
          class="cz-qa-swatch-btn {colorScheme === meta.id ? 'is-active' : ''}"
          title={meta.label}
          aria-pressed={colorScheme === meta.id}
          onclick={() => pickScheme(meta.id)}
        >
          <BrandMark size={18} scheme={meta.id} effects={effectsEnabled} decorative />
          <span>{meta.label}</span>
        </button>
      {/each}
    </div>

    <div class="cz-qa-row">
      <button type="button" class="cz-qa-mini-btn" onclick={toggleLayout}>
        {navLayout === "vertical" ? "Top Tabs" : "Vertical Rail"}
      </button>
      {#if navLayout === "vertical"}
        <button type="button" class="cz-qa-mini-btn" onclick={toggleSide}>
          Side: {navSide === "left" ? "Left" : "Right"}
        </button>
        <button type="button" class="cz-qa-mini-btn" onclick={toggleCollapse}>
          {navCollapsed ? "Expand" : "Rail"}
        </button>
      {/if}
    </div>

    <button
      type="button"
      class="cz-qa-link"
      onclick={() => {
        onClose();
        onOpenSettings();
      }}
    >
      All appearance settings…
    </button>
  </div>
{/if}

<style>
  .cz-qa-backdrop {
    position: fixed;
    inset: 0;
    z-index: 440;
  }
  .cz-qa-popover {
    position: fixed;
    left: 14px;
    bottom: 62px;
    width: min(286px, calc(100vw - 28px));
    z-index: 450;
    padding: 0.75rem;
    border-radius: var(--r-card, 14px);
    background: var(--material-elevated, var(--surface));
    border: 1px solid var(--border-mid);
    box-shadow: var(--shadow-lg);
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }
  :global(:root[data-nav-side="right"]) .cz-qa-popover {
    left: auto;
    right: 14px;
  }
  .cz-qa-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .cz-qa-title {
    font-size: 0.8rem;
    font-weight: 700;
    color: var(--text);
  }
  .cz-qa-close {
    border: none;
    background: transparent;
    color: var(--text-3);
    cursor: pointer;
    padding: 4px;
    border-radius: var(--r-badge, 8px);
  }
  .cz-qa-seg {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 2px;
    padding: 3px;
    background: var(--bg2);
    border: 1px solid var(--border);
    border-radius: var(--r-control, 10px);
  }
  .cz-qa-seg button {
    border: none;
    background: transparent;
    color: var(--text-3);
    font-size: 0.74rem;
    font-weight: 600;
    min-height: 30px;
    border-radius: calc(var(--r-control, 10px) - 2px);
    cursor: pointer;
  }
  .cz-qa-seg button.is-active {
    background: var(--surface);
    color: var(--accent-ink, var(--accent));
    box-shadow: var(--shadow-xs);
  }
  .cz-qa-schemes {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.35rem;
  }
  .cz-qa-swatch-btn {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.4rem 0.5rem;
    min-height: 36px;
    border-radius: var(--r-control, 8px);
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-2);
    font-size: 0.74rem;
    font-weight: 600;
    cursor: pointer;
    overflow: hidden;
    white-space: nowrap;
  }
  .cz-qa-swatch-btn.is-active {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent-ink, var(--accent));
  }
  .cz-qa-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
  }
  .cz-qa-mini-btn {
    flex: 1 1 auto;
    min-height: 32px;
    padding: 0.25rem 0.5rem;
    border-radius: var(--r-control, 8px);
    border: 1px solid var(--border);
    background: var(--surface2);
    color: var(--text-2);
    font-size: 0.72rem;
    font-weight: 600;
    cursor: pointer;
  }
  .cz-qa-link {
    border: none;
    background: transparent;
    color: var(--accent-ink, var(--accent));
    font-size: 0.74rem;
    font-weight: 600;
    cursor: pointer;
    padding: 0.2rem 0;
    text-align: center;
  }
</style>
