<script lang="ts">
  import { onMount } from "svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import FileQueue from "../components/FileQueue.svelte";
  import { imageStore, type ImageState, consumeStagedUniversalFile, currentRoute, currentRouteUrl, stagedUniversalFile } from "../store";
  import { compress } from "../lib/compress";
  import { compressImage } from "../lib/compressImage";
  import { imageOptions } from "../lib/options";
  import { runScheduled } from "../lib/resourceManager";
import { entryError } from "../lib/engineError";
  import { uid, detectFileType, isAbortError, throwIfAborted, type FileEntry, type ImageEncoderEngine, type ImageFormat, type ResampleKernel, formatBytes, outputFilename } from "../lib/types";
  import { downloadBatch } from "../lib/batchDownload";
  import { runBatch } from "../lib/batch";
  import ConcurrencyControl from "../components/ConcurrencyControl.svelte";
  import { toast } from "../toast";
  import {
    recommendFor,
    dismissRecommendation,
    naturalOrder,
    type Recommendation,
  } from "../lib/recommendations";
  import {
    smartAnalyze,
    sortByPredictedLabel,
    getAiRuntimeInfo,
    type AiModelTier,
  } from "../lib/aiEngine";
  import { getPlatformInfo } from "../lib/platform";
  import { getSettings, onSettingsChange, resolvedConcurrency, updateSettings } from "../lib/settings";
  import MacIcon from "../components/MacIcon.svelte";
  import WarningBanner from "../components/WarningBanner.svelte";
  import CompressHubHeader from "../components/CompressHubHeader.svelte";
  import ImageCompareModal from "../components/ImageCompareModal.svelte";
  import QualityControl from "../components/QualityControl.svelte";
  import BrowserCapabilityNotice from "../components/BrowserCapabilityNotice.svelte";
  import SmartOrganizerBar from "../components/SmartOrganizerBar.svelte";
  import { getToolPreference, saveToolPreference } from "../lib/toolPreferences";
  import type { EngineWarning } from "../lib/types";

  let imageState = $state<ImageState>(imageStore.get());
  let isBusy = $state(false);
  let isAiSorting = $state(false);
  let rasterizeSvg = $state(false);
  let svgMode = $state(false);
  let advancedOpen = $state(false);
  let dismissTrigger = $state(0);
  const hasSvgFiles = $derived(
    svgMode || imageState.files.some((f) => f.type === "svg"),
  );
  let aiWarnings = $state<EngineWarning[]>([]);
  let aiSortRevision = 0;
  let compareEntry = $state<FileEntry | null>(null);
  let compareTrigger = $state<HTMLElement | null>(null);
  const activeControllers = new Map<string, AbortController>();
  const queueWarnings = $derived([
    ...aiWarnings,
    ...imageState.files.flatMap((f) => f.warnings ?? []),
  ]);

  const platform = $derived(getPlatformInfo());
  let settings = $state(getSettings());

  $effect(() => {
    const unsub = imageStore.subscribe((val) => {
      imageState = val;
    });
    return unsub;
  });

  const recommendations = $derived.by(() => {
    void dismissTrigger;
    return recommendFor({
      scope: "images",
      files: imageState.files.map((f) => ({ name: f.name, size: f.originalSize })),
      imageFormat: imageState.format,
      imageQuality: imageState.quality,
    });
  });

  const activeRec = $derived(recommendations.length > 0 ? recommendations[0] : null);

  function applyRecommendation(rec: Recommendation) {
    if (rec.action.type === "reorder") {
      const prevFiles = [...imageState.files];
      const sorted = rec.action.order.map((i) => prevFiles[i]);
      updateStore({ files: sorted });
      toast("Sorted files by natural filename", "success", {
        label: "Undo",
        onClick: () => {
          updateStore({ files: prevFiles });
          dismissTrigger++;
        },
      });
    } else if (rec.action.type === "image-format") {
      const prevFormat = imageState.format;
      const prevQuality = imageState.quality;
      updateStore({ format: rec.action.format, quality: rec.action.quality });
      toast(`Switched format to ${rec.action.format}`, "success", {
        label: "Undo",
        onClick: () => {
          updateStore({ format: prevFormat, quality: prevQuality });
          dismissTrigger++;
        },
      });
    }
  }

  function dismiss(rec: Recommendation) {
    dismissRecommendation(rec);
    dismissTrigger++;
  }

  function updateStore(patch: Partial<ImageState>) {
    imageStore.update((curr) => {
      const next = { ...curr, ...patch };
      if (
        (patch.quality !== undefined || patch.format !== undefined) &&
        getSettings().engines.rememberPerToolQuality
      ) {
        saveToolPreference("images", {
          quality: next.quality,
          format: next.format,
        });
      }
      return next;
    });
  }

  function handleFilesAdded(files: File[]) {
    const newEntries: FileEntry[] = files.map((file) => ({
      id: uid(),
      file,
      name: file.name,
      originalSize: file.size,
      status: "idle",
      type: detectFileType(file) === "svg" ? "svg" : "image",
    }));
    updateStore({ files: [...imageState.files, ...newEntries] });
  }

  function applyStagedFile() {
    if (typeof window !== "undefined") {
      svgMode = new URLSearchParams(window.location.search).get("mode") === "svg";
    }
    const staged = consumeStagedUniversalFile("compress/images");
    const stagedList = staged?.files?.length ? staged.files : staged?.file ? [staged.file] : [];
    if (stagedList.length > 0) {
      handleFilesAdded(stagedList);
    }
  }

  onMount(() => {
    if (getSettings().engines.rememberPerToolQuality) {
      const pref = getToolPreference("images");
      if (pref) {
        const patch: Partial<ImageState> = {};
        if (typeof pref.quality === "number") patch.quality = pref.quality;
        if (
          pref.format === "image/jpeg" ||
          pref.format === "image/png" ||
          pref.format === "image/webp" ||
          pref.format === "image/avif" ||
          pref.format === "image/jxl" ||
          pref.format === "image/qoi" ||
          pref.format === "image/tiff" ||
          pref.format === "image/bmp" ||
          pref.format === "image/x-icon"
        ) {
          patch.format = pref.format;
        }
        if (Object.keys(patch).length > 0) updateStore(patch);
      }
    }
    applyStagedFile();
    return onSettingsChange(() => {
      settings = getSettings();
    });
  });

  $effect(() => {
    const unsubRoute = currentRouteUrl.subscribe((r) => {
      if (r === "compress/images" || r.startsWith("compress/images?")) {
        applyStagedFile();
      }
    });
    const unsubStaged = stagedUniversalFile.subscribe((item) => {
      if (item && currentRoute.get() === "compress/images") {
        applyStagedFile();
      }
    });
    return () => {
      unsubRoute();
      unsubStaged();
    };
  });

  /** Quick Natural Sort action */
  function handleNaturalSort() {
    if (imageState.files.length < 2) return;
    const names = imageState.files.map((f) => f.name);
    const indices = naturalOrder(names);
    const prev = [...imageState.files];
    const sorted = indices.map((i) => prev[i]);
    updateStore({ files: sorted });
    toast("Reordered files by numeric sequence", "success");
  }

  /** Quick AI Smart Sort action */
  async function handleAiSmartSort() {
    if (imageState.files.length < 2) return;
    isAiSorting = true;
    const startSortRevision = aiSortRevision;
    toast("Organizing files with on-device AI...");
    try {
      const rawFiles = imageState.files.map((f) => f.file);
      const tier: AiModelTier = (settings.ai?.modelTier as AiModelTier) ?? "efficient";
      const analyses = await smartAnalyze(rawFiles, tier);
      const currentFiles = imageStore.get().files;
      if (aiSortRevision !== startSortRevision || currentFiles.length === 0) return;
      const aiWarn = getAiRuntimeInfo()?.lastFallbackWarning;
      aiWarnings = aiWarn ? [aiWarn] : [];
      const sortedFiles = sortByPredictedLabel(rawFiles, analyses);
      const fileMap = new Map(currentFiles.map((f) => [f.file, f]));
      const sortedEntries = sortedFiles.map((f) => fileMap.get(f)!).filter(Boolean);
      const analyzedIds = new Set(sortedEntries.map((entry) => entry.id));
      const newlyAddedEntries = currentFiles.filter((entry) => !analyzedIds.has(entry.id));
      updateStore({ files: [...sortedEntries, ...newlyAddedEntries] });
      toast(
        aiWarn ? aiWarn.message : "Organized files by predicted content label",
        aiWarn ? (aiWarn.severity === "info" ? "info" : "warn") : "success",
      );
    } catch (err) {
      console.warn("[aiSmartSort] fallback:", err);
      handleNaturalSort();
    } finally {
      isAiSorting = false;
    }
  }

  function handleAiTierChange(tier: "efficient" | "powerful") {
    updateSettings((s) => {
      s.ai.modelTier = tier;
    });
    settings = getSettings();
    toast(`AI model set to ${tier}`, "success");
  }

  type CompressOutcome = "done" | "cancelled" | "error" | "skipped";

  async function compressSingle(entry: FileEntry, notify = true): Promise<CompressOutcome> {
    const liveEntry = imageStore.get().files.find((f) => f.id === entry.id);
    if (!liveEntry || liveEntry.status === "compressing") return "skipped";

    imageStore.update((curr) => ({
      ...curr,
      files: curr.files.map((f) =>
        f.id === entry.id
          ? { ...f, status: "compressing", error: undefined, warnings: undefined }
          : f,
      ),
    }));

    const controller = new AbortController();
    activeControllers.set(entry.id, controller);
    try {
      const options = {
        ...imageOptions(imageStore.get(), getSettings().engines.images),
        signal: controller.signal,
      };
      const res = await runScheduled(
        { kind: "image", label: entry.name, bytes: entry.file.size },
        () =>
          entry.type === "svg" && !rasterizeSvg
            ? compress(entry)
            : compressImage(entry.file, options),
        { signal: controller.signal },
      );
      throwIfAborted(controller.signal);

      imageStore.update((curr) => ({
        ...curr,
        files: curr.files.map((f) =>
          f.id === entry.id
            ? {
                ...f,
                status: "done",
                compressedBlob: res.blob,
                compressedSize: res.blob.size,
                result: res,
                warnings: res.warnings,
              }
            : f,
        ),
      }));
      if (notify) {
        if (res.warnings && res.warnings.length > 0) {
          toast(`Compressed ${entry.name} with fallback/quality notices`, "warn");
        } else {
          toast(`Compressed ${entry.name}`, "success");
        }
      }
      return "done";
    } catch (err) {
      if (isAbortError(err)) {
        imageStore.update((curr) => ({
          ...curr,
          files: curr.files.map((f) =>
            f.id === entry.id ? { ...f, status: "idle", error: undefined } : f,
          ),
        }));
        if (notify) toast(`Cancelled ${entry.name}`, "info");
        return "cancelled";
      }
      console.error("[imageCompress] error:", err);
      const failure = entryError(err, "Compression failed");
      imageStore.update((curr) => ({
        ...curr,
        files: curr.files.map((f) =>
          f.id === entry.id
            ? {
                ...f,
                status: "error",
                error: failure.error,
                errorLog: failure.errorLog,
              }
            : f,
        ),
      }));
      if (notify) {
        toast(`${entry.name}: ${failure.error}`, "error", undefined, {
          log: failure.errorLog,
        });
      }
      return "error";
    } finally {
      activeControllers.delete(entry.id);
    }
  }

  async function handleCompressAll() {
    isBusy = true;
    let ok = 0;
    let fail = 0;
    const processedIds = new Set<string>();
    try {
      const idleEntries = imageStore
        .get()
        .files.filter((f) => f.status === "idle" || f.status === "error");
      await runBatch(
        idleEntries,
        async (entry) => {
          const outcome = await compressSingle(entry, false);
          if (outcome === "done") {
            ok++;
            processedIds.add(entry.id);
          } else if (outcome === "error") {
            fail++;
          }
        },
        resolvedConcurrency(),
        { schedule: false },
      );
      const hasWarnings = imageStore
        .get()
        .files.some(
          (f) => processedIds.has(f.id) && f.status === "done" && f.warnings && f.warnings.length > 0,
        );
      if (ok > 0 && fail === 0) {
        toast(
          hasWarnings
            ? `Compressed ${ok} ${ok === 1 ? "image" : "images"} with fallback/quality notices`
            : `Compressed ${ok} ${ok === 1 ? "image" : "images"}`,
          hasWarnings ? "warn" : "success",
        );
      } else if (ok > 0 && fail > 0) {
        toast(`Compressed ${ok} ${ok === 1 ? "image" : "images"} (${fail} failed)`, "warn");
      } else if (fail > 0) {
        toast(`${fail} ${fail === 1 ? "image" : "images"} failed to compress`, "error");
      }
    } finally {
      isBusy = false;
    }
  }

  function handleDownloadSingle(entry: FileEntry) {
    if (!entry.compressedBlob) return;
    const url = URL.createObjectURL(entry.compressedBlob);
    const a = document.createElement("a");
    a.href = url;
    a.download = outputFilename(entry.name, entry.compressedBlob, {
      suffix: "-compressed",
      fallbackExt: "webp",
    });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function handleDownloadAll() {
    const doneEntries = imageState.files.filter((f) => f.status === "done" && f.compressedBlob);
    const items = doneEntries.map((entry) => ({
      name: outputFilename(entry.name, entry.compressedBlob!, {
        suffix: "-compressed",
        fallbackExt: "webp",
      }),
      blob: entry.compressedBlob!,
    }));
    await downloadBatch(items, "images-compressed.zip");
  }

  function handleCancelSingle(id: string) {
    activeControllers.get(id)?.abort();
  }

  function handleRemove(id: string) {
    activeControllers.get(id)?.abort();
    updateStore({ files: imageState.files.filter((f) => f.id !== id) });
  }

  function handleClear() {
    for (const c of activeControllers.values()) c.abort();
    activeControllers.clear();
    aiSortRevision++;
    aiWarnings = [];
    updateStore({ files: [] });
  }
</script>

<div class="tool-wrap cz-apple-workbench">
  <div class="cz-workbench-hub">
    <CompressHubHeader
      activeRoute={svgMode ? "compress/images?mode=svg" : "compress/images"}
      title="Image Compression & Conversion"
      description="SSIM-guarded WebP, AVIF, JPEG, PNG encoding plus SVG vector optimization."
      icon="image"
    />
  </div>

  <!-- Left Main Column: Conversion Workspace -->
  <main class="cz-card-main">
    <div class="cz-main-header">
      <div>
        <h2 class="cz-main-title">Image &amp; SVG Settings</h2>
        <p class="cz-main-sub">SSIM-guarded high-efficiency image encoding</p>
      </div>

      <!-- Quick Fast Organize Actions (Side Options, not a whole rectangular promo box) -->
      {#if imageState.files.length > 1}
        <div class="cz-organize-bar">
          <button
            type="button"
            class="cz-segmented-item"
            title="Sort naturally by number sequence"
            onclick={handleNaturalSort}
          >
            <MacIcon name="shuffle" size={13} />
            <span>Reorder</span>
          </button>
          <button
            type="button"
            class="cz-segmented-item"
            title="Fast auto-organize by predicted AI label"
            disabled={isAiSorting}
            onclick={handleAiSmartSort}
          >
            {#if isAiSorting}
              <span>⏳ Organizing…</span>
            {:else}
              <MacIcon name="zap" size={13} />
              <span>AI Smart Sort</span>
            {/if}
          </button>
        </div>
      {/if}
    </div>

    <!-- Compact Apple-Style Options Bar -->
    <div class="cz-options-pill-bar">
      <!-- Format Segmented Control -->
      <div class="cz-opt-group cz-opt-group-format">
        <span class="cz-opt-label">Format</span>
        <div class="cz-segmented-track" role="group" aria-label="Output format">
          <button
            type="button"
            class="cz-segmented-item {imageState.format === 'image/webp' ? 'is-active' : ''}"
            aria-pressed={imageState.format === 'image/webp'}
            onclick={() => updateStore({ format: 'image/webp' })}
          >
            WebP
          </button>
          <button
            type="button"
            class="cz-segmented-item {imageState.format === 'image/avif' ? 'is-active' : ''}"
            aria-pressed={imageState.format === 'image/avif'}
            onclick={() => updateStore({ format: 'image/avif' })}
          >
            AVIF
          </button>
          <button
            type="button"
            class="cz-segmented-item {imageState.format === 'image/jpeg' ? 'is-active' : ''}"
            aria-pressed={imageState.format === 'image/jpeg'}
            onclick={() => updateStore({ format: 'image/jpeg' })}
          >
            JPEG
          </button>
          <button
            type="button"
            class="cz-segmented-item {imageState.format === 'image/png' ? 'is-active' : ''}"
            aria-pressed={imageState.format === 'image/png'}
            onclick={() => updateStore({ format: 'image/png' })}
          >
            PNG
          </button>
          <button
            type="button"
            class="cz-segmented-item {imageState.format === 'image/jxl' ? 'is-active' : ''}"
            aria-pressed={imageState.format === 'image/jxl'}
            onclick={() => updateStore({ format: 'image/jxl' })}
          >
            JXL
          </button>
          <button
            type="button"
            class="cz-segmented-item {imageState.format === 'image/qoi' ? 'is-active' : ''}"
            aria-pressed={imageState.format === 'image/qoi'}
            onclick={() => updateStore({ format: 'image/qoi' })}
          >
            QOI
          </button>
          <button
            type="button"
            class="cz-segmented-item {imageState.format === 'image/tiff' ? 'is-active' : ''}"
            aria-pressed={imageState.format === 'image/tiff'}
            onclick={() => updateStore({ format: 'image/tiff' })}
          >
            TIFF
          </button>
          <button
            type="button"
            class="cz-segmented-item {imageState.format === 'image/bmp' ? 'is-active' : ''}"
            aria-pressed={imageState.format === 'image/bmp'}
            onclick={() => updateStore({ format: 'image/bmp' })}
          >
            BMP
          </button>
          <button
            type="button"
            class="cz-segmented-item {imageState.format === 'image/x-icon' ? 'is-active' : ''}"
            aria-pressed={imageState.format === 'image/x-icon'}
            onclick={() => updateStore({ format: 'image/x-icon' })}
          >
            ICO
          </button>
        </div>
        <select
          id="fmt-sel"
          class="cz-sr-select"
          value={imageState.format}
          onchange={(e) => updateStore({ format: (e.target as HTMLSelectElement).value as any })}
          aria-label="Format selection"
          aria-hidden="true"
          tabindex="-1"
        >
          <option value="image/webp">WebP</option>
          <option value="image/avif">AVIF</option>
          <option value="image/jpeg">JPEG</option>
          <option value="image/png">PNG</option>
          <option value="image/jxl">JXL</option>
          <option value="image/qoi">QOI</option>
          <option value="image/tiff">TIFF</option>
          <option value="image/bmp">BMP</option>
          <option value="image/x-icon">ICO</option>
        </select>
      </div>

      <div class="cz-opt-divider"></div>

      <!-- Quality or Target Size -->
      <div class="cz-opt-group">
        <span class="cz-opt-label">Mode</span>
        <div class="cz-segmented-track">
          <button
            type="button"
            class="cz-segmented-item {imageState.mode === 'quality' ? 'is-active' : ''}"
            onclick={() => updateStore({ mode: 'quality' })}
          >
            Quality
          </button>
          <button
            type="button"
            class="cz-segmented-item {imageState.mode === 'targetSize' ? 'is-active' : ''}"
            onclick={() => updateStore({ mode: 'targetSize' })}
          >
            Target KB
          </button>
        </div>
      </div>

      {#if imageState.mode === "targetSize"}
        <div class="cz-opt-group">
          <label class="cz-opt-label" for="img-target-kb">Max KB</label>
          <input
            id="img-target-kb"
            type="number"
            min="10"
            step="10"
            class="cz-select-pill cz-target-kb-input"
            value={imageState.targetSizeKB}
            oninput={(e) => updateStore({ targetSizeKB: Math.max(10, Number((e.target as HTMLInputElement).value) || 200) })}
          />
        </div>
      {:else}
        <QualityControl
          label="Quality"
          value={imageState.quality}
          min={20}
          max={100}
          step={1}
          unit="%"
          losslessNote={imageState.format === "image/png" ? "PNG uses lossless compression or OxiPNG; quality slider applies cleanly when palette quantization or lossy conversion is chosen." : ""}
          onChange={(v) => updateStore({ quality: v })}
        />
      {/if}

      <div class="cz-opt-divider"></div>

      <!-- Dimension ceiling -->
      <div class="cz-opt-group">
        <span class="cz-opt-label">Max Dim</span>
        <select
          id="img-dim"
          class="cz-select-pill"
          aria-label="Max dimension ceiling"
          value={String(imageState.maxDim)}
          onchange={(e) => updateStore({ maxDim: Number((e.target as HTMLSelectElement).value) })}
        >
          <option value="0">Uncapped</option>
          <option value="3840">Cap 4K (3840px)</option>
          <option value="1920">Cap Full HD (1920px)</option>
          <option value="1280">Cap HD (1280px)</option>
        </select>
      </div>

      {#if hasSvgFiles}
        <div class="cz-opt-divider"></div>
        <label class="cz-opt-group cz-svg-toggle">
          <input type="checkbox" bind:checked={rasterizeSvg} />
          <span class="cz-opt-label">Rasterize SVG to {imageState.format.replace("image/", "").toUpperCase()}</span>
        </label>
      {/if}

      <div class="cz-opt-divider"></div>
      <button
        type="button"
        class="cz-btn cz-btn-ghost cz-btn-sm"
        aria-expanded={advancedOpen}
        onclick={() => (advancedOpen = !advancedOpen)}
      >
        {advancedOpen ? "Hide Kernel & Encoder" : "Kernel & Encoder"}
      </button>
    </div>

    {#if advancedOpen}
      <div class="cz-options-pill-bar" role="region" aria-label="Advanced image encoder and scaling options">
        <div class="cz-opt-group">
          <label class="cz-opt-label" for="img-encoder">Encoder</label>
          <select
            id="img-encoder"
            class="cz-select-pill"
            value={imageState.imageEncoder}
            onchange={(e) => updateStore({ imageEncoder: (e.target as HTMLSelectElement).value as ImageEncoderEngine })}
          >
            <option value="auto">Auto (Platform / Default)</option>
            <option value="mozjpeg">MozJPEG (Progressive Trellis JPEG)</option>
            <option value="oxipng">OxiPNG (Lossless PNG Optimizer)</option>
            <option value="imagequant">Palette PNG (UPNG Quantized)</option>
          </select>
        </div>
        <div class="cz-opt-divider"></div>
        <div class="cz-opt-group">
          <label class="cz-opt-label" for="img-kernel">Resample Kernel</label>
          <select
            id="img-kernel"
            class="cz-select-pill"
            value={imageState.resampleKernel}
            onchange={(e) => updateStore({ resampleKernel: (e.target as HTMLSelectElement).value as ResampleKernel })}
          >
            <option value="auto">Auto (WebGL2 / Canvas2D)</option>
            <option value="lanczos3">Lanczos 3 (Sharp Downscale)</option>
            <option value="lanczos2">Lanczos 2</option>
            <option value="mitchell">Mitchell-Netravali</option>
            <option value="catmull-rom">Catmull-Rom</option>
            <option value="bilinear">Bilinear</option>
            <option value="nearest">Nearest Neighbor (Pixel Art)</option>
          </select>
        </div>
        <div class="cz-opt-divider"></div>
        <label class="cz-opt-group cz-svg-toggle">
          <input
            type="checkbox"
            checked={imageState.linearScaling}
            onchange={(e) => updateStore({ linearScaling: (e.target as HTMLInputElement).checked })}
          />
          <span class="cz-opt-label">Linear-light scaling</span>
        </label>
      </div>
    {/if}

    <!-- Contextual Recommendation Banner -->
    <div id="rec-mount">
      {#if activeRec}
        <div class="cz-recommendation cz-rec-card">
          <div class="cz-recommendation--primary">
            <div class="cz-recommendation__row cz-rec-text">
              <span class="cz-recommendation__title cz-rec-icon">{activeRec.title}</span>
              <span class="cz-recommendation__reason">{activeRec.reason}</span>
            </div>
            <div class="cz-recommendation__actions cz-rec-btns">
              <button
                type="button"
                class="cz-btn cz-btn-primary cz-btn-sm cz-btn-pill"
                onclick={() => applyRecommendation(activeRec)}
              >
                {activeRec.actionLabel}
              </button>
              <button
                type="button"
                class="cz-btn cz-btn-ghost cz-btn-sm"
                onclick={() => dismiss(activeRec)}
              >
                Dismiss
              </button>
            </div>
          </div>
        </div>
      {/if}
    </div>

    <!-- Ingestion Dropzone -->
    <BrowserCapabilityNotice tool="images" />
    {#if !activeRec}
      <SmartOrganizerBar
        files={imageState.files.map((f) => f.file)}
        onApplyPreset={(plan) => {
          const patch: Partial<ImageState> = {};
          if (typeof plan.suggestedQuality === "number") patch.quality = plan.suggestedQuality;
          if (plan.suggestedFormat === "png") patch.format = "image/png";
          else if (plan.suggestedFormat === "webp") patch.format = "image/webp";
          else if (plan.suggestedFormat === "jpeg") patch.format = "image/jpeg";
          if (Object.keys(patch).length > 0) updateStore(patch);
        }}
      />
    {/if}
    <FileDropzone
      accept="image/*,.heic,.heif,.jxl,.qoi,.tif,.tiff,.bmp,.ico,.svg,image/svg+xml"
      icon={svgMode ? "✨" : "🖼️"}
      title={svgMode ? "Click or drag SVG or image files here" : "Click or drag image files here"}
      subtitle="Supports PNG, JPG, WebP, AVIF, JXL, QOI, TIFF, BMP, HEIC/HEIF, SVG"
      hasFiles={imageState.files.length > 0}
      onFiles={handleFilesAdded}
    />

    <WarningBanner warnings={queueWarnings} />

    <!-- Inset File Queue Table -->
    {#if imageState.files.length > 0}
      <FileQueue
        files={imageState.files}
        {isBusy}
        onCompressAll={handleCompressAll}
        onDownloadAll={handleDownloadAll}
        onClear={handleClear}
        onCompressSingle={compressSingle}
        onDownloadSingle={handleDownloadSingle}
        onRemoveSingle={handleRemove}
        onCompareSingle={(entry, trigger) => {
          compareTrigger = trigger ?? null;
          compareEntry = entry;
        }}
        onCancelSingle={handleCancelSingle}
      />
    {/if}
  </main>

  <ImageCompareModal
    entry={compareEntry}
    returnFocusTo={compareTrigger}
    onClose={() => {
      compareEntry = null;
      compareTrigger = null;
    }}
    onDownload={handleDownloadSingle}
  />

  <!-- Right Sidebar: System Profile & History (Matching Image 2) -->
  <aside class="cz-card-side">
    <!-- Fast AI Settings Card (Side Option, not a huge promo box) -->
    <div class="cz-sidebar-card">
      <div class="cz-sidebar-header">
        <span class="cz-sidebar-title">AI Model & Engine</span>
        <span class="cz-tier-tag">{platform?.tier ?? "balanced"}</span>
      </div>
      <div class="cz-sidebar-body">
        <div class="cz-segmented-track w-full" role="group" aria-label="Model tier selection">
          <button
            type="button"
            class="cz-segmented-item flex-1 {settings.ai?.modelTier !== 'powerful' ? 'is-active' : ''}"
            aria-pressed={settings.ai?.modelTier !== 'powerful'}
            onclick={() => handleAiTierChange('efficient')}
          >
            <MacIcon name="zap" size={13} />
            <span>Efficient</span>
          </button>
          <button
            type="button"
            class="cz-segmented-item flex-1 {settings.ai?.modelTier === 'powerful' ? 'is-active' : ''}"
            aria-pressed={settings.ai?.modelTier === 'powerful'}
            onclick={() => handleAiTierChange('powerful')}
          >
            <MacIcon name="cpu" size={13} />
            <span>Powerful</span>
          </button>
        </div>
        <div class="cz-sidebar-meta" style="display:flex;align-items:center;justify-content:space-between;gap:0.5rem;flex-wrap:wrap;">
          <span>WebGL2: {platform?.webgl2 ? "Enabled" : "Off"}</span>
          <ConcurrencyControl compact />
        </div>
      </div>
    </div>

    <!-- History Card (Matching Image 2) -->
    <div class="cz-sidebar-card">
      <div class="cz-sidebar-header">
        <span class="cz-sidebar-title">Recent Files</span>
      </div>
      <div class="cz-history-list">
        {#if imageState.files.filter(f => f.status === 'done').length > 0}
          {#each imageState.files.filter(f => f.status === 'done').slice(0, 4) as f}
            <div class="cz-history-item">
              <span class="cz-history-badge">IMG</span>
              <div class="cz-history-meta">
                <span class="cz-history-name" title={f.name}>{f.name}</span>
                <span class="cz-history-size">{formatBytes(f.compressedSize || f.originalSize)}</span>
              </div>
            </div>
          {/each}
        {:else}
          <div class="cz-history-empty">
            No completed files yet
          </div>
        {/if}
      </div>
    </div>
  </aside>
</div>

<style>
  .cz-main-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.75rem;
  }
  .cz-main-title {
    font-family: var(--display);
    font-size: 1.35rem;
    font-weight: 700;
    color: var(--text);
  }
  .cz-main-sub {
    font-size: 0.8rem;
    color: var(--text-3);
  }
  .cz-organize-bar {
    display: inline-flex;
    align-items: center;
    background: var(--bg2);
    border-radius: 9999px;
    padding: 2px;
    gap: 2px;
  }
  .cz-options-pill-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.75rem;
    padding: 0.65rem 1rem;
    border: 1px solid var(--border);
    border-radius: var(--r);
    background: var(--surface2);
  }
  .cz-opt-group {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.8rem;
  }
  .cz-opt-label {
    font-weight: 500;
    color: var(--text-3);
  }
  .cz-quality-badge {
    font-family: var(--mono);
    font-size: 0.75rem;
    font-weight: 700;
    color: var(--accent);
    background: var(--green-soft);
    padding: 0.15rem 0.45rem;
    border-radius: 9999px;
  }
  .cz-range-slider {
    width: 90px;
    accent-color: var(--accent);
    height: 4px;
  }
  .cz-select-pill {
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    border-radius: 9999px;
    padding: 0.25rem 0.65rem;
    font-size: 0.78rem;
    font-family: inherit;
    outline: none;
    cursor: pointer;
    transition: border-color var(--t);
  }
  .cz-select-pill:focus {
    border-color: var(--accent);
  }
  .cz-opt-group-format {
    position: relative;
  }
  .cz-sr-select {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: 0;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }
  .cz-opt-divider {
    width: 1px;
    height: 16px;
    background: var(--border);
  }
  .cz-rec-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.65rem 1rem;
    border-radius: var(--r);
    background: var(--accent-soft);
    border: 1px solid var(--green-border);
    font-size: 0.8rem;
  }
  .cz-rec-text {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    color: var(--accent);
    font-weight: 500;
  }
  .cz-rec-btns {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }
  .cz-btn-pill {
    border-radius: 9999px;
  }
  .cz-sidebar-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    padding: 1.15rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .cz-sidebar-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .cz-sidebar-title {
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--text);
  }
  .cz-tier-tag {
    font-size: 0.68rem;
    text-transform: uppercase;
    font-weight: 700;
    font-family: var(--mono);
    padding: 0.1rem 0.4rem;
    border-radius: 9999px;
    background: var(--green-soft);
    color: var(--accent);
  }
  .cz-sidebar-body {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .cz-sidebar-meta {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.74rem;
    color: var(--text-3);
    font-family: var(--mono);
  }
  .cz-history-list {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .cz-history-item {
    display: flex;
    align-items: center;
    gap: 0.65rem;
    padding: 0.35rem 0;
    border-bottom: 1px solid var(--border);
  }
  .cz-history-item:last-child {
    border-bottom: none;
  }
  .cz-history-badge {
    width: 26px;
    height: 26px;
    border-radius: var(--r-xs);
    background: var(--accent-soft);
    color: var(--accent);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 0.64rem;
    font-weight: 700;
    font-family: var(--mono);
  }
  .cz-history-meta {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .cz-history-name {
    font-size: 0.76rem;
    font-weight: 500;
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cz-history-size {
    font-size: 0.7rem;
    color: var(--text-3);
    font-family: var(--mono);
  }
  .cz-history-empty {
    font-size: 0.78rem;
    color: var(--text-3);
    padding: 0.5rem 0;
  }
  .cz-apple-workbench {
    width: 100%;
    max-width: var(--cz-workspace-max-w, 1200px);
    margin: 0 auto;
    padding: 2rem 1.5rem 4rem;
    display: grid;
    grid-template-columns: minmax(0, 1fr) 310px;
    gap: 1.5rem;
    align-items: start;
  }
  .cz-workbench-hub {
    grid-column: 1 / -1;
    min-width: 0;
  }
  .cz-workbench-hub :global(.cz-hub-banner) {
    margin-bottom: 0;
  }
  .cz-card-main {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
    min-width: 0;
  }
  .cz-card-side {
    display: flex;
    flex-direction: column;
    gap: 1.15rem;
    min-width: 0;
  }
  .cz-segmented-track {
    display: inline-flex;
    align-items: center;
    background: var(--bg2);
    padding: 3px;
    border-radius: 100px;
    border: 1px solid var(--border);
    gap: 2px;
  }
  .cz-segmented-item {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.35rem 0.75rem;
    border-radius: 100px;
    font-size: 0.8rem;
    font-weight: 500;
    color: var(--text-2);
    border: none;
    background: transparent;
    cursor: pointer;
    transition: background var(--t), color var(--t);
    white-space: nowrap;
  }
  .cz-segmented-item:hover {
    color: var(--text);
  }
  .cz-segmented-item.is-active {
    background: var(--surface);
    color: var(--accent);
    font-weight: 600;
    box-shadow: var(--shadow-xs);
  }
  .cz-target-kb-input {
    width: 76px;
  }
  .cz-svg-toggle {
    cursor: pointer;
  }
  @media (max-width: 960px) {
    .cz-apple-workbench {
      grid-template-columns: 1fr;
      padding: 1rem 0.85rem 2.5rem;
    }
  }

  @media (max-width: 640px) {
    .cz-main-title {
      font-size: 1.2rem;
    }
    .cz-options-pill-bar {
      flex-direction: column;
      align-items: stretch;
      gap: 0.75rem;
      padding: 0.75rem;
    }
    .cz-opt-group {
      width: 100%;
      flex-wrap: wrap;
    }
    .cz-opt-divider {
      display: none;
    }
    .cz-segmented-track {
      width: 100%;
      display: flex;
      flex-wrap: wrap;
      border-radius: var(--r-sm);
    }
    .cz-segmented-item {
      flex: 1 1 60px;
      min-height: 36px;
      justify-content: center;
      text-align: center;
      padding: 0.32rem 0.45rem;
    }
    .cz-range-slider {
      flex: 1;
      min-width: 0;
    }
    .cz-select-pill {
      flex: 1;
      min-width: 0;
      min-height: 40px;
      font-size: 16px;
    }
  }
</style>
