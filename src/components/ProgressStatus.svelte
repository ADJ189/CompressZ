<script lang="ts">
  import { onMount } from "svelte";
  import { subscribeEngineWarmup, type EngineWarmupState } from "../lib/engineWarmup";
  import MacIcon from "./MacIcon.svelte";

  interface Props {
    progress: number; // 0 to 1
    statusMessage: string;
    onCancel?: () => void;
  }

  let { progress, statusMessage, onCancel }: Props = $props();

  let warmup = $state<EngineWarmupState | null>(null);
  onMount(() => subscribeEngineWarmup((next) => { warmup = next; }));

  const hasWarmup = $derived(warmup !== null);
  const warmupOnlyBar = $derived(hasWarmup && progress === 0);
  const indeterminateBar = $derived(
    hasWarmup && warmup?.progress === null && (progress === 0 || progress <= 0.05),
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
</script>

<div class="cz-progress-wrap" role="status" aria-live="polite">
  <div class="cz-progress-bar-track">
    <div
      class="cz-progress-bar-fill {indeterminateBar ? 'is-indeterminate' : ''}"
      style="width: {indeterminateBar ? 40 : pct}%"
      aria-valuenow={pct}
      aria-valuemin="0"
      aria-valuemax="100"
    ></div>
  </div>

  <div class="cz-progress-info">
    <span class="cz-progress-status">{effectiveMessage || "Processing..."}</span>
    <span class="cz-progress-pct">
      {#if indeterminateBar}
        {warmup?.progress !== null && warmup?.progress !== undefined ? `${warmup.progress}%` : "Warming up…"}
      {:else if hasWarmup && warmup?.progress !== null && warmup?.progress !== undefined && progress > 0 && warmupOnlyBar === false}
        {pct}% ({warmup.progress}%)
      {:else}
        {pct}%
      {/if}
    </span>
  </div>

  {#if onCancel}
    <div class="cz-progress-cancel-row">
      <button
        type="button"
        class="cz-btn cz-btn-ghost cz-btn-sm"
        onclick={onCancel}
      >
        <MacIcon name="close" size={12} />
        Cancel
      </button>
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
  .cz-progress-cancel-row {
    display: flex;
    justify-content: flex-end;
  }
</style>
