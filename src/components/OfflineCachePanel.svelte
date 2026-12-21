<script lang="ts">
  import { onMount } from "svelte";
  import {
    cancelAssetCacheDownload,
    clearAllEngineCaches,
    getAssetCacheCatalog,
    getAssetCacheTaskSnapshot,
    inspectAssetCache,
    requestPersistentStorage,
    startAssetCacheDownload,
    subscribeAssetCacheTask,
    type AssetCacheCategoryId,
    type AssetCacheInspection,
  } from "../lib/assetCache";
  import { formatBytes } from "../lib/types";
  import { toast } from "../toast";
  import ProgressStatus from "./ProgressStatus.svelte";
  import EngineLogPanel from "./EngineLogPanel.svelte";

  interface Props {
    ocrLang?: string;
  }

  let { ocrLang = "eng" }: Props = $props();

  const initialTask = getAssetCacheTaskSnapshot();
  const catalog = $derived(getAssetCacheCatalog({ ocrLang }));
  let selected = $state<Set<AssetCacheCategoryId>>(new Set(["ocr-tesseract", "pdf-docs"]));
  let inspection = $state<AssetCacheInspection | null>(null);
  let running = $state(initialTask.running);
  let progressPct = $state(initialTask.progressPct);
  let statusMsg = $state(initialTask.statusMsg);
  let clearArmed = $state(false);
  let showLog = $state(false);
  let seenCompletionId = initialTask.completionId;
  let seenInventoryVersion = initialTask.inventoryVersion;

  async function refresh() {
    inspection = await inspectAssetCache({ ocrLang });
  }

  onMount(() => {
    void refresh();
    const unsub = subscribeAssetCacheTask((snap) => {
      running = snap.running;
      progressPct = snap.progressPct;
      statusMsg = snap.statusMsg;
      if (snap.completionId !== seenCompletionId || snap.inventoryVersion !== seenInventoryVersion) {
        seenCompletionId = snap.completionId;
        seenInventoryVersion = snap.inventoryVersion;
        void refresh();
      }
    });
    return unsub;
  });

  function toggleCategory(id: AssetCacheCategoryId) {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    selected = next;
  }

  async function runDownload(forceRedownload: boolean) {
    const ids = Array.from(selected);
    if (ids.length === 0) {
      toast("Select at least one engine pack to cache", "warn");
      return;
    }
    const summary = await startAssetCacheDownload(ids, {
      ocrLang,
      forceRedownload,
    });
    if (summary.cancelled) {
      toast(
        `Cache download cancelled: ${summary.succeeded} downloaded, ${summary.skipped} kept${summary.failed > 0 ? `, ${summary.failed} failed` : ""}`,
        "info",
      );
      return;
    }
    toast(
      `Cache updated: ${summary.succeeded} downloaded, ${summary.skipped} kept${summary.failed > 0 ? `, ${summary.failed} failed` : ""}`,
      summary.failed > 0 ? "warn" : "success",
    );
  }

  async function handlePersist() {
    const granted = await requestPersistentStorage();
    await refresh();
    toast(
      granted ? "Persistent browser storage enabled" : "Browser kept best-effort storage",
      granted ? "success" : "info",
    );
  }

  async function handleClear() {
    const res = await clearAllEngineCaches();
    clearArmed = false;
    await refresh();
    if (!res.ok) {
      toast(
        `Could not clear engine cache (${res.failedCaches.join(", ")})`,
        "warn",
      );
      return;
    }
    toast("Engine caches cleared", "info");
  }

  function statusFor(id: AssetCacheCategoryId) {
    return inspection?.categories.find((c) => c.id === id);
  }
</script>

