<script lang="ts">
  import { onDestroy } from "svelte";
  import HubHeader from "../components/HubHeader.svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import BrowserCapabilityNotice from "../components/BrowserCapabilityNotice.svelte";
  import { decodeImageBitmap } from "../lib/imageDecode";
  import { makeCanvas, get2D } from "../lib/gpu";
  import { encodeCanvasBlob } from "../lib/canvasEncode";
  import { detectContentBoundsWasm, sauvolaBinarizeWasm } from "../lib/wasm/imagingWasm";
  import {
    FILTER_CATALOG,
    parseCubeLut,
    type CubeLut,
    type CurvePoint,
    type FilterStep,
  } from "../lib/filters/filterCatalog";
  import { ShaderPipeline, SHADER_PRESETS } from "../lib/filters/shaderPipeline";
  import { applyDitherRgbaAsync, rgbaToAscii, type DitherAlgorithm } from "../lib/filters/ditherAscii";
  import {
    SHAPE_MASKS,
    getShapeMaskPath,
    cropRgba,
    rotateFlipRgba,
    warpPerspectiveRgbaAsync,
    planImageGridSplit,
    type ShapeMaskId,
  } from "../lib/imageEdit/geometry";
  import { embedLsbMessage, extractLsbMessage, maxStegoCapacityBytes } from "../lib/imageEdit/watermarkStego";
  import { downloadBatch } from "../lib/batchDownload";
  import { toast } from "../toast";
  import { navigate } from "../router";

  type StudioTab = "crop" | "filters" | "shader" | "dither" | "transform" | "draw" | "stego";

  const HUB_TOOLS = [
    { id: "studio/image", name: "Image Studio Pro", icon: "studio", desc: "Filters, LUTs, Shaders & Stego" },
    { id: "studio/batch", name: "Collage & Layout Lab", icon: "tools", desc: "Collages, Stitch, Code & Dupes" },
    { id: "tools/color", name: "Color & Vector Lab", icon: "svg", desc: "42 Palettes, Tracer, Fractals" },
    { id: "ai/images", name: "AI Vision Lab", icon: "ocr", desc: "BG Remove, Depth, Doc Scan, Heal" },
    { id: "compress/images", name: "Compress Images", icon: "image", desc: "JXL, AVIF, WebP & Guard" },
  ];

  let activeTab = $state<StudioTab>("filters");
  let srcFile = $state<File | null>(null);
  let srcWidth = $state(0);
  let srcHeight = $state(0);
  let baseRgba = $state<Uint8ClampedArray | null>(null);
  let workingRgba = $state<Uint8ClampedArray | null>(null);
  let previewUrl = $state<string | null>(null);
  let usedWebGL2 = $state(false);
  let busy = $state(false);
  let imageGen = 0;

  // Filters, Curves & LUT
  let activeFilters = $state<FilterStep[]>([]);
  let lutInfo = $state<CubeLut | null>(null);
  let lutStrength = $state(1.0);
  let curveMidLift = $state(0.5); // interactive midtone (0.5 = linear)

  // Shader Studio
  let shaderSource = $state(SHADER_PRESETS[0].fragmentSource);
  let shaderIntensity = $state(0.8);
  let shaderError = $state<string | null>(null);
  const pipeline = new ShaderPipeline();

  // Dither & ASCII
  let ditherAlgo = $state<DitherAlgorithm>("floyd-steinberg");
  let ditherLevels = $state(2);
  let ditherGray = $state(true);
  let asciiOutput = $state("");
  let asciiCols = $state(72);

  // Interactive Crop & Aspect Ratio
  type AspectPreset = "free" | "1:1" | "4:3" | "16:9" | "9:16" | "4:5";
  let cropAspect = $state<AspectPreset>("free");
  let cropX = $state(5);
  let cropY = $state(5);
  let cropW = $state(90);
  let cropH = $state(90);

  // Transform / Mask / Split
  let rotateSteps = $state<0 | 1 | 2 | 3>(0);
  let flipH = $state(false);
  let flipV = $state(false);
  let shapeMask = $state<ShapeMaskId>("none" as ShapeMaskId);
  let splitRows = $state(2);
  let splitCols = $state(2);
  let tlX = $state(0), tlY = $state(0);
  let trX = $state(100), trY = $state(0);
  let brX = $state(100), brY = $state(100);
  let blX = $state(0), blY = $state(100);

  // Draw / Watermark
  let wmText = $state("CompressZ");
  let wmOpacity = $state(0.28);
  let wmTiled = $state(true);
  let wmColor = $state("#ffffff");

  // Steganography
  let stegoMessage = $state("");
  let stegoDecoded = $state("");
  let stegoCap = $derived(srcWidth && srcHeight ? maxStegoCapacityBytes(srcWidth, srcHeight) : 0);

  function revoke(u: string | null) {
    if (u) URL.revokeObjectURL(u);
  }

  onDestroy(() => {
    revoke(previewUrl);
    pipeline.dispose();
  });

  async function renderBufferToPreview(rgba: Uint8ClampedArray, w: number, h: number) {
    const c = makeCanvas(w, h);
    try {
      const ctx = get2D(c, "images");
      ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
      const { blob } = await encodeCanvasBlob(c, "image/png");
      revoke(previewUrl);
      previewUrl = URL.createObjectURL(blob);
    } finally {
      c.width = 0;
      c.height = 0;
    }
  }

  async function loadSourceFile(files: FileList | File[] | null) {
    const file = files?.[0];
    if (!file) return;
    const myGen = ++imageGen;
    busy = true;
    try {
      const bmp = await decodeImageBitmap(file);
      if (myGen !== imageGen) {
        bmp.close();
        return;
      }
      const maxDim = 1400;
      const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height, 1));
      const w = Math.max(1, Math.round(bmp.width * scale));
      const h = Math.max(1, Math.round(bmp.height * scale));
      const c = makeCanvas(w, h);
      try {
        const ctx = get2D(c, "images");
        ctx.drawImage(bmp, 0, 0, w, h);
        const px = ctx.getImageData(0, 0, w, h).data;
        if (myGen !== imageGen) return;
        srcFile = file;
        srcWidth = w;
        srcHeight = h;
        baseRgba = new Uint8ClampedArray(px);
        workingRgba = new Uint8ClampedArray(px);
        cropAspect = "free";
        cropX = 5;
        cropY = 5;
        cropW = 90;
        cropH = 90;
        activeFilters = [];
        asciiOutput = "";
        stegoDecoded = "";
        await renderBufferToPreview(workingRgba, w, h);
      } finally {
        c.width = 0;
        c.height = 0;
        bmp.close();
      }
    } catch (err) {
      if (myGen === imageGen) {
        toast(err instanceof Error ? err.message : "Failed to load image", "error");
      }
    } finally {
      if (myGen === imageGen) {
        busy = false;
      }
    }
  }

  function applyAspectPreset(preset: AspectPreset) {
    cropAspect = preset;
    if (preset === "free" || !srcWidth || !srcHeight) return;
    const ratioMap: Record<Exclude<AspectPreset, "free">, number> = {
      "1:1": 1,
      "4:3": 4 / 3,
      "16:9": 16 / 9,
      "9:16": 9 / 16,
      "4:5": 4 / 5,
    };
    const targetRatio = ratioMap[preset];
    let wPx = Math.min(srcWidth, Math.max(1, srcWidth * (cropW / 100)));
    let hPx = wPx / targetRatio;
    if (hPx > srcHeight) {
      hPx = srcHeight * 0.9;
      wPx = hPx * targetRatio;
    }
    if (wPx > srcWidth) {
      wPx = srcWidth * 0.9;
      hPx = wPx / targetRatio;
    }
    const nextW = Math.min(100, (wPx / srcWidth) * 100);
    const nextH = Math.min(100, (hPx / srcHeight) * 100);
    cropW = nextW;
    cropH = nextH;
    cropX = Math.max(0, (100 - nextW) / 2);
    cropY = Math.max(0, (100 - nextH) / 2);
  }

  async function autoTrimWhitespace() {
    const target = workingRgba ?? baseRgba;
    if (!target || !srcWidth || !srcHeight) return;
    const myGen = imageGen;
    busy = true;
    try {
      const bounds = await detectContentBoundsWasm(target, srcWidth, srcHeight, 16);
      if (myGen !== imageGen) return;
      if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
        toast("No solid margin whitespace detected to trim", "info");
        return;
      }
      cropAspect = "free";
      const xPct = Math.max(0, Math.floor((bounds.x / srcWidth) * 100));
      const yPct = Math.max(0, Math.floor((bounds.y / srcHeight) * 100));
      const rightPct = Math.min(100, Math.ceil(((bounds.x + bounds.width) / srcWidth) * 100));
      const bottomPct = Math.min(100, Math.ceil(((bounds.y + bounds.height) / srcHeight) * 100));
      cropX = xPct;
      cropY = yPct;
      cropW = Math.max(1, rightPct - xPct);
      cropH = Math.max(1, bottomPct - yPct);
      toast(`Auto-detected content region (${bounds.width}×${bounds.height} px)`, "success");
    } finally {
      if (myGen === imageGen) busy = false;
    }
  }

  async function applyInteractiveCrop() {
    const source = workingRgba ?? baseRgba;
    if (!source || !srcWidth || !srcHeight) return;
    const x = Math.max(0, Math.min(srcWidth - 1, Math.round((cropX / 100) * srcWidth)));
    const y = Math.max(0, Math.min(srcHeight - 1, Math.round((cropY / 100) * srcHeight)));
    const right = Math.max(
      x + 1,
      Math.min(srcWidth, Math.round(((cropX + cropW) / 100) * srcWidth)),
    );
    const bottom = Math.max(
      y + 1,
      Math.min(srcHeight, Math.round(((cropY + cropH) / 100) * srcHeight)),
    );
    const cw = right - x;
    const ch = bottom - y;
    const cropped = cropRgba(source, srcWidth, x, y, cw, ch);
    srcWidth = cw;
    srcHeight = ch;
    baseRgba = new Uint8ClampedArray(cropped);
    workingRgba = new Uint8ClampedArray(cropped);
    // Displayed effects (filters, LUT, tone curve, Sauvola, dither, warp, mask, watermark, shader)
    // are now baked into the cropped pixels; reset the live effect stack so rerenders don't reapply them.
    activeFilters = [];
    lutInfo = null;
    curveMidLift = 0.5;
    cropX = 0;
    cropY = 0;
    cropW = 100;
    cropH = 100;
    await renderBufferToPreview(workingRgba, srcWidth, srcHeight);
    toast(`Cropped image to ${cw}×${ch}`, "success");
  }

  async function runSauvolaCleanFilter() {
    const target = workingRgba ?? baseRgba;
    if (!target || !srcWidth || !srcHeight) return;
    const myGen = imageGen;
    busy = true;
    try {
      const bin = await sauvolaBinarizeWasm(target, srcWidth, srcHeight, 12, 0.22);
      if (myGen !== imageGen) return;
      if (bin) {
        workingRgba = new Uint8ClampedArray(bin);
        await renderBufferToPreview(workingRgba, srcWidth, srcHeight);
        toast("Applied Rust Sauvola adaptive scan cleanup", "success");
      }
    } finally {
      if (myGen === imageGen) {
        busy = false;
      }
    }
  }

  async function runFilterAndShaderRender() {
    if (!baseRgba || !srcWidth || !srcHeight) return;
    busy = true;
    shaderError = null;
    try {
      const masterCurve: CurvePoint[] | undefined =
        Math.abs(curveMidLift - 0.5) > 0.01
          ? [{ x: 0, y: 0 }, { x: 0.5, y: curveMidLift }, { x: 1, y: 1 }]
          : undefined;
      const res = pipeline.processRgba(
        baseRgba,
        srcWidth,
        srcHeight,
        {
          filters: activeFilters,
          curves: masterCurve ? { master: masterCurve } : undefined,
          cubeLut: lutInfo,
          lutStrength,
        },
        activeTab === "shader" ? { fragmentSource: shaderSource, intensity: shaderIntensity, time: 0.5 } : null,
      );
      if (res.shaderError) shaderError = res.shaderError;
      usedWebGL2 = res.usedWebGL2;
      workingRgba = res.rgba;
      await renderBufferToPreview(res.rgba, srcWidth, srcHeight);
    } finally {
      busy = false;
    }
  }

  function addFilter(kind: FilterStep["kind"]) {
    const meta = FILTER_CATALOG.find((m) => m.kind === kind);
    activeFilters = [
      ...activeFilters,
      { id: `${kind}-${Date.now()}`, kind, intensity: meta?.defaultIntensity ?? 0.5, enabled: true },
    ];
    void runFilterAndShaderRender();
  }

  function removeFilter(id: string) {
    activeFilters = activeFilters.filter((f) => f.id !== id);
    void runFilterAndShaderRender();
  }

  async function loadCubeFile(files: FileList | null) {
    const f = files?.[0];
    if (!f) return;
    try {
      lutInfo = parseCubeLut(await f.text());
      toast(`Loaded LUT: ${lutInfo.title} (${lutInfo.size}x${lutInfo.size}x${lutInfo.size})`, "success");
      await runFilterAndShaderRender();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Invalid .cube LUT", "error");
    }
  }

  async function applyDitherPass() {
    if (!baseRgba) return;
    const out = await applyDitherRgbaAsync(baseRgba, srcWidth, srcHeight, {
      algorithm: ditherAlgo,
      levels: ditherLevels,
      grayscale: ditherGray,
    });
    workingRgba = out;
    await renderBufferToPreview(out, srcWidth, srcHeight);
  }

  function generateAscii() {
    const target = workingRgba ?? baseRgba;
    if (!target) return;
    asciiOutput = rgbaToAscii(target, srcWidth, srcHeight, { columns: asciiCols, charset: "dense" });
  }

  async function applyRotationFlip() {
    if (!baseRgba) return;
    const res = rotateFlipRgba(baseRgba, srcWidth, srcHeight, rotateSteps, flipH, flipV);
    srcWidth = res.width;
    srcHeight = res.height;
    baseRgba = res.rgba;
    workingRgba = res.rgba;
    await renderBufferToPreview(res.rgba, res.width, res.height);
  }

  async function applyPerspectiveWarp() {
    if (!baseRgba) return;
    const pts: [{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }, { x: number; y: number }] = [
      { x: (tlX / 100) * (srcWidth - 1), y: (tlY / 100) * (srcHeight - 1) },
      { x: (trX / 100) * (srcWidth - 1), y: (trY / 100) * (srcHeight - 1) },
      { x: (brX / 100) * (srcWidth - 1), y: (brY / 100) * (srcHeight - 1) },
      { x: (blX / 100) * (srcWidth - 1), y: (blY / 100) * (srcHeight - 1) },
    ];
    const warped = await warpPerspectiveRgbaAsync(baseRgba, srcWidth, srcHeight, pts, srcWidth, srcHeight);
    workingRgba = warped;
    await renderBufferToPreview(warped, srcWidth, srcHeight);
  }

  async function applyShapeMaskExport() {
    if (!workingRgba || (shapeMask as string) === "none") return;
    const c = makeCanvas(srcWidth, srcHeight);
    try {
      const ctx = get2D(c, "images");
      const srcC = makeCanvas(srcWidth, srcHeight);
      try {
        get2D(srcC, "images").putImageData(new ImageData(new Uint8ClampedArray(workingRgba), srcWidth, srcHeight), 0, 0);
        const path = new Path2D(getShapeMaskPath(shapeMask, srcWidth, srcHeight));
        ctx.clearRect(0, 0, srcWidth, srcHeight);
        ctx.save();
        ctx.clip(path);
        ctx.drawImage(srcC, 0, 0);
        ctx.restore();
        const clipped = ctx.getImageData(0, 0, srcWidth, srcHeight).data;
        workingRgba = new Uint8ClampedArray(clipped);
        await renderBufferToPreview(workingRgba, srcWidth, srcHeight);
      } finally {
        srcC.width = 0;
        srcC.height = 0;
      }
    } finally {
      c.width = 0;
      c.height = 0;
    }
  }

  async function exportGridSplitZip() {
    const target = workingRgba ?? baseRgba;
    if (!target) return;
    const tiles = planImageGridSplit(srcWidth, srcHeight, splitRows, splitCols, "slice");
    const items: Array<{ name: string; blob: Blob }> = [];
    for (const tile of tiles) {
      const rgba = cropRgba(target, srcWidth, tile.x, tile.y, tile.width, tile.height);
      const c = makeCanvas(tile.width, tile.height);
      try {
        get2D(c, "images").putImageData(new ImageData(new Uint8ClampedArray(rgba), tile.width, tile.height), 0, 0);
        const { blob } = await encodeCanvasBlob(c, "image/png");
        items.push({ name: tile.filename, blob });
      } finally {
        c.width = 0;
        c.height = 0;
      }
    }
    await downloadBatch(items, "image-grid-slices.zip");
    toast(`Exported ${items.length} tiles`, "success");
  }

  async function applyWatermarkOverlay() {
    const target = workingRgba ?? baseRgba;
    if (!target || !wmText.trim()) return;
    const c = makeCanvas(srcWidth, srcHeight);
    try {
      const ctx = get2D(c, "images");
      ctx.putImageData(new ImageData(new Uint8ClampedArray(target), srcWidth, srcHeight), 0, 0);
      ctx.save();
      ctx.globalAlpha = wmOpacity;
      ctx.fillStyle = wmColor;
      const fontSize = Math.max(16, Math.round(Math.min(srcWidth, srcHeight) * 0.06));
      ctx.font = `600 ${fontSize}px system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      if (wmTiled) {
        const stepX = Math.max(140, fontSize * wmText.length * 0.9);
        const stepY = Math.max(100, fontSize * 3);
        for (let y = stepY / 2; y < srcHeight + stepY; y += stepY) {
          for (let x = stepX / 2; x < srcWidth + stepX; x += stepX) {
            ctx.save();
            ctx.translate(x, y);
            ctx.rotate(-0.45);
            ctx.fillText(wmText, 0, 0);
            ctx.restore();
          }
        }
      } else {
        ctx.fillText(wmText, srcWidth / 2, srcHeight / 2);
      }
      ctx.restore();
      const px = ctx.getImageData(0, 0, srcWidth, srcHeight).data;
      workingRgba = new Uint8ClampedArray(px);
      await renderBufferToPreview(workingRgba, srcWidth, srcHeight);
    } finally {
      c.width = 0;
      c.height = 0;
    }
  }

  async function encodeStego() {
    const target = workingRgba ?? baseRgba;
    if (!target || !stegoMessage.trim()) return;
    try {
      const encoded = embedLsbMessage(target, srcWidth, srcHeight, stegoMessage);
      workingRgba = encoded;
      await renderBufferToPreview(encoded, srcWidth, srcHeight);
      toast("Hidden message embedded in PNG LSB channels", "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Stego encode failed", "error");
    }
  }

  function decodeStego() {
    const target = workingRgba ?? baseRgba;
    if (!target) return;
    const res = extractLsbMessage(target);
    stegoDecoded = res.found && res.crcValid
      ? res.message
      : res.error || "No CZSG stego payload detected.";
  }

  function resetAll() {
    if (!baseRgba) return;
    activeFilters = [];
    lutInfo = null;
    curveMidLift = 0.5;
    workingRgba = new Uint8ClampedArray(baseRgba);
    void renderBufferToPreview(workingRgba, srcWidth, srcHeight);
  }

  async function downloadPng() {
    const target = workingRgba ?? baseRgba;
    if (!target) return;
    const c = makeCanvas(srcWidth, srcHeight);
    try {
      get2D(c, "images").putImageData(new ImageData(new Uint8ClampedArray(target), srcWidth, srcHeight), 0, 0);
      const { blob } = await encodeCanvasBlob(c, "image/png");
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const stem = (srcFile?.name || "studio-output").replace(/\.[^.]+$/, "");
      a.download = `${stem}-studio.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } finally {
      c.width = 0;
      c.height = 0;
    }
  }
