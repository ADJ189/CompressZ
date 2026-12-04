<script lang="ts">
  import { formatBytes, type FileEntry } from "../lib/types";
  import MacIcon from "./MacIcon.svelte";

  interface Props {
    entry: FileEntry | null;
    onClose: () => void;
    onDownload: (entry: FileEntry) => void;
  }

  let { entry, onClose, onDownload }: Props = $props();
  let splitPct = $state(50);
  let origUrl = $state<string | null>(null);
  let compUrl = $state<string | null>(null);

  $effect(() => {
    if (!entry || !entry.compressedBlob) {
      origUrl = null;
      compUrl = null;
      return;
    }
    splitPct = 50;
    const nextOrig = URL.createObjectURL(entry.file);
    const nextComp = URL.createObjectURL(entry.compressedBlob);
    origUrl = nextOrig;
    compUrl = nextComp;
    return () => {
      URL.revokeObjectURL(nextOrig);
      URL.revokeObjectURL(nextComp);
    };
  });

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === "Escape" && entry) {
      onClose();
    }
  }

  const savedPct = $derived.by(() => {
    if (!entry || !entry.compressedSize || !entry.originalSize) return 0;
    return Math.round(((entry.originalSize - entry.compressedSize) / entry.originalSize) * 100);
  });
</script>

<svelte:window onkeydown={handleKeydown} />

{#if entry && origUrl && compUrl}
  <div class="cz-cmp-backdrop" onclick={onClose} role="presentation"></div>
  <div
    class="cz-cmp-dialog"
    role="dialog"
    aria-modal="true"
    aria-labelledby="cz-cmp-title"
  >
    <div class="cz-cmp-head">
      <div class="cz-cmp-title-wrap">
        <h3 id="cz-cmp-title" class="cz-cmp-title">{entry.name}</h3>
        <div class="cz-cmp-stats">
          <span>Original: <strong>{formatBytes(entry.originalSize)}</strong></span>
          <span aria-hidden="true">→</span>
          <span>Compressed: <strong>{formatBytes(entry.compressedSize ?? entry.originalSize)}</strong></span>
          {#if savedPct > 0}
            <span class="cz-cmp-pill">-{savedPct}%</span>
          {/if}
        </div>
      </div>
      <div class="cz-cmp-actions">
        <button
          type="button"
          class="cz-btn cz-btn-primary cz-btn-sm cz-btn-pill"
          onclick={() => onDownload(entry)}
        >
          <MacIcon name="download" size={13} />
          <span>Download</span>
        </button>
        <button
          type="button"
          class="cz-cmp-close"
          aria-label="Close comparison"
          onclick={onClose}
        >
          ✕
        </button>
      </div>
    </div>

    <div class="cz-cmp-stage" style="--split: {splitPct}%;">
      <img src={compUrl} alt="Compressed preview" class="cz-cmp-img cz-cmp-img-after" />
      <div class="cz-cmp-before-clip">
        <img src={origUrl} alt="Original preview" class="cz-cmp-img cz-cmp-img-before" />
      </div>
      <div class="cz-cmp-divider" style="left: {splitPct}%;" aria-hidden="true">
        <span class="cz-cmp-handle">↔</span>
      </div>
      <span class="cz-cmp-tag is-left">Original</span>
      <span class="cz-cmp-tag is-right">Compressed</span>
    </div>

    <div class="cz-cmp-controls">
      <label for="cz-cmp-range" class="cz-cmp-range-label">
        Split position ({splitPct}%)
      </label>
      <input
        id="cz-cmp-range"
        type="range"
        min="0"
        max="100"
        bind:value={splitPct}
        class="cz-cmp-range"
      />
    </div>
  </div>
{/if}

<style>
  .cz-cmp-backdrop {
    position: fixed;
    inset: 0;
    z-index: 1200;
    background: rgba(10, 10, 14, 0.6);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
  }
  .cz-cmp-dialog {
    position: fixed;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    z-index: 1201;
    width: min(92vw, 860px);
    max-height: 90dvh;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--r-xl, 20px);
    box-shadow: var(--shadow-xl);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .cz-cmp-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.9rem 1.2rem;
    border-bottom: 1px solid var(--border);
    flex-wrap: wrap;
  }
  .cz-cmp-title-wrap {
    min-width: 0;
    flex: 1;
  }
  .cz-cmp-title {
    margin: 0;
    font-size: 0.95rem;
    font-weight: 700;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .cz-cmp-stats {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.45rem;
    margin-top: 0.2rem;
    font-size: 0.76rem;
    font-family: var(--mono);
    color: var(--text-3);
  }
  .cz-cmp-pill {
    padding: 0.08rem 0.45rem;
    border-radius: 9999px;
    background: var(--green-soft);
    color: var(--green);
    font-weight: 700;
  }
  .cz-cmp-actions {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .cz-cmp-close {
    width: 30px;
    height: 30px;
    border-radius: 9999px;
    background: var(--bg2);
    border: 1px solid var(--border);
    color: var(--text-2);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }
  .cz-cmp-close:hover {
    color: var(--text);
    border-color: var(--border-mid);
  }
  .cz-cmp-stage {
    position: relative;
    height: min(58dvh, 480px);
    background: repeating-conic-gradient(var(--bg2) 0% 25%, var(--surface2) 0% 50%) 50% / 16px 16px;
    overflow: hidden;
    user-select: none;
    -webkit-user-select: none;
  }
  .cz-cmp-img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
    pointer-events: none;
  }
  .cz-cmp-before-clip {
    position: absolute;
    inset: 0;
    clip-path: inset(0 calc(100% - var(--split)) 0 0);
    pointer-events: none;
  }
  .cz-cmp-divider {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 2px;
    background: var(--accent);
    transform: translateX(-50%);
    pointer-events: none;
    box-shadow: 0 0 10px rgba(0, 0, 0, 0.35);
  }
  .cz-cmp-handle {
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    width: 28px;
    height: 28px;
    border-radius: 9999px;
    background: var(--accent);
    color: var(--accent-fg, #fff);
    font-size: 0.78rem;
    font-weight: 700;
    display: flex;
    align-items: center;
    justify-content: center;
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35);
  }
  .cz-cmp-tag {
    position: absolute;
    bottom: 0.7rem;
    padding: 0.18rem 0.55rem;
    border-radius: 9999px;
    background: rgba(12, 12, 16, 0.74);
    color: #fff;
    font-size: 0.7rem;
    font-family: var(--mono);
    font-weight: 600;
    pointer-events: none;
  }
  .cz-cmp-tag.is-left {
    left: 0.75rem;
  }
  .cz-cmp-tag.is-right {
    right: 0.75rem;
  }
  .cz-cmp-controls {
    display: flex;
    align-items: center;
    gap: 0.85rem;
    padding: 0.8rem 1.2rem;
    border-top: 1px solid var(--border);
    background: var(--surface2);
  }
  .cz-cmp-range-label {
    font-size: 0.78rem;
    font-family: var(--mono);
    color: var(--text-2);
    white-space: nowrap;
  }
  .cz-cmp-range {
    flex: 1;
    cursor: ew-resize;
  }
</style>