<div class="cz-cache-panel">
  <div class="cz-settings-group">
    <div class="cz-settings-row">
      <div>
        <div class="cz-settings-label">Offline Storage Status</div>
        <div class="cz-settings-desc">
          {#if inspection}
            {formatBytes(inspection.usageBytes)} used{inspection.quotaBytes ? ` of ${formatBytes(inspection.quotaBytes)}` : ""} · {inspection.persisted ? "Persisted" : "Best-effort"}
          {:else}
            Checking local CacheStorage…
          {/if}
        </div>
      </div>
      <button
        type="button"
        class="cz-btn cz-btn-secondary cz-btn-sm cz-btn-pill"
        disabled={running || inspection?.persisted}
        onclick={handlePersist}
      >
        {inspection?.persisted ? "Persisted ✓" : "Request persistent storage"}
      </button>
    </div>
  </div>

  <div class="cz-settings-group">
    <div class="cz-settings-label">Pre-download Engine Packs</div>
    <div class="cz-settings-desc">
      Cache static WASM &amp; engine assets to disk beforehand (routed via <code>/cf-cdn/</code>). Never uploads files.
      AI model weights (<code>cz-ai-models-v1</code>) are managed separately in AI Vision Lab.
    </div>

    <div class="cz-cache-list">
      {#each catalog as cat (cat.id)}
        {@const st = statusFor(cat.id)}
        <label class="cz-cache-row">
          <input
            type="checkbox"
            checked={selected.has(cat.id)}
            disabled={running}
            onchange={() => toggleCategory(cat.id)}
          />
          <div class="cz-cache-copy">
            <div class="cz-cache-title-row">
              <span class="cz-cache-name">{cat.title}</span>
              <span class="cz-cache-size">~{formatBytes(cat.approxBytes)}</span>
            </div>
            <div class="cz-cache-desc">{cat.description}</div>
          </div>
          <span class="cz-cache-badge is-{st?.status ?? 'missing'}">
            {st?.status === "cached"
              ? "Cached"
              : st?.status === "partial"
                ? `${st.cachedCount}/${st.totalCount}`
                : "Not cached"}
          </span>
        </label>
      {/each}
    </div>

    <div class="cz-cache-actions">
      <button
        type="button"
        class="cz-btn cz-btn-primary cz-btn-sm cz-btn-pill"
        disabled={running}
        onclick={() => runDownload(false)}
      >
        Download selected to cache
      </button>
      <button
        type="button"
        class="cz-btn cz-btn-secondary cz-btn-sm cz-btn-pill"
        disabled={running}
        onclick={() => runDownload(true)}
      >
        Re-download &amp; refresh
      </button>
      {#if !clearArmed}
        <button
          type="button"
          class="cz-btn cz-btn-ghost cz-btn-sm cz-btn-pill"
          disabled={running}
          onclick={() => (clearArmed = true)}
        >
          Clear engine cache
        </button>
      {:else}
        <button
          type="button"
          class="cz-btn cz-btn-danger cz-btn-sm cz-btn-pill"
          disabled={running}
          onclick={handleClear}
        >
          Confirm clear
        </button>
      {/if}
    </div>

    {#if running || statusMsg}
      <ProgressStatus
        progress={progressPct / 100}
        statusMessage={statusMsg}
        onCancel={running ? cancelAssetCacheDownload : undefined}
        showLog={showLog}
        onToggleLog={() => (showLog = !showLog)}
      />
    {/if}
  </div>

  <EngineLogPanel scope="cache" title="Cache Activity Log" bind:open={showLog} />
</div>

<style>
  .cz-cache-panel {
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }
  .cz-cache-list {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    margin: 0.35rem 0;
  }
  .cz-cache-row {
    display: flex;
    align-items: flex-start;
    gap: 0.65rem;
    padding: 0.65rem 0.75rem;
    border-radius: var(--r-control, 10px);
    background: var(--surface2);
    border: 1px solid var(--border);
    cursor: pointer;
  }
  .cz-cache-row input[type="checkbox"] {
    width: 18px;
    height: 18px;
    margin-top: 2px;
    accent-color: var(--accent);
    flex-shrink: 0;
  }
  .cz-cache-copy {
    flex: 1;
    min-width: 0;
  }
  .cz-cache-title-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.45rem;
  }
  .cz-cache-name {
    font-size: 0.84rem;
    font-weight: 600;
    color: var(--text);
  }
  .cz-cache-size {
    font-family: var(--mono);
    font-size: 0.72rem;
    color: var(--text-3);
  }
  .cz-cache-desc {
    font-size: 0.76rem;
    color: var(--text-3);
    margin-top: 0.15rem;
  }
  .cz-cache-badge {
    font-size: 0.68rem;
    font-weight: 700;
    padding: 0.15rem 0.45rem;
    border-radius: var(--r-badge, 9999px);
    background: var(--bg2);
    color: var(--text-3);
    border: 1px solid var(--border);
    white-space: nowrap;
    flex-shrink: 0;
  }
  .cz-cache-badge.is-cached {
    background: var(--accent-soft);
    color: var(--accent-ink, var(--accent));
    border-color: color-mix(in oklab, var(--accent) 34%, transparent);
  }
  .cz-cache-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-top: 0.35rem;
  }
</style>
