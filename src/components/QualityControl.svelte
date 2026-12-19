<script lang="ts">
  import MacIcon from "./MacIcon.svelte";

  export interface QualityPresetItem {
    label: string;
    value: number;
    hint?: string;
  }

  let {
    label = "Quality",
    value = $bindable(82),
    min = 10,
    max = 100,
    step = 1,
    unit = "%",
    badge = "",
    losslessNote = "",
    presets = [
      { label: "Compact", value: 65 },
      { label: "Balanced", value: 82 },
      { label: "High", value: 92 },
      { label: "Archival", value: 98 },
    ] as QualityPresetItem[],
    onChange,
  }: {
    label?: string;
    value: number;
    min?: number;
    max?: number;
    step?: number;
    unit?: string;
    badge?: string;
    losslessNote?: string;
    presets?: QualityPresetItem[];
    onChange?: (val: number) => void;
  } = $props();

  function commit(next: number) {
    if (!Number.isFinite(next)) return;
    const clamped = Math.max(min, Math.min(max, Math.round(next / step) * step));
    value = clamped;
    onChange?.(clamped);
  }
</script>

<div class="cz-qc">
  <div class="cz-qc-head">
    <span class="cz-qc-label">{label}</span>
    <span class="cz-qc-right">
      {#if badge}
        <span class="cz-qc-badge">{badge}</span>
      {/if}
      <span class="cz-qc-stepper" aria-label={`${label} numeric control`}>
        <button
          type="button"
          class="cz-qc-step-btn"
          aria-label={`Decrease ${label}`}
          disabled={Boolean(losslessNote) || value <= min}
          onclick={() => commit(value - step)}
        >
          <MacIcon name="minus" size={12} strokeWidth={2.4} />
        </button>
        <input
          type="number"
          class="cz-qc-num"
          aria-label={label}
          {min}
          {max}
          {step}
          disabled={Boolean(losslessNote)}
          value={value}
          oninput={(e) => commit(Number((e.currentTarget as HTMLInputElement).value))}
        />
        <span class="cz-qc-unit">{unit}</span>
        <button
          type="button"
          class="cz-qc-step-btn"
          aria-label={`Increase ${label}`}
          disabled={Boolean(losslessNote) || value >= max}
          onclick={() => commit(value + step)}
        >
          <MacIcon name="plus" size={12} strokeWidth={2.4} />
        </button>
      </span>
    </span>
  </div>

  {#if losslessNote}
    <div class="cz-qc-lossless" role="status">{losslessNote}</div>
  {:else}
    <input
      type="range"
      class="cz-qc-slider"
      aria-label={label}
      {min}
      {max}
      {step}
      value={value}
      oninput={(e) => commit(Number((e.currentTarget as HTMLInputElement).value))}
    />
    {#if presets.length > 0}
      <div class="cz-qc-presets" role="group" aria-label={`${label} presets`}>
        {#each presets as p (p.label + p.value)}
          <button
            type="button"
            class="cz-qc-chip"
            class:is-active={Math.abs(value - p.value) <= Math.max(1, step / 2)}
            title={p.hint ?? `${p.value}${unit}`}
            onclick={() => commit(p.value)}
          >
            <span>{p.label}</span>
            <span class="cz-qc-chip-val">{p.value}{unit}</span>
          </button>
        {/each}
      </div>
    {/if}
  {/if}
</div>

<style>
  .cz-qc {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    min-width: 0;
  }
  .cz-qc-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.65rem;
    flex-wrap: wrap;
  }
  .cz-qc-label {
    font-size: 0.84rem;
    font-weight: 600;
    color: var(--text);
  }
  .cz-qc-right {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
  }
  .cz-qc-badge {
    font-family: var(--mono);
    font-size: 0.72rem;
    font-weight: 600;
    padding: 0.14rem 0.45rem;
    border-radius: 6px;
    background: var(--surface2);
    border: 1px solid var(--border);
    color: var(--text-3);
  }
  .cz-qc-stepper {
    display: inline-flex;
    align-items: center;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface2);
    overflow: hidden;
  }
  .cz-qc-step-btn {
    width: 28px;
    height: 28px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: transparent;
    color: var(--text-2);
    font-size: 0.9rem;
    font-weight: 700;
    cursor: pointer;
    transition: background var(--t), color var(--t);
  }
  .cz-qc-step-btn:hover:not(:disabled) {
    background: var(--bg3);
    color: var(--text);
  }
  .cz-qc-step-btn:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }
  .cz-qc-num {
    width: 3.1rem;
    border: none;
    background: transparent;
    color: var(--text);
    font-family: var(--mono);
    font-size: 0.82rem;
    font-weight: 600;
    text-align: right;
    padding: 0.15rem 0.1rem;
    -moz-appearance: textfield;
    appearance: textfield;
  }
  .cz-qc-num::-webkit-outer-spin-button,
  .cz-qc-num::-webkit-inner-spin-button {
    -webkit-appearance: none;
    margin: 0;
  }
  .cz-qc-unit {
    font-family: var(--mono);
    font-size: 0.72rem;
    color: var(--text-3);
    padding-right: 0.35rem;
  }
  .cz-qc-slider {
    width: 100%;
    accent-color: var(--accent);
    cursor: pointer;
  }
  .cz-qc-presets {
    display: flex;
    flex-wrap: wrap;
    gap: 0.38rem;
  }
  .cz-qc-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.24rem 0.56rem;
    border-radius: 9999px;
    border: 1px solid var(--border);
    background: var(--surface2);
    color: var(--text-2);
    font-size: 0.73rem;
    font-weight: 600;
    cursor: pointer;
    transition: background var(--t), border-color var(--t), color var(--t);
  }
  .cz-qc-chip:hover {
    border-color: var(--border-strong);
    color: var(--text);
  }
  .cz-qc-chip.is-active {
    background: var(--highlight-bg, var(--accent-soft));
    color: var(--highlight-fg, var(--accent-ink));
    border-color: var(--highlight-border, var(--accent));
  }
  .cz-qc-chip-val {
    font-family: var(--mono);
    font-size: 0.68rem;
    opacity: 0.85;
  }
  .cz-qc-lossless {
    font-size: 0.78rem;
    color: var(--text-3);
    background: var(--surface2);
    border: 1px dashed var(--border);
    border-radius: var(--r-sm);
    padding: 0.45rem 0.7rem;
  }
  @media (pointer: coarse) {
    .cz-qc-step-btn {
      min-width: 38px;
      min-height: 38px;
    }
    .cz-qc-chip {
      min-height: 34px;
      padding: 0.32rem 0.7rem;
    }
  }
</style>
