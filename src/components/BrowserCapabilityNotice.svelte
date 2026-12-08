<script lang="ts">
  import {
    getToolCapabilityNotices,
    probeRuntimeCapabilities,
    type CapabilityToolId,
  } from "../lib/browserCapabilities";
  import { getSettings, onSettingsChange } from "../lib/settings";

  let { tool }: { tool: CapabilityToolId } = $props();
  let dismissedIds = $state<Set<string>>(new Set());
  let browserProfilePref = $state(getSettings().browserProfile ?? "auto");

  $effect(() => {
    const unsub = onSettingsChange(() => {
      browserProfilePref = getSettings().browserProfile ?? "auto";
    });
    return unsub;
  });

  let notices = $derived.by(() => {
    const caps = probeRuntimeCapabilities(browserProfilePref);
    return getToolCapabilityNotices(tool, caps).filter((n) => !dismissedIds.has(n.id));
  });

  function dismiss(id: string) {
    dismissedIds = new Set([...dismissedIds, id]);
  }
</script>

{#if notices.length > 0}
  <div class="cz-cap-stack" role="region" aria-label="Browser capability notes">
    {#each notices as item (item.id)}
      <div class="cz-cap-notice" class:is-warn={item.level === "warn"}>
        <div class="cz-cap-body">
          <div class="cz-cap-title-row">
            <span class="cz-cap-dot" aria-hidden="true"></span>
            <strong class="cz-cap-title">{item.title}</strong>
            <span class="cz-cap-fallback">{item.fallbackPath}</span>
          </div>
          <p class="cz-cap-detail">{item.detail}</p>
        </div>
        <button
          type="button"
          class="cz-cap-dismiss"
          aria-label={`Dismiss ${item.title}`}
          onclick={() => dismiss(item.id)}
        >
          ×
        </button>
      </div>
    {/each}
  </div>
{/if}

<style>
  .cz-cap-stack {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    margin-bottom: 0.85rem;
  }
  .cz-cap-notice {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.62rem 0.85rem;
    border-radius: var(--r-sm);
    background: var(--surface2);
    border: 1px solid var(--border);
    font-size: 0.78rem;
  }
  .cz-cap-notice.is-warn {
    border-color: color-mix(in oklab, var(--amber) 45%, var(--border));
    background: color-mix(in oklab, var(--amber) 7%, var(--surface2));
  }
  .cz-cap-body {
    display: flex;
    flex-direction: column;
    gap: 0.22rem;
    min-width: 0;
  }
  .cz-cap-title-row {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    flex-wrap: wrap;
  }
  .cz-cap-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent);
    flex-shrink: 0;
  }
  .cz-cap-notice.is-warn .cz-cap-dot {
    background: var(--amber);
  }
  .cz-cap-title {
    color: var(--text);
    font-weight: 600;
  }
  .cz-cap-fallback {
    font-family: var(--mono);
    font-size: 0.7rem;
    padding: 0.08rem 0.4rem;
    border-radius: 9999px;
    background: var(--highlight-bg, var(--accent-soft));
    color: var(--highlight-fg, var(--accent-ink));
    border: 1px solid var(--highlight-border, var(--border));
  }
  .cz-cap-detail {
    margin: 0;
    color: var(--text-3);
    line-height: 1.4;
  }
  .cz-cap-dismiss {
    flex-shrink: 0;
    width: 24px;
    height: 24px;
    border-radius: 6px;
    color: var(--text-3);
    font-size: 1rem;
    line-height: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }
  .cz-cap-dismiss:hover {
    background: var(--bg3);
    color: var(--text);
  }
</style>
