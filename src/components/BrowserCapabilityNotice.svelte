<script lang="ts">
  import {
    getToolCapabilityNotices,
    probeRuntimeCapabilities,
    type CapabilityToolId,
  } from "../lib/browserCapabilities";
  import { getSettings, onSettingsChange } from "../lib/settings";
  import { probeHardwareCapabilities } from "../lib/hardwareProbe";
  import MacIcon from "./MacIcon.svelte";

  let { tool }: { tool: CapabilityToolId } = $props();
  let dismissedIds = $state<Set<string>>(new Set());
  let browserProfilePref = $state(getSettings().browserProfile ?? "auto");
  let probeVersion = $state(0);

  $effect(() => {
    let alive = true;
    const unsub = onSettingsChange(() => {
      browserProfilePref = getSettings().browserProfile ?? "auto";
    });
    void probeHardwareCapabilities().then(() => {
      if (alive) probeVersion += 1;
    }).catch(() => {});
    return () => {
      alive = false;
      unsub();
    };
  });

  let notices = $derived.by(() => {
    void probeVersion;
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
          <MacIcon name="close" size={14} strokeWidth={2.2} />
        </button>
      </div>
    {/each}
  </div>
{/if}
