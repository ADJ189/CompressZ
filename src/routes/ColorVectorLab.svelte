<script lang="ts">
  import { onDestroy } from "svelte";
  import HubHeader from "../components/HubHeader.svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import BrowserCapabilityNotice from "../components/BrowserCapabilityNotice.svelte";
  import { decodeImageBitmap } from "../lib/imageDecode";
  import { makeCanvas, get2D } from "../lib/gpu";
  import { encodeCanvasBlob } from "../lib/canvasEncode";
  import {
    inspectColor,
    computeContrast,
    generateHarmony,
    extractPaletteRgba,
    PALETTE_FORMATS,
    exportPalette,
    computeImageScopesAsync,
    renderProceduralRgbaAsync,
    type HarmonyMode,
    type PaletteEntry,
    type PaletteFormatId,
    type ProceduralKind,
  } from "../lib/color/colorStudio";
  import { traceRgbaToSvgAsync } from "../lib/vector/tracer";
  import { optimizeSvg } from "../lib/optimizeSvg";
  import { navigate } from "../router";
  import { toast } from "../toast";

  type LabTab = "picker" | "palette" | "scopes" | "fractals" | "tracer";

  const HUB_TOOLS = [
    { id: "tools/color", name: "Color & Vector Lab", icon: "svg", desc: "42 Palettes, Tracer, Fractals" },
    { id: "studio/image", name: "Image Studio Pro", icon: "studio", desc: "Filters, LUTs & Shaders" },
    { id: "studio/batch", name: "Collage & Layout Lab", icon: "tools", desc: "Collages, Stitch & Dupes" },
    { id: "ai/images", name: "AI Vision Lab", icon: "ocr", desc: "BG Remove, Depth & Doc Scan" },
  ];

  let activeTab = $state<LabTab>("picker");

  // Picker & Contrast
  let primaryHex = $state("#2563EB");
  let bgHex = $state("#FFFFFF");
  let harmonyMode = $state<HarmonyMode>("triadic");
  let colorInfo = $derived(inspectColor(primaryHex));
  let contrastInfo = $derived(computeContrast(primaryHex, bgHex));
  let harmonyColors = $derived(generateHarmony(primaryHex, harmonyMode));

  // Palette Extractor & 42 Exports
  let palette = $state<PaletteEntry[]>([
    { name: "Primary Blue", hex: "#2563EB", rgb: { r: 37, g: 99, b: 235 } },
    { name: "Emerald", hex: "#10B981", rgb: { r: 16, g: 185, b: 129 } },
    { name: "Amber", hex: "#F59E0B", rgb: { r: 245, g: 158, b: 11 } },
    { name: "Slate Ink", hex: "#0F172A", rgb: { r: 15, g: 23, b: 42 } },
  ]);
  let swatchCount = $state(6);
  let exportFormat = $state<PaletteFormatId>("css-vars");
  let exportPreview = $derived.by(() => {
    const res = exportPalette(palette, exportFormat, "CompressZ Theme");
    return typeof res.data === "string"
      ? res.data
      : `[Binary ${res.filename}: ${res.data.length} bytes ready to download]`;
  });

  // Scopes & Fractals
  let lumaMean = $state(0);
  let histBins = $state<number[]>([]);
  let fractalKind = $state<ProceduralKind>("mandelbrot");
  let fractalUrl = $state<string | null>(null);

  // Raster -> SVG Tracer
  let traceColors = $state(6);
  let tracedSvg = $state("");
  let tracedStats = $state("");
  let tracedImgUrl = $derived(tracedSvg ? `data:image/svg+xml;utf8,${encodeURIComponent(tracedSvg)}` : "");

  function revoke(u: string | null) {
    if (u) URL.revokeObjectURL(u);
  }

  onDestroy(() => revoke(fractalUrl));

  async function inspectImageUpload(files: FileList | File[] | null) {
    const f = files?.[0];
    if (!f) return;
    const bmp = await decodeImageBitmap(f);
    try {
      const w = Math.min(256, bmp.width);
      const h = Math.max(1, Math.round((bmp.height / bmp.width) * w));
      const c = makeCanvas(w, h);
      try {
        const ctx = get2D(c, "images");
        ctx.drawImage(bmp, 0, 0, w, h);
        const rgba = ctx.getImageData(0, 0, w, h).data;

        palette = extractPaletteRgba(rgba, swatchCount);
        const scopes = await computeImageScopesAsync(rgba);
        lumaMean = scopes.meanLuma;
        // Bucket 256 bins into 32 bars for clean scope chart
        const bars = new Array<number>(32).fill(0);
        for (let i = 0; i < 256; i++) bars[Math.floor(i / 8)] += scopes.histLuma[i];
        const maxBar = Math.max(1, ...bars);
        histBins = bars.map((b) => Math.round((b / maxBar) * 100));

        const traced = await traceRgbaToSvgAsync(rgba, w, h, { colors: traceColors, smoothPasses: 1 });
        tracedSvg = traced.svg;
        tracedStats = `${traced.pathCount} quantized color layers (${w}x${h} lattice)`;
      } finally {
        c.width = 0;
        c.height = 0;
      }
    } finally {
      bmp.close();
    }
  }

  function downloadPaletteFile() {
    const res = exportPalette(palette, exportFormat, "CompressZ Theme");
    const blobPart: BlobPart = typeof res.data === "string"
      ? res.data
      : new Uint8Array(res.data);
    const blob = new Blob([blobPart], { type: res.mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = res.filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function generateFractal() {
    const w = 360, h = 240;
    const rgba = await renderProceduralRgbaAsync(fractalKind, w, h, { iterations: 48, scale: 1 });
    const c = makeCanvas(w, h);
    try {
      get2D(c, "images").putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
      const { blob } = await encodeCanvasBlob(c, "image/png");
      revoke(fractalUrl);
      fractalUrl = URL.createObjectURL(blob);
    } finally {
      c.width = 0;
      c.height = 0;
    }
  }

  async function optimizeTracedSvg() {
    if (!tracedSvg) return;
    const before = tracedSvg.length;
    const file = new File([tracedSvg], "traced.svg", { type: "image/svg+xml" });
    const res = await optimizeSvg(file);
    tracedSvg = await res.blob.text();
    const savedPct = before > 0 ? ((before - tracedSvg.length) / before) * 100 : 0;
    toast(`Optimized SVG (${Math.max(0, savedPct).toFixed(1)}% smaller)`, "success");
  }

  function downloadTracedSvg() {
    if (!tracedSvg) return;
    const blob = new Blob([tracedSvg], { type: "image/svg+xml" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "traced-vector.svg";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
</script>

<div class="cz-page">
  <HubHeader
    title="Color &amp; Vector Lab"
    description="OKLCH/HSL/CMYK converter, WCAG/APCA contrast, 42 palette exporters (.ase/.aco/.gpl/CSS/Swift/Kotlin), Histogram scopes, Fractals, and Raster -> SVG tracing."
    icon="svg"
    tools={HUB_TOOLS}
    activeToolId="tools/color"
    onSelectTool={(id) => navigate(id)}
  />

  <BrowserCapabilityNotice tool="studio" />

  <div class="cz-card cz-color-top">
    <FileDropzone
      accept="image/*"
      icon="🎨"
      title="Drop an image for Palette Extraction, Luma Scopes &amp; SVG Tracing"
      subtitle="Or paste from clipboard · Extracted &amp; traced locally via Rust WASM"
      multiple={false}
      hasFiles={Boolean(tracedSvg)}
      compactLabel="Analyze a different image"
      onFiles={(files) => inspectImageUpload(files)}
    />
  </div>

  <div class="cz-tabs" role="tablist">
    <button type="button" class="cz-tab" class:active={activeTab === "picker"} onclick={() => (activeTab = "picker")}>Picker, Contrast &amp; Harmonies</button>
    <button type="button" class="cz-tab" class:active={activeTab === "palette"} onclick={() => (activeTab = "palette")}>42-Format Palette Exporter</button>
    <button type="button" class="cz-tab" class:active={activeTab === "scopes"} onclick={() => (activeTab = "scopes")}>Luma Histogram</button>
    <button type="button" class="cz-tab" class:active={activeTab === "fractals"} onclick={() => (activeTab = "fractals")}>Noise &amp; Fractals</button>
    <button type="button" class="cz-tab" class:active={activeTab === "tracer"} onclick={() => (activeTab = "tracer")}>Raster &rarr; SVG Tracer</button>
  </div>

  {#if activeTab === "picker"}
    <div class="cz-card cz-panel">
      <div class="cz-form-row">
        <label>Foreground Color <input type="color" bind:value={primaryHex} /></label>
        <label>Background Color <input type="color" bind:value={bgHex} /></label>
        <label>Harmony
          <select bind:value={harmonyMode}>
            <option value="complementary">Complementary</option>
            <option value="analogous">Analogous</option>
            <option value="triadic">Triadic</option>
            <option value="split-complementary">Split-Complementary</option>
            <option value="tetradic">Tetradic</option>
            <option value="monochromatic">Monochromatic</option>
          </select>
        </label>
      </div>
      <div class="cz-metrics-grid">
        <div><strong>HEX:</strong> {colorInfo.hex}</div>
        <div><strong>RGB:</strong> {colorInfo.rgb.r}, {colorInfo.rgb.g}, {colorInfo.rgb.b}</div>
        <div><strong>HSL:</strong> {colorInfo.hsl.h}deg {colorInfo.hsl.s}% {colorInfo.hsl.l}%</div>
        <div><strong>OKLCH:</strong> {colorInfo.oklch.L} / {colorInfo.oklch.C} / {colorInfo.oklch.h}</div>
        <div><strong>CMYK:</strong> {colorInfo.cmyk.c}% {colorInfo.cmyk.m}% {colorInfo.cmyk.y}% {colorInfo.cmyk.k}%</div>
        <div><strong>WCAG 2.1:</strong> {contrastInfo.wcagRatio}:1 ({contrastInfo.aaaNormal ? "AAA" : contrastInfo.aaNormal ? "AA" : "Fail"}) / APCA Lc {contrastInfo.apcaLc}</div>
      </div>
      <div class="cz-swatches">
        {#each harmonyColors as hx}
          <div class="cz-swatch" style:background={hx}><span>{hx}</span></div>
        {/each}
      </div>
    </div>
  {:else if activeTab === "palette"}
    <div class="cz-card cz-panel">
      <div class="cz-form-row">
        <label>Swatches <input type="number" min="2" max="24" bind:value={swatchCount} style="width:64px" /></label>
        <label>Export Format ({PALETTE_FORMATS.length} targets)
          <select bind:value={exportFormat}>
            {#each PALETTE_FORMATS as fmt}
              <option value={fmt.id}>{fmt.label}</option>
            {/each}
          </select>
        </label>
        <button type="button" class="cz-btn cz-btn-primary" onclick={downloadPaletteFile}>Download Palette</button>
      </div>
      <div class="cz-swatches">
        {#each palette as p}
          <div class="cz-swatch" style:background={p.hex}><span>{p.hex}</span></div>
        {/each}
      </div>
      <pre class="cz-code-preview">{exportPreview}</pre>
    </div>
  {:else if activeTab === "scopes"}
    <div class="cz-card cz-panel">
      <p class="cz-opt-label">Mean Luma: {lumaMean} / 255. Upload an image above to populate 32-bin histogram.</p>
      <div class="cz-hist">
        {#each histBins as pct}
          <div class="cz-hist-bar" style:height={`${pct}%`}></div>
        {/each}
      </div>
    </div>
  {:else if activeTab === "fractals"}
    <div class="cz-card cz-panel">
      <div class="cz-form-row">
        <label>Generator
          <select bind:value={fractalKind}>
            <option value="mandelbrot">Mandelbrot Set</option>
            <option value="julia">Julia Set</option>
            <option value="burning-ship">Burning Ship Fractal</option>
            <option value="perlin-fbm">FBM Perlin Noise</option>
            <option value="voronoi">Voronoi Cellular Map</option>
            <option value="plasma">Procedural Plasma</option>
          </select>
        </label>
        <button type="button" class="cz-btn cz-btn-primary" onclick={generateFractal}>Generate Procedural Texture</button>
      </div>
      {#if fractalUrl}
        <img class="cz-out-img" src={fractalUrl} alt="Generated fractal texture" />
      {/if}
    </div>
  {:else if activeTab === "tracer"}
    <div class="cz-card cz-panel">
      <div class="cz-form-row">
        <label>Color Layers (2-16) <input type="number" min="2" max="16" bind:value={traceColors} style="width:64px" /></label>
        <button type="button" class="cz-btn" disabled={!tracedSvg} onclick={optimizeTracedSvg}>Optimize SVG Paths</button>
        <button type="button" class="cz-btn cz-btn-primary" disabled={!tracedSvg} onclick={downloadTracedSvg}>Download SVG</button>
      </div>
      {#if tracedStats}
        <p class="cz-opt-label">{tracedStats}</p>
      {/if}
      {#if tracedImgUrl}
        <img class="cz-out-img" src={tracedImgUrl} alt="Traced SVG vector result" />
      {/if}
    </div>
  {/if}
</div>

<style>
  .cz-color-top {
    padding: 0.85rem 1rem;
    margin-bottom: 0.85rem;
  }
  .cz-tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
    margin-bottom: 0.85rem;
  }
  .cz-tab {
    padding: 0.45rem 0.85rem;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-2);
    cursor: pointer;
    font-size: 0.84rem;
  }
  .cz-tab.active {
    background: var(--highlight-bg, var(--accent-soft));
    color: var(--highlight-fg, var(--accent-ink));
    border-color: var(--highlight-border, var(--accent));
    font-weight: 700;
  }
  .cz-panel {
    padding: 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
  }
  .cz-form-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem;
    align-items: flex-end;
  }
  .cz-form-row label {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    font-size: 0.8rem;
  }
  .cz-metrics-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 0.5rem;
    font-family: var(--mono);
    font-size: 0.8rem;
  }
  .cz-swatches {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .cz-swatch {
    width: 84px;
    height: 60px;
    border-radius: 8px;
    display: flex;
    align-items: flex-end;
    padding: 0.25rem 0.4rem;
    border: 1px solid var(--border);
  }
  .cz-swatch span {
    background: rgba(0, 0, 0, 0.58);
    color: #fff;
    font-family: var(--mono);
    font-size: 0.7rem;
    padding: 0.1rem 0.3rem;
    border-radius: 4px;
  }
  .cz-code-preview {
    font-family: var(--mono);
    font-size: 0.78rem;
    padding: 0.7rem;
    background: var(--bg2);
    border-radius: 8px;
    border: 1px solid var(--border);
    max-height: 220px;
    overflow: auto;
  }
  .cz-hist {
    height: 150px;
    display: grid;
    grid-template-columns: repeat(32, 1fr);
    align-items: end;
    gap: 3px;
    padding: 0.5rem;
    background: var(--bg2);
    border-radius: 8px;
  }
  .cz-hist-bar {
    background: var(--accent);
    border-radius: 2px 2px 0 0;
  }
  .cz-out-img {
    max-width: 100%;
    max-height: 420px;
    object-fit: contain;
    border-radius: 8px;
    border: 1px solid var(--border);
  }
</style>
