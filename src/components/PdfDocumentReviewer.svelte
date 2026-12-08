<script lang="ts">
  import { openPdfDocument } from "../lib/pdfLibs";
  import type { RedactionRegion } from "../lib/pdfTools/redactPdf";

  interface WatermarkPreviewConfig {
    text: string;
    opacity: number;
    fontSize: number;
    rotation: number;
    colorHex: string;
  }

  interface PageNumberPreviewConfig {
    position: string;
    format: string;
    startNumber: number;
    batesDigits: number;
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
      | "repair";
    thumbnails: Record<number, string>;
    splitCutAfterPages?: Set<number>; // 1-based page numbers after which a split cut exists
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
  let isRendering = $state(false);
  let lastKey = "";

  // Interactive redaction drag state
  let drawBox = $state<{ x: number; y: number; w: number; h: number } | null>(null);
  let dragOrigin = { x: 0, y: 0 };

  let splitPartByPage = $derived.by(() => {
    const map: number[] = [];
    let part = 1;
    for (let p = 1; p <= totalPages; p++) {
      map.push(part);
      if (splitCutAfterPages.has(p)) part++;
    }
    return map;
  });

  let activePageRedactions = $derived(
    redactions.filter((r) => r.pageIndex === activePage),
  );

  let samplePageLabel = $derived.by(() => {
    if (!pageNumbers) return "";
    const n = pageNumbers.startNumber + activePage;
    if (pageNumbers.format === "bates") {
      return String(n).padStart(Math.max(1, pageNumbers.batesDigits), "0");
    }
    if (pageNumbers.format === "page-of-total") return `Page ${n} of ${pageNumbers.startNumber + totalPages - 1}`;
    if (pageNumbers.format === "dash") return `- ${n} -`;
    return String(n);
  });

  async function renderPreview() {
    if (!pdfBytes || !canvasEl || totalPages === 0) return;
    const key = `${pdfBytes.byteLength}-${activePage}-${zoom}`;
    if (key === lastKey) return;
    lastKey = key;
    isRendering = true;
    let doc: Awaited<ReturnType<typeof openPdfDocument>> | null = null;
    try {
      doc = await openPdfDocument(pdfBytes);
      const page = await doc.getPage(Math.min(doc.numPages, activePage + 1));
      const baseVp = page.getViewport({ scale: 1 });
      pageSizePt = { width: Math.round(baseVp.width), height: Math.round(baseVp.height) };
      const vp = page.getViewport({ scale: 1.25 * zoom });
      canvasEl.width = Math.max(1, Math.round(vp.width));
      canvasEl.height = Math.max(1, Math.round(vp.height));
      const ctx = canvasEl.getContext("2d");
      if (!ctx) return;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvasEl.width, canvasEl.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
    } catch (err) {
      console.warn("[PdfDocumentReviewer] render failed:", err);
    } finally {
      isRendering = false;
      await doc?.destroy().catch(() => {});
    }
  }

  $effect(() => {
    void pdfBytes;
    void activePage;
    void zoom;
    void totalPages;
    if (activePage >= totalPages && totalPages > 0) activePage = 0;
    void renderPreview();
  });

  function startRedactDraw(e: PointerEvent) {
    if (mode !== "redact" || !stageWrapEl) return;
    const rect = stageWrapEl.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    dragOrigin = { x, y };
    drawBox = { x, y, w: 0, h: 0 };
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  }

  function moveRedactDraw(e: PointerEvent) {
    if (!drawBox || !stageWrapEl) return;
    const rect = stageWrapEl.getBoundingClientRect();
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
    if (box.w < 0.015 || box.h < 0.012) return;
    const pdfX = Math.round(box.x * pageSizePt.width);
    const pdfW = Math.max(10, Math.round(box.w * pageSizePt.width));
    const pdfH = Math.max(10, Math.round(box.h * pageSizePt.height));
    const pdfY = Math.max(0, Math.round((1 - box.y - box.h) * pageSizePt.height));
    onAddRedaction?.({
      pageIndex: activePage,
      x: pdfX,
      y: pdfY,
      width: pdfW,
      height: pdfH,
      reason: "[REDACTED]",
    });
  }
</script>

<div class="cz-rev-shell">
  <div class="cz-rev-bar">
    <div class="cz-rev-nav">
      <button
        type="button"
        class="cz-btn cz-btn-secondary cz-btn-sm"
        disabled={activePage === 0}
        onclick={() => (activePage = Math.max(0, activePage - 1))}
      >
        ←
      </button>
      <span class="cz-rev-label">
        Preview · Page {activePage + 1} / {totalPages}
        <small>({pageSizePt.width}×{pageSizePt.height} pt)</small>
      </span>
      <button
        type="button"
        class="cz-btn cz-btn-secondary cz-btn-sm"
        disabled={activePage >= totalPages - 1}
        onclick={() => (activePage = Math.min(totalPages - 1, activePage + 1))}
      >
        →
      </button>
    </div>

    <div class="cz-rev-mode-hint">
      {#if mode === "split"}
        Click scissor dividers between thumbnails to cut
      {:else if mode === "redact"}
        Drag on preview to draw a redaction box
      {:else if mode === "watermark"}
        Live watermark preview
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
        onclick={() => (zoom = Math.max(0.75, +(zoom - 0.25).toFixed(2)))}
      >
        −
      </button>
      <span>{Math.round(zoom * 100)}%</span>
      <button
        type="button"
        class="cz-btn cz-btn-ghost cz-btn-sm"
        onclick={() => (zoom = Math.min(1.5, +(zoom + 0.25).toFixed(2)))}
      >
        +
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
              <span class="cz-rev-part-pill">Part {splitPartByPage[idx]}</span>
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
            ✂
          </button>
        {/if}
      {/each}
    </div>

    <div class="cz-rev-canvas-area">
      <div
        class="cz-rev-canvas-frame"
        class:is-redact={mode === "redact"}
        bind:this={stageWrapEl}
        onpointerdown={startRedactDraw}
        onpointermove={moveRedactDraw}
        onpointerup={finishRedactDraw}
      >
        <canvas bind:this={canvasEl} class="cz-rev-canvas"></canvas>
        {#if isRendering}
          <div class="cz-rev-busy">Rendering…</div>
        {/if}

        {#if mode === "watermark" && watermark?.text}
          <div
            class="cz-wm-preview"
            style={`opacity:${watermark.opacity};color:${watermark.colorHex};font-size:${Math.max(14, Math.round(watermark.fontSize * 0.55))}px;transform:translate(-50%,-50%) rotate(${watermark.rotation}deg);`}
          >
            {watermark.text}
          </div>
        {/if}

        {#if mode === "page-numbers" && pageNumbers}
          <div class="cz-pn-preview pos-{pageNumbers.position}">
            {samplePageLabel}
          </div>
        {/if}

        {#if mode === "redact"}
          {#each activePageRedactions as r, rIdx (rIdx)}
            <div
              class="cz-redact-box"
              style={`left:${(r.x / pageSizePt.width) * 100}%;bottom:${(r.y / pageSizePt.height) * 100}%;width:${(r.width / pageSizePt.width) * 100}%;height:${(r.height / pageSizePt.height) * 100}%;`}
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

<style>
  .cz-rev-shell {
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface2);
    overflow: hidden;
    margin-bottom: 1rem;
  }
  .cz-rev-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.5rem;
    padding: 0.55rem 0.85rem;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
  }
  .cz-rev-nav {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }
  .cz-rev-label {
    font-size: 0.8rem;
    font-weight: 600;
    color: var(--text);
  }
  .cz-rev-label small {
    font-family: var(--mono);
    color: var(--text-3);
  }
  .cz-rev-mode-hint {
    font-size: 0.74rem;
    font-weight: 600;
    color: var(--accent-ink, var(--accent));
  }
  .cz-rev-zoom {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    font-family: var(--mono);
    font-size: 0.75rem;
    color: var(--text-2);
  }
  .cz-rev-body {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
    padding: 0.75rem;
  }
  .cz-rev-thumbs {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    overflow-x: auto;
    padding-bottom: 0.3rem;
  }
  .cz-rev-thumb {
    width: 72px;
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    padding: 0.25rem;
    border: 1.5px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
    cursor: pointer;
  }
  .cz-rev-thumb.is-active {
    border-color: var(--highlight-border, var(--accent));
    background: var(--highlight-bg, var(--accent-soft));
  }
  .cz-rev-thumb.is-removed {
    opacity: 0.5;
    border-color: var(--rose);
  }
  .cz-rev-thumb-img {
    width: 100%;
    aspect-ratio: 1 / 1.3;
    background: #fff;
    border-radius: 3px;
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 0.68rem;
    color: #555;
  }
  .cz-rev-thumb-img img {
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
  .cz-rev-thumb-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 0.66rem;
    color: var(--text-2);
    font-weight: 600;
  }
  .cz-rev-part-pill {
    padding: 0 0.25rem;
    border-radius: 3px;
    background: var(--highlight-bg, var(--accent-soft));
    color: var(--highlight-fg, var(--accent-ink));
  }
  .cz-rev-del-pill {
    color: var(--rose);
  }
  .cz-scissor-cut {
    flex-shrink: 0;
    width: 24px;
    height: 64px;
    border-radius: 6px;
    border: 1px dashed var(--border-mid);
    color: var(--text-3);
    font-size: 0.85rem;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }
  .cz-scissor-cut.is-cut {
    border-style: solid;
    border-color: var(--accent);
    background: var(--highlight-bg, var(--accent-soft));
    color: var(--highlight-fg, var(--accent-ink));
  }
  .cz-rev-canvas-area {
    display: flex;
    justify-content: center;
    align-items: center;
    background: var(--bg2);
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    padding: 0.75rem;
    max-height: 390px;
    overflow: auto;
  }
  .cz-rev-canvas-frame {
    position: relative;
    display: inline-block;
    max-width: 100%;
    line-height: 0;
    box-shadow: var(--shadow-md);
  }
  .cz-rev-canvas-frame.is-redact {
    cursor: crosshair;
    touch-action: none;
  }
  .cz-rev-canvas {
    display: block;
    max-width: 100%;
    height: auto;
  }
  .cz-rev-busy {
    position: absolute;
    inset: 0;
    background: rgba(0, 0, 0, 0.35);
    color: #fff;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 0.82rem;
  }
  .cz-wm-preview {
    position: absolute;
    left: 50%;
    top: 50%;
    font-weight: 800;
    white-space: nowrap;
    pointer-events: none;
    line-height: 1;
  }
  .cz-pn-preview {
    position: absolute;
    padding: 0.16rem 0.45rem;
    border-radius: 4px;
    background: rgba(15, 23, 42, 0.78);
    color: #fff;
    font-family: var(--mono);
    font-size: 0.72rem;
    line-height: 1.2;
    pointer-events: none;
  }
  .cz-pn-preview.pos-top-left { top: 10px; left: 12px; }
  .cz-pn-preview.pos-top-center { top: 10px; left: 50%; transform: translateX(-50%); }
  .cz-pn-preview.pos-top-right { top: 10px; right: 12px; }
  .cz-pn-preview.pos-bottom-left { bottom: 10px; left: 12px; }
  .cz-pn-preview.pos-bottom-center { bottom: 10px; left: 50%; transform: translateX(-50%); }
  .cz-pn-preview.pos-bottom-right { bottom: 10px; right: 12px; }

  .cz-redact-box {
    position: absolute;
    background: rgba(12, 12, 16, 0.84);
    border: 1.5px solid #ef4444;
    color: #fff;
    font-size: 0.62rem;
    font-family: var(--mono);
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    line-height: 1;
    pointer-events: none;
  }
  .cz-redact-box.is-drawing {
    background: rgba(239, 68, 68, 0.25);
  }
</style>
