<script lang="ts">
  import { openPdfDocument } from "../lib/pdfLibs";
  import {
    detectContentBoundsWasm,
  } from "../lib/wasm/imagingWasm";
  import type { NormalizedCropRect, PageCropSpec } from "../lib/pdfTools/cropPdf";
  import { toast } from "../toast";

  interface Props {
    pdfBytes: Uint8Array;
    totalPages: number;
    thumbnails: Record<number, string>;
    specs: Record<number, PageCropSpec>;
    hardTrimMediaBox?: boolean;
    outputScope?: "reattach-all" | "cropped-only";
    isProcessing?: boolean;
    onNeedThumbnail?: (idx: number) => void;
    onSpecsChange: (next: Record<number, PageCropSpec>) => void;
    onOptionsChange?: (opts: {
      hardTrimMediaBox: boolean;
      outputScope: "reattach-all" | "cropped-only";
    }) => void;
    onExecute: () => void;
  }

  let {
    pdfBytes,
    totalPages,
    thumbnails,
    specs,
    hardTrimMediaBox = $bindable(false),
    outputScope = $bindable<"reattach-all" | "cropped-only">("reattach-all"),
    isProcessing = false,
    onNeedThumbnail,
    onSpecsChange,
    onOptionsChange,
    onExecute,
  }: Props = $props();

  let activePage = $state(0);
  let zoom = $state(1);
  let canvasEl = $state<HTMLCanvasElement | null>(null);
  let stageWrapEl = $state<HTMLDivElement | null>(null);
  let pageSizePt = $state<{ width: number; height: number; rotate: number }>({
    width: 612,
    height: 792,
    rotate: 0,
  });
  let isRenderingPage = $state(false);
  let lastRenderKey = "";

  type DragMode =
    | "move"
    | "nw"
    | "n"
    | "ne"
    | "e"
    | "se"
    | "s"
    | "sw"
    | "w"
    | null;

  let dragMode = $state<DragMode>(null);
  let dragStart = { px: 0, py: 0, rect: { x: 0.08, y: 0.08, width: 0.84, height: 0.84 } };

  const DEFAULT_RECT: NormalizedCropRect = { x: 0.06, y: 0.06, width: 0.88, height: 0.88 };

  let activeRect = $derived.by((): NormalizedCropRect | null => {
    const sp = specs[activePage];
    if (!sp || sp.mode === "none") return null;
    if (sp.normalizedBox) return sp.normalizedBox;
    return DEFAULT_RECT;
  });

  let croppedCount = $derived(
    Object.values(specs).filter((s) => s && s.mode !== "none").length,
  );

  function clampRect(r: NormalizedCropRect): NormalizedCropRect {
    const w = Math.max(0.08, Math.min(1, r.width));
    const h = Math.max(0.08, Math.min(1, r.height));
    const x = Math.max(0, Math.min(1 - w, r.x));
    const y = Math.max(0, Math.min(1 - h, r.y));
    return { x, y, width: w, height: h };
  }

  function updatePageRect(pageIdx: number, rect: NormalizedCropRect | null) {
    const next = { ...specs };
    if (!rect) {
      delete next[pageIdx];
    } else {
      next[pageIdx] = {
        pageIndex: pageIdx,
        mode: "normalized-box",
        normalizedBox: clampRect(rect),
      };
    }
    onSpecsChange(next);
  }

  function applyCurrentToSubset(filter: "all" | "even" | "odd") {
    const sourceRect = activeRect ?? DEFAULT_RECT;
    const next = { ...specs };
    for (let i = 0; i < totalPages; i++) {
      const pageNum1 = i + 1;
      if (filter === "even" && pageNum1 % 2 !== 0) continue;
      if (filter === "odd" && pageNum1 % 2 !== 1) continue;
      next[i] = {
        pageIndex: i,
        mode: "normalized-box",
        normalizedBox: { ...sourceRect },
      };
    }
    onSpecsChange(next);
    toast(
      filter === "all"
        ? `Applied crop frame to all ${totalPages} pages`
        : `Applied crop frame to ${filter} pages`,
      "info",
    );
  }

  function resetAllCrops() {
    onSpecsChange({});
  }

  async function autoCropWhitespace() {
    if (!canvasEl || canvasEl.width === 0 || canvasEl.height === 0) return;
    const ctx = canvasEl.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;
    const img = ctx.getImageData(0, 0, canvasEl.width, canvasEl.height);
    const bounds = await detectContentBoundsWasm(img.data, canvasEl.width, canvasEl.height, 14);
    let box: NormalizedCropRect | null = null;
    if (bounds) {
      const padX = Math.max(6, Math.round(canvasEl.width * 0.015));
      const padY = Math.max(6, Math.round(canvasEl.height * 0.015));
      const x0 = Math.max(0, bounds.x - padX);
      const y0 = Math.max(0, bounds.y - padY);
      const x1 = Math.min(canvasEl.width, bounds.x + bounds.width + padX);
      const y1 = Math.min(canvasEl.height, bounds.y + bounds.height + padY);
      box = clampRect({
        x: x0 / canvasEl.width,
        y: y0 / canvasEl.height,
        width: (x1 - x0) / canvasEl.width,
        height: (y1 - y0) / canvasEl.height,
      });
    }
    if (!box) {
      toast("No uniform margin border detected on this page", "info");
      return;
    }
    updatePageRect(activePage, box);
    toast("Tight content bounds detected via Rust WASM", "success");
  }

  async function renderActivePage() {
    if (!pdfBytes || !canvasEl || totalPages === 0) return;
    const key = `${pdfBytes.byteLength}-${activePage}-${zoom}`;
    if (key === lastRenderKey) return;
    lastRenderKey = key;
    isRenderingPage = true;
    let doc: Awaited<ReturnType<typeof openPdfDocument>> | null = null;
    try {
      doc = await openPdfDocument(pdfBytes);
      const pageNum = Math.min(doc.numPages, Math.max(1, activePage + 1));
      const page = await doc.getPage(pageNum);
      const baseVp = page.getViewport({ scale: 1 });
      pageSizePt = {
        width: Math.round(baseVp.width),
        height: Math.round(baseVp.height),
        rotate: page.rotate ?? 0,
      };
      const targetScale = 1.45 * zoom;
      const vp = page.getViewport({ scale: targetScale });
      canvasEl.width = Math.max(1, Math.round(vp.width));
      canvasEl.height = Math.max(1, Math.round(vp.height));
      const ctx = canvasEl.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvasEl.width, canvasEl.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
    } catch (err) {
      console.warn("[PdfCropEditor] render failed:", err);
    } finally {
      isRenderingPage = false;
      await doc?.destroy().catch(() => {});
    }
  }

  $effect(() => {
    void pdfBytes;
    void activePage;
    void zoom;
    void totalPages;
    if (activePage >= totalPages && totalPages > 0) {
      activePage = 0;
    }
    void renderActivePage();
  });

  function startDrag(e: PointerEvent, mode: DragMode) {
    e.preventDefault();
    e.stopPropagation();
    const base = activeRect ?? DEFAULT_RECT;
    if (!activeRect) updatePageRect(activePage, base);
    dragMode = mode;
    dragStart = { px: e.clientX, py: e.clientY, rect: { ...base } };
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  }

  function handlePointerMove(e: PointerEvent) {
    if (!dragMode || !stageWrapEl) return;
    const rectBox = stageWrapEl.getBoundingClientRect();
    if (rectBox.width <= 0 || rectBox.height <= 0) return;
    const dx = (e.clientX - dragStart.px) / rectBox.width;
    const dy = (e.clientY - dragStart.py) / rectBox.height;
    const r = { ...dragStart.rect };

    if (dragMode === "move") {
      r.x = Math.max(0, Math.min(1 - r.width, r.x + dx));
      r.y = Math.max(0, Math.min(1 - r.height, r.y + dy));
    } else {
      let x0 = r.x;
      let y0 = r.y;
      let x1 = r.x + r.width;
      let y1 = r.y + r.height;
      if (dragMode.includes("w")) x0 = Math.max(0, Math.min(x1 - 0.08, x0 + dx));
      if (dragMode.includes("e")) x1 = Math.min(1, Math.max(x0 + 0.08, x1 + dx));
      if (dragMode.includes("n")) y0 = Math.max(0, Math.min(y1 - 0.08, y0 + dy));
      if (dragMode.includes("s")) y1 = Math.min(1, Math.max(y0 + 0.08, y1 + dy));
      r.x = x0;
      r.y = y0;
      r.width = x1 - x0;
      r.height = y1 - y0;
    }
    updatePageRect(activePage, r);
  }

  function endDrag() {
    dragMode = null;
  }

  let activeDimensionsPt = $derived.by(() => {
    const r = activeRect ?? { x: 0, y: 0, width: 1, height: 1 };
    return {
      w: Math.round(r.width * pageSizePt.width),
      h: Math.round(r.height * pageSizePt.height),
    };
  });
