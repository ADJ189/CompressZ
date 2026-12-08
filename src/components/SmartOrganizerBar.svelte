<script lang="ts">
  import {
    analyzeBatchForWorkflow,
    type BatchOptimalPreset,
  } from "../lib/aiOrganizer";
  import { getSettings, onSettingsChange } from "../lib/settings";
  import { navigate } from "../router";

  let {
    files = [],
    onApplyPreset,
  }: {
    files: readonly File[];
    onApplyPreset?: (plan: BatchOptimalPreset) => void;
  } = $props();

  let plan = $state<BatchOptimalPreset | null>(null);
  let analyzing = $state(false);
  let dismissed = $state(false);
  let showTips = $state(getSettings().ai?.showFileAnalysisTips ?? true);
  let lastKey = "";

  $effect(() => {
    const unsub = onSettingsChange(() => {
      showTips = getSettings().ai?.showFileAnalysisTips ?? true;
    });
    return unsub;
  });

  $effect(() => {
    const key = files.map((f) => `${f.name}:${f.size}:${f.lastModified}`).join("|");
    if (!showTips || files.length === 0) {
      plan = null;
      lastKey = "";
      return;
    }
    if (key === lastKey) return;
    lastKey = key;
    dismissed = false;
    analyzing = true;
    void analyzeBatchForWorkflow(files)
      .then((res) => {
        if (lastKey === key) plan = res;
      })
      .finally(() => {
        if (lastKey === key) analyzing = false;
      });
  });
</script>

{#if showTips && !dismissed && (analyzing || plan)}
  <div class="cz-org-bar" role="region" aria-label="AI Workflow Organizer Suggestion">
    {#if analyzing}
      <span class="cz-org-status">Analyzing files locally for optimal pipeline…</span>
    {:else if plan}
      <div class="cz-org-body">
        <div class="cz-org-title-row">
          <span class="cz-org-badge">AI Organizer · {Math.round(plan.confidence * 100)}%</span>
          <strong class="cz-org-headline">{plan.headline}</strong>
        </div>
        <p class="cz-org-desc">{plan.rationale}</p>
      </div>
      <div class="cz-org-actions">
        {#if onApplyPreset && (plan.suggestedQuality !== undefined || plan.suggestedFormat || plan.suggestedPdfLevel)}
          <button
            type="button"
            class="cz-btn cz-btn-primary cz-btn-sm"
            onclick={() => plan && onApplyPreset?.(plan)}
          >
            Apply Optimal Settings
          </button>
        {:else}
          <button
            type="button"
            class="cz-btn cz-btn-primary cz-btn-sm"
            onclick={() => plan && navigate(plan.route)}
          >
            Open Optimal Tool
          </button>
        {/if}
        {#if plan.secondaryRoute && plan.secondaryLabel}
          <button
            type="button"
            class="cz-btn cz-btn-secondary cz-btn-sm"
            onclick={() => plan?.secondaryRoute && navigate(plan.secondaryRoute)}
          >
            {plan.secondaryLabel}
          </button>
        {/if}
        <button
          type="button"
          class="cz-org-close"
          aria-label="Dismiss AI organizer suggestion"
          onclick={() => (dismissed = true)}
        >
          ×
        </button>
      </div>
    {/if}
  </div>
{/if}

<style>
  .cz-org-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.75rem;
    padding: 0.75rem 0.95rem;
    border-radius: var(--r-sm);
    background: var(--highlight-bg, var(--accent-soft));
    border: 1px solid var(--highlight-border, var(--accent));
    margin-bottom: 0.85rem;
  }
  .cz-org-status {
    font-size: 0.8rem;
    color: var(--highlight-fg, var(--accent-ink));
    font-weight: 600;
  }
  .cz-org-body {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    min-width: 0;
    flex: 1 1 260px;
  }
  .cz-org-title-row {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    flex-wrap: wrap;
  }
  .cz-org-badge {
    font-family: var(--mono);
    font-size: 0.68rem;
    font-weight: 700;
    padding: 0.12rem 0.42rem;
    border-radius: 9999px;
    background: var(--accent-solid, var(--accent));
    color: var(--accent-solid-fg, var(--accent-fg));
  }
  .cz-org-headline {
    font-size: 0.86rem;
    color: var(--text);
  }
  .cz-org-desc {
    margin: 0;
    font-size: 0.78rem;
    color: var(--text-2);
    line-height: 1.4;
  }
  .cz-org-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.45rem;
  }
  .cz-org-close {
    width: 26px;
    height: 26px;
    border-radius: 6px;
    color: var(--text-3);
    font-size: 1.05rem;
    line-height: 1;
    cursor: pointer;
  }
  .cz-org-close:hover {
    background: var(--surface);
    color: var(--text);
  }
</style>
