<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import StudioShell, { type StudioTabItem } from "../components/StudioShell.svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import MacIcon from "../components/MacIcon.svelte";
  import { STUDIO_LABS_HUB_TOOLS } from "../lib/studioHub";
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
  import { downloadBatch } from "../lib/batchDownload";
  import { runBatch } from "../lib/batch";
  import { resolvedConcurrency } from "../lib/settings";
  import { runScheduled } from "../lib/resourceManager";
  import { currentRoute, currentRouteUrl } from "../store";
  import { navigate } from "../router";
  import { copyTextWithToast, toast } from "../toast";

  type LabTab = "picker" | "palette" | "scopes" | "fractals" | "tracer";

  const LAB_TABS: readonly StudioTabItem[] = [
    { id: "picker", label: "Picker, Contrast & Harmonies" },
    { id: "palette", label: "42-Format Palette Exporter", badge: "42" },
    { id: "scopes", label: "RGB & Luma Scopes" },
    { id: "fractals", label: "Noise & Fractals" },
    { id: "tracer", label: "Raster → SVG Tracer", badge: "WASM" },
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
  let formatSearch = $state("");
  let exportFormat = $state<PaletteFormatId>("css-vars");
  const filteredFormats = $derived(
    PALETTE_FORMATS.filter((fmt) =>
      `${fmt.label} ${fmt.id} ${fmt.ext}`.toLowerCase().includes(formatSearch.trim().toLowerCase()),
    ),
  );
  let exportPreview = $derived.by(() => {
    const res = exportPalette(palette, exportFormat, "CompressZ Theme");
    return typeof res.data === "string"
      ? res.data
      : `[Binary ${res.filename}: ${res.data.length} bytes ready to download]`;
  });

  $effect(() => {
    if (filteredFormats.length > 0 && !filteredFormats.some((f) => f.id === exportFormat)) {
      exportFormat = filteredFormats[0].id;
    }
  });

  // Scopes & Fractals
  let lumaMean = $state(0);
  let clippedShadows = $state(0);
  let clippedHighlights = $state(0);
  let scopeChannel = $state<"luma" | "r" | "g" | "b">("luma");
  let histByChannel = $state<{ luma: number[]; r: number[]; g: number[]; b: number[] }>({
    luma: [],
    r: [],
    g: [],
    b: [],
  });
  const activeHistBars = $derived(histByChannel[scopeChannel]);

  let fractalKind = $state<ProceduralKind>("mandelbrot");
  let fractalRes = $state<"360x240" | "720x480" | "1280x720">("720x480");
  let fractalIterations = $state(64);
  let fractalScale = $state(1.0);
  let fractalSeed = $state(42);
  let fractalUrl = $state<string | null>(null);

  // Raster -> SVG Tracer
  let sourcePreviewUrl = $state<string | null>(null);
  let destroyed = false;
  let uploadGen = 0;
  let traceGen = 0;
  let fractalGen = 0;
  let lastLoadedRgba = $state<Uint8ClampedArray | null>(null);
  let lastLoadedW = $state(0);
  let lastLoadedH = $state(0);
  let traceColors = $state(6);
  let traceSmoothPasses = $state(1);
  let traceEpsilon = $state(1.5);
  let traceAlphaMin = $state(16);
  let tracedSvg = $state("");
  let tracedStats = $state("");
  let uploadedFiles = $state<File[]>([]);
  let batchTracing = $state(false);
  let tracedImgUrl = $derived(tracedSvg ? `data:image/svg+xml;utf8,${encodeURIComponent(tracedSvg)}` : "");

  function revoke(u: string | null) {
    if (u) URL.revokeObjectURL(u);
  }

  function syncRouteAndQuery(routeStr?: string) {
    const raw = routeStr ?? currentRoute.get();
    const qIdx = raw.indexOf("?");
    const r = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
    if (r === "tools/vector") {
      activeTab = "tracer";
      return;
    }
    const qs = qIdx >= 0 ? raw.slice(qIdx + 1) : typeof location !== "undefined" ? location.search.slice(1) : "";
    if (!qs) return;
    const t = new URLSearchParams(qs).get("tab") as LabTab | null;
    if (t && LAB_TABS.some((tab) => tab.id === t)) {
      activeTab = t;
    }
  }

  onMount(() => {
    syncRouteAndQuery();
    const unsub = currentRouteUrl.subscribe((r) => {
      const base = r.split("?")[0];
      if (base === "tools/color" || base === "tools/vector") syncRouteAndQuery(r);
    });
    return unsub;
  });

  onDestroy(() => {
    destroyed = true;
    uploadGen++;
    traceGen++;
    fractalGen++;
    revoke(fractalUrl);
    revoke(sourcePreviewUrl);
  });

  function bucketHistogram(bins: Uint32Array): number[] {
    const bars = new Array<number>(32).fill(0);
    for (let i = 0; i < 256; i++) bars[Math.floor(i / 8)] += bins[i] ?? 0;
    const maxBar = Math.max(1, ...bars);
    return bars.map((b) => Math.round((b / maxBar) * 100));
  }

  async function runTraceOnBuffer(
    rgba: Uint8ClampedArray,
    w: number,
    h: number,
    expectedUploadGen?: number,
  ) {
    const myTraceGen = ++traceGen;
    const traced = await traceRgbaToSvgAsync(rgba, w, h, {
      colors: traceColors,
      smoothPasses: traceSmoothPasses,
      simplifyEpsilon: traceEpsilon,
      alphaThreshold: traceAlphaMin,
    });
    if (destroyed || myTraceGen !== traceGen) return;
    if (expectedUploadGen !== undefined && expectedUploadGen !== uploadGen) return;
    tracedSvg = traced.svg;
    tracedStats = `${traced.pathCount} quantized color layers (${w}x${h} lattice)`;
  }

  async function inspectImageUpload(files: FileList | File[] | null) {
    const fileList = files ? Array.from(files) : [];
    const f = fileList[0];
    if (!f || destroyed) return;
    uploadedFiles = fileList;
    const myGen = ++uploadGen;
    await runScheduled(
      { kind: "image", label: f.name, bytes: f.size },
      async () => {
        const bmp = await decodeImageBitmap(f, (w) => toast(w.message, "warn"));
        try {
          if (destroyed || myGen !== uploadGen) return;
          const w = Math.min(256, bmp.width);
          const h = Math.max(1, Math.round((bmp.height / bmp.width) * w));
          const c = makeCanvas(w, h);
          try {
            const ctx = get2D(c, "images");
            ctx.drawImage(bmp, 0, 0, w, h);
            const rgba = new Uint8ClampedArray(ctx.getImageData(0, 0, w, h).data);
            const { blob } = await encodeCanvasBlob(c, "image/png");
            const nextPreviewUrl = URL.createObjectURL(blob);
            if (destroyed || myGen !== uploadGen) {
              revoke(nextPreviewUrl);
              return;
            }
            const scopes = await computeImageScopesAsync(rgba);
            if (destroyed || myGen !== uploadGen) {
              revoke(nextPreviewUrl);
              return;
            }
            revoke(sourcePreviewUrl);
            sourcePreviewUrl = nextPreviewUrl;
            lastLoadedRgba = rgba;
            lastLoadedW = w;
            lastLoadedH = h;

            palette = extractPaletteRgba(rgba, swatchCount);
            lumaMean = scopes.meanLuma;
            const pxTotal = Math.max(1, scopes.pixelCount);
            clippedShadows = Number(((scopes.histLuma[0] / pxTotal) * 100).toFixed(1));
            clippedHighlights = Number(((scopes.histLuma[255] / pxTotal) * 100).toFixed(1));
            histByChannel = {
              luma: bucketHistogram(scopes.histLuma),
              r: bucketHistogram(scopes.histR),
              g: bucketHistogram(scopes.histG),
              b: bucketHistogram(scopes.histB),
            };

            await runTraceOnBuffer(rgba, w, h, myGen);
          } finally {
            c.width = 0;
            c.height = 0;
          }
        } finally {
          bmp.close();
        }
      },
    );
  }

  async function retraceCurrent() {
    if (!lastLoadedRgba || !lastLoadedW || !lastLoadedH) return;
    await runScheduled(
      { kind: "image", label: "retrace-svg", pixels: lastLoadedW * lastLoadedH },
      async () => {
        await runTraceOnBuffer(lastLoadedRgba!, lastLoadedW, lastLoadedH);
      },
    );
    if (!destroyed) toast("Re-traced SVG layers", "success");
  }

  async function batchTraceToZip() {
    if (uploadedFiles.length === 0 || batchTracing || destroyed) return;
    batchTracing = true;
    const snapshot = [...uploadedFiles];
    const cfg = {
      colors: traceColors,
      smoothPasses: traceSmoothPasses,
      simplifyEpsilon: traceEpsilon,
      alphaThreshold: traceAlphaMin,
    };
    const items: Array<{ name: string; blob: Blob } | null> = new Array(snapshot.length).fill(null);
    let failCount = 0;
    try {
      await runBatch(
        snapshot,
        async (file, i) => {
          if (destroyed) return;
          try {
            const bmp = await decodeImageBitmap(file, (w) => toast(w.message, "warn"));
            try {
              const w = Math.min(256, bmp.width);
              const h = Math.max(1, Math.round((bmp.height / bmp.width) * w));
              const c = makeCanvas(w, h);
              try {
                const ctx = get2D(c, "images");
                ctx.drawImage(bmp, 0, 0, w, h);
                const rgba = new Uint8ClampedArray(ctx.getImageData(0, 0, w, h).data);
                const traced = await traceRgbaToSvgAsync(rgba, w, h, cfg);
                const stem = file.name.replace(/\.[^.]+$/, "");
                items[i] = {
                  name: `${stem}.svg`,
                  blob: new Blob([traced.svg], { type: "image/svg+xml" }),
                };
              } finally {
                c.width = 0;
                c.height = 0;
              }
            } finally {
              bmp.close();
            }
          } catch {
            failCount++;
          }
        },
        resolvedConcurrency(),
        (file) => ({ kind: "image", label: `trace-${file.name}`, bytes: file.size }),
      );
      const ready = items.filter((x): x is { name: string; blob: Blob } => x !== null);
      if (ready.length > 0) {
        await downloadBatch(ready, "traced-vectors.zip");
        toast(
          failCount > 0
            ? `Traced ${ready.length} SVG(s); ${failCount} failed`
            : `Traced ${ready.length} SVG(s)`,
          failCount > 0 ? "warn" : "success",
        );
      } else {
        toast("Batch SVG trace failed", "error");
      }
    } finally {
      if (!destroyed) batchTracing = false;
    }
  }

  async function copyPaletteExport() {
    if (filteredFormats.length === 0 || typeof exportPreview !== "string") return;
    await copyTextWithToast(exportPreview, "Copied palette export");
  }

  function downloadPaletteFile() {
    if (filteredFormats.length === 0) return;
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
    if (destroyed) return;
    const myGen = ++fractalGen;
    const [wStr, hStr] = fractalRes.split("x");
    const w = Number(wStr) || 720;
    const h = Number(hStr) || 480;
    const kind = fractalKind;
    const iterations = fractalIterations;
    const scale = fractalScale;
    const seed = fractalSeed;
    await runScheduled(
      { kind: "image", label: `fractal-${kind}`, pixels: w * h },
      async () => {
        const rgba = await renderProceduralRgbaAsync(kind, w, h, {
          iterations,
          scale,
          seed,
        });
        if (destroyed || myGen !== fractalGen) return;
        const c = makeCanvas(w, h);
        try {
          get2D(c, "images").putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
          const { blob } = await encodeCanvasBlob(c, "image/png");
          const nextUrl = URL.createObjectURL(blob);
          if (destroyed || myGen !== fractalGen) {
            revoke(nextUrl);
            return;
          }
          revoke(fractalUrl);
          fractalUrl = nextUrl;
        } finally {
          c.width = 0;
          c.height = 0;
        }
      },
    );
  }

  function downloadFractalPng() {
    if (!fractalUrl) return;
    const a = document.createElement("a");
    a.href = fractalUrl;
    a.download = `compressz-${fractalKind}-${fractalRes}.png`;
    a.click();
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

<StudioShell
  title="Color &amp; Vector Lab"
  description="OKLCH/HSL/CMYK converter, WCAG/APCA contrast, 42 palette exporters (.ase/.aco/.gpl/CSS/Swift/Kotlin), R/G/B/Luma scopes, Fractals, and Raster → SVG tracing."
  icon="svg"
  tools={STUDIO_LABS_HUB_TOOLS}
  activeToolId="tools/color"
  onSelectTool={(id) => navigate(id)}
  capabilityTool="studio"
  tabs={LAB_TABS}
  {activeTab}
  onSelectTab={(id) => (activeTab = id as LabTab)}
  statusText={tracedStats || `Active Color: ${colorInfo.hex}`}
  layout="single"
>
  {#snippet intake()}
    <div class="cz-card cz-color-top">
      <FileDropzone
        accept="image/*"
        icon="palette"
        title="Drop image(s) for Palette Extraction, RGB/Luma Scopes &amp; SVG Tracing"
        subtitle="Or paste from clipboard · Extracted &amp; traced locally via Rust WASM"
        multiple={true}
        hasFiles={Boolean(tracedSvg) || uploadedFiles.length > 0}
        compactLabel={uploadedFiles.length > 1
          ? `${uploadedFiles.length} images queued · Change`
          : "Analyze a different image"}
        onFiles={(files) => inspectImageUpload(files)}
      />
    </div>
  {/snippet}

  {#snippet toolbarActions()}
    {#if activeTab === "palette"}
      <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" disabled={filteredFormats.length === 0} onclick={copyPaletteExport}>
        <MacIcon name="copy" size={14} />
        <span>Copy Code</span>
      </button>
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" disabled={filteredFormats.length === 0} onclick={downloadPaletteFile}>Download Palette</button>
    {:else if activeTab === "fractals" && fractalUrl}
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" onclick={downloadFractalPng}>Download Texture PNG</button>
    {:else if activeTab === "tracer" && tracedSvg}
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" onclick={downloadTracedSvg}>Download SVG</button>
    {/if}
  {/snippet}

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
          <button type="button" class="cz-swatch" style:background={hx} onclick={() => (primaryHex = hx)} title="Use {hx}"><span>{hx}</span></button>
        {/each}
      </div>
    </div>
  {:else if activeTab === "palette"}
    <div class="cz-card cz-panel">
      <div class="cz-form-row">
        <label>Swatches <input type="number" min="2" max="24" bind:value={swatchCount} style="width:64px" /></label>
        <label>Filter Formats <input type="search" placeholder="Search 42 formats (CSS, ASE, Swift...)" bind:value={formatSearch} /></label>
        <label>Export Format ({filteredFormats.length} / {PALETTE_FORMATS.length} targets)
          <select bind:value={exportFormat}>
            {#each filteredFormats as fmt}
              <option value={fmt.id}>{fmt.label}</option>
            {/each}
          </select>
        </label>
        <button type="button" class="cz-btn cz-btn-ghost" disabled={filteredFormats.length === 0} onclick={copyPaletteExport}>Copy</button>
        <button type="button" class="cz-btn cz-btn-primary" disabled={filteredFormats.length === 0} onclick={downloadPaletteFile}>Download Palette</button>
      </div>
      {#if filteredFormats.length === 0}
        <p class="cz-opt-label">No palette formats match "{formatSearch}". Clear the search to select an export target.</p>
      {/if}
      <div class="cz-swatches">
        {#each palette as p}
          <div class="cz-swatch" style:background={p.hex}><span>{p.hex}</span></div>
        {/each}
      </div>
      <pre class="cz-code-preview">{exportPreview}</pre>
    </div>
  {:else if activeTab === "scopes"}
    <div class="cz-card cz-panel">
      <div class="cz-form-row">
        <div class="cz-segmented-track" role="tablist" aria-label="Histogram channel">
          {#each [["luma", "Luma"], ["r", "Red"], ["g", "Green"], ["b", "Blue"]] as [ch, label]}
            <button
              type="button"
              role="tab"
              aria-selected={scopeChannel === ch}
              class="cz-segmented-item {scopeChannel === ch ? 'is-active' : ''}"
              onclick={() => (scopeChannel = ch as "luma" | "r" | "g" | "b")}
            >
              {label}
            </button>
          {/each}
        </div>
        <span class="cz-opt-label">Mean Luma: <strong>{lumaMean} / 255</strong></span>
        <span class="cz-opt-label">Clipped Shadows: <strong>{clippedShadows}%</strong></span>
        <span class="cz-opt-label">Clipped Highlights: <strong>{clippedHighlights}%</strong></span>
      </div>
      <div class="cz-hist is-{scopeChannel}">
        {#each activeHistBars as pct}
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
        <label>Resolution
          <select bind:value={fractalRes}>
            <option value="360x240">360×240 (Fast)</option>
            <option value="720x480">720×480 (HD)</option>
            <option value="1280x720">1280×720 (720p)</option>
          </select>
        </label>
        <label>Iterations <input type="number" min="16" max="128" bind:value={fractalIterations} style="width:68px" /></label>
        <label>Scale <input type="number" min="0.25" max="4" step="0.25" bind:value={fractalScale} style="width:68px" /></label>
        <label>Seed <input type="number" min="1" max="9999" bind:value={fractalSeed} style="width:68px" /></label>
        <button type="button" class="cz-btn cz-btn-primary" onclick={generateFractal}>Generate Procedural Texture</button>
        {#if fractalUrl}
          <button type="button" class="cz-btn cz-btn-ghost" onclick={downloadFractalPng}>Download PNG</button>
        {/if}
      </div>
      {#if fractalUrl}
        <img class="cz-out-img" src={fractalUrl} alt="Generated fractal texture" />
      {/if}
    </div>
  {:else if activeTab === "tracer"}
    <div class="cz-card cz-panel">
      <div class="cz-form-row">
        <label>Color Layers (2-16) <input type="number" min="2" max="16" bind:value={traceColors} style="width:64px" /></label>
        <label>Smooth Passes (0-2) <input type="number" min="0" max="2" bind:value={traceSmoothPasses} style="width:64px" /></label>
        <label>Simplify ε <input type="number" min="0.5" max="4" step="0.5" bind:value={traceEpsilon} style="width:64px" /></label>
        <label>Min Alpha <input type="number" min="1" max="250" bind:value={traceAlphaMin} style="width:64px" /></label>
        <button type="button" class="cz-btn" disabled={!lastLoadedRgba} onclick={retraceCurrent}>Re-Trace</button>
        <button type="button" class="cz-btn" disabled={!tracedSvg} onclick={optimizeTracedSvg}>Optimize SVG Paths</button>
        <button type="button" class="cz-btn cz-btn-primary" disabled={!tracedSvg} onclick={downloadTracedSvg}>Download SVG</button>
        {#if uploadedFiles.length > 1}
          <button type="button" class="cz-btn cz-btn-secondary" disabled={batchTracing} onclick={batchTraceToZip}>
            {batchTracing ? "Tracing Batch…" : `Batch Trace All to SVG (.zip) (${uploadedFiles.length})`}
          </button>
        {/if}
      </div>
      {#if tracedStats}
        <p class="cz-opt-label">{tracedStats}</p>
      {/if}
      {#if tracedImgUrl}
        <div class="cz-trace-compare">
          {#if sourcePreviewUrl}
            <div class="cz-trace-col">
              <span class="cz-opt-label">Original Raster</span>
              <img class="cz-out-img" src={sourcePreviewUrl} alt="Original raster source" />
            </div>
          {/if}
          <div class="cz-trace-col">
            <span class="cz-opt-label">Traced Vector SVG</span>
            <img class="cz-out-img" src={tracedImgUrl} alt="Traced SVG vector result" />
          </div>
        </div>
      {/if}
    </div>
  {/if}

  {#snippet bottomDock()}
    {#if activeTab === "picker"}
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" onclick={() => copyTextWithToast(colorInfo.hex, `Copied ${colorInfo.hex}`)}>Copy {colorInfo.hex}</button>
    {:else if activeTab === "palette"}
      <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" disabled={filteredFormats.length === 0} onclick={copyPaletteExport}>Copy</button>
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" disabled={filteredFormats.length === 0} onclick={downloadPaletteFile}>Download Palette</button>
    {:else if activeTab === "scopes"}
      <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" onclick={() => {
        const order: Array<"luma" | "r" | "g" | "b"> = ["luma", "r", "g", "b"];
        scopeChannel = order[(order.indexOf(scopeChannel) + 1) % order.length];
      }}>Channel: {scopeChannel.toUpperCase()}</button>
    {:else if activeTab === "fractals"}
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" onclick={generateFractal}>Generate</button>
      {#if fractalUrl}
        <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" onclick={downloadFractalPng}>Download PNG</button>
      {/if}
    {:else if activeTab === "tracer"}
      <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" disabled={!lastLoadedRgba} onclick={retraceCurrent}>Re-Trace</button>
      <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" disabled={!tracedSvg} onclick={optimizeTracedSvg}>Optimize</button>
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" disabled={!tracedSvg} onclick={downloadTracedSvg}>Download SVG</button>
    {/if}
  {/snippet}
</StudioShell>

<style>
  .cz-color-top {
    padding: 0.85rem 1rem;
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
    cursor: pointer;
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
    height: 170px;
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
  .cz-hist.is-r .cz-hist-bar { background: #ef4444; }
  .cz-hist.is-g .cz-hist-bar { background: #22c55e; }
  .cz-hist.is-b .cz-hist-bar { background: #3b82f6; }
  .cz-trace-compare {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: 0.85rem;
  }
  .cz-trace-col {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }
  .cz-out-img {
    max-width: 100%;
    max-height: 460px;
    object-fit: contain;
    border-radius: 8px;
    border: 1px solid var(--border);
  }
</style>
