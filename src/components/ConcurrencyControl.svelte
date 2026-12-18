<script lang="ts">
  import { onMount } from "svelte";
  import {
    getSettings,
    onSettingsChange,
    resolvedConcurrency,
    updateSettings,
  } from "../lib/settings";
  import { detectPlatform } from "../lib/platform";
  import { toast } from "../toast";
  import MacIcon from "./MacIcon.svelte";

  interface Props {
    label?: string;
    compact?: boolean;
    maxEffective?: number;
  }

  let { label = "Workers", compact = false, maxEffective }: Props = $props();

  let settings = $state(getSettings());

  onMount(() => {
    return onSettingsChange(() => {
      settings = getSettings();
    });
  });

  const autoCount = $derived(
    resolvedConcurrency({
      ...settings,
      resourceLimits: { ...settings.resourceLimits, concurrency: "auto" },
    }),
  );

  const effectiveCount = $derived.by(() => {
    const raw = resolvedConcurrency(settings);
    return maxEffective ? Math.min(raw, maxEffective) : raw;
  });

  const coreCount = $derived.by(() => {
    try {
      return detectPlatform().cores || 0;
    } catch {
      return 0;
    }
  });

  const selectValue = $derived(
    settings.resourceLimits.concurrency === "auto"
      ? "auto"
      : String(settings.resourceLimits.concurrency),
  );

  const WORKER_PRESETS = [1, 2, 3, 4, 6, 8, 12, 16] as const;

  function handleChange(e: Event) {
    const raw = (e.target as HTMLSelectElement).value;
    const next: number | "auto" =
      raw === "auto"
        ? "auto"
        : Math.max(1, Math.min(16, Number.parseInt(raw, 10) || 1));
    updateSettings((s) => {
      s.resourceLimits.concurrency = next;
    });
    settings = getSettings();
    toast(
      next === "auto"
        ? `Batch workers set to Auto (${autoCount})`
        : `Batch workers set to ${next}`,
      "info",
    );
  }
</script>

<div class="cz-worker-ctrl {compact ? 'is-compact' : ''}">
  <label class="cz-worker-label">
    <span class="cz-worker-icon" aria-hidden="true"><MacIcon name="cpu" size={13} /></span>
    <span>{label}</span>
    <select
      class="cz-select-pill cz-worker-select"
      aria-label="Parallel batch workers"
      value={selectValue}
      onchange={handleChange}
    >
      <option value="auto">Auto ({autoCount})</option>
      {#each WORKER_PRESETS as n}
        <option value={String(n)}>
          {n} {n === 1 ? "worker" : "workers"}{coreCount > 0 && n === coreCount ? " (cores)" : ""}
        </option>
      {/each}
    </select>
  </label>
  {#if maxEffective && resolvedConcurrency(settings) > maxEffective}
    <span class="cz-worker-cap-note" title="Capped for memory safety in this engine">
      (active: {effectiveCount})
    </span>
  {/if}
</div>

<style>
  .cz-worker-ctrl {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    flex-wrap: wrap;
  }
  .cz-worker-label {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.78rem;
    font-weight: 600;
    color: var(--text-2);
  }
  .cz-worker-icon {
    display: inline-flex;
    align-items: center;
    color: var(--accent);
  }
  .cz-worker-select {
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    border-radius: 9999px;
    padding: 0.22rem 0.6rem;
    font-size: 0.76rem;
    font-family: inherit;
    cursor: pointer;
  }
  .cz-worker-ctrl.is-compact .cz-worker-select {
    padding: 0.18rem 0.5rem;
    font-size: 0.74rem;
  }
  .cz-worker-cap-note {
    font-size: 0.7rem;
    color: var(--text-3);
    font-family: var(--mono);
  }
</style>
