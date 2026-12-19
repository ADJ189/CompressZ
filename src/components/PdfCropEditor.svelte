<script lang="ts">
  import { openPdfDocument } from "../lib/pdfLibs";
  import MacIcon from "./MacIcon.svelte";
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
    isLoading?: boolean;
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
    isLoading = false,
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
  let cropFrameEl = $state<HTMLDivElement | null>(null);
  let pageSizePt = $state<{ width: number; height: number; rotate: number }>({
    width: 612,
    height: 792,
    rotate: 0,
  });
  let isRenderingPage = $state(false);
  let lastRenderKey = "";
  let lastRenderBytes: Uint8Array | null = null;
  let renderedDoc = $state<Uint8Array | null>(null);
  let renderedPage = $state<number>(-1);
  let renderGen = 0;
  let activeRenderTask: { cancel?: () => void } | null = null;
  let prevSelectionDoc: Uint8Array | null = null;
  let prevSelectionPage = -1;

  let canAutoCrop = $derived(
    !isRenderingPage &&
      renderedDoc === pdfBytes &&
      renderedPage === activePage &&
      Boolean(canvasEl),
  );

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
    if (!canAutoCrop || !canvasEl || canvasEl.width === 0 || canvasEl.height === 0) return;
    const ctx = canvasEl.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;
    const targetPage = activePage;
    const targetDoc = pdfBytes;
    const w = canvasEl.width;
    const h = canvasEl.height;
    const img = ctx.getImageData(0, 0, w, h);
    const bounds = await detectContentBoundsWasm(img.data, w, h, 14);
    if (
      targetPage !== activePage ||
      targetDoc !== pdfBytes ||
      renderedDoc !== targetDoc ||
      renderedPage !== targetPage
    ) {
      return;
    }
    let box: NormalizedCropRect | null = null;
    if (bounds) {
      const padX = Math.max(6, Math.round(w * 0.015));
      const padY = Math.max(6, Math.round(h * 0.015));
      const x0 = Math.max(0, bounds.x - padX);
      const y0 = Math.max(0, bounds.y - padY);
      const x1 = Math.min(w, bounds.x + bounds.width + padX);
      const y1 = Math.min(h, bounds.y + bounds.height + padY);
      box = clampRect({
        x: x0 / w,
        y: y0 / h,
        width: (x1 - x0) / w,
        height: (y1 - y0) / h,
      });
    }
    if (!box) {
      toast("No uniform margin border detected on this page", "info");
      return;
    }
    updatePageRect(targetPage, box);
    toast("Tight content bounds detected via Rust WASM", "success");
  }

  async function renderActivePage() {
    if (!pdfBytes || !canvasEl || totalPages === 0) return;
    const key = `${pdfBytes.byteLength}-${activePage}-${zoom}`;
    if (key === lastRenderKey && pdfBytes === lastRenderBytes) return;
    lastRenderKey = key;
    lastRenderBytes = pdfBytes;

    try {
      activeRenderTask?.cancel?.();
    } catch {
      /* ignore */
    }
    const myGen = ++renderGen;
    const targetPage = activePage;
    const targetBytes = pdfBytes;
    renderedDoc = null;
    renderedPage = -1;
    isRenderingPage = true;
    let doc: Awaited<ReturnType<typeof openPdfDocument>> | null = null;
    try {
      doc = await openPdfDocument(targetBytes);
      if (myGen !== renderGen || targetPage !== activePage || targetBytes !== pdfBytes) return;
      const pageNum = Math.min(doc.numPages, Math.max(1, targetPage + 1));
      const page = await doc.getPage(pageNum);
      if (myGen !== renderGen || targetPage !== activePage || targetBytes !== pdfBytes) return;
      const baseVp = page.getViewport({ scale: 1 });
      pageSizePt = {
        width: Math.round(baseVp.width),
        height: Math.round(baseVp.height),
        rotate: page.rotate ?? 0,
      };
      const targetScale = 1.45 * zoom;
      const vp = page.getViewport({ scale: targetScale });
      if (!canvasEl) return;
      canvasEl.width = Math.max(1, Math.round(vp.width));
      canvasEl.height = Math.max(1, Math.round(vp.height));
      const ctx = canvasEl.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvasEl.width, canvasEl.height);
      const task = page.render({ canvasContext: ctx, viewport: vp });
      activeRenderTask = task as { cancel?: () => void };
      await task.promise;
      if (myGen !== renderGen || targetPage !== activePage || targetBytes !== pdfBytes) return;
      renderedDoc = targetBytes;
      renderedPage = targetPage;
    } catch (err) {
      if (myGen === renderGen) {
        lastRenderKey = "";
        lastRenderBytes = null;
        console.warn("[PdfCropEditor] render failed:", err);
      }
    } finally {
      if (myGen === renderGen) {
        activeRenderTask = null;
        isRenderingPage = false;
      }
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
    if (pdfBytes !== prevSelectionDoc || activePage !== prevSelectionPage) {
      prevSelectionDoc = pdfBytes;
      prevSelectionPage = activePage;
      renderedDoc = null;
      renderedPage = -1;
    }
    void renderActivePage();
  });

  function startDrag(e: PointerEvent, mode: DragMode) {
    e.preventDefault();
    e.stopPropagation();
    cropFrameEl?.focus({ preventScroll: true });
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

  function handleCropKeydown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      if (dragMode) {
        dragMode = null;
        e.preventDefault();
      }
      return;
    }
    const base = activeRect;
    if (!base) return;
    const step = e.shiftKey ? 0.05 : 0.01;
    const r = { ...base };
    let handled = true;
    if (e.altKey) {
      if (e.key === "ArrowRight") r.width = Math.min(1 - r.x, r.width + step);
      else if (e.key === "ArrowLeft") r.width = Math.max(0.08, r.width - step);
      else if (e.key === "ArrowDown") r.height = Math.min(1 - r.y, r.height + step);
      else if (e.key === "ArrowUp") r.height = Math.max(0.08, r.height - step);
      else handled = false;
    } else {
      if (e.key === "ArrowRight") r.x = Math.min(1 - r.width, r.x + step);
      else if (e.key === "ArrowLeft") r.x = Math.max(0, r.x - step);
      else if (e.key === "ArrowDown") r.y = Math.min(1 - r.height, r.y + step);
      else if (e.key === "ArrowUp") r.y = Math.max(0, r.y - step);
      else handled = false;
    }
    if (handled) {
      e.preventDefault();
      updatePageRect(activePage, r);
    }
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
        <MacIcon name="arrow-left" size={13} />
        Prev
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
        Next
        <MacIcon name="arrow-right" size={13} />
      </button>
    </div>

    <div class="cz-crop-toolbar-group">
      <button
        type="button"
        class="cz-btn cz-btn-secondary cz-btn-sm"
        disabled={!canAutoCrop || isProcessing || isLoading}
        onclick={autoCropWhitespace}
        title="Tightly snap to page ink bounds using Rust WASM"
      >
        <MacIcon name="sparkles" size={13} />
        Auto-Crop Whitespace
      </button>
      {#if !activeRect}
        <button
          type="button"
          class="cz-btn cz-btn-secondary cz-btn-sm"
          onclick={() => updatePageRect(activePage, DEFAULT_RECT)}
        >
          <MacIcon name="crop" size={13} />
          Enable Crop Frame
        </button>
      {:else}
        <button
          type="button"
          class="cz-btn cz-btn-ghost cz-btn-sm"
          onclick={() => updatePageRect(activePage, null)}
        >
          <MacIcon name="undo" size={13} />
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
        <MacIcon name="minus" size={13} strokeWidth={2.4} />
      </button>
      <span class="cz-crop-zoom-val">{Math.round(zoom * 100)}%</span>
      <button
        type="button"
        class="cz-btn cz-btn-ghost cz-btn-sm"
        disabled={zoom >= 1.75}
        onclick={() => (zoom = Math.min(1.75, +(zoom + 0.25).toFixed(2)))}
        aria-label="Zoom in"
      >
        <MacIcon name="plus" size={13} strokeWidth={2.4} />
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
      role="region"
      aria-label="PDF crop stage"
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
          <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
          <div
            bind:this={cropFrameEl}
            class="cz-crop-overlay-frame"
            role="application"
            aria-label="Crop region. Use arrow keys to move, Alt plus arrow keys to resize, Shift for larger steps."
            tabindex="0"
            style={`left:${activeRect.x * 100}%;top:${activeRect.y * 100}%;width:${activeRect.width * 100}%;height:${activeRect.height * 100}%;`}
            onpointerdown={(e) => startDrag(e, "move")}
            onkeydown={handleCropKeydown}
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
        disabled={isProcessing || isLoading || croppedCount === 0}
        onclick={onExecute}
      >
        <MacIcon name="crop" size={14} />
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
