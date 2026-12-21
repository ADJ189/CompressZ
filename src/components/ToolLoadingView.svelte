<script lang="ts">
  import { onMount } from "svelte";
  import MacIcon from "./MacIcon.svelte";
  import { getRouteLoadingMeta } from "../lib/toolRegistry";
  import { subscribeEngineWarmup, type EngineWarmupState } from "../lib/engineWarmup";

  interface Props {
    route: string;
  }

  let { route }: Props = $props();

  const meta = $derived(getRouteLoadingMeta(route));
  let showSlowHint = $state(false);
  let warmup = $state<EngineWarmupState | null>(null);

  onMount(() => {
    const slowTimer = setTimeout(() => {
      showSlowHint = true;
    }, 2400);
    const unsubWarmup = subscribeEngineWarmup((next) => {
      warmup = next;
    });
    return () => {
      clearTimeout(slowTimer);
      unsubWarmup();
    };
  });
</script>

<div
  class="cz-loading-shell"
  role="status"
  aria-live="polite"
  aria-label="Loading {meta.name}"
>
  <!-- Apple / Limusic hairline top route progress beam -->
  <div class="cz-loading-beam" aria-hidden="true">
    <div class="cz-loading-beam-fill"></div>
  </div>

  <!-- Tool Identity Pill (Metrolist + macOS squircle polish) -->
  <div class="cz-loading-pill">
    <div class="cz-loading-squircle" aria-hidden="true">
      <MacIcon name={meta.iconName} variant="squircle" squircleSize={34} />
    </div>
    <div class="cz-loading-copy">
      <span class="cz-loading-title">Opening {meta.name}…</span>
      <span class="cz-loading-sub">
        {#if warmup}
          {warmup.label}{warmup.progress !== null ? ` (${Math.round(warmup.progress)}%)` : ""}
        {:else if showSlowHint}
          Downloading tool module — runs 100% locally in your browser
        {:else}
          Preparing local workspace
        {/if}
      </span>
    </div>
  </div>

  <!-- Layout-Matched Shimmer Skeleton (Metrolist ShimmerHost + macOS materials) -->
  {#if meta.layout === "hub-grid"}
    <div class="cz-skel-banner cz-shimmer" aria-hidden="true">
      <div class="cz-skel-row">
        <div class="cz-skel-sq"></div>
        <div class="cz-skel-lines">
          <div class="cz-skel-line is-lg"></div>
          <div class="cz-skel-line is-md"></div>
        </div>
      </div>
      <div class="cz-skel-chips">
        <span class="cz-skel-chip"></span>
        <span class="cz-skel-chip"></span>
        <span class="cz-skel-chip"></span>
        <span class="cz-skel-chip"></span>
      </div>
    </div>
    <div class="cz-skel-grid" aria-hidden="true">
      {#each [0, 1, 2, 3, 4, 5] as _idx}
        <div class="cz-skel-card cz-shimmer">
          <div class="cz-skel-sq-sm"></div>
          <div class="cz-skel-lines">
            <div class="cz-skel-line is-md"></div>
            <div class="cz-skel-line is-full"></div>
            <div class="cz-skel-line is-sm"></div>
          </div>
        </div>
      {/each}
    </div>
  {:else if meta.layout === "studio-split"}
    <div class="cz-skel-toolbar cz-shimmer" aria-hidden="true">
      <div class="cz-skel-chip"></div>
      <div class="cz-skel-chip"></div>
      <div class="cz-skel-chip is-right"></div>
    </div>
    <div class="cz-skel-studio" aria-hidden="true">
      <div class="cz-skel-panel cz-shimmer">
        <div class="cz-skel-line is-md"></div>
        <div class="cz-skel-line is-full"></div>
        <div class="cz-skel-block"></div>
        <div class="cz-skel-line is-lg"></div>
        <div class="cz-skel-line is-sm"></div>
      </div>
      <div class="cz-skel-stage cz-shimmer">
        <div class="cz-skel-stage-orb"></div>
      </div>
    </div>
  {:else}
    <div class="cz-skel-chips cz-skel-chips-center" aria-hidden="true">
      <span class="cz-skel-chip"></span>
      <span class="cz-skel-chip"></span>
      <span class="cz-skel-chip"></span>
      <span class="cz-skel-chip"></span>
    </div>
    <div class="cz-skel-dropzone cz-shimmer" aria-hidden="true">
      <div class="cz-skel-sq"></div>
      <div class="cz-skel-line is-md"></div>
      <div class="cz-skel-line is-sm"></div>
    </div>
  {/if}
</div>

<style>
  /* 100ms anti-flicker grace gate: prefetched routes finish before 100ms with zero flash */
  .cz-loading-shell {
    position: relative;
    max-width: var(--cz-workbench-max-w, 1060px);
    margin: 0 auto;
    padding: 1.5rem 1.25rem 3rem;
    display: flex;
    flex-direction: column;
    gap: 1.15rem;
    opacity: 0;
    animation: czLoadingReveal 180ms cubic-bezier(0.22, 1, 0.36, 1) 100ms forwards;
  }

  @keyframes czLoadingReveal {
    from {
      opacity: 0;
      transform: translateY(4px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }

  .cz-loading-beam {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    height: 2.5px;
    z-index: 400;
    overflow: hidden;
    pointer-events: none;
    background: color-mix(in oklab, var(--accent) 14%, transparent);
  }

  .cz-loading-beam-fill {
    width: 38%;
    height: 100%;
    border-radius: var(--r-badge, 9999px);
    background: var(--accent);
    animation: czBeamSweep 1.25s cubic-bezier(0.4, 0, 0.2, 1) infinite;
  }
  :global(:root[data-color-scheme="retro"]) .cz-loading-pill {
    border-radius: 0;
    border: 2px solid var(--border-strong);
    box-shadow: var(--shadow-sm);
    font-family: var(--mono);
  }
  :global(:root[data-color-scheme="retro"]) .cz-loading-beam-fill {
    border-radius: 0;
    background: repeating-linear-gradient(90deg, var(--accent) 0 10px, transparent 10px 13px);
  }
  :global(:root[data-color-scheme="arcade"]) .cz-loading-pill {
    border-radius: 3px;
    border: 2px solid var(--accent);
    box-shadow: 3px 3px 0 var(--border-strong);
    font-family: var(--mono);
  }
  :global(:root[data-color-scheme="arcade"]) .cz-loading-beam-fill {
    border-radius: 1px;
    background: repeating-linear-gradient(90deg, var(--accent) 0 8px, transparent 8px 11px);
  }
  :global(:root[data-color-scheme="christmas"][data-theme-effects="true"]) .cz-loading-beam-fill {
    background: repeating-linear-gradient(-45deg, var(--accent) 0 8px, var(--accent-2) 8px 16px);
  }

  @keyframes czBeamSweep {
    0% {
      transform: translateX(-110%);
    }
    100% {
      transform: translateX(310%);
    }
  }

  .cz-loading-pill {
    align-self: center;
    display: inline-flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.55rem 1rem 0.55rem 0.65rem;
    border-radius: 9999px;
    background: var(--material-elevated, var(--surface));
    backdrop-filter: blur(18px) saturate(160%);
    -webkit-backdrop-filter: blur(18px) saturate(160%);
    border: 1px solid var(--border);
    box-shadow: var(--hairline), var(--shadow-sm);
  }

  .cz-loading-squircle {
    display: flex;
    align-items: center;
    justify-content: center;
    animation: czSquircleBreathe 1.6s ease-in-out infinite;
  }

  @keyframes czSquircleBreathe {
    0%, 100% {
      transform: scale(1);
    }
    50% {
      transform: scale(1.06);
    }
  }

  .cz-loading-copy {
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
    min-width: 0;
  }

  .cz-loading-title {
    font-family: var(--display, var(--sans));
    font-size: 0.88rem;
    font-weight: 650;
    color: var(--text);
    letter-spacing: -0.01em;
  }

  .cz-loading-sub {
    font-size: 0.75rem;
    color: var(--text-3);
  }

  /* Shimmer effect inspired by Metrolist ShimmerHost & macOS .redacted materials */
  .cz-shimmer {
    position: relative;
    overflow: hidden;
  }

  .cz-shimmer::after {
    content: "";
    position: absolute;
    inset: 0;
    transform: translateX(-100%);
    background: linear-gradient(
      105deg,
      transparent 20%,
      color-mix(in oklab, var(--text) 7%, transparent) 48%,
      transparent 78%
    );
    animation: czShimmerSweep 1.5s ease-in-out infinite;
    pointer-events: none;
  }

  @keyframes czShimmerSweep {
    0% {
      transform: translateX(-100%);
    }
    100% {
      transform: translateX(100%);
    }
  }

  .cz-skel-banner,
  .cz-skel-card,
  .cz-skel-toolbar,
  .cz-skel-panel,
  .cz-skel-stage,
  .cz-skel-dropzone {
    border: 1px solid var(--border);
    background: var(--surface);
    border-radius: var(--r-xl, 18px);
  }

  .cz-skel-banner {
    padding: 1.2rem 1.4rem;
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }

  .cz-skel-row {
    display: flex;
    align-items: center;
    gap: 0.85rem;
  }

  .cz-skel-sq {
    width: 44px;
    height: 44px;
    border-radius: 12px;
    background: var(--bg2);
    flex-shrink: 0;
  }

  .cz-skel-sq-sm {
    width: 38px;
    height: 38px;
    border-radius: 10px;
    background: var(--bg2);
    flex-shrink: 0;
  }

  .cz-skel-lines {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    min-width: 0;
  }

  .cz-skel-line {
    height: 11px;
    border-radius: 6px;
    background: var(--bg2);
  }

  .cz-skel-line.is-sm {
    width: 42%;
  }

  .cz-skel-line.is-md {
    width: 66%;
  }

  .cz-skel-line.is-lg {
    width: 36%;
    height: 15px;
  }

  .cz-skel-line.is-full {
    width: 92%;
  }

  .cz-skel-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }

  .cz-skel-chips-center {
    justify-content: center;
  }

  .cz-skel-chip {
    width: 92px;
    height: 28px;
    border-radius: 9999px;
    background: var(--bg2);
  }

  .cz-skel-chip.is-right {
    margin-left: auto;
  }

  .cz-skel-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 275px), 1fr));
    gap: 0.85rem;
  }

  .cz-skel-card {
    padding: 1rem;
    border-radius: var(--r, 16px);
    display: flex;
    align-items: flex-start;
    gap: 0.85rem;
    min-height: 92px;
  }

  .cz-skel-toolbar {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    padding: 0.6rem 0.85rem;
  }

  .cz-skel-studio {
    display: grid;
    grid-template-columns: minmax(280px, 360px) minmax(0, 1fr);
    gap: 1rem;
  }

  .cz-skel-panel {
    padding: 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    min-height: 360px;
  }

  .cz-skel-block {
    height: 120px;
    border-radius: 12px;
    background: var(--bg2);
  }

  .cz-skel-stage {
    min-height: 360px;
    display: flex;
    align-items: center;
    justify-content: center;
    background:
      radial-gradient(ellipse at 50% 0%, color-mix(in oklab, var(--accent) 8%, transparent), transparent 65%),
      var(--surface);
  }

  .cz-skel-stage-orb {
    width: 84px;
    height: 84px;
    border-radius: 24px;
    background: var(--bg2);
  }

  .cz-skel-dropzone {
    max-width: 720px;
    width: 100%;
    margin: 0 auto;
    min-height: 230px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    padding: 2rem;
    border-style: dashed;
  }

  @media (max-width: 900px) {
    .cz-skel-studio {
      grid-template-columns: minmax(0, 1fr);
    }
    .cz-skel-stage {
      min-height: 240px;
      order: -1;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .cz-loading-shell {
      animation: none;
      opacity: 1;
    }
    .cz-loading-beam-fill,
    .cz-loading-squircle,
    .cz-shimmer::after {
      animation: none;
    }
  }
</style>
