<script lang="ts">
  import {
    analyzeBatchForWorkflow,
    type BatchOptimalPreset,
  } from "../lib/aiOrganizer";
  import { getSettings, onSettingsChange } from "../lib/settings";
  import { navigate } from "../router";
  import MacIcon from "./MacIcon.svelte";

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
  let activeRunToken = 0;

  $effect(() => {
    const unsub = onSettingsChange(() => {
      showTips = getSettings().ai?.showFileAnalysisTips ?? true;
    });
    return unsub;
  });

  $effect(() => {
    const key = files.map((f) => `${f.name}:${f.size}:${f.lastModified}`).join("|");
    if (!showTips || files.length === 0) {
      activeRunToken++;
      analyzing = false;
      plan = null;
      lastKey = "";
      return;
    }
    if (key === lastKey) return;
    lastKey = key;
    const runToken = ++activeRunToken;
    dismissed = false;
    analyzing = true;
    void analyzeBatchForWorkflow(files)
      .then((res) => {
        if (runToken === activeRunToken) plan = res;
      })
      .finally(() => {
        if (runToken === activeRunToken) analyzing = false;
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
          <span class="cz-org-badge"><MacIcon name="sparkles" size={11} /> AI Organizer · {Math.round(plan.confidence * 100)}%</span>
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
            <MacIcon name="check" size={12} />
            Apply Optimal Settings
          </button>
        {:else}
          <button
            type="button"
            class="cz-btn cz-btn-primary cz-btn-sm"
            onclick={() => plan && navigate(plan.route)}
          >
            <MacIcon name="arrow-up-right" size={12} />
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
          <MacIcon name="close" size={14} strokeWidth={2.2} />
        </button>
      </div>
    {/if}
  </div>
{/if}
