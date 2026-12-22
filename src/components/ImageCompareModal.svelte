<script lang="ts">
  import { tick, untrack } from "svelte";
  import { formatBytes, type FileEntry } from "../lib/types";
  import { heicPreviewBlob, isHeicFile } from "../lib/imageDecode";
  import { computeComparisonMetrics, renderPixelDiffRgba, type CompareMetrics } from "../lib/imageCompare";
  import { getFFmpeg, ffExec, ffJob } from "../lib/ffmpeg";
  import { makeCanvas, get2D } from "../lib/gpu";
  import { encodeCanvasBlob } from "../lib/canvasEncode";
  import { toast } from "../toast";
  import MacIcon from "./MacIcon.svelte";

  type CompareMode = "slide" | "toggle" | "onion" | "side" | "diff";

  interface Props {
    entry: FileEntry | null;
    returnFocusTo?: HTMLElement | null;
    onClose: () => void;
    onDownload: (entry: FileEntry) => void;
  }

  let { entry, returnFocusTo = null, onClose, onDownload }: Props = $props();
  let compareMode = $state<CompareMode>("slide");
  let splitPct = $state(50);
  let onionOpacity = $state(50);
  let toggleShowOriginal = $state(false);
  let diffGain = $state(4);
  let origUrl = $state<string | null>(null);
  let compUrl = $state<string | null>(null);
  let diffUrl = $state<string | null>(null);
  let metrics = $state<CompareMetrics | null>(null);
  let exportingGif = $state(false);
  let origLoading = $state(false);
  let origError = $state(false);
  let dialogEl: HTMLDialogElement | undefined = $state();
  let returnFocusEl: HTMLElement | null = null;
  let syncingClose = false;
  let activeDiffUrl: string | null = null;

  const isOpen = $derived(Boolean(entry && entry.compressedBlob));

  function restoreReturnFocus() {
    const target = returnFocusEl;
    returnFocusEl = null;
    if (target && target.isConnected) {
      target.focus();
      queueMicrotask(() => {
        if (target.isConnected && document.activeElement === document.body) {
          target.focus();
        }
      });
    }
  }

  function requestClose() {
    syncingClose = true;
    try {
      if (dialogEl?.open) {
        dialogEl.close();
      }
      restoreReturnFocus();
      if (entry) {
        onClose();
      }
    } finally {
      syncingClose = false;
    }
  }

  $effect(() => {
    const current = entry;
    const blob = current?.compressedBlob;
    if (!current || !blob) {
      origUrl = null;
      compUrl = null;
      if (activeDiffUrl) {
        URL.revokeObjectURL(activeDiffUrl);
        activeDiffUrl = null;
      }
      diffUrl = null;
      metrics = null;
      origLoading = false;
      origError = false;
      if (dialogEl?.open) {
        syncingClose = true;
        try {
          dialogEl.close();
        } finally {
          syncingClose = false;
        }
      }
      restoreReturnFocus();
      return;
    }

    if (returnFocusTo && !dialogEl?.contains(returnFocusTo)) {
      returnFocusEl = returnFocusTo;
    } else if (
      typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement &&
      !dialogEl?.contains(document.activeElement)
    ) {
      returnFocusEl = document.activeElement;
    }

    let disposed = false;
    let nextOrig: string | null = null;
    const nextComp = URL.createObjectURL(blob);
    splitPct = 50;
    onionOpacity = 50;
    toggleShowOriginal = false;
    compareMode = "slide";
    metrics = null;
    if (activeDiffUrl) {
      URL.revokeObjectURL(activeDiffUrl);
      activeDiffUrl = null;
    }
    diffUrl = null;
    origError = false;
    compUrl = nextComp;
    const initialGain = untrack(() => diffGain);

    if (isHeicFile(current.file)) {
      origUrl = null;
      origLoading = true;
      void heicPreviewBlob(current.file).then((decodedBlob) => {
        if (disposed) return;
        origLoading = false;
        const previewSource = decodedBlob ?? current.file;
        nextOrig = URL.createObjectURL(previewSource);
        origUrl = nextOrig;
        void computeMetricsAndDiff(previewSource, blob, initialGain, () => disposed);
      });
    } else {
      origLoading = false;
      nextOrig = URL.createObjectURL(current.file);
      origUrl = nextOrig;
      void computeMetricsAndDiff(current.file, blob, initialGain, () => disposed);
    }

    void tick().then(() => {
      if (disposed || !dialogEl) return;
      if (!dialogEl.open) {
        dialogEl.showModal();
      }
      if (typeof document !== "undefined" && !dialogEl.contains(document.activeElement)) {
        const focusTarget = dialogEl.querySelector<HTMLElement>(
          "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
        );
        (focusTarget ?? dialogEl).focus();
      }
    });

    return () => {
      disposed = true;
      if (nextOrig) URL.revokeObjectURL(nextOrig);
      if (activeDiffUrl) {
        URL.revokeObjectURL(activeDiffUrl);
        activeDiffUrl = null;
      }
      URL.revokeObjectURL(nextComp);
    };
  });

  function handleCancel(e: Event) {
    e.preventDefault();
    requestClose();
  }

  function handleNativeClose() {
    if (syncingClose) return;
    restoreReturnFocus();
    if (entry) {
      onClose();
    }
  }

  function handleDialogClick(e: MouseEvent) {
    if (e.target === dialogEl) {
      requestClose();
    }
  }

  function handleDialogKeydown(e: KeyboardEvent) {
    if (!dialogEl?.open) return;
    if (e.key === "Tab") {
      const focusables = Array.from(
        dialogEl.querySelectorAll<HTMLElement>(
          "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
        ),
      );
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      } else if (!dialogEl.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  async function computeMetricsAndDiff(
    origBlob: Blob,
    compBlob: Blob,
    gain: number,
    isDisposed: () => boolean = () => false,
  ) {
    if (typeof createImageBitmap !== "function") return;
    let bmpA: ImageBitmap | null = null;
    let bmpB: ImageBitmap | null = null;
    try {
      [bmpA, bmpB] = await Promise.all([createImageBitmap(origBlob), createImageBitmap(compBlob)]);
      if (isDisposed()) return;
      const maxSide = 512;
      const scale = Math.min(1, maxSide / Math.max(bmpA.width, bmpA.height, 1));
      const w = Math.max(1, Math.round(bmpA.width * scale));
      const h = Math.max(1, Math.round(bmpA.height * scale));
      const cA = makeCanvas(w, h);
      const cB = makeCanvas(w, h);
      const cDiff = makeCanvas(w, h);
      try {
        const ctxA = get2D(cA, "images");
        const ctxB = get2D(cB, "images");
        ctxA.drawImage(bmpA, 0, 0, w, h);
        ctxB.drawImage(bmpB, 0, 0, w, h);
        const pxA = ctxA.getImageData(0, 0, w, h).data;
        const pxB = ctxB.getImageData(0, 0, w, h).data;
        if (isDisposed()) return;
        metrics = computeComparisonMetrics(pxA, pxB, w, h);
        const diffRgba = renderPixelDiffRgba(pxA, pxB, w, h, gain);
        const ctxD = get2D(cDiff, "images");
        ctxD.putImageData(new ImageData(new Uint8ClampedArray(diffRgba), w, h), 0, 0);
        const { blob } = await encodeCanvasBlob(cDiff, "image/png");
        if (isDisposed()) return;
        const nextUrl = URL.createObjectURL(blob);
        if (activeDiffUrl) URL.revokeObjectURL(activeDiffUrl);
        activeDiffUrl = nextUrl;
        diffUrl = nextUrl;
      } finally {
        cA.width = 0;
        cA.height = 0;
        cB.width = 0;
        cB.height = 0;
        cDiff.width = 0;
        cDiff.height = 0;
      }
    } catch {
      if (!isDisposed()) metrics = null;
    } finally {
      bmpA?.close();
      bmpB?.close();
    }
  }

  async function handleExportWipeGif() {
    if (!entry || !entry.compressedBlob || exportingGif) return;
    exportingGif = true;
    try {
      const origSource = isHeicFile(entry.file)
        ? ((await heicPreviewBlob(entry.file)) ?? entry.file)
        : entry.file;
      const [bmpA, bmpB] = await Promise.all([
        createImageBitmap(origSource),
        createImageBitmap(entry.compressedBlob),
      ]);
      const maxW = 640;
      const scale = Math.min(1, maxW / Math.max(bmpA.width, 1));
      const w = Math.max(2, Math.round(bmpA.width * scale) & ~1);
      const h = Math.max(2, Math.round(bmpA.height * scale) & ~1);
      const frameCanvas = makeCanvas(w, h);
      const ctx = get2D(frameCanvas, "images");
      const totalFrames = 16;
      try {
        const gifBlob = await ffJob(async () => {
          const ff = (await getFFmpeg()) as {
            writeFile: (name: string, data: Uint8Array) => Promise<void>;
            readFile: (name: string) => Promise<Uint8Array>;
            deleteFile: (name: string) => Promise<void>;
          };
          const frameNames: string[] = [];
          try {
            for (let i = 0; i < totalFrames; i++) {
              const t = i <= totalFrames / 2 ? i / (totalFrames / 2) : (totalFrames - i) / (totalFrames / 2);
              const splitX = Math.round(w * t);
              ctx.clearRect(0, 0, w, h);
              ctx.drawImage(bmpB, 0, 0, w, h);
              ctx.save();
              ctx.beginPath();
              ctx.rect(0, 0, splitX, h);
              ctx.clip();
              ctx.drawImage(bmpA, 0, 0, w, h);
              ctx.restore();
              ctx.fillStyle = "#10b981";
              ctx.fillRect(Math.max(0, splitX - 1), 0, 2, h);
              const pngBlob = await new Promise<Blob>((res, rej) =>
                frameCanvas instanceof OffscreenCanvas
                  ? frameCanvas.convertToBlob({ type: "image/png" }).then(res, rej)
                  : frameCanvas.toBlob((b) => (b ? res(b) : rej(new Error("Frame blob failed"))), "image/png"),
              );
              const fname = `cmp_${String(i).padStart(2, "0")}.png`;
              frameNames.push(fname);
              await ff.writeFile(fname, new Uint8Array(await pngBlob.arrayBuffer()));
            }
            await ffExec(
              ff,
              [
                "-framerate",
                "10",
                "-i",
                "cmp_%02d.png",
                "-vf",
                "split[s0][s1];[s0]palettegen=max_colors=128[p];[s1][p]paletteuse=dither=bayer",
                "-loop",
                "0",
                "compare-wipe.gif",
              ],
              "render animated comparison GIF",
            );
            const gifData = await ff.readFile("compare-wipe.gif");
            return new Blob([new Uint8Array(gifData as Uint8Array)], { type: "image/gif" });
          } finally {
            for (const f of frameNames) {
              await ff.deleteFile(f).catch(() => {});
            }
            await ff.deleteFile("compare-wipe.gif").catch(() => {});
          }
        });
        const url = URL.createObjectURL(gifBlob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${entry.name.replace(/\.[^/.]+$/, "")}-compare.gif`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        toast("Exported animated before/after GIF", "success");
      } finally {
        frameCanvas.width = 0;
        frameCanvas.height = 0;
        bmpA.close();
        bmpB.close();
      }
    } catch (err) {
      toast(`Wipe GIF export failed: ${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      exportingGif = false;
    }
  }

  const savedPct = $derived.by(() => {
    if (!entry || !entry.compressedSize || !entry.originalSize) return 0;
    return Math.round(((entry.originalSize - entry.compressedSize) / entry.originalSize) * 100);
  });
</script>

<dialog
  bind:this={dialogEl}
  class="cz-cmp-dialog"
  tabindex="-1"
  aria-labelledby="cz-cmp-title"
  oncancel={handleCancel}
  onclose={handleNativeClose}
  onclick={handleDialogClick}
  onkeydown={handleDialogKeydown}
>
  {#if isOpen && entry && compUrl}
    <div class="cz-cmp-inner">
      <div class="cz-cmp-head">
        <div class="cz-cmp-title-wrap">
          <h3 id="cz-cmp-title" class="cz-cmp-title">{entry.name}</h3>
          <div class="cz-cmp-stats">
            <span>Original: <strong>{formatBytes(entry.originalSize)}</strong></span>
            <span aria-hidden="true"><MacIcon name="arrow-right" size={12} /></span>
            <span>Compressed: <strong>{formatBytes(entry.compressedSize ?? entry.originalSize)}</strong></span>
            {#if savedPct > 0}
              <span class="cz-cmp-pill">-{savedPct}%</span>
            {/if}
          </div>
        </div>
        <div class="cz-cmp-actions">
          <button
            type="button"
            class="cz-btn cz-btn-ghost cz-btn-sm cz-btn-pill"
            disabled={exportingGif}
            onclick={handleExportWipeGif}
          >
            <span>{exportingGif ? "Rendering GIF…" : "Export Wipe GIF"}</span>
          </button>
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
            onclick={requestClose}
          >
            <MacIcon name="close" size={15} strokeWidth={2.2} />
          </button>
        </div>
      </div>

      <div class="cz-cmp-toolbar">
        <div class="cz-segmented-track" role="tablist" aria-label="Comparison view mode">
          {#each [["slide", "Slide"], ["toggle", "Toggle"], ["onion", "Opacity"], ["side", "Side-by-Side"], ["diff", "Pixel Diff"]] as [modeId, modeLabel]}
            <button
              type="button"
              role="tab"
              aria-selected={compareMode === modeId}
              class="cz-segmented-item {compareMode === modeId ? 'is-active' : ''}"
              onclick={() => (compareMode = modeId as CompareMode)}
            >
              {modeLabel}
            </button>
          {/each}
        </div>
        {#if metrics}
          <div class="cz-cmp-metrics" aria-label="Image similarity metrics">
            <span>SSIM <strong>{metrics.ssim.toFixed(4)}</strong></span>
            <span>PSNR <strong>{Number.isFinite(metrics.psnr) ? `${metrics.psnr.toFixed(2)} dB` : "∞"}</strong></span>
            <span>MAE <strong>{metrics.mae.toFixed(2)}</strong></span>
            <span>RMSE <strong>{metrics.rmse.toFixed(2)}</strong></span>
          </div>
        {/if}
      </div>

      <div class="cz-cmp-stage" style="--split: {splitPct}%;">
        {#if compareMode === "slide"}
          <img src={compUrl} alt="Compressed preview" class="cz-cmp-img cz-cmp-img-after" />
          <div class="cz-cmp-before-clip">
            {#if origUrl && !origError}
              <img
                src={origUrl}
                alt="Original preview"
                class="cz-cmp-img cz-cmp-img-before"
                onerror={() => (origError = true)}
              />
            {:else}
              <div class="cz-cmp-orig-fallback" role="status">
                {origLoading
                  ? "Decoding HEIC preview…"
                  : "Original preview cannot be displayed directly in this browser."}
              </div>
            {/if}
          </div>
          <div class="cz-cmp-divider" style="left: {splitPct}%;" aria-hidden="true">
            <span class="cz-cmp-handle">↔</span>
          </div>
          <span class="cz-cmp-tag is-left">Original</span>
          <span class="cz-cmp-tag is-right">Compressed</span>
        {:else if compareMode === "toggle"}
          <button
            type="button"
            class="cz-cmp-toggle-hit"
            aria-label="Toggle between original and compressed image"
            onclick={() => (toggleShowOriginal = !toggleShowOriginal)}
          >
            <img
              src={toggleShowOriginal && origUrl ? origUrl : compUrl}
              alt={toggleShowOriginal ? "Original preview" : "Compressed preview"}
              class="cz-cmp-img"
            />
          </button>
          <span class="cz-cmp-tag is-left">
            {toggleShowOriginal ? "Original (Click to switch)" : "Compressed (Click to switch)"}
          </span>
        {:else if compareMode === "onion"}
          {#if origUrl}
            <img src={origUrl} alt="Original preview" class="cz-cmp-img" />
          {/if}
          <img
            src={compUrl}
            alt="Compressed overlay"
            class="cz-cmp-img"
            style="opacity: {onionOpacity / 100};"
          />
          <span class="cz-cmp-tag is-left">Original (Base)</span>
          <span class="cz-cmp-tag is-right">Compressed ({onionOpacity}%)</span>
        {:else if compareMode === "side"}
          <div class="cz-cmp-side-grid">
            <div class="cz-cmp-side-pane">
              {#if origUrl}
                <img src={origUrl} alt="Original preview" class="cz-cmp-side-img" />
              {/if}
              <span class="cz-cmp-tag is-left">Original</span>
            </div>
            <div class="cz-cmp-side-pane">
              <img src={compUrl} alt="Compressed preview" class="cz-cmp-side-img" />
              <span class="cz-cmp-tag is-right">Compressed</span>
            </div>
          </div>
        {:else if compareMode === "diff"}
          {#if diffUrl}
            <img src={diffUrl} alt="Pixel difference heatmap" class="cz-cmp-img" />
          {:else}
            <div class="cz-cmp-orig-fallback" role="status">Computing pixel diff heatmap…</div>
          {/if}
          <span class="cz-cmp-tag is-left">Pixel Diff ({diffGain}x gain)</span>
        {/if}
      </div>

      <div class="cz-cmp-controls">
        {#if compareMode === "slide"}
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
        {:else if compareMode === "onion"}
          <label for="cz-cmp-opacity" class="cz-cmp-range-label">
            Overlay opacity ({onionOpacity}%)
          </label>
          <input
            id="cz-cmp-opacity"
            type="range"
            min="0"
            max="100"
            bind:value={onionOpacity}
            class="cz-cmp-range"
          />
        {:else if compareMode === "diff"}
          <label for="cz-cmp-gain" class="cz-cmp-range-label">
            Diff amplification ({diffGain}x)
          </label>
          <input
            id="cz-cmp-gain"
            type="range"
            min="1"
            max="20"
            value={diffGain}
            oninput={(e) => {
              diffGain = Number((e.target as HTMLInputElement).value);
              if (entry?.compressedBlob) void computeMetricsAndDiff(entry.file, entry.compressedBlob, diffGain);
            }}
            class="cz-cmp-range"
          />
        {:else if compareMode === "toggle"}
          <button
            type="button"
            class="cz-btn cz-btn-ghost cz-btn-sm"
            onclick={() => (toggleShowOriginal = !toggleShowOriginal)}
          >
            Showing: {toggleShowOriginal ? "Original" : "Compressed"} — Switch
          </button>
        {:else}
          <span class="cz-cmp-range-label">Side-by-side visual inspection</span>
        {/if}
      </div>
    </div>
  {/if}
</dialog>

<style>
  .cz-cmp-dialog {
    position: fixed;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    margin: 0;
    padding: 0;
    width: min(92vw, 860px);
    max-width: min(92vw, 860px);
    max-height: 90dvh;
    background: var(--surface);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: var(--r-xl, 20px);
    box-shadow: var(--shadow-xl);
    overflow: hidden;
  }
  .cz-cmp-dialog:not([open]) {
    display: none;
  }
  .cz-cmp-dialog[open] {
    display: flex;
    flex-direction: column;
  }
  .cz-cmp-dialog::backdrop {
    background: rgba(10, 10, 14, 0.6);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
  }
  .cz-cmp-inner {
    display: flex;
    flex-direction: column;
    width: 100%;
    max-height: 90dvh;
    overflow: hidden;
  }
  .cz-cmp-orig-fallback {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1.5rem;
    text-align: center;
    background: var(--surface2);
    color: var(--text-2);
    font-size: 0.85rem;
    font-weight: 500;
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
  .cz-cmp-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.6rem 1.2rem;
    border-bottom: 1px solid var(--border);
    background: var(--surface2);
    flex-wrap: wrap;
  }
  .cz-cmp-metrics {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    flex-wrap: wrap;
    font-size: 0.72rem;
    font-family: var(--mono);
    color: var(--text-3);
  }
  .cz-cmp-metrics strong {
    color: var(--text);
  }
  .cz-cmp-toggle-hit {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    padding: 0;
    border: none;
    background: transparent;
    cursor: pointer;
  }
  .cz-cmp-side-grid {
    position: absolute;
    inset: 0;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 2px;
    background: var(--border);
  }
  .cz-cmp-side-pane {
    position: relative;
    overflow: hidden;
    background: var(--surface2);
  }
  .cz-cmp-side-img {
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
</style>
