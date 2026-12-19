<script lang="ts">
  import type { EngineWarning } from "../lib/types";
  import { deduplicateWarnings } from "../lib/warnings";
  import MacIcon from "./MacIcon.svelte";

  interface Props {
    warnings: ReadonlyArray<EngineWarning>;
    title?: string;
    onDismiss?: () => void;
  }

  let {
    warnings,
    title = "Fallback & quality notices",
    onDismiss,
  }: Props = $props();

  const items = $derived(deduplicateWarnings(warnings));
</script>

{#if items.length > 0}
  <div class="cz-warn-banner" role="status" aria-live="polite">
    <div class="cz-warn-banner-head">
      <div class="cz-warn-banner-title-wrap">
        <span class="cz-warn-banner-icon" aria-hidden="true">
          <MacIcon name="warning" size={16} strokeWidth={2.2} />
        </span>
        <strong class="cz-warn-banner-title">{title}</strong>
      </div>
      {#if onDismiss}
        <button
          type="button"
          class="cz-warn-banner-dismiss"
          onclick={onDismiss}
          aria-label="Dismiss notices"
        >
          <MacIcon name="close" size={12} />
          Dismiss
        </button>
      {/if}
    </div>

    <ul class="cz-warn-banner-list">
      {#each items as item (JSON.stringify([item.code, item.engine, item.message, item.detail ?? ""]))}
        <li class="cz-warn-banner-item">
          <div class="cz-warn-banner-msg">
            <span>{item.message}</span>
            {#if item.count > 1}
              <span class="cz-warn-banner-count">({item.count} files)</span>
            {/if}
          </div>
          {#if item.detail}
            <details class="cz-warn-banner-details">
              <summary>Details</summary>
              <pre>{item.detail}</pre>
            </details>
          {/if}
        </li>
      {/each}
    </ul>
  </div>
{/if}
