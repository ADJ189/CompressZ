<script lang="ts">
  import { openPdfDocument } from "../lib/pdfLibs";
  import MacIcon from "./MacIcon.svelte";
  import {
    formatPageNumber,
    type PageNumberFormat,
  } from "../lib/pdfTools/pageNumbersPdf";
  import type { RedactionRegion } from "../lib/pdfTools/redactPdf";

  interface PdfViewportLike {
    width: number;
    height: number;
    convertToPdfPoint(x: number, y: number): [number, number];
    convertToViewportPoint(x: number, y: number): [number, number];
  }

  interface WatermarkPreviewConfig {
    text: string;
    opacity: number;
    fontSize: number;
    rotation: number;
    colorHex: string;
    tiled?: boolean;
  }

  interface PageNumberPreviewConfig {
    position: string;
    format: PageNumberFormat;
    customPattern?: string;
    startNumber: number;
    targetPages?: number[];
    batesPrefix?: string;
    batesDigits: number;
    batesSuffix?: string;
  }

  interface Props {
    pdfBytes: Uint8Array;
    totalPages: number;
    mode:
      | "split"
      | "remove"
      | "page-numbers"
      | "nup"
      | "watermark"
      | "redact"
      | "forms"
      | "security"
      | "metadata"
      | "repair"
      | "review";
    thumbnails: Record<number, string>;
    splitCutAfterPages?: Set<number>; // 1-based page numbers after which a split cut exists
    splitPartLabels?: (string | null)[];
    watermark?: WatermarkPreviewConfig;
    pageNumbers?: PageNumberPreviewConfig;
    redactions?: RedactionRegion[];
    removedPagesZero?: Set<number>;
    nupPagesPerSheet?: number;
    onNeedThumbnail?: (idx: number) => void;
    onToggleSplitCut?: (afterPage1Based: number) => void;
    onAddRedaction?: (region: RedactionRegion) => void;
  }

  let {
    pdfBytes,
    totalPages,
    mode,
    thumbnails,
    splitCutAfterPages = new Set(),
    splitPartLabels,
    watermark,
    pageNumbers,
    redactions = [],
    removedPagesZero = new Set(),
    nupPagesPerSheet = 2,
    onNeedThumbnail,
    onToggleSplitCut,
    onAddRedaction,
  }: Props = $props();

  let activePage = $state(0);
  let zoom = $state(1);
  let canvasEl = $state<HTMLCanvasElement | null>(null);
  let stageWrapEl = $state<HTMLDivElement | null>(null);
  let pageSizePt = $state({ width: 612, height: 792 });
  let baseViewport = $state<PdfViewportLike | null>(null);
  let isRendering = $state(false);
  let lastKey = "";
  let lastRenderBytes: Uint8Array | null = null;
  let renderedBytes = $state<Uint8Array | null>(null);
  let renderedPage = $state<number>(-1);
  let renderGen = 0;
  let activeRenderTask: { cancel?: () => void } | null = null;
  let prevSelectionPage = -1;
  let prevSelectionBytes: Uint8Array | null = null;

  // Interactive redaction drag state
  let drawBox = $state<{ x: number; y: number; w: number; h: number } | null>(null);
  let dragOrigin = { x: 0, y: 0 };
  let dragPage = -1;
  let dragBytes: Uint8Array | null = null;

  let canDrawRedact = $derived(
    mode === "redact" &&
      !isRendering &&
      renderedBytes === pdfBytes &&
      renderedPage === activePage &&
      baseViewport !== null,
  );

  let splitPartByPage = $derived.by(() => {
    if (splitPartLabels && splitPartLabels.length === totalPages) {
      return splitPartLabels;
    }
    const map: string[] = [];
    let part = 1;
    for (let p = 1; p <= totalPages; p++) {
      map.push(`Part ${part}`);
      if (splitCutAfterPages.has(p)) part++;
    }
    return map;
  });

  let activePageRedactions = $derived(
    redactions.filter((r) => r.pageIndex === activePage),
  );

  let samplePageLabel = $derived.by(() => {
    if (!pageNumbers) return "";
    let planOffset = activePage;
    if (pageNumbers.targetPages) {
      const idxInPlan = pageNumbers.targetPages.indexOf(activePage);
      if (idxInPlan === -1) return "";
      planOffset = idxInPlan;
    }
    const n = pageNumbers.startNumber + planOffset;
    return formatPageNumber(
      n,
      totalPages,
      pageNumbers.format,
      pageNumbers.customPattern,
      pageNumbers.batesPrefix ?? "",
      pageNumbers.batesDigits,
      pageNumbers.batesSuffix ?? "",
    );
  });

  async function renderPreview() {
    if (!pdfBytes || !canvasEl || totalPages === 0) return;
    const key = `${pdfBytes.byteLength}-${activePage}-${zoom}`;
    if (key === lastKey && pdfBytes === lastRenderBytes) return;
    lastKey = key;
    lastRenderBytes = pdfBytes;

    try {
      activeRenderTask?.cancel?.();
    } catch {
      /* ignore */
    }
    const myGen = ++renderGen;
    const targetPage = activePage;
    const targetBytes = pdfBytes;
    renderedBytes = null;
    renderedPage = -1;
    baseViewport = null;
    isRendering = true;
    let doc: Awaited<ReturnType<typeof openPdfDocument>> | null = null;
    try {
      doc = await openPdfDocument(targetBytes);
      if (myGen !== renderGen || targetPage !== activePage || targetBytes !== pdfBytes) return;
      const page = await doc.getPage(Math.min(doc.numPages, targetPage + 1));
      if (myGen !== renderGen || targetPage !== activePage || targetBytes !== pdfBytes) return;
      const baseVp = page.getViewport({ scale: 1 }) as unknown as PdfViewportLike;
      const vp = page.getViewport({ scale: 1.25 * zoom });
      if (!canvasEl) return;
      canvasEl.width = Math.max(1, Math.round(vp.width));
      canvasEl.height = Math.max(1, Math.round(vp.height));
      const ctx = canvasEl.getContext("2d");
      if (!ctx) return;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvasEl.width, canvasEl.height);
      const task = page.render({ canvasContext: ctx, viewport: vp });
      activeRenderTask = task as { cancel?: () => void };
      await task.promise;
      if (myGen !== renderGen || targetPage !== activePage || targetBytes !== pdfBytes) return;
      baseViewport = baseVp;
      pageSizePt = { width: Math.round(baseVp.width), height: Math.round(baseVp.height) };
      renderedBytes = targetBytes;
      renderedPage = targetPage;
    } catch (err) {
      if (myGen === renderGen) {
        lastKey = "";
        lastRenderBytes = null;
        console.warn("[PdfDocumentReviewer] render failed:", err);
      }
    } finally {
      if (myGen === renderGen) {
        activeRenderTask = null;
        isRendering = false;
      }
      await doc?.destroy().catch(() => {});
    }
  }

  $effect(() => {
    void pdfBytes;
    void activePage;
    void zoom;
    void totalPages;
    if (activePage >= totalPages && totalPages > 0) activePage = 0;
    if (activePage !== prevSelectionPage || pdfBytes !== prevSelectionBytes) {
      prevSelectionPage = activePage;
      prevSelectionBytes = pdfBytes;
      drawBox = null;
      renderedBytes = null;
      renderedPage = -1;
      baseViewport = null;
    }
    void renderPreview();
  });

  function startRedactDraw(e: PointerEvent) {
    if (!canDrawRedact || !stageWrapEl) return;
    const rect = stageWrapEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    dragPage = activePage;
    dragBytes = pdfBytes;
    dragOrigin = { x, y };
    drawBox = { x, y, w: 0, h: 0 };
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  }

  function moveRedactDraw(e: PointerEvent) {
    if (!drawBox) return;
    if (!canDrawRedact || !stageWrapEl || dragPage !== activePage || dragBytes !== pdfBytes) {
      drawBox = null;
      return;
    }
    const rect = stageWrapEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const cx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const cy = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    drawBox = {
      x: Math.min(dragOrigin.x, cx),
      y: Math.min(dragOrigin.y, cy),
      w: Math.abs(cx - dragOrigin.x),
      h: Math.abs(cy - dragOrigin.y),
    };
  }

  function finishRedactDraw() {
    if (!drawBox) return;
    const box = drawBox;
    drawBox = null;
    if (!canDrawRedact || dragPage !== activePage || dragBytes !== pdfBytes) return;
    if (box.w < 0.015 || box.h < 0.012) return;
    let pdfX: number;
    let pdfY: number;
    let pdfW: number;
    let pdfH: number;
    const vp = baseViewport;
    if (vp && typeof vp.convertToPdfPoint === "function") {
      const [p1x, p1y] = vp.convertToPdfPoint(box.x * vp.width, box.y * vp.height);
      const [p2x, p2y] = vp.convertToPdfPoint((box.x + box.w) * vp.width, (box.y + box.h) * vp.height);
      pdfX = Math.round(Math.min(p1x, p2x));
      pdfY = Math.round(Math.min(p1y, p2y));
      pdfW = Math.max(10, Math.round(Math.abs(p2x - p1x)));
      pdfH = Math.max(10, Math.round(Math.abs(p2y - p1y)));
    } else {
      pdfX = Math.round(box.x * pageSizePt.width);
      pdfW = Math.max(10, Math.round(box.w * pageSizePt.width));
      pdfH = Math.max(10, Math.round(box.h * pageSizePt.height));
      pdfY = Math.max(0, Math.round((1 - box.y - box.h) * pageSizePt.height));
    }
    onAddRedaction?.({
      pageIndex: dragPage,
      x: pdfX,
      y: pdfY,
      width: pdfW,
      height: pdfH,
      reason: "[REDACTED]",
    });
  }

  function redactionBoxStyle(r: RedactionRegion): string {
    const vp = baseViewport;
    if (vp && typeof vp.convertToViewportPoint === "function" && vp.width > 0 && vp.height > 0) {
      const [v1x, v1y] = vp.convertToViewportPoint(r.x, r.y);
      const [v2x, v2y] = vp.convertToViewportPoint(r.x + r.width, r.y + r.height);
      const leftPct = (Math.min(v1x, v2x) / vp.width) * 100;
      const topPct = (Math.min(v1y, v2y) / vp.height) * 100;
      const widthPct = (Math.abs(v2x - v1x) / vp.width) * 100;
      const heightPct = (Math.abs(v2y - v1y) / vp.height) * 100;
      return `left:${leftPct}%;top:${topPct}%;width:${widthPct}%;height:${heightPct}%;`;
    }
    return `left:${(r.x / pageSizePt.width) * 100}%;bottom:${(r.y / pageSizePt.height) * 100}%;width:${(r.width / pageSizePt.width) * 100}%;height:${(r.height / pageSizePt.height) * 100}%;`;
  }
