<script lang="ts">
  import type { FileEntry } from "../lib/types";
  import { formatBytes } from "../lib/types";
  import MacIcon from "./MacIcon.svelte";

  interface Props {
    entry: FileEntry;
    onCompress: (entry: FileEntry) => void;
    onDownload: (entry: FileEntry) => void;
    onRemove: (id: string) => void;
    onEdit?: (entry: FileEntry) => void;
    onCompare?: (entry: FileEntry, trigger?: HTMLElement) => void;
    onCancel?: (id: string) => void;
    /** Verb for the idle action button — "Compress" everywhere except OCR. */
    actionLabel?: string;
    /** Status text while the job runs. */
    busyLabel?: string;
    /** Status text once the job finished. */
    doneLabel?: string;
  }

  let {
    entry,
    onCompress,
    onDownload,
    onRemove,
    onEdit,
    onCompare,
    onCancel,
    actionLabel = "Compress",
    busyLabel = "Converting...",
    doneLabel = "Converted",
  }: Props = $props();

  const fileExt = $derived.by(() => {
    const parts = entry.name.split(".");
    return parts.length > 1 ? parts.pop()!.toUpperCase().slice(0, 4) : "FILE";
  });

  const savingsPercent = $derived.by(() => {
    if (entry.status !== "done" || !entry.compressedSize || !entry.originalSize) {
      return null;
    }
    const diff = entry.originalSize - entry.compressedSize;
    if (diff <= 0) return 0;
    return Math.round((diff / entry.originalSize) * 100);
  });
</script>

<div
  class="cz-inset-row file-card {entry.status === 'done' ? 'is-done' : ''} {entry.status === 'error' ? 'is-error' : ''} {entry.status === 'compressing' ? 'is-compressing' : ''}"
  id="card-{entry.id}"
