<script lang="ts">
  import { onDestroy } from "svelte";
  import HubHeader from "../components/HubHeader.svelte";
  import { decodeImageBitmap } from "../lib/imageDecode";
  import { computeComparisonMetricsAsync, renderPixelDiffRgbaAsync, type CompareMetrics } from "../lib/imageCompare";
  import { makeCanvas, get2D } from "../lib/gpu";
  import { encodeCanvasBlob } from "../lib/canvasEncode";
  import { formatBytes } from "../lib/types";
  import { navigate } from "../router";

  type ViewMode = "slide" | "toggle" | "onion" | "side" | "diff";

  const TOOLS = [
    { id: "compress/images", name: "Compress Images", icon: "image", desc: "WebP, AVIF, JXL & more" },
    { id: "image/exif", name: "EXIF & Metadata", icon: "metadata", desc: "Lossless inspect & strip" },
    { id: "tools/compare", name: "Compare Pro", icon: "compare", desc: "SSIM, PSNR & Pixel Diff" },
    { id: "tools/barcodes", name: "QR & Barcodes", icon: "qr", desc: "Scan & generate 13 codes" },
    { id: "tools/utilities", name: "Batch & Hash Tools", icon: "tools", desc: "Rename, Hashes, Base64" },
  ];

  let fileA = $state<File | null>(null);
  let fileB = $state<File | null>(null);
  let urlA = $state<string | null>(null);
  let urlB = $state<string | null>(null);
  let diffUrl = $state<string | null>(null);
  let metrics = $state<CompareMetrics | null>(null);
  let mode = $state<ViewMode>("slide");
  let splitPct = $state(50);
  let onionOpacity = $state(50);
  let toggleA = $state(true);
  let diffGain = $state(4);

  function revoke(u: string | null) {
    if (u) URL.revokeObjectURL(u);
  }

  onDestroy(() => {
    revoke(urlA);
    revoke(urlB);
    revoke(diffUrl);
  });

  async function pickFile(slot: "a" | "b", files: FileList | null) {
    const file = files?.[0];
    if (!file) return;
    const objUrl = URL.createObjectURL(file);
    if (slot === "a") {
      revoke(urlA);
      fileA = file;
      urlA = objUrl;
    } else {
      revoke(urlB);
      fileB = file;
      urlB = objUrl;
    }
    if (fileA && fileB) {
      await computeDiff();
    }
  }

  async function computeDiff() {
    if (!fileA || !fileB) return;
    let bmpA: ImageBitmap | null = null;
    let bmpB: ImageBitmap | null = null;
    try {
      [bmpA, bmpB] = await Promise.all([decodeImageBitmap(fileA), decodeImageBitmap(fileB)]);
      const maxSide = 768;
      const scale = Math.min(1, maxSide / Math.max(bmpA.width, bmpA.height, 1));
      const w = Math.max(1, Math.round(bmpA.width * scale));
      const h = Math.max(1, Math.round(bmpA.height * scale));
      const cA = makeCanvas(w, h);
      const cB = makeCanvas(w, h);
      const cD = makeCanvas(w, h);
      try {
        const ctxA = get2D(cA, "images");
        const ctxB = get2D(cB, "images");
        ctxA.drawImage(bmpA, 0, 0, w, h);
        ctxB.drawImage(bmpB, 0, 0, w, h);
        const pxA = ctxA.getImageData(0, 0, w, h).data;
        const pxB = ctxB.getImageData(0, 0, w, h).data;
        metrics = await computeComparisonMetricsAsync(pxA, pxB, w, h);
        const diffRgba = await renderPixelDiffRgbaAsync(pxA, pxB, w, h, diffGain);
        const ctxD = get2D(cD, "images");
        ctxD.putImageData(new ImageData(new Uint8ClampedArray(diffRgba), w, h), 0, 0);
        const { blob } = await encodeCanvasBlob(cD, "image/png");
        revoke(diffUrl);
        diffUrl = URL.createObjectURL(blob);
      } finally {
        cA.width = 0;
        cA.height = 0;
        cB.width = 0;
        cB.height = 0;
        cD.width = 0;
        cD.height = 0;
      }
    } finally {
      bmpA?.close();
      bmpB?.close();
    }
  }
</script>

