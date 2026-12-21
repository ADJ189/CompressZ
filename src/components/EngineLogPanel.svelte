<script lang="ts">
  import { onMount, tick } from "svelte";
  import {
    clearEngineLogs,
    formatEngineLogsText,
    getEngineLogs,
    subscribeEngineLogs,
    type EngineLogEntry,
    type EngineLogScope,
  } from "../lib/engineLog";
  import { copyTextWithToast } from "../toast";
  import MacIcon from "./MacIcon.svelte";

  interface Props {
    scope?: EngineLogScope;
    fileId?: string;
    title?: string;
    open?: boolean;
    maxHeight?: string;
    compact?: boolean;
  }

  let {
    scope,
    fileId,
    title = "Engine Activity Log",
    open = $bindable(false),
    maxHeight = "220px",
    compact = false,
  }: Props = $props();

  let entries = $state<EngineLogEntry[]>([]);
  let warnOnly = $state(false);
  let autoScroll = $state(true);
  let listEl: HTMLElement | undefined = $state();

  function refresh() {
    entries = getEngineLogs({
      scope,
      fileId,
      minLevel: warnOnly ? "warn" : "debug",
    });
    if (open && autoScroll) {
      void tick().then(() => {
        if (listEl) listEl.scrollTop = listEl.scrollHeight;
      });
    }
  }

  $effect(() => {
    void scope;
    void fileId;
    void warnOnly;
    refresh();
  });

  onMount(() => {
    refresh();
    return subscribeEngineLogs(() => refresh());
  });

  async function handleCopy() {
    await copyTextWithToast(
      formatEngineLogsText(entries) || "No engine log entries yet.",
      "Engine log copied to clipboard",
    );
  }

  function handleDownload() {
    const text = formatEngineLogsText(entries);
    if (!text) return;
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `compressz-${scope ?? "all"}-log.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function formatTime(ts: number): string {
    return new Date(ts).toTimeString().slice(0, 8);
  }
</script>

<div class="cz-elog-panel" class:is-compact={compact}>
  <button
    type="button"
    class="cz-elog-toggle"
    aria-expanded={open}
    onclick={() => {
      open = !open;
      if (open) refresh();
    }}
  >
    <span class="cz-elog-toggle-left">
      <MacIcon name="docs" size={14} />
      <span>{title}</span>
      <span class="cz-elog-count">{entries.length}</span>
    </span>
    <span class="cz-elog-chevron" class:is-open={open} aria-hidden="true">
      <MacIcon name="chevron-down" size={14} />
    </span>
  </button>

  {#if open}
    <div class="cz-elog-toolbar">
      <button
        type="button"
        class="cz-elog-btn {warnOnly ? 'is-active' : ''}"
        onclick={() => (warnOnly = !warnOnly)}
      >
        {warnOnly ? "Warnings & Errors" : "All Levels"}
      </button>
      <label class="cz-elog-auto">
        <input type="checkbox" bind:checked={autoScroll} />
        Auto-scroll
      </label>
      <div class="cz-elog-actions">
        <button type="button" class="cz-elog-btn" onclick={handleCopy} disabled={entries.length === 0}>
          Copy
        </button>
        <button type="button" class="cz-elog-btn" onclick={handleDownload} disabled={entries.length === 0}>
          .txt
        </button>
        <button type="button" class="cz-elog-btn" onclick={() => clearEngineLogs(scope)} disabled={entries.length === 0}>
          Clear
        </button>
      </div>
    </div>

    <div
      bind:this={listEl}
      class="cz-elog-list"
      style="max-height: {maxHeight}"
      role="log"
      aria-live="polite"
      aria-label={title}
    >
      {#if entries.length === 0}
        <div class="cz-elog-empty">No activity logged yet. Logs stay strictly in memory on your device.</div>
      {:else}
        {#each entries as entry (entry.id)}
          <div class="cz-elog-row is-{entry.level}">
            <span class="cz-elog-ts">{formatTime(entry.ts)}</span>
            <span class="cz-elog-eng">[{entry.engine}]</span>
            <span class="cz-elog-msg">{entry.message}</span>
          </div>
        {/each}
      {/if}
    </div>
  {/if}
</div>

<style>
  .cz-elog-panel {
    border: 1px solid var(--border);
    border-radius: var(--r-card, 12px);
    background: var(--surface);
    overflow: hidden;
  }
  .cz-elog-toggle {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 0.55rem 0.85rem;
    background: var(--surface2);
    border: none;
    color: var(--text-2);
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
    min-height: 38px;
  }
  .cz-elog-toggle-left {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
  }
  .cz-elog-count {
    font-family: var(--mono);
    font-size: 0.7rem;
    padding: 0.08rem 0.4rem;
    border-radius: var(--r-badge, 9999px);
    background: var(--bg2);
    color: var(--text-3);
  }
  .cz-elog-chevron {
    display: inline-flex;
    transition: transform var(--t);
  }
  .cz-elog-chevron.is-open {
    transform: rotate(180deg);
  }
  .cz-elog-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.45rem;
    padding: 0.4rem 0.75rem;
    border-top: 1px solid var(--border);
    background: var(--bg2);
    font-size: 0.74rem;
  }
  .cz-elog-actions {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
  }
  .cz-elog-btn {
    padding: 0.2rem 0.5rem;
    min-height: 26px;
    border-radius: var(--r-badge, 6px);
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-2);
    font-size: 0.72rem;
    font-weight: 600;
    cursor: pointer;
  }
  .cz-elog-btn.is-active {
    border-color: var(--accent);
    color: var(--accent-ink, var(--accent));
    background: var(--accent-soft);
  }
  .cz-elog-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .cz-elog-auto {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    color: var(--text-3);
    cursor: pointer;
  }
  .cz-elog-list {
    overflow-y: auto;
    overflow-x: hidden;
    padding: 0.55rem 0.75rem;
    border-top: 1px solid var(--border);
    font-family: var(--mono);
    font-size: 0.72rem;
    line-height: 1.5;
    background: var(--bg);
    color: var(--text-2);
    overflow-wrap: break-word;
  }
  .cz-elog-empty {
    color: var(--text-3);
    font-family: var(--sans);
    padding: 0.25rem 0;
  }
  .cz-elog-row {
    display: flex;
    gap: 0.45rem;
    padding: 0.1rem 0;
  }
  .cz-elog-row.is-warn {
    color: var(--amber, #d97706);
  }
  .cz-elog-row.is-error {
    color: var(--rose, #e11d48);
  }
  .cz-elog-ts {
    color: var(--text-3);
    flex-shrink: 0;
  }
  .cz-elog-eng {
    color: var(--accent-ink, var(--accent));
    flex-shrink: 0;
  }
  .cz-elog-msg {
    min-width: 0;
    word-break: break-word;
  }
</style>