</script>

<div class="cz-crop-wb">
  <!-- Top Review & Per-Page Toolbar -->
  <div class="cz-crop-toolbar">
    <div class="cz-crop-toolbar-group">
      <button
        type="button"
        class="cz-btn cz-btn-secondary cz-btn-sm"
        onclick={() => (activePage = Math.max(0, activePage - 1))}
        disabled={activePage === 0}
      >
        ← Prev
      </button>
      <span class="cz-crop-page-indicator">
        Page {activePage + 1} / {totalPages}
        <small>({activeDimensionsPt.w} × {activeDimensionsPt.h} pt)</small>
      </span>
      <button
        type="button"
        class="cz-btn cz-btn-secondary cz-btn-sm"
        onclick={() => (activePage = Math.min(totalPages - 1, activePage + 1))}
        disabled={activePage >= totalPages - 1}
      >
        Next →
      </button>
    </div>

    <div class="cz-crop-toolbar-group">
      <button
        type="button"
        class="cz-btn cz-btn-secondary cz-btn-sm"
        onclick={autoCropWhitespace}
        title="Tightly snap to page ink bounds using Rust WASM"
      >
        Auto-Crop Whitespace
      </button>
      {#if !activeRect}
        <button
          type="button"
          class="cz-btn cz-btn-secondary cz-btn-sm"
          onclick={() => updatePageRect(activePage, DEFAULT_RECT)}
        >
          Enable Crop Frame
        </button>
      {:else}
        <button
          type="button"
          class="cz-btn cz-btn-ghost cz-btn-sm"
          onclick={() => updatePageRect(activePage, null)}
        >
          Keep Page Uncropped
        </button>
      {/if}
    </div>

    <div class="cz-crop-toolbar-group">
      <button
        type="button"
        class="cz-btn cz-btn-ghost cz-btn-sm"
        disabled={zoom <= 0.75}
        onclick={() => (zoom = Math.max(0.75, +(zoom - 0.25).toFixed(2)))}
        aria-label="Zoom out"
      >
        −
      </button>
      <span class="cz-crop-zoom-val">{Math.round(zoom * 100)}%</span>
      <button
        type="button"
        class="cz-btn cz-btn-ghost cz-btn-sm"
        disabled={zoom >= 1.75}
        onclick={() => (zoom = Math.min(1.75, +(zoom + 0.25).toFixed(2)))}
        aria-label="Zoom in"
      >
        +
      </button>
    </div>
  </div>

  <!-- Main Workspace: Thumbnail Page Rail + Interactive Visual Crop Canvas -->
  <div class="cz-crop-split">
    <aside class="cz-crop-rail" aria-label="PDF pages for per-page crop selection">
      <div class="cz-crop-rail-head">
        <span>Pages ({croppedCount} cropped)</span>
        {#if croppedCount > 0}
          <button type="button" class="cz-link-btn" onclick={resetAllCrops}>Reset all</button>
        {/if}
      </div>
      <div class="cz-crop-thumb-list">
        {#each Array.from({ length: totalPages }, (_, idx) => idx) as idx (idx)}
          {@const spec = specs[idx]}
          {@const isCropped = Boolean(spec && spec.mode !== "none")}
          {@const isActive = activePage === idx}
          <button
            type="button"
            class="cz-crop-thumb-item"
            class:is-active={isActive}
            class:is-cropped={isCropped}
            onclick={() => {
              activePage = idx;
              onNeedThumbnail?.(idx);
            }}
          >
            <div class="cz-crop-thumb-box">
              {#if thumbnails[idx]}
                <img src={thumbnails[idx]} alt={`Page ${idx + 1}`} />
              {:else}
                <span class="cz-crop-thumb-ph">P.{idx + 1}</span>
              {/if}
              {#if isCropped && spec?.normalizedBox}
                <div
                  class="cz-crop-thumb-mini-box"
                  style={`left:${spec.normalizedBox.x * 100}%;top:${spec.normalizedBox.y * 100}%;width:${spec.normalizedBox.width * 100}%;height:${spec.normalizedBox.height * 100}%;`}
                ></div>
              {/if}
            </div>
            <div class="cz-crop-thumb-meta">
              <span>Page {idx + 1}</span>
              {#if isCropped}
                <span class="cz-cropped-badge">Cropped</span>
              {:else}
                <span class="cz-raw-badge">Original</span>
              {/if}
            </div>
          </button>
        {/each}
      </div>
    </aside>

    <div
      class="cz-crop-stage"
      onpointermove={handlePointerMove}
      onpointerup={endDrag}
      onpointercancel={endDrag}
    >
      <div class="cz-crop-canvas-wrap" bind:this={stageWrapEl}>
        <canvas bind:this={canvasEl} class="cz-crop-canvas"></canvas>
        {#if isRenderingPage}
          <div class="cz-crop-loading">Rendering page…</div>
        {/if}

        {#if activeRect}
          <!-- Dimmed outside mask + interactive 8-handle crop rect -->
          <div
            class="cz-crop-overlay-frame"
            style={`left:${activeRect.x * 100}%;top:${activeRect.y * 100}%;width:${activeRect.width * 100}%;height:${activeRect.height * 100}%;`}
            onpointerdown={(e) => startDrag(e, "move")}
          >
            <div class="cz-crop-hud-badge">
              {activeDimensionsPt.w} × {activeDimensionsPt.h} pt
            </div>
            <button type="button" class="cz-h nw" aria-label="Resize top-left" onpointerdown={(e) => startDrag(e, "nw")}></button>
            <button type="button" class="cz-h n" aria-label="Resize top" onpointerdown={(e) => startDrag(e, "n")}></button>
            <button type="button" class="cz-h ne" aria-label="Resize top-right" onpointerdown={(e) => startDrag(e, "ne")}></button>
            <button type="button" class="cz-h e" aria-label="Resize right" onpointerdown={(e) => startDrag(e, "e")}></button>
            <button type="button" class="cz-h se" aria-label="Resize bottom-right" onpointerdown={(e) => startDrag(e, "se")}></button>
            <button type="button" class="cz-h s" aria-label="Resize bottom" onpointerdown={(e) => startDrag(e, "s")}></button>
            <button type="button" class="cz-h sw" aria-label="Resize bottom-left" onpointerdown={(e) => startDrag(e, "sw")}></button>
            <button type="button" class="cz-h w" aria-label="Resize left" onpointerdown={(e) => startDrag(e, "w")}></button>
          </div>
        {:else}
          <div class="cz-crop-uncropped-banner">
            Page {activePage + 1} has no crop override — it will stay untouched when reattached.
            <button
              type="button"
              class="cz-btn cz-btn-primary cz-btn-sm"
              onclick={() => updatePageRect(activePage, DEFAULT_RECT)}
            >
              Crop This Page
            </button>
          </div>
        {/if}
      </div>
    </div>
  </div>

  <!-- Batch Copy & Reattach Output Controls -->
  <div class="cz-crop-footer-bar">
    <div class="cz-crop-apply-row">
      <span class="cz-crop-apply-label">Copy page {activePage + 1} box to:</span>
      <button type="button" class="cz-chip-btn" onclick={() => applyCurrentToSubset("all")}>All Pages</button>
      <button type="button" class="cz-chip-btn" onclick={() => applyCurrentToSubset("even")}>Even Pages</button>
      <button type="button" class="cz-chip-btn" onclick={() => applyCurrentToSubset("odd")}>Odd Pages</button>
    </div>

    <div class="cz-crop-output-row">
      <div class="cz-crop-checks">
        <label class="cz-check-inline">
          <input
            type="radio"
            name="crop-scope"
            checked={outputScope === "reattach-all"}
            onchange={() => {
              outputScope = "reattach-all";
              onOptionsChange?.({ hardTrimMediaBox, outputScope });
            }}
          />
          <span>Reattach cropped pages with all untouched pages ({totalPages} total)</span>
        </label>
        <label class="cz-check-inline">
          <input
            type="radio"
            name="crop-scope"
            checked={outputScope === "cropped-only"}
            onchange={() => {
              outputScope = "cropped-only";
              onOptionsChange?.({ hardTrimMediaBox, outputScope });
            }}
          />
          <span>Extract & export cropped pages only ({croppedCount})</span>
        </label>
        <label class="cz-check-inline">
          <input
            type="checkbox"
            checked={hardTrimMediaBox}
            onchange={(e) => {
              hardTrimMediaBox = e.currentTarget.checked;
              onOptionsChange?.({ hardTrimMediaBox, outputScope });
            }}
          />
          <span>Also update MediaBox (hard trim)</span>
        </label>
      </div>

      <button
        type="button"
        class="cz-btn cz-btn-primary"
        disabled={isProcessing || croppedCount === 0}
        onclick={onExecute}
      >
        {#if isProcessing}
          Applying Per-Page Crop…
        {:else if outputScope === "reattach-all"}
          Crop {croppedCount} Page{croppedCount === 1 ? "" : "s"} &amp; Reattach All
        {:else}
          Export {croppedCount} Cropped Page{croppedCount === 1 ? "" : "s"}
        {/if}
      </button>
    </div>
  </div>
</div>

<style>
  .cz-crop-wb {
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
  }
  .cz-crop-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.65rem;
    padding: 0.65rem 0.85rem;
    background: var(--surface2);
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
  }
  .cz-crop-toolbar-group {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    flex-wrap: wrap;
  }
  .cz-crop-page-indicator {
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--text);
  }
  .cz-crop-page-indicator small {
    font-family: var(--mono);
    color: var(--text-3);
    margin-left: 0.25rem;
  }
  .cz-crop-zoom-val {
    font-family: var(--mono);
    font-size: 0.78rem;
    color: var(--text-2);
    min-width: 3rem;
    text-align: center;
  }
  .cz-crop-split {
    display: grid;
    grid-template-columns: 185px minmax(0, 1fr);
    gap: 0.9rem;
    align-items: start;
  }
  .cz-crop-rail {
    background: var(--surface2);
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    padding: 0.65rem;
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
    max-height: 540px;
  }
  .cz-crop-rail-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 0.75rem;
    font-weight: 700;
    color: var(--text-3);
    text-transform: uppercase;
  }
  .cz-link-btn {
    color: var(--accent-ink, var(--accent));
    font-size: 0.75rem;
    font-weight: 600;
    cursor: pointer;
  }
  .cz-crop-thumb-list {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    overflow-y: auto;
    padding-right: 0.15rem;
  }
  .cz-crop-thumb-item {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    padding: 0.4rem;
    border-radius: var(--r-xs);
    border: 1.5px solid var(--border);
    background: var(--surface);
    text-align: left;
    cursor: pointer;
    flex-shrink: 0;
  }
  .cz-crop-thumb-item.is-active {
    border-color: var(--highlight-border, var(--accent));
    background: var(--highlight-bg, var(--accent-soft));
  }
  .cz-crop-thumb-box {
    position: relative;
    width: 100%;
    aspect-ratio: 1 / 1.3;
    background: #fff;
    border-radius: 3px;
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .cz-crop-thumb-box img {
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
  .cz-crop-thumb-mini-box {
    position: absolute;
    border: 2px solid var(--accent);
    background: color-mix(in oklab, var(--accent) 18%, transparent);
    pointer-events: none;
  }
  .cz-crop-thumb-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 0.74rem;
    font-weight: 600;
    color: var(--text-2);
  }
  .cz-cropped-badge {
    font-size: 0.65rem;
    padding: 0.08rem 0.35rem;
    border-radius: 4px;
    background: var(--highlight-bg, var(--accent-soft));
    color: var(--highlight-fg, var(--accent-ink));
    border: 1px solid var(--highlight-border, var(--accent));
  }
  .cz-raw-badge {
    font-size: 0.65rem;
    color: var(--text-3);
  }
  .cz-crop-stage {
    background: var(--bg2);
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    padding: 1rem;
    min-height: 400px;
    max-height: 540px;
    overflow: auto;
    display: flex;
    align-items: center;
    justify-content: center;
    touch-action: none;
  }
  .cz-crop-canvas-wrap {
    position: relative;
    display: inline-block;
    max-width: 100%;
    box-shadow: var(--shadow-md);
    line-height: 0;
  }
  .cz-crop-canvas {
    display: block;
    max-width: 100%;
    height: auto;
  }
  .cz-crop-loading {
    position: absolute;
    inset: 0;
    background: rgba(0, 0, 0, 0.35);
    color: #fff;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 0.85rem;
    font-weight: 600;
  }
  .cz-crop-overlay-frame {
    position: absolute;
    border: 2px solid var(--accent);
    box-shadow: 0 0 0 9999px rgba(10, 12, 16, 0.48);
    cursor: move;
    touch-action: none;
  }
  .cz-crop-hud-badge {
    position: absolute;
    top: 6px;
    left: 6px;
    padding: 0.15rem 0.45rem;
    border-radius: 4px;
    background: rgba(12, 14, 18, 0.8);
    color: #fff;
    font-family: var(--mono);
    font-size: 0.68rem;
    line-height: 1.2;
    pointer-events: none;
  }
  .cz-h {
    position: absolute;
    width: 12px;
    height: 12px;
    background: var(--surface);
    border: 2px solid var(--accent);
    border-radius: 2px;
    padding: 0;
    cursor: pointer;
  }
  .cz-h.nw { top: -6px; left: -6px; cursor: nwse-resize; }
  .cz-h.n  { top: -6px; left: calc(50% - 6px); cursor: ns-resize; }
  .cz-h.ne { top: -6px; right: -6px; cursor: nesw-resize; }
  .cz-h.e  { top: calc(50% - 6px); right: -6px; cursor: ew-resize; }
  .cz-h.se { bottom: -6px; right: -6px; cursor: nwse-resize; }
  .cz-h.s  { bottom: -6px; left: calc(50% - 6px); cursor: ns-resize; }
  .cz-h.sw { bottom: -6px; left: -6px; cursor: nesw-resize; }
  .cz-h.w  { top: calc(50% - 6px); left: -6px; cursor: ew-resize; }

  .cz-crop-uncropped-banner {
    position: absolute;
    inset: auto 0.75rem 0.75rem 0.75rem;
    padding: 0.65rem 0.85rem;
    border-radius: var(--r-sm);
    background: var(--material-elevated, var(--surface));
    border: 1px solid var(--border-mid);
    color: var(--text);
    font-size: 0.8rem;
    line-height: 1.35;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.65rem;
    flex-wrap: wrap;
    box-shadow: var(--shadow-md);
  }
  .cz-crop-footer-bar {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 0.85rem 1rem;
    background: var(--surface2);
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
  }
  .cz-crop-apply-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.45rem;
  }
  .cz-crop-apply-label {
    font-size: 0.8rem;
    font-weight: 600;
    color: var(--text-2);
  }
  .cz-chip-btn {
    padding: 0.3rem 0.7rem;
    font-size: 0.76rem;
    font-weight: 600;
    border-radius: 9999px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-2);
    cursor: pointer;
  }
  .cz-chip-btn:hover {
    border-color: var(--accent);
    color: var(--text);
  }
  .cz-crop-output-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.85rem;
  }
  .cz-crop-checks {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }
  .cz-check-inline {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    font-size: 0.82rem;
    color: var(--text-2);
    cursor: pointer;
  }
  @media (max-width: 768px) {
    .cz-crop-split {
      grid-template-columns: minmax(0, 1fr);
    }
    .cz-crop-rail {
      max-height: none;
    }
    .cz-crop-thumb-list {
      flex-direction: row;
      overflow-x: auto;
    }
    .cz-crop-thumb-item {
      width: 96px;
    }
    .cz-crop-stage {
      min-height: 300px;
    }
  }
  @media (pointer: coarse) {
    .cz-h {
      width: 18px;
      height: 18px;
    }
  }
</style>
