<script lang="ts">
  import { onMount } from "svelte";
  import { subscribeEngineWarmup, type EngineWarmupState } from "../lib/engineWarmup";

  interface Props {
    progress: number; // 0 to 1
    statusMessage: string;
    onCancel?: () => void;
  }

  let { progress, statusMessage, onCancel }: Props = $props();

  let warmup = $state<EngineWarmupState | null>(null);
  onMount(() => subscribeEngineWarmup((next) => { warmup = next; }));

  const effectiveProgress = $derived(
    warmup?.progress !== null && warmup?.progress !== undefined && progress === 0
      ? warmup.progress / 100
      : progress,
  );
  const effectiveMessage = $derived(
    warmup && (!statusMessage || progress === 0) ? warmup.label : statusMessage,
  );
  const pct = $derived(Math.max(0, Math.min(100, Math.round(effectiveProgress * 100))));
</script>

<div class="cz-progress-wrap" role="status" aria-live="polite">
  <div class="cz-progress-bar-track">
    <div
      class="cz-progress-bar-fill {warmup && warmup.progress === null && progress === 0 ? 'is-indeterminate' : ''}"
      style="width: {warmup && warmup.progress === null && progress === 0 ? 40 : pct}%"
      aria-valuenow={pct}
      aria-valuemin="0"
      aria-valuemax="100"
    ></div>
  </div>

  <div class="cz-progress-info">
    <span class="cz-progress-status">{effectiveMessage || "Processing..."}</span>
    <span class="cz-progress-pct">{warmup && warmup.progress === null && progress === 0 ? "Warming up…" : `${pct}%`}</span>
  </div>

  {#if onCancel}
    <div class="cz-progress-cancel-row">
      <button
        type="button"
        class="cz-btn cz-btn-ghost cz-btn-sm"
        onclick={onCancel}
      >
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
