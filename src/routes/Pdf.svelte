<script lang="ts">
  import { onMount } from "svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import FileQueue from "../components/FileQueue.svelte";
  import { pdfStore, type PdfState, consumeStagedUniversalFile, currentRoute, stagedUniversalFile } from "../store";
  import { compressPdf } from "../lib/compressPdf";
  import { pdfOptions } from "../lib/options";
  import { runScheduled } from "../lib/resourceManager";
import { entryError } from "../lib/engineError";
  import { isAbortError, uid, type FileEntry, type PdfLevel, outputFilename } from "../lib/types";
  import { downloadBatch } from "../lib/batchDownload";
  import { runBatch } from "../lib/batch";
  import ConcurrencyControl from "../components/ConcurrencyControl.svelte";
  import CompressHubHeader from "../components/CompressHubHeader.svelte";
  import { toast } from "../toast";
  import WarningBanner from "../components/WarningBanner.svelte";
  import BrowserCapabilityNotice from "../components/BrowserCapabilityNotice.svelte";
  import SmartOrganizerBar from "../components/SmartOrganizerBar.svelte";
  import { getSettings, resolvedConcurrency } from "../lib/settings";
  import { getToolPreference, saveToolPreference } from "../lib/toolPreferences";

  let pdfState = $state<PdfState>(pdfStore.get());
  let isBusy = $state(false);
  const activeControllers = new Map<string, AbortController>();
  const queueWarnings = $derived(pdfState.files.flatMap((f) => f.warnings ?? []));

  $effect(() => {
    const unsub = pdfStore.subscribe((val) => {
      pdfState = val;
    });
    return unsub;
  });

  function updateStore(patch: Partial<PdfState>) {
    pdfStore.update((curr) => {
      const next = { ...curr, ...patch };
      if (patch.level !== undefined && getSettings().engines.rememberPerToolQuality) {
        saveToolPreference("pdf", { preset: next.level });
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
      type: "pdf",
    }));
    updateStore({ files: [...pdfState.files, ...newEntries] });
  }

  function applyStagedFile() {
    const staged = consumeStagedUniversalFile("compress/pdf");
    const stagedList = staged?.files?.length ? staged.files : staged?.file ? [staged.file] : [];
    if (stagedList.length === 0) return;
    const pdfs = stagedList.filter(
      (f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name),
    );
    if (pdfs.length < stagedList.length) {
      toast(
        `Skipped ${stagedList.length - pdfs.length} non-PDF file(s).`,
        pdfs.length > 0 ? "warn" : "error",
      );
    }
    if (pdfs.length > 0) {
      handleFilesAdded(pdfs);
    }
  }

  onMount(() => {
    if (getSettings().engines.rememberPerToolQuality) {
      const pref = getToolPreference("pdf");
      if (pref?.preset === "low" || pref?.preset === "recommended" || pref?.preset === "extreme") {
        updateStore({ level: pref.preset });
      }
    }
    applyStagedFile();
  });

  $effect(() => {
    const unsubRoute = currentRoute.subscribe((r) => {
      if (r === "compress/pdf") {
        applyStagedFile();
      }
    });
    const unsubStaged = stagedUniversalFile.subscribe((item) => {
      if (item && currentRoute.get() === "compress/pdf") {
        applyStagedFile();
      }
    });
    return () => {
      unsubRoute();
      unsubStaged();
    };
  });

  async function compressSingle(entry: FileEntry, notify = true): Promise<boolean> {
    if (entry.status === "compressing") return false;

    pdfStore.update((curr) => ({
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
      const options = pdfOptions(pdfStore.get());
      const res = await runScheduled(
        { kind: "pdf", label: entry.name, bytes: entry.file.size },
        () => compressPdf(entry.file, options),
        { signal: controller.signal },
      );

      pdfStore.update((curr) => ({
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
          toast(`Compressed ${entry.name} with fallback notices`, "warn");
        } else {
          toast(`Compressed ${entry.name}`, "success");
        }
      }
      return true;
    } catch (err) {
      if (isAbortError(err)) {
        pdfStore.update((curr) => ({
          ...curr,
          files: curr.files.map((f) =>
            f.id === entry.id ? { ...f, status: "idle", error: undefined } : f,
          ),
        }));
        if (notify) toast(`Cancelled ${entry.name}`, "info");
        return false;
      }
      console.error("[pdfCompress] error:", err);
      const failure = entryError(err, "PDF compression failed");
      pdfStore.update((curr) => ({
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
      return false;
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
      const idleEntries = pdfStore
        .get()
        .files.filter((f) => f.status === "idle" || f.status === "error");
      await runBatch(
        idleEntries,
        async (entry) => {
          if (await compressSingle(entry, false)) {
            ok++;
            processedIds.add(entry.id);
          } else if (!pdfStore.get().files.find((f) => f.id === entry.id && f.status === "idle")) {
            fail++;
          }
        },
        resolvedConcurrency(),
        { schedule: false },
      );
      const hasWarnings = pdfStore
        .get()
        .files.some(
          (f) => processedIds.has(f.id) && f.status === "done" && f.warnings && f.warnings.length > 0,
        );
      if (ok > 0 && fail === 0) {
        toast(
          hasWarnings
            ? `Compressed ${ok} ${ok === 1 ? "PDF" : "PDFs"} with fallback notices`
            : `Compressed ${ok} ${ok === 1 ? "PDF" : "PDFs"}`,
          hasWarnings ? "warn" : "success",
        );
      } else if (ok > 0 && fail > 0) {
        toast(`Compressed ${ok} ${ok === 1 ? "PDF" : "PDFs"} (${fail} failed)`, "warn");
      } else if (fail > 0) {
        toast(`${fail} ${fail === 1 ? "PDF" : "PDFs"} failed to compress`, "error");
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
      fallbackExt: "pdf",
    });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function handleDownloadAll() {
    const doneEntries = pdfState.files.filter((f) => f.status === "done" && f.compressedBlob);
    const items = doneEntries.map((entry) => ({
      name: outputFilename(entry.name, entry.compressedBlob!, {
        suffix: "-compressed",
        fallbackExt: "pdf",
      }),
      blob: entry.compressedBlob!,
    }));
    await downloadBatch(items, "pdf-compressed.zip");
  }

  function handleCancelSingle(id: string) {
    activeControllers.get(id)?.abort();
  }

  function handleRemove(id: string) {
    activeControllers.get(id)?.abort();
    updateStore({ files: pdfState.files.filter((f) => f.id !== id) });
  }

  function handleClear() {
    for (const c of activeControllers.values()) c.abort();
    activeControllers.clear();
    updateStore({ files: [] });
  }
</script>

<div class="tool-wrap cz-tool-view">
  <CompressHubHeader
    activeRoute="compress/pdf"
    title="PDF Compressor"
    description="Shrink PDF file sizes locally. Structural XObject image compression leaves text and vector drawings untouched."
    icon="pdf"
  />

  <div class="cz-tool-settings-bar">
    <div class="cz-setting-item">
      <span class="cz-setting-label">Compression Level</span>
      <div class="cz-segmented-track" role="radiogroup" aria-label="PDF Compression Level">
        <button
          type="button"
          class="cz-segmented-item {pdfState.level === 'low' ? 'is-active' : ''}"
          onclick={() => updateStore({ level: 'low' })}
        >
          Low (220 DPI)
        </button>
        <button
          type="button"
          class="cz-segmented-item {pdfState.level === 'recommended' ? 'is-active' : ''}"
          onclick={() => updateStore({ level: 'recommended' })}
        >
          Balanced (150 DPI)
        </button>
        <button
          type="button"
          class="cz-segmented-item {pdfState.level === 'extreme' ? 'is-active' : ''}"
          onclick={() => updateStore({ level: 'extreme' })}
        >
          Extreme (96 DPI)
        </button>
      </div>
    </div>

    <div class="cz-setting-item">
      <span class="cz-setting-label">Metadata</span>
      <div class="cz-segmented-track" role="radiogroup" aria-label="PDF Metadata">
        <button
          type="button"
          class="cz-segmented-item {pdfState.stripMeta === 'auto' ? 'is-active' : ''}"
          onclick={() => updateStore({ stripMeta: 'auto' })}
        >
          Auto
        </button>
        <button
          type="button"
          class="cz-segmented-item {pdfState.stripMeta === 'on' ? 'is-active' : ''}"
          onclick={() => updateStore({ stripMeta: 'on' })}
        >
          Strip Privacy Tags
        </button>
        <button
          type="button"
          class="cz-segmented-item {pdfState.stripMeta === 'off' ? 'is-active' : ''}"
          onclick={() => updateStore({ stripMeta: 'off' })}
        >
          Preserve
        </button>
      </div>
    </div>

    <div class="cz-setting-item">
      <label class="cz-setting-label" for="pdf-target">Target Size</label>
      <div class="cz-target-row">
        <input
          id="pdf-target"
          type="number"
          min="0"
          step="any"
          placeholder="Optional"
          class="cz-target-input"
          value={pdfState.targetInput}
          oninput={(e) => updateStore({ targetInput: (e.target as HTMLInputElement).value })}
        />
        <select
          aria-label="Target size unit"
          class="cz-select-sm"
          value={pdfState.targetUnit}
          onchange={(e) => updateStore({ targetUnit: (e.target as HTMLSelectElement).value as "MB" | "KB" })}
        >
          <option value="MB">MB</option>
          <option value="KB">KB</option>
        </select>
      </div>
    </div>

    <div class="cz-setting-item">
      <ConcurrencyControl compact />
    </div>
  </div>

  <BrowserCapabilityNotice tool="pdf" />
  <SmartOrganizerBar
    files={pdfState.files.map((f) => f.file)}
    onApplyPreset={(plan) => {
      if (plan.suggestedPdfLevel) updateStore({ level: plan.suggestedPdfLevel });
    }}
  />
  <FileDropzone
    accept="application/pdf,.pdf"
    icon="pdf"
    title="Drop PDF documents here"
    subtitle="Single or multi-page documents"
    hasFiles={pdfState.files.length > 0}
    onFiles={handleFilesAdded}
  />

  <WarningBanner warnings={queueWarnings} />

  {#if pdfState.files.length > 0}
    <FileQueue
      files={pdfState.files}
      {isBusy}
      onCompressAll={handleCompressAll}
      onDownloadAll={handleDownloadAll}
      onClear={handleClear}
      onCompressSingle={compressSingle}
      onDownloadSingle={handleDownloadSingle}
      onRemoveSingle={handleRemove}
      onCancelSingle={handleCancelSingle}
    />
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
  .cz-target-row {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
  }
  .cz-target-input {
    width: 84px;
    padding: 0.35rem 0.55rem;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface2);
    color: var(--text);
    font-size: 0.82rem;
  }
  .cz-select-sm {
    padding: 0.35rem 0.5rem;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface2);
    color: var(--text);
    font-size: 0.82rem;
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
    font-size: 0.86rem;
    font-weight: 600;
    color: var(--text-2);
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
    padding: 0.32rem 0.75rem;
    border-radius: 100px;
    font-size: 0.78rem;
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

  @media (max-width: 640px) {
    .cz-tool-view {
      padding: 1rem 0.85rem 2.5rem;
      gap: 1.1rem;
    }
    .cz-tool-settings-bar {
      flex-direction: column;
      align-items: stretch;
      gap: 0.9rem;
      padding: 0.85rem;
    }
    .cz-setting-item {
      flex-direction: column;
      align-items: flex-start;
      gap: 0.4rem;
      width: 100%;
    }
    .cz-segmented-track {
      width: 100%;
      display: flex;
      flex-wrap: wrap;
      border-radius: var(--r-sm);
    }
    .cz-segmented-item {
      flex: 1 1 84px;
      min-height: 36px;
      justify-content: center;
      text-align: center;
      white-space: normal;
      line-height: 1.2;
      padding: 0.35rem 0.45rem;
      font-size: 0.74rem;
    }
  }
</style>