</script>

<div class="cz-rev-shell">
  <div class="cz-rev-bar">
    <div class="cz-rev-nav">
      <button
        type="button"
        class="cz-btn cz-btn-secondary cz-btn-sm"
        aria-label="Previous page"
        disabled={activePage === 0}
        onclick={() => (activePage = Math.max(0, activePage - 1))}
      >
        <MacIcon name="arrow-left" size={13} />
      </button>
      <span class="cz-rev-label">
        Preview · Page {activePage + 1} / {totalPages}
        <small>({pageSizePt.width}×{pageSizePt.height} pt)</small>
      </span>
      <button
        type="button"
        class="cz-btn cz-btn-secondary cz-btn-sm"
        aria-label="Next page"
        disabled={activePage >= totalPages - 1}
        onclick={() => (activePage = Math.min(totalPages - 1, activePage + 1))}
      >
        <MacIcon name="arrow-right" size={13} />
      </button>
    </div>

    <div class="cz-rev-mode-hint">
      {#if mode === "split"}
        Click scissor dividers between thumbnails to cut
      {:else if mode === "redact"}
        Drag on preview to draw a redaction box
      {:else if mode === "watermark"}
        {watermark?.tiled ? "Live tiled watermark preview" : "Live single-stamp watermark preview"}
      {:else if mode === "page-numbers"}
        Live page number placement preview
      {:else}
        Live Document Review
      {/if}
    </div>

    <div class="cz-rev-zoom">
      <button
        type="button"
        class="cz-btn cz-btn-ghost cz-btn-sm"
        aria-label="Zoom out"
        onclick={() => (zoom = Math.max(0.75, +(zoom - 0.25).toFixed(2)))}
      >
        <MacIcon name="minus" size={13} strokeWidth={2.4} />
      </button>
      <span>{Math.round(zoom * 100)}%</span>
      <button
        type="button"
        class="cz-btn cz-btn-ghost cz-btn-sm"
        aria-label="Zoom in"
        onclick={() => (zoom = Math.min(1.5, +(zoom + 0.25).toFixed(2)))}
      >
        <MacIcon name="plus" size={13} strokeWidth={2.4} />
      </button>
    </div>
  </div>

  <div class="cz-rev-body">
    <div class="cz-rev-thumbs" role="list" aria-label="Document review pages">
      {#each Array.from({ length: totalPages }, (_, i) => i) as idx (idx)}
        <button
          type="button"
          class="cz-rev-thumb"
          class:is-active={activePage === idx}
          class:is-removed={removedPagesZero.has(idx)}
          onclick={() => {
            activePage = idx;
            onNeedThumbnail?.(idx);
          }}
        >
          <div class="cz-rev-thumb-img">
            {#if thumbnails[idx]}
              <img src={thumbnails[idx]} alt={`Page ${idx + 1}`} />
            {:else}
              <span>P.{idx + 1}</span>
            {/if}
          </div>
          <div class="cz-rev-thumb-foot">
            <span>#{idx + 1}</span>
            {#if mode === "split"}
              <span class="cz-rev-part-pill">{splitPartByPage[idx] ?? "Skip"}</span>
            {:else if mode === "nup"}
              <span class="cz-rev-part-pill">S.{Math.floor(idx / Math.max(1, nupPagesPerSheet)) + 1}</span>
            {:else if removedPagesZero.has(idx)}
              <span class="cz-rev-del-pill">Del</span>
            {/if}
          </div>
        </button>

        {#if mode === "split" && idx < totalPages - 1}
          {@const cutActive = splitCutAfterPages.has(idx + 1)}
          <button
            type="button"
            class="cz-scissor-cut"
            class:is-cut={cutActive}
            title={cutActive ? `Remove cut after page ${idx + 1}` : `Split after page ${idx + 1}`}
            onclick={() => onToggleSplitCut?.(idx + 1)}
          >
            <MacIcon name="scissors" size={12} />
          </button>
        {/if}
      {/each}
    </div>

    <div class="cz-rev-canvas-area">
      <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
      <div
        class="cz-rev-canvas-frame"
        class:is-redact={mode === "redact"}
        role={mode === "redact" ? "application" : "region"}
        aria-label={mode === "redact" ? "PDF redaction canvas. Drag to draw a redaction box, press Escape to cancel." : "PDF preview canvas"}
        tabindex={mode === "redact" ? 0 : undefined}
        bind:this={stageWrapEl}
        onpointerdown={startRedactDraw}
        onpointermove={moveRedactDraw}
        onpointerup={finishRedactDraw}
        onpointercancel={() => (drawBox = null)}
        onkeydown={(e) => {
          if (e.key === "Escape" && drawBox) {
            drawBox = null;
            e.preventDefault();
          }
        }}
      >
        <canvas bind:this={canvasEl} class="cz-rev-canvas"></canvas>
        {#if isRendering}
          <div class="cz-rev-busy">Rendering…</div>
        {/if}

        {#if mode === "watermark" && watermark?.text}
          {#if watermark.tiled}
            <div class="cz-wm-tiled-preview" aria-hidden="true">
              {#each Array.from({ length: 9 }) as _cell}
                <span
                  class="cz-wm-tile-stamp"
                  style={`opacity:${watermark.opacity};color:${watermark.colorHex};font-size:${Math.max(11, Math.round(watermark.fontSize * 0.34))}px;transform:rotate(${watermark.rotation}deg);`}
                >
                  {watermark.text}
                </span>
              {/each}
            </div>
          {:else}
            <div
              class="cz-wm-preview"
              style={`opacity:${watermark.opacity};color:${watermark.colorHex};font-size:${Math.max(14, Math.round(watermark.fontSize * 0.55))}px;transform:translate(-50%,-50%) rotate(${watermark.rotation}deg);`}
            >
              {watermark.text}
            </div>
          {/if}
        {/if}

        {#if mode === "page-numbers" && pageNumbers && samplePageLabel}
          <div class="cz-pn-preview pos-{pageNumbers.position}">
            {samplePageLabel}
          </div>
        {/if}

        {#if mode === "redact"}
          {#each activePageRedactions as r, rIdx (rIdx)}
            <div
              class="cz-redact-box"
              style={redactionBoxStyle(r)}
            >
              <span>{r.reason || "REDACTED"}</span>
            </div>
          {/each}
          {#if drawBox}
            <div
              class="cz-redact-box is-drawing"
              style={`left:${drawBox.x * 100}%;top:${drawBox.y * 100}%;width:${drawBox.w * 100}%;height:${drawBox.h * 100}%;`}
            ></div>
          {/if}
        {/if}
      </div>
    </div>
  </div>
</div>
