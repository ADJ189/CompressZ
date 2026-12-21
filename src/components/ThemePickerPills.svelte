<script lang="ts">
  import { COLOR_SCHEME_META, schemeHasEffects, type ColorScheme } from "../lib/theme";
  import { THEME_PERSONAS } from "../lib/themePersona";
  import BrandMark from "./BrandMark.svelte";
  import MacIcon from "./MacIcon.svelte";

  interface Props {
    colorScheme: ColorScheme;
    effectsEnabled: boolean;
    onSelect: (scheme: ColorScheme) => void;
    onReplayIntro?: () => void;
    onOpenWinver?: () => void;
  }

  let {
    colorScheme,
    effectsEnabled,
    onSelect,
    onReplayIntro,
    onOpenWinver,
  }: Props = $props();

  let activeFilter = $state<"all" | "classic" | "themed">("all");

  const visibleSchemes = $derived(
    COLOR_SCHEME_META.filter((m) => {
      if (activeFilter === "all") return true;
      return THEME_PERSONAS[m.id].group === activeFilter;
    }),
  );

  const activePersona = $derived(THEME_PERSONAS[colorScheme]);
</script>

<div class="cz-theme-picker-card">
  <div class="cz-tp-head">
    <div class="cz-tp-title-wrap">
      <span class="cz-tp-label">Themes &amp; Color Schemes</span>
      <span class="cz-tp-active-pill">
        <span class="cz-tp-dot" style="background: {COLOR_SCHEME_META.find((m) => m.id === colorScheme)?.swatch};" aria-hidden="true"></span>
        {activePersona.settingsBadge}
      </span>
    </div>

    <div class="cz-tp-filter-pills" role="tablist" aria-label="Filter themes">
      <button
        type="button"
        role="tab"
        aria-selected={activeFilter === "all"}
        class="cz-tp-filter-btn {activeFilter === 'all' ? 'is-active' : ''}"
        onclick={() => (activeFilter = "all")}
      >
        All (7)
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeFilter === "classic"}
        class="cz-tp-filter-btn {activeFilter === 'classic' ? 'is-active' : ''}"
        onclick={() => (activeFilter = "classic")}
      >
        Classic
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeFilter === "themed"}
        class="cz-tp-filter-btn {activeFilter === 'themed' ? 'is-active' : ''}"
        onclick={() => (activeFilter = "themed")}
      >
        Seasonal &amp; FX
      </button>
    </div>
  </div>

  <div class="cz-tp-grid" role="group" aria-label="Color scheme selection">
    {#each visibleSchemes as meta (meta.id)}
      {@const persona = THEME_PERSONAS[meta.id]}
      {@const selected = colorScheme === meta.id}
      <button
        type="button"
        class="cz-tp-pill {selected ? 'is-active' : ''}"
        aria-pressed={selected ? "true" : "false"}
        title={meta.hint}
        data-scheme-option={meta.id}
        onclick={() => onSelect(meta.id)}
      >
        <div class="cz-tp-pill-top">
          <BrandMark size={22} scheme={meta.id} effects={effectsEnabled} decorative />
          <div class="cz-tp-pill-copy">
            <span class="cz-tp-pill-name">{meta.label}</span>
            <span class="cz-tp-pill-sub">{persona.shortSubtitle}</span>
          </div>
          {#if selected}
            <span class="cz-tp-check" aria-hidden="true">
              <MacIcon name="check" size={12} strokeWidth={2.8} />
            </span>
          {/if}
        </div>
        <div class="cz-tp-pill-meta">
          <span class="cz-tp-swatch-bar" style="background: {meta.swatch};" aria-hidden="true"></span>
          {#if meta.seasonal}
            <span class="cz-tp-tag is-seasonal">Seasonal</span>
          {:else if schemeHasEffects(meta.id)}
            <span class="cz-tp-tag">FX</span>
          {:else}
            <span class="cz-tp-tag is-muted">{persona.settingsBadge}</span>
          {/if}
        </div>
      </button>
    {/each}
  </div>

  <div class="cz-tp-footer">
    <span class="cz-tp-hint">{activePersona.easterEggHint}</span>
    <div class="cz-tp-actions">
      {#if activePersona.hasBootIntro && onReplayIntro}
        <button
          type="button"
          class="cz-tp-action-pill"
          onclick={onReplayIntro}
        >
          <MacIcon name="play" size={11} />
          Replay intro
        </button>
      {/if}
      {#if colorScheme === "retro" && onOpenWinver}
        <button
          type="button"
          class="cz-tp-action-pill"
          onclick={onOpenWinver}
        >
          <MacIcon name="info" size={11} />
          winver
        </button>
      {/if}
    </div>
  </div>
</div>

<style>
  .cz-theme-picker-card {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 0.85rem;
    border-radius: var(--r-card, 14px);
    background: var(--surface2);
    border: 1px solid var(--border);
    box-shadow: var(--shadow-xs);
    width: 100%;
    min-width: 0;
  }
  .cz-tp-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }
  .cz-tp-title-wrap {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
  }
  .cz-tp-label {
    font-size: 0.88rem;
    font-weight: 700;
    color: var(--text);
  }
  .cz-tp-active-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.14rem 0.5rem;
    border-radius: var(--r-badge, 9999px);
    background: var(--surface);
    border: 1px solid var(--border);
    font-size: 0.7rem;
    font-weight: 700;
    color: var(--text-2);
    white-space: nowrap;
  }
  .cz-tp-dot {
    width: 7px;
    height: 7px;
    border-radius: 9999px;
  }
  .cz-tp-filter-pills {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 3px;
    border-radius: var(--r-control, 9999px);
    background: var(--bg2);
    border: 1px solid var(--border);
    max-width: 100%;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .cz-tp-filter-pills::-webkit-scrollbar {
    display: none;
  }
  .cz-tp-filter-btn {
    border: none;
    background: transparent;
    color: var(--text-3);
    font-size: 0.74rem;
    font-weight: 600;
    padding: 0.28rem 0.62rem;
    border-radius: calc(var(--r-control, 10px) - 2px);
    cursor: pointer;
    white-space: nowrap;
    min-height: 28px;
    transition: background-color var(--t), color var(--t);
  }
  .cz-tp-filter-btn.is-active {
    background: var(--surface);
    color: var(--accent-ink, var(--accent));
    box-shadow: var(--shadow-xs);
  }
  .cz-tp-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(146px, 1fr));
    gap: 0.55rem;
    width: 100%;
  }
  .cz-tp-pill {
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    gap: 0.55rem;
    padding: 0.68rem 0.72rem 0.6rem;
    border-radius: var(--r-control, 12px);
    background: var(--surface);
    border: 1.5px solid var(--border);
    color: var(--text);
    text-align: left;
    cursor: pointer;
    min-width: 0;
    min-height: 68px;
    box-shadow: var(--shadow-xs);
    transition: border-color var(--t), background-color var(--t), transform var(--t);
  }
  .cz-tp-pill:hover {
    border-color: var(--border-strong, var(--accent));
  }
  .cz-tp-pill.is-active {
    border-color: var(--accent);
    background: var(--accent-soft);
    box-shadow: 0 0 0 1px color-mix(in oklab, var(--accent) 45%, transparent), var(--shadow-xs);
  }
  .cz-tp-pill-top {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    min-width: 0;
  }
  .cz-tp-pill-copy {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1;
    gap: 0.08rem;
  }
  .cz-tp-pill-name {
    font-size: 0.82rem;
    font-weight: 700;
    color: var(--text);
    line-height: 1.2;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cz-tp-pill-sub {
    font-size: 0.69rem;
    color: var(--text-3);
    line-height: 1.2;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cz-tp-check {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 18px;
    height: 18px;
    border-radius: var(--r-badge, 9999px);
    background: var(--accent-solid, var(--accent));
    color: var(--accent-solid-fg, #fff);
    flex-shrink: 0;
  }
  .cz-tp-pill-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.4rem;
  }
  .cz-tp-swatch-bar {
    height: 5px;
    flex: 1;
    border-radius: var(--r-badge, 9999px);
    opacity: 0.9;
  }
  .cz-tp-tag {
    font-size: 0.64rem;
    font-weight: 700;
    letter-spacing: 0.03em;
    text-transform: uppercase;
    padding: 0.1rem 0.36rem;
    border-radius: var(--r-badge, 4px);
    background: var(--accent-soft);
    color: var(--accent-ink, var(--accent));
    border: 1px solid color-mix(in oklab, var(--accent) 28%, transparent);
    white-space: nowrap;
    flex-shrink: 0;
  }
  .cz-tp-tag.is-seasonal {
    background: rgba(185, 28, 28, 0.12);
    color: #b91c1c;
    border-color: rgba(185, 28, 28, 0.32);
  }
  :global(:root[data-theme="dark"]) .cz-tp-tag.is-seasonal {
    background: rgba(248, 113, 113, 0.16);
    color: #fca5a5;
    border-color: rgba(248, 113, 113, 0.38);
  }
  .cz-tp-tag.is-muted {
    background: var(--surface2);
    color: var(--text-3);
    border-color: var(--border);
  }
  .cz-tp-footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding-top: 0.45rem;
    border-top: 1px dashed var(--border);
  }
  .cz-tp-hint {
    font-size: 0.74rem;
    color: var(--text-3);
    line-height: 1.35;
    flex: 1 1 180px;
  }
  .cz-tp-actions {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    flex-shrink: 0;
  }
  .cz-tp-action-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.28rem 0.62rem;
    min-height: 30px;
    border-radius: var(--r-chip, 9999px);
    background: var(--surface);
    color: var(--text-2);
    border: 1px solid var(--border);
    font-size: 0.73rem;
    font-weight: 600;
    cursor: pointer;
  }
  .cz-tp-action-pill:hover {
    color: var(--accent-ink, var(--accent));
    border-color: var(--accent);
  }
  @media (max-width: 520px) {
    .cz-tp-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.5rem;
    }
    .cz-tp-filter-btn {
      min-height: 36px;
      padding: 0.3rem 0.6rem;
    }
    .cz-tp-pill {
      min-height: 70px;
      padding: 0.6rem 0.58rem;
    }
    .cz-tp-action-pill {
      min-height: 36px;
    }
  }
</style>
