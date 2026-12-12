<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import HubHeader from "../components/HubHeader.svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import BrowserCapabilityNotice from "../components/BrowserCapabilityNotice.svelte";
  import { decodeImageBitmap } from "../lib/imageDecode";
  import { makeCanvas, get2D } from "../lib/gpu";
  import { encodeCanvasBlob } from "../lib/canvasEncode";
  import { warpPerspectiveRgbaAsync, type Point2D } from "../lib/imageEdit/geometry";
  import {
    AI_VISION_MODELS,
    detectDocumentQuadAsync,
    inpaintMaskRgbaAsync,
    applyDepthBokehRgbaAsync,
    runBackgroundRemoval,
    runDepthEstimation,
    runSuperResolution2x,
    runPrivacyObjectDetection,
    runPointSegmentationSam,
    resampleMaskNearest,
    inspectTransformersCache,
    clearTransformersCache,
    type CacheStats,
  } from "../lib/aiVision";
  import { formatBytes } from "../lib/types";
  import { navigate } from "../router";
  import { toast } from "../toast";

  type VisionToolTab = "docscan" | "heal" | "rmbg" | "depth" | "upscale" | "sam" | "privacy";

  const HUB_TOOLS = [
    { id: "ai/images", name: "AI Vision Lab", icon: "ocr", desc: "BG Remove, Depth, Doc Scan & Heal" },
    { id: "compress/ocr", name: "OCR Workbench", icon: "ocr", desc: "Printed & Handwriting OCR" },
    { id: "studio/image", name: "Image Studio Pro", icon: "studio", desc: "Filters, LUTs & Shaders" },
    { id: "tools/color", name: "Color & Vector Lab", icon: "svg", desc: "42 Palettes & SVG Tracer" },
  ];

  let activeTab = $state<VisionToolTab>("docscan");
  let srcFile = $state<File | null>(null);
  let srcUrl = $state<string | null>(null);
  let outUrl = $state<string | null>(null);
  let srcW = $state(0);
  let srcH = $state(0);
  let baseRgba = $state<Uint8ClampedArray | null>(null);
  let statusMsg = $state("Ready. All ONNX models download on demand with explicit size notice.");
  let busy = $state(false);
  let cacheInfo = $state<CacheStats>({ supported: false, entryCount: 0, totalBytes: 0 });

  // Zero-model Document Scan & Spot Heal state
  let detectedQuad = $state<[Point2D, Point2D, Point2D, Point2D] | null>(null);
  let healCenterX = $state(50);
  let healCenterY = $state(50);
  let healRadius = $state(12);

  // Depth bokeh & SAM point state
  let depthFocal = $state(180);
  let samX = $state(50);
  let samY = $state(50);
  let detectedCount = $state(0);

  function revoke(u: string | null) {
    if (u) URL.revokeObjectURL(u);
  }

  onMount(async () => {
    cacheInfo = await inspectTransformersCache();
  });

  onDestroy(() => {
    revoke(srcUrl);
    revoke(outUrl);
  });

  async function renderRgbaOut(rgba: Uint8ClampedArray, w: number, h: number) {
    const c = makeCanvas(w, h);
    try {
      get2D(c, "images").putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
      const { blob } = await encodeCanvasBlob(c, "image/png");
      revoke(outUrl);
      outUrl = URL.createObjectURL(blob);
    } finally {
      c.width = 0;
      c.height = 0;
    }
  }

  async function handleFile(files: FileList | File[] | null) {
    const f = files?.[0];
    if (!f) return;
    const u = URL.createObjectURL(f);
    revoke(srcUrl);
    srcFile = f;
    srcUrl = u;

    const bmp = await decodeImageBitmap(f);
    try {
      const maxDim = 1024;
      const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height, 1));
      const w = Math.max(1, Math.round(bmp.width * scale));
      const h = Math.max(1, Math.round(bmp.height * scale));
      const c = makeCanvas(w, h);
      try {
        const ctx = get2D(c, "images");
        ctx.drawImage(bmp, 0, 0, w, h);
        baseRgba = new Uint8ClampedArray(ctx.getImageData(0, 0, w, h).data);
        srcW = w;
        srcH = h;
        const quad = await detectDocumentQuadAsync(baseRgba, w, h);
        detectedQuad = quad.corners;
        await renderRgbaOut(baseRgba, w, h);
      } finally {
        c.width = 0;
        c.height = 0;
      }
    } finally {
      bmp.close();
    }
  }

  async function runDocScanFlatten() {
    if (!baseRgba || !detectedQuad) return;
    if (srcW < 4 || srcH < 4) {
      statusMsg = "Image too small for perspective quad warp (minimum 4x4).";
      return;
    }
    try {
      const warped = await warpPerspectiveRgbaAsync(baseRgba, srcW, srcH, detectedQuad, srcW, srcH);
      await renderRgbaOut(warped, srcW, srcH);
      statusMsg = "Document flattened locally (0 MB instant geometric quad warp).";
    } catch (err) {
      statusMsg = err instanceof Error ? err.message : "Could not flatten quad";
    }
  }

  async function runSpotHealCircle() {
    if (!baseRgba) return;
    const cx = Math.round((healCenterX / 100) * (srcW - 1));
    const cy = Math.round((healCenterY / 100) * (srcH - 1));
    const r = Math.max(2, Math.round(healRadius));
    const mask = new Uint8Array(srcW * srcH);
    for (let y = Math.max(0, cy - r); y <= Math.min(srcH - 1, cy + r); y++) {
      for (let x = Math.max(0, cx - r); x <= Math.min(srcW - 1, cx + r); x++) {
        if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) mask[y * srcW + x] = 1;
      }
    }
    const healed = await inpaintMaskRgbaAsync(baseRgba, mask, srcW, srcH, 24);
    baseRgba = healed;
    void renderRgbaOut(healed, srcW, srcH);
    statusMsg = `Spot-healed region at (${cx}, ${cy}) radius ${r}px (0 MB Poisson fill).`;
  }

  async function executeVisionModel(kind: VisionToolTab) {
    if (!srcUrl || !baseRgba) return;
    busy = true;
    try {
      if (kind === "rmbg") {
        const res = await runBackgroundRemoval(srcUrl, (n) => (statusMsg = n));
        const mask = res.mask;
        const rgba = new Uint8ClampedArray(mask.width * mask.height * 4);
        for (let i = 0; i < mask.width * mask.height; i++) {
          if (mask.channels >= 4) {
            rgba.set(mask.data.subarray(i * 4, i * 4 + 4), i * 4);
          } else {
            const o = i * 4;
            rgba[o] = baseRgba[o] ?? 255;
            rgba[o + 1] = baseRgba[o + 1] ?? 255;
            rgba[o + 2] = baseRgba[o + 2] ?? 255;
            rgba[o + 3] = mask.data[i * mask.channels] ?? 255;
          }
        }
        await renderRgbaOut(rgba, mask.width, mask.height);
        statusMsg = `Background removed on ${res.meta.backend.toUpperCase()}.`;
      } else if (kind === "depth") {
        const res = await runDepthEstimation(srcUrl, (n) => (statusMsg = n));
        const gray = new Uint8Array(srcW * srcH);
        for (let y = 0; y < srcH; y++) {
          const sy = Math.min(res.depth.height - 1, Math.floor((y / srcH) * res.depth.height));
          for (let x = 0; x < srcW; x++) {
            const sx = Math.min(res.depth.width - 1, Math.floor((x / srcW) * res.depth.width));
            gray[y * srcW + x] = res.depth.data[(sy * res.depth.width + sx) * res.depth.channels] ?? 128;
          }
        }
        const bokeh = await applyDepthBokehRgbaAsync(baseRgba, gray, srcW, srcH, depthFocal, 6);
        await renderRgbaOut(bokeh, srcW, srcH);
        statusMsg = `Depth bokeh composited via ${res.meta.backend.toUpperCase()}.`;
      } else if (kind === "upscale") {
        const res = await runSuperResolution2x(srcUrl, (n) => (statusMsg = n));
        const up = res.upscaled;
        const rgba = new Uint8ClampedArray(up.width * up.height * 4);
        for (let i = 0; i < up.width * up.height; i++) {
          const o = i * 4;
          const si = i * up.channels;
          rgba[o] = up.data[si] ?? 0;
          rgba[o + 1] = up.data[si + 1] ?? rgba[o];
          rgba[o + 2] = up.data[si + 2] ?? rgba[o];
          rgba[o + 3] = 255;
        }
        await renderRgbaOut(rgba, up.width, up.height);
        statusMsg = `Upscaled to ${up.width}x${up.height} on ${res.meta.backend.toUpperCase()}.`;
      } else if (kind === "sam") {
        const px = Math.round((samX / 100) * srcW);
        const py = Math.round((samY / 100) * srcH);
        const res = await runPointSegmentationSam(
          srcUrl,
          px,
          py,
          (n) => (statusMsg = n),
          { width: srcW, height: srcH },
        );
        const mask = resampleMaskNearest(res.mask, srcW, srcH);
        const cut = new Uint8ClampedArray(baseRgba);
        for (let i = 0; i < srcW * srcH; i++) {
          cut[i * 4 + 3] = mask.data[i] ?? 255;
        }
        await renderRgbaOut(cut, srcW, srcH);
        statusMsg = `MobileSAM segmented object at (${px}, ${py}).`;
      } else if (kind === "privacy") {
        const res = await runPrivacyObjectDetection(
          srcUrl,
          0.45,
          (n) => (statusMsg = n),
          { width: srcW, height: srcH },
        );
        detectedCount = res.boxes.length;
        const out = new Uint8ClampedArray(baseRgba);
        for (const item of res.boxes) {
          const x0 = Math.max(0, Math.floor(item.box.xmin));
          const y0 = Math.max(0, Math.floor(item.box.ymin));
          const x1 = Math.min(srcW, Math.ceil(item.box.xmax));
          const y1 = Math.min(srcH, Math.ceil(item.box.ymax));
          const block = 14;
          for (let by = y0; by < y1; by += block) {
            for (let bx = x0; bx < x1; bx += block) {
              const si = (by * srcW + bx) * 4;
              for (let y = by; y < Math.min(y1, by + block); y++) {
                for (let x = bx; x < Math.min(x1, bx + block); x++) {
                  const di = (y * srcW + x) * 4;
                  out[di] = out[si];
                  out[di + 1] = out[si + 1];
                  out[di + 2] = out[si + 2];
                }
              }
            }
          }
        }
        await renderRgbaOut(out, srcW, srcH);
        statusMsg = `Redacted ${detectedCount} detected subject boxes on ${res.meta.backend.toUpperCase()}.`;
      }
      cacheInfo = await inspectTransformersCache();
    } catch (err) {
      toast(err instanceof Error ? err.message : "AI model execution failed", "error");
    } finally {
      busy = false;
    }
  }

  async function purgeCache() {
    const cleared = await clearTransformersCache();
    cacheInfo = await inspectTransformersCache();
    if (cleared) {
      toast("Cleared cached ONNX weights from browser storage", "success");
    } else if (cacheInfo.supported && cacheInfo.entryCount === 0) {
      toast("Cached ONNX weights are already empty", "info");
    } else {
      toast("Could not clear cached ONNX weights from browser storage", "error");
    }
  }