<div class="cz-page">
  <HubHeader
    title="Image Compare Pro"
    description="Inspect any two images side-by-side, via split slider, onion-skin blend, toggle tap, or amplified pixel diff with SSIM, PSNR, MAE, and RMSE."
    icon="compare"
    tools={TOOLS}
    activeToolId="tools/compare"
    onSelectTool={(id) => navigate(id)}
  />

  <div class="cz-cmp-pickers">
    <label class="cz-card cz-pick-card">
      <span class="cz-opt-label">Image A (Reference)</span>
      <strong>{fileA ? `${fileA.name} (${formatBytes(fileA.size)})` : "Choose Image A"}</strong>
      <input
        type="file"
        accept="image/*,.heic,.heif,.jxl,.qoi,.tif,.tiff,.bmp"
        onchange={(e) => pickFile("a", (e.target as HTMLInputElement).files)}
      />
    </label>
    <label class="cz-card cz-pick-card">
      <span class="cz-opt-label">Image B (Candidate)</span>
      <strong>{fileB ? `${fileB.name} (${formatBytes(fileB.size)})` : "Choose Image B"}</strong>
      <input
        type="file"
        accept="image/*,.heic,.heif,.jxl,.qoi,.tif,.tiff,.bmp"
        onchange={(e) => pickFile("b", (e.target as HTMLInputElement).files)}
      />
    </label>
  </div>

  {#if urlA && urlB}
    <div class="cz-options-pill-bar">
      <div class="cz-segmented-track" role="tablist" aria-label="Comparison view mode">
        {#each [["slide", "Slide"], ["toggle", "Toggle"], ["onion", "Opacity"], ["side", "Side-by-Side"], ["diff", "Pixel Diff"]] as [id, label]}
          <button
            type="button"
            role="tab"
            aria-selected={mode === id}
            class="cz-segmented-item {mode === id ? 'is-active' : ''}"
            onclick={() => (mode = id as ViewMode)}
          >
            {label}
          </button>
        {/each}
      </div>

      {#if metrics}
        <div class="cz-cmp-pro-metrics">
          <span>SSIM <strong>{metrics.ssim.toFixed(4)}</strong></span>
          <span>PSNR <strong>{Number.isFinite(metrics.psnr) ? `${metrics.psnr.toFixed(2)} dB` : "∞"}</strong></span>
          <span>MAE <strong>{metrics.mae.toFixed(2)}</strong></span>
          <span>RMSE <strong>{metrics.rmse.toFixed(2)}</strong></span>
          <span>Diff <strong>{metrics.aePercent.toFixed(1)}%</strong></span>
        </div>
      {/if}
    </div>

    <div class="cz-card cz-pro-stage" style="--split: {splitPct}%;">
      {#if mode === "slide"}
        <img src={urlB} alt="Candidate B" class="cz-pro-img" />
        <div class="cz-pro-clip">
          <img src={urlA} alt="Reference A" class="cz-pro-img" />
        </div>
        <div class="cz-pro-line" style="left: {splitPct}%;"></div>
      {:else if mode === "toggle"}
        <button type="button" class="cz-pro-toggle" onclick={() => (toggleA = !toggleA)}>
          <img src={toggleA ? urlA : urlB} alt={toggleA ? "Image A" : "Image B"} class="cz-pro-img" />
        </button>
      {:else if mode === "onion"}
        <img src={urlA} alt="Reference A" class="cz-pro-img" />
        <img src={urlB} alt="Candidate B" class="cz-pro-img" style="opacity: {onionOpacity / 100};" />
      {:else if mode === "side"}
        <div class="cz-pro-side">
          <img src={urlA} alt="Reference A" />
          <img src={urlB} alt="Candidate B" />
        </div>
      {:else if mode === "diff" && diffUrl}
        <img src={diffUrl} alt="Pixel difference heatmap" class="cz-pro-img" />
      {/if}
    </div>

    <div class="cz-options-pill-bar">
      {#if mode === "slide"}
        <label for="pro-split" class="cz-opt-label">Split ({splitPct}%)</label>
        <input id="pro-split" type="range" min="0" max="100" bind:value={splitPct} class="cz-range-slider" />
      {:else if mode === "onion"}
        <label for="pro-onion" class="cz-opt-label">Opacity ({onionOpacity}%)</label>
        <input id="pro-onion" type="range" min="0" max="100" bind:value={onionOpacity} class="cz-range-slider" />
      {:else if mode === "diff"}
        <label for="pro-gain" class="cz-opt-label">Gain ({diffGain}x)</label>
        <input
          id="pro-gain"
          type="range"
          min="1"
          max="20"
          value={diffGain}
          class="cz-range-slider"
          oninput={(e) => {
            diffGain = Number((e.target as HTMLInputElement).value);
            void computeDiff();
          }}
        />
      {:else if mode === "toggle"}
        <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" onclick={() => (toggleA = !toggleA)}>
          Showing {toggleA ? "Image A" : "Image B"} — Toggle
        </button>
      {:else}
        <span class="cz-opt-label">Side-by-side comparison active</span>
      {/if}
    </div>
  {/if}
</div>

<style>
  .cz-cmp-pickers {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: 0.85rem;
    margin-bottom: 0.9rem;
  }
  .cz-pick-card {
    padding: 0.9rem 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    cursor: pointer;
  }
  .cz-pick-card input[type="file"] {
    font-size: 0.8rem;
  }
  .cz-cmp-pro-metrics {
    display: flex;
    flex-wrap: wrap;
    gap: 0.85rem;
    font-family: var(--mono);
    font-size: 0.78rem;
    color: var(--text-2);
  }
  .cz-pro-stage {
    position: relative;
    height: min(60dvh, 520px);
    overflow: hidden;
    margin: 0.85rem 0;
    background: repeating-conic-gradient(var(--bg2) 0% 25%, var(--surface2) 0% 50%) 50% / 16px 16px;
  }
  .cz-pro-img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
    pointer-events: none;
  }
  .cz-pro-clip {
    position: absolute;
    inset: 0;
    clip-path: inset(0 calc(100% - var(--split)) 0 0);
    pointer-events: none;
  }
  .cz-pro-line {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 2px;
    background: var(--accent);
    transform: translateX(-50%);
    pointer-events: none;
  }
  .cz-pro-toggle {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    border: none;
    background: transparent;
    cursor: pointer;
  }
  .cz-pro-side {
    position: absolute;
    inset: 0;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 4px;
  }
  .cz-pro-side img {
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
</style>
