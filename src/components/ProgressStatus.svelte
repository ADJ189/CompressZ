<script lang="ts">
  import { onMount } from "svelte";
  import { subscribeEngineWarmup, type EngineWarmupState } from "../lib/engineWarmup";
  import MacIcon from "./MacIcon.svelte";

  interface Props {
    progress: number; // 0 to 1
    statusMessage: string;
    detail?: string;
    elapsedMs?: number;
    etaMs?: number;
    indeterminate?: boolean;
    logCount?: number;
    showLog?: boolean;
    onToggleLog?: () => void;
    onCancel?: () => void;
  }

  let {
    progress,
    statusMessage,
    detail,
    elapsedMs,
    etaMs,
    indeterminate = false,
    logCount = undefined,
    showLog = false,
    onToggleLog,
    onCancel,
  }: Props = $props();

  let warmup = $state<EngineWarmupState | null>(null);
  onMount(() => subscribeEngineWarmup((next) => { warmup = next; }));

  const hasWarmup = $derived(warmup !== null);
  const warmupOnlyBar = $derived(hasWarmup && progress === 0);
  const indeterminateBar = $derived(
    indeterminate || (hasWarmup && warmup?.progress === null && (progress === 0 || progress <= 0.05)),
  );
  const effectiveProgress = $derived(
    warmupOnlyBar && warmup?.progress !== null && warmup?.progress !== undefined
      ? warmup.progress / 100
      : progress,
  );
  const effectiveMessage = $derived(
    warmup
      ? statusMessage && progress > 0 && !statusMessage.toLowerCase().includes("loading")
        ? `${warmup.label} — ${statusMessage}`
        : warmup.label
      : statusMessage,
  );
  const pct = $derived(Math.max(0, Math.min(100, Math.round(effectiveProgress * 100))));

  function fmtDur(ms: number): string {
    const s = Math.max(0, Math.round(ms / 1000));
    const m = Math.floor(s / 60);
    return `${m}:${String(s % 60).padStart(2, "0")}`;
  }
</script>

<div class="cz-progress-wrap" role="status" aria-live="polite">
  <div
    class="cz-progress-bar-track"
    role="progressbar"
    aria-label={effectiveMessage || "Progress"}
    aria-valuemin="0"
    aria-valuemax="100"
    aria-valuenow={indeterminateBar ? undefined : pct}
    aria-valuetext={indeterminateBar ? effectiveMessage || "Working…" : `${pct}%`}
  >
    <div
      class="cz-progress-bar-fill {indeterminateBar ? 'is-indeterminate' : ''}"
      style="width: {indeterminateBar ? 40 : pct}%"
    ></div>
  </div>

  <div class="cz-progress-info">
    <span class="cz-progress-status">{effectiveMessage || "Processing..."}{detail ? ` · ${detail}` : ""}</span>
    <span class="cz-progress-pct">
      {#if elapsedMs !== undefined && elapsedMs > 0}
        <span class="cz-progress-time">{fmtDur(elapsedMs)}{etaMs !== undefined && etaMs > 1000 ? ` · ~${fmtDur(etaMs)} left` : ""}</span>
      {/if}
      {#if indeterminateBar}
        {warmup?.progress !== null && warmup?.progress !== undefined ? `${warmup.progress}%` : "Warming up…"}
      {:else if hasWarmup && warmup?.progress !== null && warmup?.progress !== undefined && progress > 0 && warmupOnlyBar === false}
        {pct}% ({warmup.progress}%)
      {:else}
        {pct}%
      {/if}
    </span>
  </div>

  {#if onCancel || onToggleLog}
    <div class="cz-progress-cancel-row">
      {#if onToggleLog}
        <button
          type="button"
          class="cz-btn cz-btn-ghost cz-btn-sm"
          aria-expanded={showLog}
          onclick={onToggleLog}
        >
          <MacIcon name="docs" size={12} />
          {showLog ? "Hide log" : logCount !== undefined ? `Log (${logCount})` : "Log"}
        </button>
      {/if}
      {#if onCancel}
        <button
          type="button"
          class="cz-btn cz-btn-ghost cz-btn-sm"
          onclick={onCancel}
        >
          <MacIcon name="close" size={12} />
          Cancel
        </button>
      {/if}
    </div>
  {/if}
</div>

<style>
  .cz-progress-wrap {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding: 1rem;
    border-radius: var(--r-sm);
    background: var(--surface);
    border: 1px solid var(--border);
  }
  .cz-progress-bar-track {
    width: 100%;
    height: 6px;
    border-radius: 3px;
    background: var(--bg2);
    overflow: hidden;
  }
  .cz-progress-bar-fill {
    height: 100%;
    background: var(--accent);
    border-radius: 3px;
    transition: width 240ms cubic-bezier(0.2, 0, 0, 1);
  }
  .cz-progress-bar-fill.is-indeterminate {
    animation: czProgressIndeterminate 1.3s cubic-bezier(0.4, 0, 0.2, 1) infinite;
  }
  @keyframes czProgressIndeterminate {
    0% { transform: translateX(-110%); }
    100% { transform: translateX(260%); }
  }
  @media (prefers-reduced-motion: reduce) {
    .cz-progress-bar-fill.is-indeterminate { animation: none; }
  }
  .cz-progress-info {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 0.85rem;
    color: var(--text-2);
  }
  .cz-progress-status {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 80%;
  }
  .cz-progress-pct {
    font-family: var(--mono);
    font-weight: 600;
    color: var(--text);
  }
  .cz-progress-time {
    color: var(--text-3);
    font-weight: 500;
    margin-right: 0.45rem;
  }
  .cz-progress-cancel-row {
    display: flex;
    justify-content: flex-end;
    gap: 0.45rem;
  }
  /* Theme-native progress bars */
  :global(:root[data-color-scheme="retro"]) .cz-progress-bar-track {
    height: 12px;
    border-radius: 0;
    border: 1px solid var(--border-strong);
    padding: 1px;
    background: var(--surface2);
  }
  :global(:root[data-color-scheme="retro"]) .cz-progress-bar-fill {
    border-radius: 0;
    background: repeating-linear-gradient(90deg, var(--accent) 0 10px, transparent 10px 13px);
  }
  :global(:root[data-color-scheme="arcade"]) .cz-progress-bar-track {
    height: 12px;
    border-radius: 2px;
    border: 2px solid var(--border-strong);
    padding: 1px;
  }
  :global(:root[data-color-scheme="arcade"]) .cz-progress-bar-fill {
    border-radius: 1px;
    background: repeating-linear-gradient(90deg, var(--accent) 0 8px, transparent 8px 11px);
  }
  :global(:root[data-color-scheme="christmas"][data-theme-effects="true"]) .cz-progress-bar-fill.is-indeterminate {
    background: repeating-linear-gradient(-45deg, var(--accent) 0 8px, var(--accent-2) 8px 16px);
  }
</style>