>
  <div class="cz-inset-row-left">
    {#if entry.thumbUrl}
      <img src={entry.thumbUrl} alt="" class="cz-card-thumb" />
    {:else}
      <div class="cz-file-badge">
        {fileExt}
      </div>
    {/if}

    <div class="cz-card-meta">
      <span class="cz-inset-row-name fc-name" title={entry.name}>{entry.name}</span>
      <div class="cz-inset-row-meta">
        <span>{formatBytes(entry.originalSize)}</span>
        {#if entry.status === "done" && entry.compressedSize}
          <span class="cz-card-arrow" aria-hidden="true"><MacIcon name="arrow-right" size={11} /></span>
          <span class="cz-comp-bold">{formatBytes(entry.compressedSize)}</span>
          {#if savingsPercent !== null && savingsPercent > 0}
            <span class="cz-card-badge">-{savingsPercent}%</span>
          {/if}
        {/if}
      </div>

      {#if entry.status === "done" && entry.result?.format}
        <div class="cz-card-format-note">{entry.result.format}</div>
      {/if}

      {#if entry.status === "done" && entry.warnings && entry.warnings.length > 0}
        <div class="cz-card-warn-box" role="status">
          {#each entry.warnings as w, i (`${w.code}:${i}`)}
            <div class="cz-card-warn-item">
              <span class="cz-card-warn-text">{w.message}</span>
              {#if w.detail}
                <details class="cz-card-warn-details">
                  <summary>Details</summary>
                  <pre>{w.detail}</pre>
                </details>
              {/if}
            </div>
          {/each}
        </div>
      {/if}

      {#if entry.status === "error" && entry.error}
        <div class="cz-card-error-msg">{entry.error}</div>
        {#if entry.errorLog && entry.errorLog.length > 0}
          <details class="cz-card-error-log">
            <summary>Engine log ({entry.errorLog.length} lines)</summary>
            <pre>{entry.errorLog.join("\n")}</pre>
          </details>
        {/if}
      {/if}
    </div>
  </div>

  <div class="cz-inset-row-right">
    {#if entry.status === "idle"}
      {#if onEdit}
        <button
          type="button"
          class="cz-btn cz-btn-secondary cz-btn-sm cz-btn-pill"
          onclick={() => onEdit(entry)}
        >
          <MacIcon name="sliders" size={12} />
          Options
        </button>
      {/if}
      <button
        type="button"
        class="cz-btn cz-btn-primary cz-btn-sm cz-btn-pill"
        onclick={() => onCompress(entry)}
      >
        <MacIcon name="play" size={11} />
        {actionLabel}
      </button>
      <button
        type="button"
        class="cz-icon-btn"
        aria-label="Remove file"
        title="Remove"
        onclick={() => onRemove(entry.id)}
      >
        <MacIcon name="close" size={14} strokeWidth={2.2} />
      </button>
    {:else if entry.status === "compressing"}
      {@const cardPct = Math.max(0, Math.min(100, Math.round(entry.progress ?? 0)))}
      <div class="cz-card-busy-wrap">
        <div class="cz-status-pill is-busy">
          <span class="cz-spin-dot" aria-hidden="true"></span>
          <span class="cz-busy-text">{entry.statusMessage || busyLabel}</span>
          {#if cardPct > 0}
            <span class="cz-busy-pct">{cardPct}%</span>
          {/if}
        </div>
        <div
          class="cz-card-progress-track"
          role="progressbar"
          aria-label={`Progress for ${entry.name}`}
          aria-valuemin="0"
          aria-valuemax="100"
          aria-valuenow={cardPct > 0 ? cardPct : undefined}
        >
          <div
            class="cz-card-progress-fill {cardPct <= 0 ? 'is-indeterminate' : ''}"
            style="width: {cardPct > 0 ? cardPct : 40}%"
          ></div>
        </div>
      </div>
      {#if onCancel}
        <button
          type="button"
          class="cz-btn cz-btn-ghost cz-btn-sm cz-btn-pill"
          onclick={() => onCancel(entry.id)}
        >
          <MacIcon name="close" size={12} />
          Cancel
        </button>
      {/if}
    {:else if entry.status === "done"}
      <div class="cz-status-pill {entry.warnings && entry.warnings.length > 0 ? 'is-warn' : 'is-done'}">
        {#if entry.warnings && entry.warnings.length > 0}
          <MacIcon name="warning" size={12} strokeWidth={2.4} />
        {:else}
          <MacIcon name="check" size={12} strokeWidth={3} />
        {/if}
        <span>{doneLabel}</span>
      </div>
      {#if onCompare && entry.compressedBlob}
        <button
          type="button"
          class="cz-btn cz-btn-secondary cz-btn-sm cz-btn-pill"
          title="Compare original vs compressed"
          onclick={(e) => onCompare(entry, e.currentTarget)}
        >
          <MacIcon name="compare" size={12} />
          Compare
        </button>
      {/if}
      <button
        type="button"
        class="cz-icon-btn-download"
        title="Download converted file"
        aria-label="Download"
        onclick={() => onDownload(entry)}
      >
        <MacIcon name="download" size={15} />
      </button>
      <button
        type="button"
        class="cz-icon-btn"
        aria-label="Remove file"
        title="Remove"
        onclick={() => onRemove(entry.id)}
      >
        <MacIcon name="close" size={14} strokeWidth={2.2} />
      </button>
    {:else if entry.status === "error"}
      <div class="cz-status-pill is-err">Failed</div>
      <button
        type="button"
        class="cz-btn cz-btn-secondary cz-btn-sm cz-btn-pill"
        onclick={() => onCompress(entry)}
      >
        <MacIcon name="refresh" size={12} />
        Retry
      </button>
      <button
        type="button"
        class="cz-icon-btn"
        aria-label="Remove file"
        title="Remove"
        onclick={() => onRemove(entry.id)}
      >
        <MacIcon name="close" size={14} strokeWidth={2.2} />
      </button>
    {/if}
  </div>
</div>

<style>
  .cz-card-busy-wrap {
    display: flex;
    flex-direction: column;
    gap: 0.28rem;
    min-width: 118px;
    max-width: 220px;
  }
  .cz-busy-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 150px;
  }
  .cz-busy-pct {
    font-family: var(--mono);
    font-weight: 700;
    margin-left: 0.25rem;
  }
  .cz-card-progress-track {
    width: 100%;
    height: 4px;
    border-radius: var(--r-badge, 9999px);
    background: var(--bg2);
    overflow: hidden;
  }
  .cz-card-progress-fill {
    height: 100%;
    background: var(--accent);
    transition: width 200ms var(--ease);
  }
  .cz-card-progress-fill.is-indeterminate {
    animation: czCardBarIndet 1.2s ease-in-out infinite;
  }
  :global(:root[data-color-scheme="retro"]) .cz-card-progress-fill {
    background: repeating-linear-gradient(90deg, var(--accent) 0 6px, transparent 6px 8px);
  }
  :global(:root[data-color-scheme="arcade"]) .cz-card-progress-fill {
    background: repeating-linear-gradient(90deg, var(--accent) 0 6px, transparent 6px 8px);
  }
  @keyframes czCardBarIndet {
    0% { transform: translateX(-110%); }
    100% { transform: translateX(260%); }
  }
  @media (prefers-reduced-motion: reduce) {
    .cz-card-progress-fill.is-indeterminate { animation: none; }
  }
  .cz-card-thumb {
    width: 32px;
    height: 32px;
    border-radius: var(--r-sm);
    object-fit: cover;
  }
  .cz-card-meta {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    min-width: 0;
  }
  .cz-comp-bold {
    font-weight: 600;
    color: var(--green);
  }
  .cz-card-badge {
    display: inline-block;
    padding: 0.1rem 0.35rem;
    border-radius: 9999px;
    background: var(--green-soft);
    color: var(--accent);
    font-size: 0.7rem;
    font-weight: 700;
    margin-left: 0.25rem;
  }
  .cz-card-format-note {
    font-size: 0.72rem;
    color: var(--text-3);
    margin-top: 0.15rem;
    word-break: break-word;
  }
  .cz-card-error-msg {
    color: var(--rose);
    font-size: 0.72rem;
  }
  .cz-card-error-log {
    font-size: 0.7rem;
    color: var(--text-3);
  }
  .cz-card-error-log summary {
    cursor: pointer;
    font-weight: 600;
  }
  .cz-card-error-log pre {
    margin: 0.25rem 0 0;
    max-height: 8rem;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-family: var(--mono);
    font-size: 0.68rem;
    line-height: 1.45;
  }
  .cz-btn-pill {
    border-radius: 9999px;
    padding: 0.25rem 0.75rem;
  }
  .cz-icon-btn {
    border: none;
    background: transparent;
    color: var(--text-3);
    cursor: pointer;
    padding: 0.25rem 0.4rem;
    border-radius: 9999px;
    font-size: 0.85rem;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: color var(--t), background var(--t);
  }
  @media (hover: hover) and (pointer: fine) {
    .cz-icon-btn:hover {
      color: var(--text);
      background: var(--bg2);
    }
  }
  .cz-icon-btn-download {
    border: 1px solid var(--border);
    background: var(--surface2);
    color: var(--accent);
    cursor: pointer;
    width: 28px;
    height: 28px;
    border-radius: 9999px;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: background var(--t), border-color var(--t), transform var(--t);
  }
  @media (hover: hover) and (pointer: fine) {
    .cz-icon-btn-download:hover {
      background: var(--accent-solid, var(--accent));
      color: var(--accent-solid-fg, var(--accent-fg, #ffffff));
      border-color: var(--accent-solid, var(--accent));
      transform: scale(1.05);
    }
  }
  @media (pointer: coarse) {
    .cz-icon-btn,
    .cz-icon-btn-download {
      min-width: 40px;
      min-height: 40px;
      -webkit-tap-highlight-color: transparent;
    }
  }
  .cz-spin-dot {
    width: 6px;
    height: 6px;
    border-radius: 9999px;
    background: currentColor;
    animation: cz-pulse 1s infinite alternate;
  }
  @keyframes cz-pulse {
    from { opacity: 0.3; }
    to { opacity: 1; }
  }
  @media (max-width: 640px) {
    .file-card {
      flex-wrap: wrap;
      gap: 0.65rem;
      padding: 0.75rem 0.85rem;
    }
    .file-card :global(.cz-inset-row-left) {
      flex: 1 1 100%;
      min-width: 0;
    }
    .file-card :global(.cz-inset-row-right) {
      width: 100%;
      justify-content: flex-end;
      flex-wrap: wrap;
    }
  }
</style>
