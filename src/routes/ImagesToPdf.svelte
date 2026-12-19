<script lang="ts">
  import { onMount } from "svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import MacIcon from "../components/MacIcon.svelte";
  import { imagesToPdfStore, type ImagesToPdfState, consumeStagedUniversalFile, stagedUniversalFile, currentRoute } from "../store";
  import { imagesToPdf } from "../lib/imagesToPdf";
  import { imagesToPdfOptions } from "../lib/options";
  import { runScheduled } from "../lib/resourceManager";
  import { formatBytes, type EngineWarning } from "../lib/types";
  import { toast } from "../toast";
  import { flip } from "svelte/animate";
  import { onDestroy } from "svelte";
  import {
    recommendFor,
    dismissRecommendation,
    naturalCompare,
    type Recommendation,
  } from "../lib/recommendations";
  import { smartAnalyze, sortByPredictedLabel, getAiRuntimeInfo } from "../lib/aiEngine";
  import { getSettings, resolvedAiModelTier } from "../lib/settings";
  import { getToolPreference, saveToolPreference } from "../lib/toolPreferences";
  import WarningBanner from "../components/WarningBanner.svelte";
  import QualityControl from "../components/QualityControl.svelte";
  import BrowserCapabilityNotice from "../components/BrowserCapabilityNotice.svelte";
  import SmartOrganizerBar from "../components/SmartOrganizerBar.svelte";
  import CompressHubHeader from "../components/CompressHubHeader.svelte";

  let imagesToPdfState = $state<ImagesToPdfState>(imagesToPdfStore.get());
  let isConverting = $state(false);
  let isAiSorting = $state(false);
  let aiEnabled = $state(getSettings().ai?.enabled ?? true);
  let aiWarnings = $state<EngineWarning[]>([]);
  let convertedBlob = $state<Blob | null>(null);
  let dismissTrigger = $state(0);
  let draggedIndex = $state<number | null>(null);
  let inputRevision = 0;
  let aiSortRevision = 0;

  // Thumbnail cache for files
  const thumbnailUrls = new Map<File, string>();

  function getThumbnail(file: File): string {
    let url = thumbnailUrls.get(file);
    if (!url) {
      url = URL.createObjectURL(file);
      thumbnailUrls.set(file, url);
    }
    return url;
  }

  onDestroy(() => {
    for (const url of thumbnailUrls.values()) {
      URL.revokeObjectURL(url);
    }
    thumbnailUrls.clear();
  });

  $effect(() => {
    const unsub = imagesToPdfStore.subscribe((val) => {
      imagesToPdfState = val;
    });
    return unsub;
  });

  const recommendations = $derived.by(() => {
    void dismissTrigger;
    return recommendFor({
      scope: "images-to-pdf",
      files: imagesToPdfState.files.map((f) => ({ name: f.name, size: f.size })),
      pageSize: imagesToPdfState.pageSize,
    });
  });

  const activeRec = $derived(recommendations.length > 0 ? recommendations[0] : null);

  function applyRecommendation(rec: Recommendation) {
    if (rec.action.type === "reorder") {
      const prevFiles = [...imagesToPdfState.files];
      const sorted = rec.action.order.map((i) => prevFiles[i]);
      updateStore({ files: sorted });
      toast("Sorted files by filename", "success", {
        label: "Undo",
        onClick: () => {
          updateStore({ files: prevFiles });
          dismissTrigger++;
        },
      });
    } else if (rec.action.type === "page-size") {
      const prevSize = imagesToPdfState.pageSize;
      updateStore({ pageSize: rec.action.pageSize });
      toast("Applied Auto page size", "success", {
        label: "Undo",
        onClick: () => {
          updateStore({ pageSize: prevSize });
          dismissTrigger++;
        },
      });
    }
  }

  function dismiss(rec: Recommendation) {
    dismissRecommendation(rec);
    dismissTrigger++;
  }

  function updateStore(patch: Partial<ImagesToPdfState>) {
    if (
      patch.files !== undefined ||
      patch.pageSize !== undefined ||
      patch.quality !== undefined ||
      patch.maxDim !== undefined
    ) {
      inputRevision++;
      convertedBlob = null;
    }
    imagesToPdfStore.update((curr) => {
      const next = { ...curr, ...patch };
      if (patch.quality !== undefined && getSettings().engines.rememberPerToolQuality) {
        saveToolPreference("imagesToPdf", { quality: next.quality });
      }
      return next;
    });
  }

  function handleFilesAdded(newFiles: File[]) {
    updateStore({ files: [...imagesToPdfState.files, ...newFiles] });
  }

  function applyStagedFile() {
    const staged = consumeStagedUniversalFile("compress/images-to-pdf");
    const stagedList = staged?.files?.length ? staged.files : staged?.file ? [staged.file] : [];
    if (stagedList.length > 0) {
      handleFilesAdded(stagedList);
    }
  }

  onMount(() => {
    aiEnabled = getSettings().ai?.enabled ?? true;
    if (getSettings().engines.rememberPerToolQuality) {
      const pref = getToolPreference("imagesToPdf");
      if (typeof pref?.quality === "number") updateStore({ quality: pref.quality });
    }
    applyStagedFile();
  });

  function matchesRoutePrefix(route?: string | null): boolean {
    if (!route) return false;
    const norm = route.replace(/^\/+/, "").split("?")[0];
    return norm === "compress/images-to-pdf" || norm.startsWith("compress/images-to-pdf/");
  }

  $effect(() => {
    const unsubRoute = currentRoute.subscribe((r) => {
      if (matchesRoutePrefix(r)) {
        applyStagedFile();
      }
    });
    const unsubStaged = stagedUniversalFile.subscribe((item) => {
      if (item && matchesRoutePrefix(item.targetRoute ?? currentRoute.get())) {
        applyStagedFile();
      }
    });
    return () => {
      unsubRoute();
      unsubStaged();
    };
  });

  function handleRemove(index: number) {
    const next = [...imagesToPdfState.files];
    const removed = next.splice(index, 1)[0];
    if (removed && thumbnailUrls.has(removed)) {
      URL.revokeObjectURL(thumbnailUrls.get(removed)!);
      thumbnailUrls.delete(removed);
    }
    updateStore({ files: next });
  }

  function moveUp(index: number) {
    if (index <= 0) return;
    const next = [...imagesToPdfState.files];
    const temp = next[index];
    next[index] = next[index - 1];
    next[index - 1] = temp;
    updateStore({ files: next });
  }

  function moveDown(index: number) {
    if (index >= imagesToPdfState.files.length - 1) return;
    const next = [...imagesToPdfState.files];
    const temp = next[index];
    next[index] = next[index + 1];
    next[index + 1] = temp;
    updateStore({ files: next });
  }

  function sortNatural() {
    const sorted = [...imagesToPdfState.files].sort((a, b) => naturalCompare(a.name, b.name));
    updateStore({ files: sorted });
    toast("Sorted images numerically", "success");
  }

  function reverseOrder() {
    updateStore({ files: [...imagesToPdfState.files].reverse() });
    toast("Reversed image order", "success");
  }

  /** Reorder images by predicted content class using on-device local AI */
  async function handleAiSmartSort() {
    if (imagesToPdfState.files.length < 2) return;
    const settings = getSettings();
    if (!settings.ai?.enabled) return;
    isAiSorting = true;
    const startSortRevision = aiSortRevision;
    toast("Organizing images with on-device AI…");
    try {
      const rawFiles = imagesToPdfState.files;
      const tier = resolvedAiModelTier(settings);
      const analyses = await smartAnalyze(rawFiles, tier);
      if (aiSortRevision !== startSortRevision) return;
      const currentFiles = imagesToPdfState.files;
      if (currentFiles.length === 0) return;
      const aiWarn = getAiRuntimeInfo()?.lastFallbackWarning;
      aiWarnings = aiWarn ? [aiWarn] : [];

      const hasPredictions = analyses.some((a) => Boolean(a.tag?.label));
      if (!hasPredictions) {
        const sorted = [...currentFiles].sort((a, b) => naturalCompare(a.name, b.name));
        updateStore({ files: sorted });
        toast("Could not classify images; sorted numerically", "warn");
        return;
      }

      const sortedFiles = sortByPredictedLabel(rawFiles, analyses);
      // Reconcile: keep files still in currentFiles in sorted order, append any newly added files
      const currentSet = new Set(currentFiles);
      const remainingSorted = sortedFiles.filter((f) => currentSet.has(f));
      const newlyAdded = currentFiles.filter((f) => !rawFiles.includes(f));
      updateStore({ files: [...remainingSorted, ...newlyAdded] });
      toast(
        aiWarn ? aiWarn.message : "Organized images by predicted content class",
        aiWarn ? (aiWarn.severity === "info" ? "info" : "warn") : "success",
      );
    } catch (err) {
      console.warn("[imagesToPdf:aiSmartSort] fallback:", err);
      sortNatural();
    } finally {
      isAiSorting = false;
    }
  }

  function handleDragStart(index: number, e: DragEvent) {
    draggedIndex = index;
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", String(index));
    }
  }

  function handleDragOver(e: DragEvent) {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
  }

  function handleDrop(targetIndex: number, e: DragEvent) {
    e.preventDefault();
    if (draggedIndex === null || draggedIndex === targetIndex) return;
    const next = [...imagesToPdfState.files];
    const [moved] = next.splice(draggedIndex, 1);
    next.splice(targetIndex, 0, moved);
    draggedIndex = null;
    updateStore({ files: next });
  }

  function handleDragEnd() {
    draggedIndex = null;
  }

  async function handleConvert() {
    if (imagesToPdfState.files.length === 0) {
      toast("Please add images to convert", "error");
      return;
    }

    isConverting = true;
    const startRevision = inputRevision;
    try {
      const files = [...imagesToPdfState.files];
      const pageSizePt =
        imagesToPdfState.pageSize === "a4"
          ? { w: 595.28, h: 841.89 }
          : imagesToPdfState.pageSize === "letter"
            ? { w: 612, h: 792 }
            : undefined;
      const options = {
        ...imagesToPdfOptions(imagesToPdfState),
        pageSize: pageSizePt,
      };
      const bytes = files.reduce((sum, f) => sum + f.size, 0);
      const blob = await runScheduled(
        {
          kind: "pdf",
          label: `Images to PDF (${files.length} images)`,
          bytes,
        },
        () => imagesToPdf(files, options),
      );
      if (inputRevision !== startRevision) return;
      convertedBlob = blob;
      toast("Images successfully converted to PDF", "success");
    } catch (err) {
      console.error("[imagesToPdf] error:", err);
      toast(`Conversion failed: ${(err as Error).message}`, "error");
    } finally {
      isConverting = false;
    }
  }

  function handleDownload() {
    if (!convertedBlob) return;
    const url = URL.createObjectURL(convertedBlob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "compiled-document.pdf";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function handleClear() {
    for (const url of thumbnailUrls.values()) {
      URL.revokeObjectURL(url);
    }
    thumbnailUrls.clear();
    aiSortRevision++;
    aiWarnings = [];
    updateStore({ files: [] });
    convertedBlob = null;
  }
</script>

<div class="tool-wrap cz-tool-view">
  <CompressHubHeader
    activeRoute="compress/images-to-pdf"
    title="Images to PDF"
    description="Convert photo sequences into a single clean PDF document with configurable page layout. Drag cards or use arrow buttons to preview and reorder pages."
    icon="images-to-pdf"
  />

  <div class="cz-tool-settings-bar">
    <div id="itp-sizes" class="cz-setting-item">
      <span class="cz-setting-label">Page Size</span>
      <div class="cz-btn-group" role="radiogroup" aria-label="Page size selection">
        <button
          type="button"
          role="radio"
          class="cz-btn cz-btn-sm pdf-preset {imagesToPdfState.pageSize === 'auto' ? 'is-active' : ''}"
          aria-checked={imagesToPdfState.pageSize === 'auto' ? 'true' : 'false'}
          onclick={() => updateStore({ pageSize: 'auto' })}
        >
          Auto
        </button>
        <button
          type="button"
          role="radio"
          class="cz-btn cz-btn-sm pdf-preset {imagesToPdfState.pageSize === 'a4' ? 'is-active' : ''}"
          aria-checked={imagesToPdfState.pageSize === 'a4' ? 'true' : 'false'}
          onclick={() => updateStore({ pageSize: 'a4' })}
        >
          A4
        </button>
        <button
          type="button"
          role="radio"
          class="cz-btn cz-btn-sm pdf-preset {imagesToPdfState.pageSize === 'letter' ? 'is-active' : ''}"
          aria-checked={imagesToPdfState.pageSize === 'letter' ? 'true' : 'false'}
          onclick={() => updateStore({ pageSize: 'letter' })}
        >
          Letter
        </button>
      </div>
    </div>

    <div class="cz-setting-item">
      <QualityControl
        label="JPEG Quality"
        value={imagesToPdfState.quality}
        min={10}
        max={100}
        step={1}
        unit="%"
        onChange={(v) => updateStore({ quality: v })}
      />
    </div>
  </div>

  <div id="itp-rec">
    {#if activeRec}
      <div class="cz-recommendation cz-recommendation--primary">
        <div class="cz-recommendation__row">
          <div class="cz-recommendation__body">
            <div class="cz-recommendation__title">{activeRec.title}</div>
            <div class="cz-recommendation__reason">{activeRec.reason}</div>
          </div>
          <div class="cz-recommendation__actions">
            <button
              type="button"
              class="cz-btn cz-btn-primary cz-btn-sm"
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

  <BrowserCapabilityNotice tool="pdf" />
  {#if !activeRec}
    <SmartOrganizerBar
      files={imagesToPdfState.files}
      onApplyPreset={(plan) => {
        if (typeof plan.suggestedQuality === "number") updateStore({ quality: plan.suggestedQuality });
      }}
    />
  {/if}
  <FileDropzone
    accept="image/*"
    icon="images-to-pdf"
    title="Drop images to compile into PDF"
    subtitle="JPEG, PNG, WebP, AVIF photos"
    hasFiles={imagesToPdfState.files.length > 0}
    onFiles={handleFilesAdded}
  />

  <WarningBanner warnings={aiWarnings} onDismiss={() => (aiWarnings = [])} />

  {#if imagesToPdfState.files.length > 0}
    <div class="cz-merge-queue">
      <div class="cz-merge-toolbar">
        <div class="cz-merge-count-wrap">
          <span class="cz-merge-count">{imagesToPdfState.files.length} images queued for PDF pages</span>
        </div>
        <div class="cz-merge-actions">
          <button
            type="button"
            class="cz-btn cz-btn-secondary cz-btn-sm"
            onclick={sortNatural}
            title="Sort images numerically by filename"
          >
            <MacIcon name="sort-asc" size={13} />
            Sort 1-9
          </button>
          <button
            type="button"
            class="cz-btn cz-btn-secondary cz-btn-sm"
            onclick={reverseOrder}
            title="Reverse sequence order"
          >
            <MacIcon name="arrow-up-down" size={13} />
            Reverse
          </button>
          {#if aiEnabled}
            <button
              type="button"
              class="cz-btn cz-btn-secondary cz-btn-sm cz-btn-ai"
              disabled={isAiSorting || imagesToPdfState.files.length < 2}
              onclick={handleAiSmartSort}
              title="Sort images by predicted content class using on-device AI"
            >
              <MacIcon name="sparkles" size={13} />
              {isAiSorting ? "AI Sorting…" : "AI Sort"}
            </button>
          {/if}
          <button
            type="button"
            class="cz-btn cz-btn-primary cz-btn-sm"
            disabled={isConverting}
            onclick={handleConvert}
          >
            <MacIcon name="images-to-pdf" size={13} />
            {isConverting ? "Creating PDF..." : "Create PDF"}
          </button>
          {#if convertedBlob}
            <button
              type="button"
              class="cz-btn cz-btn-success cz-btn-sm"
              onclick={handleDownload}
            >
              <MacIcon name="download" size={13} />
              Download PDF
            </button>
          {/if}
          <button
            type="button"
            class="cz-btn cz-btn-ghost cz-btn-sm"
            onclick={handleClear}
            disabled={isConverting}
          >
            <MacIcon name="trash" size={12} />
            Clear
          </button>
        </div>
      </div>

      <div id="itp-list" class="cz-merge-grid">
        {#each imagesToPdfState.files as file, idx (file)}
          <div
            class="cz-reorder-card file-card {draggedIndex === idx ? 'is-dragging' : ''}"
            draggable="true"
            ondragstart={(e) => handleDragStart(idx, e)}
            ondragover={handleDragOver}
            ondrop={(e) => handleDrop(idx, e)}
            ondragend={handleDragEnd}
            animate:flip={{ duration: 250 }}
            role="listitem"
          >
            <div class="cz-reorder-thumb-wrap">
              <img
                src={getThumbnail(file)}
                alt={file.name}
                class="cz-reorder-thumb"
                loading="lazy"
              />
              <span class="cz-reorder-badge">p.{idx + 1}</span>
            </div>

            <div class="cz-reorder-details">
              <span class="cz-reorder-name fc-name" title={file.name}>{file.name}</span>
              <span class="cz-reorder-size">{formatBytes(file.size)}</span>
            </div>

            <div class="cz-reorder-controls">
              <button
                type="button"
                class="cz-icon-btn"
                disabled={idx === 0 || isConverting}
                onclick={() => moveUp(idx)}
                aria-label="Move earlier"
                title="Move earlier"
              >
                <MacIcon name="chevron-up" size={13} />
              </button>
              <button
                type="button"
                class="cz-icon-btn"
                disabled={idx === imagesToPdfState.files.length - 1 || isConverting}
                onclick={() => moveDown(idx)}
                aria-label="Move later"
                title="Move later"
              >
                <MacIcon name="chevron-down" size={13} />
              </button>
              <button
                type="button"
                class="cz-icon-btn cz-icon-btn--remove"
                disabled={isConverting}
                onclick={() => handleRemove(idx)}
                aria-label="Remove image"
                title="Remove"
              >
                <MacIcon name="close" size={13} strokeWidth={2.2} />
              </button>
            </div>
          </div>
        {/each}
      </div>
    </div>
  {/if}
</div>

<style>
  .cz-tool-view {
    width: 100%;
    max-width: var(--cz-workbench-max-w, 1060px);
    margin: 0 auto;
    padding: 2rem 1.5rem 4rem;
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
  }
  .cz-tool-settings-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 1.25rem;
    padding: 1rem 1.25rem;
    border: 1px solid var(--border);
    border-radius: var(--r);
    background: var(--surface);
  }
  .cz-setting-item {
    display: flex;
    align-items: center;
    gap: 0.6rem;
  }
  .cz-setting-label {
    font-size: 0.85rem;
    font-weight: 600;
    color: var(--text-2);
  }
  .cz-btn-group {
    display: inline-flex;
    background: var(--bg2);
    padding: 2px;
    border-radius: var(--r-sm);
    border: 1px solid var(--border);
    gap: 2px;
  }
  .cz-btn-group .cz-btn {
    padding: 0.3rem 0.75rem;
    font-size: 0.8rem;
    border-radius: calc(var(--r-sm) - 2px);
    background: transparent;
    color: var(--text-3);
  }
  .cz-btn-group .cz-btn.is-active {
    background: var(--surface);
    color: var(--accent);
    font-weight: 600;
    box-shadow: var(--shadow-xs);
  }
  .cz-merge-queue {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }
  .cz-merge-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-bottom: 0.6rem;
    border-bottom: 1px solid var(--border);
    flex-wrap: wrap;
    gap: 0.75rem;
  }
  .cz-merge-count {
    font-size: 0.92rem;
    font-weight: 600;
    color: var(--text-2);
  }
  .cz-merge-actions {
    display: flex;
    gap: 0.5rem;
    flex-wrap: wrap;
    align-items: center;
  }
  .cz-merge-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 280px), 1fr));
    gap: 0.85rem;
  }
  .cz-reorder-card {
    display: flex;
    align-items: center;
    gap: 0.85rem;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--r);
    padding: 0.65rem 0.85rem;
    transition: transform var(--t), box-shadow var(--t), border-color var(--t);
    cursor: grab;
    user-select: none;
  }
  .cz-reorder-card:active {
    cursor: grabbing;
  }
  .cz-reorder-card:hover {
    border-color: var(--border-mid);
    box-shadow: var(--shadow-sm);
  }
  .cz-reorder-card.is-dragging {
    opacity: 0.45;
    transform: scale(0.98);
  }
  .cz-reorder-thumb-wrap {
    position: relative;
    width: 62px;
    height: 62px;
    border-radius: var(--r-sm);
    overflow: hidden;
    background: var(--bg2);
    border: 1px solid var(--border);
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .cz-reorder-thumb {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .cz-reorder-badge {
    position: absolute;
    bottom: 2px;
    right: 2px;
    background: rgba(0, 0, 0, 0.75);
    color: #fff;
    font-size: 0.68rem;
    font-family: var(--mono);
    font-weight: 600;
    padding: 1px 4px;
    border-radius: 4px;
  }
  .cz-reorder-details {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
  }
  .cz-reorder-name {
    font-size: 0.88rem;
    font-weight: 600;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .cz-reorder-size {
    font-size: 0.78rem;
    font-family: var(--mono);
    color: var(--text-3);
  }
  .cz-reorder-controls {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    flex-shrink: 0;
  }
  .cz-icon-btn {
    width: 26px;
    height: 26px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--r-xs);
    background: var(--surface2);
    border: 1px solid var(--border);
    color: var(--text-2);
    font-size: 0.72rem;
    cursor: pointer;
    transition: background var(--t), color var(--t);
  }
  .cz-icon-btn:hover:not(:disabled) {
    background: var(--bg3);
    color: var(--text);
  }
  .cz-icon-btn:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }
  .cz-icon-btn--remove:hover:not(:disabled) {
    background: rgba(244, 63, 94, 0.15);
    color: var(--rose);
    border-color: rgba(244, 63, 94, 0.3);
  }
  .cz-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 0.82rem;
    font-weight: 600;
    padding: 0.4rem 0.85rem;
    border-radius: var(--r-sm);
    cursor: pointer;
    transition: background var(--t), color var(--t);
  }
  .cz-btn-primary {
    background: var(--accent-solid, var(--accent));
    color: var(--accent-solid-fg, var(--accent-fg, #ffffff));
    border: 1px solid transparent;
  }
  .cz-btn-primary:hover:not(:disabled) {
    background: var(--accent);
    color: var(--accent-fg, #ffffff);
  }
  .cz-btn-secondary {
    background: var(--surface2);
    color: var(--text);
    border: 1px solid var(--border);
  }
  .cz-btn-secondary:hover {
    background: var(--bg2);
  }
  .cz-btn-success {
    background: var(--accent-solid, var(--accent));
    color: var(--accent-solid-fg, var(--accent-fg, #ffffff));
    border: 1px solid transparent;
  }
  .cz-btn-ghost {
    background: transparent;
    color: var(--text-3);
    border: 1px solid var(--border);
  }
  .cz-btn-ghost:hover:not(:disabled) {
    color: var(--text);
    background: var(--surface2);
  }
  .cz-recommendation {
    border-radius: var(--r);
    padding: 0.85rem 1.15rem;
    background: var(--accent-soft);
    border: 1px solid var(--accent-glow);
    margin-bottom: 0.75rem;
  }
  .cz-recommendation__row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.75rem;
  }
  .cz-recommendation__title {
    font-size: 0.88rem;
    font-weight: 700;
    color: var(--accent);
  }
  .cz-recommendation__reason {
    font-size: 0.8rem;
    color: var(--text-2);
  }
  .cz-recommendation__actions {
    display: flex;
    gap: 0.5rem;
  }
  @media (pointer: coarse) {
    .cz-reorder-controls {
      flex-direction: row;
      gap: 0.35rem;
    }
    .cz-icon-btn {
      width: 38px;
      height: 38px;
      font-size: 0.85rem;
    }
  }
  @media (max-width: 640px) {
    .cz-tool-view {
      padding: 1rem 0.85rem 2.5rem;
      gap: 1.1rem;
    }
    .cz-tool-settings-bar {
      flex-direction: column;
      align-items: stretch;
      gap: 0.85rem;
      padding: 0.85rem;
    }
    .cz-setting-item {
      flex-direction: column;
      align-items: stretch;
      gap: 0.35rem;
      width: 100%;
    }
    .cz-btn-group {
      width: 100%;
      flex-wrap: wrap;
    }
    .cz-btn-group .cz-btn {
      flex: 1 1 80px;
      min-height: 36px;
    }
  }
</style>