</script>

<div class="cz-page">
  <HubHeader
    title="Image Studio Pro"
    description="Non-destructive GPU filters, .cube 3D LUTs, Tone Curves, custom GLSL ES 3.00 shaders, 14 dithering modes, perspective warp, watermarks & LSB steganography."
    icon="studio"
    tools={HUB_TOOLS}
    activeToolId="studio/image"
    onSelectTool={(id) => navigate(id)}
  />

  <BrowserCapabilityNotice tool="studio" />

  <div class="cz-card cz-studio-bar">
    <div style="flex: 1 1 320px;">
      <FileDropzone
        accept="image/*,.jxl,.qoi,.tif,.tiff,.bmp,.heic"
        icon="🖼️"
        title="Open Image in Studio Pro"
        subtitle="PNG, JPEG, WebP, JXL, QOI, TIFF, BMP, HEIC · Paste from clipboard"
        multiple={false}
        hasFiles={Boolean(srcFile)}
        compactLabel={srcFile ? `Loaded: ${srcFile.name} (${srcWidth}×${srcHeight}) · Change` : "Open another image"}
        onFiles={(files) => loadSourceFile(files)}
      />
    </div>
    <div class="cz-studio-actions">
      <span class="cz-opt-label">
        {srcFile ? `${srcFile.name} · ${srcWidth}×${srcHeight} px` : "No canvas loaded yet"}
      </span>
      {#if usedWebGL2}
        <span class="cz-badge">WebGL2 GPU Active</span>
      {/if}
      <button type="button" class="cz-btn" disabled={!baseRgba || busy} onclick={runSauvolaCleanFilter}>Sauvola Scan Binarize</button>
      <button type="button" class="cz-btn" disabled={!baseRgba} onclick={resetAll}>Reset</button>
      <button type="button" class="cz-btn cz-btn-primary" disabled={!workingRgba || busy} onclick={downloadPng}>Export PNG</button>
    </div>
  </div>

  <div class="cz-tabs" role="tablist">
    <button type="button" class="cz-tab" class:active={activeTab === "filters"} onclick={() => (activeTab = "filters")}>Filters, Curves &amp; LUT</button>
    <button type="button" class="cz-tab" class:active={activeTab === "crop"} onclick={() => (activeTab = "crop")}>Crop &amp; Aspect</button>
    <button type="button" class="cz-tab" class:active={activeTab === "shader"} onclick={() => (activeTab = "shader")}>GLSL Shader Studio</button>
    <button type="button" class="cz-tab" class:active={activeTab === "dither"} onclick={() => (activeTab = "dither")}>Dither &amp; ASCII</button>
    <button type="button" class="cz-tab" class:active={activeTab === "transform"} onclick={() => (activeTab = "transform")}>Warp, Masks &amp; Split</button>
    <button type="button" class="cz-tab" class:active={activeTab === "draw"} onclick={() => (activeTab = "draw")}>Watermark</button>
    <button type="button" class="cz-tab" class:active={activeTab === "stego"} onclick={() => (activeTab = "stego")}>LSB Steganography</button>
  </div>

  <div class="cz-studio-grid">
    <div class="cz-card cz-studio-controls">
      {#if activeTab === "crop"}
        <div class="cz-field">
          <span>Aspect Ratio Preset</span>
          <div class="cz-row-btns">
            {#each ["free", "1:1", "4:3", "16:9", "9:16", "4:5"] as preset}
              <button
                type="button"
                class="cz-btn cz-btn-sm {cropAspect === preset ? 'cz-btn-primary' : ''}"
                disabled={!workingRgba}
                onclick={() => applyAspectPreset(preset as AspectPreset)}
              >
                {preset === "free" ? "Free" : preset}
              </button>
            {/each}
          </div>
        </div>
        <div class="cz-corner-grid">
          <label>X ({cropX}%) <input type="number" min="0" max="95" bind:value={cropX} /></label>
          <label>Y ({cropY}%) <input type="number" min="0" max="95" bind:value={cropY} /></label>
          <label>Width ({cropW}%) <input type="number" min="5" max="100" bind:value={cropW} /></label>
          <label>Height ({cropH}%) <input type="number" min="5" max="100" bind:value={cropH} /></label>
        </div>
        <div class="cz-row-btns">
          <button type="button" class="cz-btn" disabled={!workingRgba || busy} onclick={autoTrimWhitespace}>Auto-Trim Whitespace (Rust)</button>
          <button type="button" class="cz-btn cz-btn-primary" disabled={!workingRgba || busy} onclick={applyInteractiveCrop}>Apply Crop</button>
        </div>
      {:else if activeTab === "filters"}
        <label class="cz-field">
          <span>Add Filter Effect ({FILTER_CATALOG.length} available)</span>
          <select onchange={(e) => {
            const v = (e.target as HTMLSelectElement).value;
            if (v) { addFilter(v as FilterStep["kind"]); (e.target as HTMLSelectElement).value = ""; }
          }}>
            <option value="">+ Choose filter pass...</option>
            {#each FILTER_CATALOG as f}
              <option value={f.kind}>{f.category}: {f.label}</option>
            {/each}
          </select>
        </label>

        {#each activeFilters as step}
          {@const meta = FILTER_CATALOG.find((m) => m.kind === step.kind)}
          <div class="cz-filter-row">
            <span>{meta?.label ?? step.kind}: {step.intensity}</span>
            <input
              type="range"
              min={meta?.min ?? -1}
              max={meta?.max ?? 1}
              step={meta?.step ?? 0.05}
              value={step.intensity}
              oninput={(e) => {
                step.intensity = Number((e.target as HTMLInputElement).value);
              }}
              onchange={runFilterAndShaderRender}
            />
            <button type="button" class="cz-btn cz-btn-sm" onclick={() => removeFilter(step.id)}>Remove</button>
          </div>
        {/each}

        <label class="cz-field">
          <span>Tone Curve Midtone Lift ({curveMidLift.toFixed(2)})</span>
          <input type="range" min="0.1" max="0.9" step="0.02" bind:value={curveMidLift} onchange={runFilterAndShaderRender} />
        </label>

        <div class="cz-field">
          <span>Import 3D .cube LUT {lutInfo ? `(${lutInfo.title})` : ""}</span>
          <input type="file" accept=".cube" onchange={(e) => loadCubeFile((e.target as HTMLInputElement).files)} />
          {#if lutInfo}
            <input type="range" min="0" max="1" step="0.05" bind:value={lutStrength} onchange={runFilterAndShaderRender} />
          {/if}
        </div>
      {:else if activeTab === "shader"}
        <label class="cz-field">
          <span>Shader Preset</span>
          <select onchange={(e) => {
            const p = SHADER_PRESETS.find((x) => x.id === (e.target as HTMLSelectElement).value);
            if (p) shaderSource = p.fragmentSource;
          }}>
            {#each SHADER_PRESETS as preset}
              <option value={preset.id}>{preset.name}</option>
            {/each}
          </select>
        </label>
        <label class="cz-field">
          <span>Intensity ({shaderIntensity.toFixed(2)})</span>
          <input type="range" min="0" max="1" step="0.05" bind:value={shaderIntensity} />
        </label>
        <textarea class="cz-code-box" rows="9" bind:value={shaderSource}></textarea>
        {#if shaderError}
          <p class="cz-err-note">{shaderError}</p>
        {/if}
        <button type="button" class="cz-btn cz-btn-primary" disabled={!baseRgba} onclick={runFilterAndShaderRender}>Run GLSL Pass</button>
      {:else if activeTab === "dither"}
        <label class="cz-field">
          <span>Dither Algorithm (14 engines)</span>
          <select bind:value={ditherAlgo}>
            <option value="floyd-steinberg">Floyd-Steinberg (Serpentine)</option>
            <option value="atkinson">Atkinson (Retro Mac)</option>
            <option value="ostromoukhov">Ostromoukhov Variable</option>
            <option value="jarvis-judice-ninke">Jarvis-Judice-Ninke</option>
            <option value="stucki">Stucki</option>
            <option value="burkes">Burkes</option>
            <option value="sierra">Sierra</option>
            <option value="sierra-lite">Sierra Lite</option>
            <option value="bayer-2x2">Bayer 2x2</option>
            <option value="bayer-4x4">Bayer 4x4</option>
            <option value="bayer-8x8">Bayer 8x8</option>
            <option value="bayer-16x16">Bayer 16x16</option>
            <option value="clustered-dot-4x4">Clustered Dot 4x4</option>
            <option value="ign">Interleaved Gradient Noise (IGN)</option>
          </select>
        </label>
        <label class="cz-field">
          <span>Channel Levels: {ditherLevels}</span>
          <input type="range" min="2" max="16" step="1" bind:value={ditherLevels} />
        </label>
        <label class="cz-check">
          <input type="checkbox" bind:checked={ditherGray} />
          <span>1-Bit / Grayscale Output</span>
        </label>
        <div class="cz-row-btns">
          <button type="button" class="cz-btn cz-btn-primary" disabled={!baseRgba} onclick={applyDitherPass}>Apply Dither</button>
          <button type="button" class="cz-btn" disabled={!baseRgba} onclick={generateAscii}>Render ASCII Art ({asciiCols} cols)</button>
        </div>
        {#if asciiOutput}
          <pre class="cz-ascii-out">{asciiOutput}</pre>
        {/if}
      {:else if activeTab === "transform"}
        <div class="cz-row-btns">
          <button type="button" class="cz-btn" disabled={!baseRgba} onclick={() => { rotateSteps = ((rotateSteps + 1) % 4) as 0 | 1 | 2 | 3; void applyRotationFlip(); }}>Rotate +90°</button>
          <button type="button" class="cz-btn" disabled={!baseRgba} onclick={() => { flipH = !flipH; void applyRotationFlip(); }}>Flip H</button>
          <button type="button" class="cz-btn" disabled={!baseRgba} onclick={() => { flipV = !flipV; void applyRotationFlip(); }}>Flip V</button>
        </div>

        <label class="cz-field">
          <span>Shape Mask ({SHAPE_MASKS.length} vector masks)</span>
          <select bind:value={shapeMask}>
            <option value="none">None</option>
            {#each SHAPE_MASKS as m}
              <option value={m.id}>{m.label}</option>
            {/each}
          </select>
        </label>
        <button type="button" class="cz-btn" disabled={!workingRgba || (shapeMask as string) === "none"} onclick={applyShapeMaskExport}>Clip to Shape Mask</button>

        <div class="cz-field">
          <span>4-Corner Perspective Warp (% coords)</span>
          <div class="cz-corner-grid">
            <label>TL X <input type="number" min="0" max="100" bind:value={tlX} /></label>
            <label>TL Y <input type="number" min="0" max="100" bind:value={tlY} /></label>
            <label>TR X <input type="number" min="0" max="100" bind:value={trX} /></label>
            <label>TR Y <input type="number" min="0" max="100" bind:value={trY} /></label>
            <label>BR X <input type="number" min="0" max="100" bind:value={brX} /></label>
            <label>BR Y <input type="number" min="0" max="100" bind:value={brY} /></label>
            <label>BL X <input type="number" min="0" max="100" bind:value={blX} /></label>
            <label>BL Y <input type="number" min="0" max="100" bind:value={blY} /></label>
          </div>
          <button type="button" class="cz-btn" disabled={!baseRgba} onclick={applyPerspectiveWarp}>Warp Quad to Frame</button>
        </div>

        <div class="cz-row-btns">
          <label>Rows <input type="number" min="1" max="10" bind:value={splitRows} style="width:54px" /></label>
          <label>Cols <input type="number" min="1" max="10" bind:value={splitCols} style="width:54px" /></label>
          <button type="button" class="cz-btn cz-btn-primary" disabled={!workingRgba} onclick={exportGridSplitZip}>Split Grid ZIP</button>
        </div>
      {:else if activeTab === "draw"}
        <label class="cz-field">
          <span>Watermark Text</span>
          <input type="text" bind:value={wmText} />
        </label>
        <label class="cz-field">
          <span>Opacity ({Math.round(wmOpacity * 100)}%)</span>
          <input type="range" min="0.05" max="1" step="0.05" bind:value={wmOpacity} />
        </label>
        <label class="cz-check">
          <input type="checkbox" bind:checked={wmTiled} />
          <span>Tile Diagonally Across Canvas</span>
        </label>
        <button type="button" class="cz-btn cz-btn-primary" disabled={!workingRgba} onclick={applyWatermarkOverlay}>Stamp Watermark</button>
      {:else if activeTab === "stego"}
        <p class="cz-opt-label">Embeds encrypted-checksummed UTF-8 data into lossless PNG LSB channels (Capacity: {stegoCap} bytes).</p>
        <textarea rows="4" placeholder="Secret message to embed in PNG..." bind:value={stegoMessage}></textarea>
        <div class="cz-row-btns">
          <button type="button" class="cz-btn cz-btn-primary" disabled={!workingRgba || !stegoMessage.trim()} onclick={encodeStego}>Embed Secret in Pixels</button>
          <button type="button" class="cz-btn" disabled={!workingRgba} onclick={decodeStego}>Extract Secret from Image</button>
        </div>
        {#if stegoDecoded}
          <pre class="cz-ascii-out">{stegoDecoded}</pre>
        {/if}
      {/if}
    </div>

    <div class="cz-card cz-studio-preview">
      {#if previewUrl}
        <div class="cz-studio-canvas-wrap">
          <img src={previewUrl} alt="Studio canvas preview" />
          {#if activeTab === "crop"}
            <div
              class="cz-studio-crop-box"
              style={`left:${cropX}%;top:${cropY}%;width:${cropW}%;height:${cropH}%;`}
              aria-hidden="true"
            ></div>
          {/if}
        </div>
      {:else}
        <div class="cz-empty-stage">Upload or drop an image above to open it in the non-destructive studio canvas.</div>
      {/if}
    </div>
  </div>
</div>

<style>
  .cz-studio-bar {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.75rem;
    padding: 0.85rem 1rem;
    margin-bottom: 0.85rem;
  }
  .cz-studio-actions, .cz-row-btns {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: center;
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
  .cz-studio-grid {
    display: grid;
    grid-template-columns: minmax(290px, 370px) minmax(0, 1fr);
    gap: 1rem;
    align-items: start;
  }
  @media (max-width: 900px) {
    .cz-studio-grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .cz-studio-controls {
    padding: 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.8rem;
    min-width: 0;
    max-width: 100%;
  }
  .cz-field {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    font-size: 0.84rem;
  }
  .cz-check {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.84rem;
  }
  .cz-filter-row {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 0.35rem;
    padding: 0.45rem;
    border: 1px solid var(--border);
    border-radius: 6px;
    font-size: 0.8rem;
  }
  .cz-studio-preview {
    min-height: 400px;
    display: grid;
    place-items: center;
    padding: 1rem;
    background: repeating-conic-gradient(var(--bg2) 0% 25%, var(--surface2) 0% 50%) 50% / 16px 16px;
  }
  .cz-studio-preview img {
    max-width: 100%;
    max-height: 62dvh;
    object-fit: contain;
    display: block;
  }
  .cz-studio-canvas-wrap {
    position: relative;
    display: inline-block;
    max-width: 100%;
    overflow: hidden;
  }
  .cz-studio-crop-box {
    position: absolute;
    border: 2px dashed var(--accent-solid, #10b981);
    box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.35);
    pointer-events: none;
    overflow: hidden;
  }
  .cz-empty-stage {
    color: var(--text-2);
    font-size: 0.9rem;
    text-align: center;
    max-width: 32ch;
  }
  .cz-code-box, .cz-ascii-out {
    font-family: var(--mono);
    font-size: 0.72rem;
    line-height: 1.25;
    padding: 0.55rem;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--bg2);
    overflow: auto;
    max-height: 220px;
  }
  .cz-corner-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.35rem;
  }
  .cz-corner-grid label {
    display: flex;
    justify-content: space-between;
    font-size: 0.76rem;
    gap: 0.25rem;
  }
  .cz-corner-grid input {
    width: 64px;
  }
  .cz-err-note {
    color: #ef4444;
    font-size: 0.8rem;
  }
  .cz-badge {
    font-size: 0.75rem;
    padding: 0.2rem 0.55rem;
    border-radius: 999px;
    background: rgba(16, 185, 129, 0.16);
    color: #10b981;
    font-weight: 600;
  }
</style>