</script>

<div class="cz-page">
  <HubHeader
    title="AI Vision, Document Scan &amp; Retouch Lab"
    description="Zero-upload on-device vision powered by isolated Rust/WASM (Candle &amp; RTen) with CPU post-processing, plus instant 0 MB Document Auto-Perspective Scan & Spot-Heal Inpainting."
    icon="ocr"
    tools={HUB_TOOLS}
    activeToolId="ai/images"
    onSelectTool={(id) => navigate(id)}
  />

  <BrowserCapabilityNotice tool="ai" />

  <div class="cz-card cz-ai-bar">
    <div style="flex: 1 1 320px;">
      <FileDropzone
        accept="image/*"
        icon="✨"
        title={srcFile ? `${srcFile.name} (${srcW}×${srcH})` : "Drop a photo or document scan"}
        subtitle="Instant 0 MB document quad scan & spot-heal, or local Rust/WASM ONNX & Safetensors vision tools"
        multiple={false}
        hasFiles={Boolean(srcFile)}
        compactLabel={srcFile ? `Loaded: ${srcFile.name} (${srcW}×${srcH}) · Choose another` : "Add photo or scan"}
        onFiles={(files) => handleFile(files)}
      />
    </div>
    {#if cacheInfo.entryCount > 0}
      <div class="cz-cache-pill">
        <span>Cached ONNX: {cacheInfo.entryCount} files ({formatBytes(cacheInfo.totalBytes)})</span>
        <button type="button" class="cz-btn cz-btn-sm" onclick={purgeCache}>Clear Cache</button>
      </div>
    {/if}
  </div>

  <div class="cz-tabs" role="tablist">
    <button type="button" class="cz-tab" class:active={activeTab === "docscan"} onclick={() => (activeTab = "docscan")}>Document Scan (0 MB)</button>
    <button type="button" class="cz-tab" class:active={activeTab === "heal"} onclick={() => (activeTab = "heal")}>Spot-Heal Inpaint (0 MB)</button>
    <button type="button" class="cz-tab" class:active={activeTab === "rmbg"} onclick={() => (activeTab = "rmbg")}>BG Removal ({AI_VISION_MODELS.rmbg.downloadMb} MB)</button>
    <button type="button" class="cz-tab" class:active={activeTab === "depth"} onclick={() => (activeTab = "depth")}>Depth Bokeh ({AI_VISION_MODELS.depth.downloadMb} MB)</button>
    <button type="button" class="cz-tab" class:active={activeTab === "upscale"} onclick={() => (activeTab = "upscale")}>2x Upscale ({AI_VISION_MODELS.upscale.downloadMb} MB)</button>
    <button type="button" class="cz-tab" class:active={activeTab === "sam"} onclick={() => (activeTab = "sam")}>MobileSAM ({AI_VISION_MODELS.sam.downloadMb} MB)</button>
    <button type="button" class="cz-tab" class:active={activeTab === "privacy"} onclick={() => (activeTab = "privacy")}>Privacy Redact ({AI_VISION_MODELS.privacy.downloadMb} MB)</button>
  </div>

  <div class="cz-card cz-ai-body">
    <p class="cz-opt-label">{statusMsg}</p>

    {#if activeTab === "docscan"}
      <div class="cz-row-btns">
        <button type="button" class="cz-btn cz-btn-primary" disabled={!baseRgba} onclick={runDocScanFlatten}>Auto-Flatten Detected Document Quad</button>
      </div>
    {:else if activeTab === "heal"}
      <div class="cz-row-btns">
        <label>X % <input type="number" min="0" max="100" bind:value={healCenterX} style="width:64px" /></label>
        <label>Y % <input type="number" min="0" max="100" bind:value={healCenterY} style="width:64px" /></label>
        <label>Brush Radius (px) <input type="number" min="2" max="60" bind:value={healRadius} style="width:64px" /></label>
        <button type="button" class="cz-btn cz-btn-primary" disabled={!baseRgba} onclick={runSpotHealCircle}>Heal Blemish / Spot</button>
      </div>
    {:else}
      <div class="cz-model-notice">
        <strong>Download Notice:</strong>
        {#if activeTab === "rmbg"}
          {AI_VISION_MODELS.rmbg.modelId} (~{AI_VISION_MODELS.rmbg.downloadMb} MB)
        {:else if activeTab === "depth"}
          {AI_VISION_MODELS.depth.modelId} (~{AI_VISION_MODELS.depth.downloadMb} MB) — Focal Depth:
          <input type="range" min="10" max="245" bind:value={depthFocal} />
        {:else if activeTab === "upscale"}
          {AI_VISION_MODELS.upscale.modelId} (~{AI_VISION_MODELS.upscale.downloadMb} MB; max 512×512 px source edge)
        {:else if activeTab === "sam"}
          {AI_VISION_MODELS.sam.modelId} (~{AI_VISION_MODELS.sam.downloadMb} MB) — Point: X%
          <input type="number" min="0" max="100" bind:value={samX} style="width:54px" /> Y%
          <input type="number" min="0" max="100" bind:value={samY} style="width:54px" />
        {:else}
          {AI_VISION_MODELS.privacy.modelId} (~{AI_VISION_MODELS.privacy.downloadMb} MB)
        {/if}
        <button type="button" class="cz-btn cz-btn-primary" disabled={!baseRgba || busy} onclick={() => executeVisionModel(activeTab)}>
          {busy ? "Running On-Device..." : "Download Once & Run Locally"}
        </button>
      </div>
    {/if}

    {#if outUrl}
      <div class="cz-ai-stage">
        <img src={outUrl} alt="AI Vision output" />
        <a class="cz-btn" href={outUrl} download="ai-vision-output.png">Download Result PNG</a>
      </div>
    {/if}
  </div>
</div>

<style>
  .cz-ai-bar {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.75rem;
    padding: 0.85rem 1rem;
    margin-bottom: 0.85rem;
  }
  .cz-cache-pill {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.8rem;
    color: var(--text-2);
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
    font-size: 0.82rem;
  }
  .cz-tab.active {
    background: var(--highlight-bg, var(--accent-soft));
    color: var(--highlight-fg, var(--accent-ink));
    border-color: var(--highlight-border, var(--accent));
    font-weight: 700;
  }
  .cz-ai-body {
    padding: 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
  }
  .cz-row-btns, .cz-model-notice {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.6rem;
    font-size: 0.84rem;
  }
  .cz-ai-stage {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.65rem;
  }
  .cz-ai-stage img {
    max-width: 100%;
    max-height: 55dvh;
    object-fit: contain;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: repeating-conic-gradient(var(--bg2) 0% 25%, var(--surface2) 0% 50%) 50% / 16px 16px;
  }
</style>
