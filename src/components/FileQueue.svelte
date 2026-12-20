<script lang="ts">
  import type { FileEntry } from "../lib/types";
  import { formatBytes } from "../lib/types";
  import { getColorScheme, COLOR_SCHEME_EVENT, type ColorScheme } from "../lib/theme";
  import { getThemePersona } from "../lib/themePersona";
  import { onMount } from "svelte";
  import FileCard from "./FileCard.svelte";
  import MacIcon from "./MacIcon.svelte";

  interface Props {
    files: FileEntry[];
    isBusy?: boolean;
    onCompressAll: () => void;
    onDownloadAll: () => void;
    onClear: () => void;
    onCompressSingle: (entry: FileEntry) => void;
    onDownloadSingle: (entry: FileEntry) => void;
    onRemoveSingle: (id: string) => void;
    onEditSingle?: (entry: FileEntry) => void;
    onCompareSingle?: (entry: FileEntry, trigger?: HTMLElement) => void;
    onCancelSingle?: (id: string) => void;
    actionLabel?: string;
    busyLabel?: string;
    doneLabel?: string;
  }

  let {
    files,
    isBusy = false,
    onCompressAll,
    onDownloadAll,
    onClear,
    onCompressSingle,
    onDownloadSingle,
    onRemoveSingle,
    onEditSingle,
    onCompareSingle,
    onCancelSingle,
    actionLabel = "Compress",
    busyLabel = "Converting...",
    doneLabel = "Converted",
  }: Props = $props();

  const totalOriginalBytes = $derived(
    files.reduce((acc, f) => acc + f.originalSize, 0),
  );

  const doneCount = $derived(files.filter((f) => f.status === "done").length);
  const pendingCount = $derived(
    files.filter((f) => f.status === "idle" || f.status === "error").length,
  );
  const avgPct = $derived.by(() => {
    if (files.length === 0) return 0;
    const sum = files.reduce((acc, f) => {
      if (f.status === "done") return acc + 100;
      if (f.status === "compressing") return acc + Math.max(0, Math.min(100, Math.round(f.progress ?? 0)));
      return acc;
    }, 0);
    return Math.min(100, Math.round(sum / files.length));
  });

  let activeScheme = $state<ColorScheme>(getColorScheme());
  onMount(() => {
    const sync = () => (activeScheme = getColorScheme());
    document.addEventListener(COLOR_SCHEME_EVENT, sync);
    return () => document.removeEventListener(COLOR_SCHEME_EVENT, sync);
  });
  const effectiveDoneLabel = $derived(
    doneLabel === "Converted" && activeScheme === "christmas"
      ? getThemePersona("christmas").doneLabel
      : doneLabel === "Converted" && activeScheme === "arcade"
        ? getThemePersona("arcade").doneLabel
        : doneLabel,
  );
</script>

<div class="cz-queue">
  <!-- Top Quick Actions / Reorder Bar -->
  <div class="cz-queue-toolbar">
    <div class="cz-queue-summary">
      <span class="cz-queue-count">{files.length} {files.length === 1 ? "file" : "files"}</span>
      <span class="cz-queue-size">({formatBytes(totalOriginalBytes)})</span>
      {#if doneCount > 0}
        <span class="cz-queue-done">{doneCount} ready</span>
      {/if}
      {#if activeScheme === "arcade" && doneCount >= 2}
        <span class="cz-arcade-combo">COMBO ×{doneCount}</span>
      {/if}
      {#if isBusy}
        <span class="cz-queue-batch-pct">{avgPct}%</span>
      {/if}
    </div>

    <div class="cz-queue-actions">
      {#if pendingCount > 0}
        <button
          type="button"
          class="cz-btn cz-btn-primary cz-btn-sm cz-btn-pill"
          disabled={isBusy}
          onclick={onCompressAll}
        >
          <MacIcon name="play" size={11} />
          {actionLabel} all
        </button>
      {/if}

      {#if doneCount > 0}
        <button
          type="button"
          class="cz-btn-download-all cz-btn-sm"
          disabled={isBusy}
          onclick={onDownloadAll}
        >
          <MacIcon name="download" size={14} strokeWidth={2.3} />
          <span>{doneCount >= 2 ? "Download All (.zip)" : "Download"}</span>
        </button>
      {/if}

      <button
        type="button"
        class="cz-btn cz-btn-ghost cz-btn-sm"
        disabled={isBusy}
        onclick={onClear}
      >
        <MacIcon name="trash" size={12} />
        Clear
      </button>
    </div>
  </div>

  <!-- Inset File List -->
  <div id="file-list" class="cz-inset-table">
    {#each files as entry (entry.id)}
      <FileCard
        {entry}
        onCompress={onCompressSingle}
        onDownload={onDownloadSingle}
        onRemove={onRemoveSingle}
        onEdit={onEditSingle}
        onCompare={onCompareSingle}
        onCancel={onCancelSingle}
        {actionLabel}
        {busyLabel}
        doneLabel={effectiveDoneLabel}
      />
    {/each}
  </div>

  <!-- Bottom Summary & Download Bar (Matching Image 2) -->
  {#if files.length > 0}
    <div class="cz-summary-bar">
      <span>Total {files.length} {files.length === 1 ? "file" : "files"}</span>

      {#if doneCount > 0}
        <button
          type="button"
          class="cz-btn-download-all"
          disabled={isBusy}
          onclick={onDownloadAll}
        >
          <MacIcon name="download" size={15} strokeWidth={2.3} />
          <span>{doneCount >= 2 ? "Download All (.zip)" : "Download"}</span>
        </button>
      {/if}
    </div>
  {/if}
</div>

<style>
  .cz-arcade-combo {
    display: inline-flex;
    align-items: center;
    padding: 0.1rem 0.42rem;
    border-radius: 2px;
    background: #fbbf24;
    color: #090616;
    font-family: var(--mono);
    font-size: 0.7rem;
    font-weight: 800;
    letter-spacing: 0.04em;
    border: 1px solid #090616;
  }
  .cz-queue-batch-pct {
    font-family: var(--mono);
    font-size: 0.76rem;
    font-weight: 700;
    color: var(--accent-ink, var(--accent));
  }
  .cz-queue {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    width: 100%;
  }
  .cz-queue-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem 0.75rem;
    font-size: 0.82rem;
  }
  .cz-queue-summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem;
    font-weight: 500;
    min-width: 0;
  }
  .cz-queue-count {
    color: var(--text);
  }
  .cz-queue-size {
    color: var(--text-3);
    font-family: var(--mono);
    font-size: 0.78rem;
  }
  .cz-queue-done {
    padding: 0.1rem 0.4rem;
    border-radius: 9999px;
    background: var(--green-soft);
    color: var(--accent-ink, var(--accent));
    font-size: 0.72rem;
    font-weight: 600;
  }
  .cz-queue-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.45rem;
  }
  .cz-btn-pill {
    border-radius: 9999px;
    padding: 0.35rem 0.9rem;
  }
  @media (max-width: 520px) {
    .cz-queue-toolbar {
      flex-direction: column;
      align-items: stretch;
      gap: 0.55rem;
    }
    .cz-queue-actions {
      width: 100%;
    }
    .cz-queue-actions :global(button) {
      flex: 1 1 auto;
      min-height: 40px;
      justify-content: center;
    }
  }
</style>
