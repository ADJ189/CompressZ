<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import StudioShell, { type StudioTabItem } from "../components/StudioShell.svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import { STUDIO_LABS_HUB_TOOLS } from "../lib/studioHub";
  import { decodeImageBitmap } from "../lib/imageDecode";
  import { makeCanvas, get2D } from "../lib/gpu";
  import { encodeCanvasBlob } from "../lib/canvasEncode";
  import { warpPerspectiveRgbaAsync, type Point2D } from "../lib/imageEdit/geometry";
  import {
    AI_VISION_MODELS,
    detectDocumentQuadAsync,
    inpaintMaskRgbaAsync,
    applyDepthBokehRgbaAsync,
    applyAlphaMaskRgbaAsync,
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
  import { currentRouteUrl } from "../store";
  import { navigate } from "../router";
  import { toast } from "../toast";

  type VisionToolTab = "docscan" | "heal" | "rmbg" | "depth" | "upscale" | "sam" | "privacy";

  const VISION_TABS: readonly StudioTabItem[] = [
    { id: "docscan", label: "Document Scan", badge: "0 MB" },
    { id: "heal", label: "Spot-Heal Inpaint", badge: "0 MB" },
    { id: "rmbg", label: `BG Removal (${AI_VISION_MODELS.rmbg.downloadMb} MB)` },
    { id: "depth", label: `Depth Bokeh (${AI_VISION_MODELS.depth.downloadMb} MB)` },
    { id: "upscale", label: `2x Upscale (${AI_VISION_MODELS.upscale.downloadMb} MB)` },
    { id: "sam", label: `MobileSAM (${AI_VISION_MODELS.sam.downloadMb} MB)` },
    { id: "privacy", label: `Privacy Redact (${AI_VISION_MODELS.privacy.downloadMb} MB)` },
  ];

  let activeTab = $state<VisionToolTab>("docscan");
  let stageView = $state<"result" | "original">("result");
  let srcFile = $state<File | null>(null);
  let srcUrl = $state<string | null>(null);
  let outUrl = $state<string | null>(null);
  let srcW = $state(0);
  let srcH = $state(0);
  let baseRgba = $state<Uint8ClampedArray | null>(null);
  let statusMsg = $state("Ready. All ONNX models download on demand with explicit size notice.");
  let busy = $state(false);
  let destroyed = false;
  let fileGen = 0;
  let opGen = 0;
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

  function syncTabFromUrl() {
    if (typeof location === "undefined") return;
    const t = new URLSearchParams(location.search).get("tab") as VisionToolTab | null;
    if (t && VISION_TABS.some((tab) => tab.id === t)) {
      activeTab = t;
    }
  }

  onMount(() => {
    syncTabFromUrl();
    void inspectTransformersCache().then((res) => (cacheInfo = res));
    const unsub = currentRouteUrl.subscribe((r) => {
      if (r === "ai/images" || r.startsWith("ai/images?")) syncTabFromUrl();
    });
    return unsub;
  });

  function handleStagePointer(e: MouseEvent) {
    if (e.detail === 0 || !baseRgba) return;
    if (activeTab !== "heal" && activeTab !== "sam") return;
    const target = e.currentTarget as HTMLElement;
    const rect = target.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const xPct = Math.max(0, Math.min(100, Math.round(((e.clientX - rect.left) / rect.width) * 100)));
    const yPct = Math.max(0, Math.min(100, Math.round(((e.clientY - rect.top) / rect.height) * 100)));
    if (activeTab === "heal") {
      healCenterX = xPct;
      healCenterY = yPct;
    } else {
      samX = xPct;
      samY = yPct;
    }
  }

  onDestroy(() => {
    destroyed = true;
    fileGen++;
    revoke(srcUrl);
    revoke(outUrl);
  });

  async function renderRgbaOut(rgba: Uint8ClampedArray, w: number, h: number, expectedGen: number) {
    if (destroyed || expectedGen !== fileGen) return;
    const c = makeCanvas(w, h);
    try {
      get2D(c, "images").putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
      const { blob } = await encodeCanvasBlob(c, "image/png");
      const nextOut = URL.createObjectURL(blob);
      if (destroyed || expectedGen !== fileGen) {
        revoke(nextOut);
        return;
      }
      revoke(outUrl);
      outUrl = nextOut;
    } finally {
      c.width = 0;
      c.height = 0;
    }
  }

  async function handleFile(files: FileList | File[] | null) {
    const f = files?.[0];
    if (!f || destroyed) return;
    const myGen = ++fileGen;
    opGen++;
    busy = false;
    const u = URL.createObjectURL(f);
    revoke(srcUrl);
    revoke(outUrl);
    outUrl = null;
    baseRgba = null;
    srcW = 0;
    srcH = 0;
    detectedQuad = null;
    detectedCount = 0;
    stageView = "result";
    statusMsg = "Decoding and analyzing image…";
    srcFile = f;
    srcUrl = u;

    let bmp: ImageBitmap | null = null;
    try {
      bmp = await decodeImageBitmap(f, (w) => toast(w.message, "warn"));
      if (destroyed || myGen !== fileGen) return;
      const maxDim = 1024;
      const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height, 1));
      const w = Math.max(1, Math.round(bmp.width * scale));
      const h = Math.max(1, Math.round(bmp.height * scale));
      const c = makeCanvas(w, h);
      try {
        const ctx = get2D(c, "images");
        ctx.drawImage(bmp, 0, 0, w, h);
        const nextBase = new Uint8ClampedArray(ctx.getImageData(0, 0, w, h).data);
        const quad = await detectDocumentQuadAsync(nextBase, w, h);
        if (destroyed || myGen !== fileGen) return;
        baseRgba = nextBase;
        srcW = w;
        srcH = h;
        detectedQuad = quad.corners;
        statusMsg = `Ready (${w}×${h}). Run 0 MB instant tools or download an ONNX model.`;
        await renderRgbaOut(nextBase, w, h, myGen);
      } finally {
        c.width = 0;
        c.height = 0;
      }
    } catch (err) {
      if (!destroyed && myGen === fileGen) {
        statusMsg = err instanceof Error ? err.message : "Could not decode image";
      }
    } finally {
      bmp?.close();
    }
  }

  async function runDocScanFlatten() {
    const snapBase = baseRgba;
    const snapQuad = detectedQuad;
    const snapW = srcW;
    const snapH = srcH;
    if (!snapBase || !snapQuad || destroyed) return;
    if (snapW < 4 || snapH < 4) {
      statusMsg = "Image too small for perspective quad warp (minimum 4x4).";
      return;
    }
    const myGen = fileGen;
    try {
      const warped = await warpPerspectiveRgbaAsync(snapBase, snapW, snapH, snapQuad, snapW, snapH);
      if (destroyed || myGen !== fileGen) return;
      await renderRgbaOut(warped, snapW, snapH, myGen);
      if (!destroyed && myGen === fileGen) {
        statusMsg = "Document flattened locally (0 MB instant geometric quad warp).";
      }
    } catch (err) {
      if (!destroyed && myGen === fileGen) {
        statusMsg = err instanceof Error ? err.message : "Could not flatten quad";
      }
    }
  }

  async function runSpotHealCircle() {
    const snapBase = baseRgba;
    const snapW = srcW;
    const snapH = srcH;
    if (!snapBase || !snapW || !snapH || destroyed) return;
    const myGen = fileGen;
    const cx = Math.round((healCenterX / 100) * (snapW - 1));
    const cy = Math.round((healCenterY / 100) * (snapH - 1));
    const r = Math.max(2, Math.round(healRadius));
    const mask = new Uint8Array(snapW * snapH);
    for (let y = Math.max(0, cy - r); y <= Math.min(snapH - 1, cy + r); y++) {
      for (let x = Math.max(0, cx - r); x <= Math.min(snapW - 1, cx + r); x++) {
        if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) mask[y * snapW + x] = 1;
      }
    }
    const healed = await inpaintMaskRgbaAsync(snapBase, mask, snapW, snapH, 24);
    if (destroyed || myGen !== fileGen) return;
    baseRgba = healed;
    void renderRgbaOut(healed, snapW, snapH, myGen);
    statusMsg = `Spot-healed region at (${cx}, ${cy}) radius ${r}px (0 MB Poisson fill).`;
  }

  async function executeVisionModel(kind: VisionToolTab) {
    const snapSrcUrl = srcUrl;
    const snapBase = baseRgba;
    const snapW = srcW;
    const snapH = srcH;
    if (!snapSrcUrl || !snapBase || !snapW || !snapH || destroyed) return;
    const myGen = fileGen;
    const myOpGen = ++opGen;
    const updateModelStatus = (n: string) => {
      if (!destroyed && myGen === fileGen) statusMsg = n;
    };
    busy = true;
    try {
      if (kind === "rmbg") {
        const res = await runBackgroundRemoval(snapSrcUrl, updateModelStatus);
        if (destroyed || myGen !== fileGen) return;
        const mask = res.mask;
        let rgba: Uint8ClampedArray;
        let postBackend: "webgpu" | "cpu" = "cpu";
        if (mask.channels >= 4) {
          rgba = new Uint8ClampedArray(mask.width * mask.height * 4);
          for (let i = 0; i < mask.width * mask.height; i++) {
            rgba.set(mask.data.subarray(i * 4, i * 4 + 4), i * 4);
          }
        } else {
          const alphaMask = new Uint8Array(mask.width * mask.height);
          for (let i = 0; i < alphaMask.length; i++) {
            alphaMask[i] = mask.data[i * mask.channels] ?? 255;
          }
          const composited = await applyAlphaMaskRgbaAsync(snapBase, alphaMask, mask.width, mask.height);
          if (destroyed || myGen !== fileGen) return;
          rgba = composited.rgba;
          postBackend = composited.postProcessBackend;
        }
        await renderRgbaOut(rgba, mask.width, mask.height, myGen);
        if (!destroyed && myGen === fileGen) {
          statusMsg = `Background removed on ${res.meta.backend.toUpperCase()}${postBackend === "webgpu" ? " (WebGPU composite)" : ""}.`;
        }
      } else if (kind === "depth") {
        const res = await runDepthEstimation(snapSrcUrl, updateModelStatus);
        if (destroyed || myGen !== fileGen) return;
        const gray = new Uint8Array(snapW * snapH);
        for (let y = 0; y < snapH; y++) {
          const sy = Math.min(res.depth.height - 1, Math.floor((y / snapH) * res.depth.height));
          for (let x = 0; x < snapW; x++) {
            const sx = Math.min(res.depth.width - 1, Math.floor((x / snapW) * res.depth.width));
            gray[y * snapW + x] = res.depth.data[(sy * res.depth.width + sx) * res.depth.channels] ?? 128;
          }
        }
        const bokeh = await applyDepthBokehRgbaAsync(snapBase, gray, snapW, snapH, depthFocal, 6);
        if (destroyed || myGen !== fileGen) return;
        await renderRgbaOut(bokeh, snapW, snapH, myGen);
        if (!destroyed && myGen === fileGen) {
          statusMsg = `Depth bokeh composited via ${res.meta.backend.toUpperCase()}.`;
        }
      } else if (kind === "upscale") {
        const res = await runSuperResolution2x(snapSrcUrl, updateModelStatus);
        if (destroyed || myGen !== fileGen) return;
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
        await renderRgbaOut(rgba, up.width, up.height, myGen);
        if (!destroyed && myGen === fileGen) {
          statusMsg = `Upscaled to ${up.width}x${up.height} on ${res.meta.backend.toUpperCase()}.`;
        }
      } else if (kind === "sam") {
        const px = Math.round((samX / 100) * snapW);
        const py = Math.round((samY / 100) * snapH);
        const res = await runPointSegmentationSam(
          snapSrcUrl,
          px,
          py,
          updateModelStatus,
          { width: snapW, height: snapH },
        );
        if (destroyed || myGen !== fileGen) return;
        const mask = resampleMaskNearest(res.mask, snapW, snapH);
        const alphaMask = new Uint8Array(snapW * snapH);
        for (let i = 0; i < alphaMask.length; i++) {
          alphaMask[i] = mask.data[i] ?? 255;
        }
        const composited = await applyAlphaMaskRgbaAsync(snapBase, alphaMask, snapW, snapH);
        if (destroyed || myGen !== fileGen) return;
        await renderRgbaOut(composited.rgba, snapW, snapH, myGen);
        if (!destroyed && myGen === fileGen) {
          statusMsg = `MobileSAM segmented object at (${px}, ${py})${composited.postProcessBackend === "webgpu" ? " (WebGPU composite)" : ""}.`;
        }
      } else if (kind === "privacy") {
        const res = await runPrivacyObjectDetection(
          snapSrcUrl,
          0.45,
          updateModelStatus,
          { width: snapW, height: snapH },
        );
        if (destroyed || myGen !== fileGen) return;
        const boxCount = res.boxes.length;
        const out = new Uint8ClampedArray(snapBase);
        for (const item of res.boxes) {
          const x0 = Math.max(0, Math.floor(item.box.xmin));
          const y0 = Math.max(0, Math.floor(item.box.ymin));
          const x1 = Math.min(snapW, Math.ceil(item.box.xmax));
          const y1 = Math.min(snapH, Math.ceil(item.box.ymax));
          const block = 14;
          for (let by = y0; by < y1; by += block) {
            for (let bx = x0; bx < x1; bx += block) {
              const si = (by * snapW + bx) * 4;
              for (let y = by; y < Math.min(y1, by + block); y++) {
                for (let x = bx; x < Math.min(x1, bx + block); x++) {
                  const di = (y * snapW + x) * 4;
                  out[di] = out[si];
                  out[di + 1] = out[si + 1];
                  out[di + 2] = out[si + 2];
                }
              }
            }
          }
        }
        detectedCount = boxCount;
        await renderRgbaOut(out, snapW, snapH, myGen);
        if (!destroyed && myGen === fileGen) {
          statusMsg = `Redacted ${detectedCount} detected subject boxes on ${res.meta.backend.toUpperCase()}.`;
        }
      }
      const stats = await inspectTransformersCache();
      if (!destroyed) cacheInfo = stats;
    } catch (err) {
      if (!destroyed && myGen === fileGen) {
        toast(err instanceof Error ? err.message : "AI model execution failed", "error");
      }
    } finally {
      if (!destroyed && myOpGen === opGen) {
        busy = false;
      }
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

<StudioShell
  title="AI Vision, Document Scan &amp; Retouch Lab"
  description="Zero-upload on-device vision powered by isolated Rust/WASM (Candle &amp; RTen) with CPU post-processing, plus instant 0 MB Document Auto-Perspective Scan &amp; Spot-Heal Inpainting."
  icon="ocr"
  tools={STUDIO_LABS_HUB_TOOLS}
  activeToolId="ai/images"
  onSelectTool={(id) => navigate(id)}
  capabilityTool="ai"
  tabs={VISION_TABS}
  {activeTab}
  onSelectTab={(id) => (activeTab = id as VisionToolTab)}
  statusText={srcFile ? `${srcFile.name} · ${srcW}×${srcH} px` : "Drop an image to inspect"}
  badgeText={activeTab === "docscan" || activeTab === "heal" ? "0 MB Instant" : "On-Device WASM"}
  layout="split"
  stageFirstOnMobile={true}
>
  {#snippet intake()}
    <div class="cz-card cz-ai-bar">
      <div style="flex: 1 1 320px;">
        <FileDropzone
          accept="image/*"
          icon="ai-vision"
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
  {/snippet}

  {#snippet toolbarActions()}
    {#if srcUrl && outUrl}
      <div class="cz-segmented-track" role="group" aria-label="Stage view">
        <button type="button" class="cz-segmented-item {stageView === 'result' ? 'is-active' : ''}" onclick={() => (stageView = "result")}>Result</button>
        <button type="button" class="cz-segmented-item {stageView === 'original' ? 'is-active' : ''}" onclick={() => (stageView = "original")}>Original</button>
      </div>
      <a class="cz-btn cz-btn-primary cz-btn-sm" href={outUrl} download="ai-vision-output.png">Download PNG</a>
    {/if}
  {/snippet}

  {#snippet controls()}
    <p class="cz-opt-label">{statusMsg}</p>

    {#if activeTab === "docscan"}
      <div class="cz-row-btns">
        <button type="button" class="cz-btn cz-btn-primary" disabled={!baseRgba} onclick={runDocScanFlatten}>Auto-Flatten Detected Document Quad</button>
      </div>
    {:else if activeTab === "heal"}
      <p class="cz-opt-label">Click or tap directly on the preview image to place the Spot-Heal target.</p>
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
          <span>{AI_VISION_MODELS.rmbg.modelId} (~{AI_VISION_MODELS.rmbg.downloadMb} MB)</span>
        {:else if activeTab === "depth"}
          <span>{AI_VISION_MODELS.depth.modelId} (~{AI_VISION_MODELS.depth.downloadMb} MB)</span>
          <label>Focal Depth ({depthFocal}) <input type="range" min="10" max="245" bind:value={depthFocal} /></label>
        {:else if activeTab === "upscale"}
          <span>{AI_VISION_MODELS.upscale.modelId} (~{AI_VISION_MODELS.upscale.downloadMb} MB; max 512×512 px source edge)</span>
        {:else if activeTab === "sam"}
          <span>{AI_VISION_MODELS.sam.modelId} (~{AI_VISION_MODELS.sam.downloadMb} MB) — Click image to pick point:</span>
          <div class="cz-row-btns">
            <label>X% <input type="number" min="0" max="100" bind:value={samX} style="width:54px" /></label>
            <label>Y% <input type="number" min="0" max="100" bind:value={samY} style="width:54px" /></label>
          </div>
        {:else}
          <span>{AI_VISION_MODELS.privacy.modelId} (~{AI_VISION_MODELS.privacy.downloadMb} MB)</span>
        {/if}
        <button type="button" class="cz-btn cz-btn-primary" disabled={!baseRgba || busy} onclick={() => executeVisionModel(activeTab)}>
          {busy ? "Running On-Device..." : "Download Once & Run Locally"}
        </button>
      </div>
    {/if}
  {/snippet}

  {#snippet stage()}
    {@const activeStageUrl = stageView === "original" && srcUrl ? srcUrl : (outUrl ?? srcUrl)}
    {#if activeStageUrl}
      {#if activeTab === "heal" || activeTab === "sam"}
        <button
          type="button"
          class="cz-ai-stage-wrap is-pickable"
          onclick={handleStagePointer}
          aria-label="Click image to set target point"
        >
          <img
            src={activeStageUrl}
            alt={stageView === "original" || !outUrl ? "Original image" : "AI Vision output"}
          />
          {#if activeTab === "heal"}
            <div class="cz-ai-reticle" style="left: {healCenterX}%; top: {healCenterY}%;" aria-hidden="true"></div>
          {:else}
            <div class="cz-ai-reticle is-sam" style="left: {samX}%; top: {samY}%;" aria-hidden="true"></div>
          {/if}
        </button>
      {:else}
        <div class="cz-ai-stage-wrap">
          <img
            src={activeStageUrl}
            alt={stageView === "original" || !outUrl ? "Original image" : "AI Vision output"}
          />
        </div>
      {/if}
    {:else}
      <div class="cz-empty-stage">Drop a photo or document scan above to flatten quads, spot-heal, or run local Rust/WASM vision models.</div>
    {/if}
  {/snippet}

  {#snippet bottomDock()}
    {#if activeTab === "docscan"}
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" disabled={!baseRgba} onclick={runDocScanFlatten}>Flatten Quad</button>
    {:else if activeTab === "heal"}
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" disabled={!baseRgba} onclick={runSpotHealCircle}>Heal Spot</button>
    {:else}
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" disabled={!baseRgba || busy} onclick={() => executeVisionModel(activeTab)}>
        {busy ? "Running..." : "Run Model"}
      </button>
    {/if}
    {#if outUrl}
      <a class="cz-btn cz-btn-ghost cz-btn-sm" href={outUrl} download="ai-vision-output.png">Download</a>
    {/if}
  {/snippet}
</StudioShell>

<style>
  .cz-ai-bar {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.75rem;
    padding: 0.85rem 1rem;
  }
  .cz-cache-pill {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.8rem;
    color: var(--text-2);
  }
  .cz-row-btns, .cz-model-notice {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.65rem;
    font-size: 0.84rem;
  }
  .cz-ai-stage-wrap {
    position: relative;
    display: inline-block;
    max-width: 100%;
  }
  .cz-ai-stage-wrap.is-pickable {
    cursor: crosshair;
  }
  .cz-ai-stage-wrap img {
    max-width: 100%;
    max-height: 60dvh;
    object-fit: contain;
    border-radius: 8px;
    border: 1px solid var(--border);
    display: block;
  }
  .cz-ai-reticle {
    position: absolute;
    width: 22px;
    height: 22px;
    border-radius: 50%;
    border: 2px solid var(--accent);
    background: rgba(16, 185, 129, 0.22);
    transform: translate(-50%, -50%);
    pointer-events: none;
    box-shadow: 0 0 0 2px rgba(0, 0, 0, 0.4);
  }
  .cz-ai-reticle.is-sam {
    border-color: #38bdf8;
    background: rgba(56, 189, 248, 0.28);
  }
  .cz-empty-stage {
    color: var(--text-2);
    font-size: 0.9rem;
    text-align: center;
    max-width: 34ch;
  }
</style>
