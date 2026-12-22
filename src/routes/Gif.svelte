<script lang="ts">
  import { onMount } from "svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import FileQueue from "../components/FileQueue.svelte";
  import { gifStore, type GifState, type GifVideoPreset, consumeStagedUniversalFile, currentRoute, stagedUniversalFile } from "../store";
  import { compressGif } from "../lib/compressGif";
  import { gifOptions } from "../lib/options";
  import { runScheduled } from "../lib/resourceManager";
import { entryError } from "../lib/engineError";
  import { uid, type FileEntry, outputFilename } from "../lib/types";
  import { downloadBatch } from "../lib/batchDownload";
  import { runBatch } from "../lib/batch";
  import CompressHubHeader from "../components/CompressHubHeader.svelte";
  import QualityControl from "../components/QualityControl.svelte";
  import BrowserCapabilityNotice from "../components/BrowserCapabilityNotice.svelte";
  import { getSettings, resolvedConcurrency } from "../lib/settings";
  import { getToolPreference, saveToolPreference } from "../lib/toolPreferences";
  import { toast } from "../toast";

  let gifState = $state<GifState>(gifStore.get());
  let isBusy = $state(false);

  $effect(() => {
    const unsub = gifStore.subscribe((val) => {
      gifState = val;
    });
    return unsub;
  });

  function updateStore(patch: Partial<GifState>) {
    gifStore.update((curr) => {
      const next = { ...curr, ...patch };
      if ((patch.quality !== undefined || patch.maxWidth !== undefined) && getSettings().engines.rememberPerToolQuality) {
        saveToolPreference("gif", {
          quality: next.quality,
          maxWidth: next.maxWidth === 0 ? null : next.maxWidth,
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
      type: "gif",
    }));
    updateStore({ files: [...gifState.files, ...newEntries] });
  }

  function applyStagedFile() {
    const staged = consumeStagedUniversalFile("compress/gif");
    const stagedList = staged?.files?.length ? staged.files : staged?.file ? [staged.file] : [];
    if (stagedList.length === 0) return;
    const gifInputs = stagedList.filter(
      (f) =>
        f.type === "image/gif" ||
        f.type.startsWith("video/") ||
        /\.(gif|mp4|webm|mov|mkv|avi|m4v)$/i.test(f.name),
    );
    if (gifInputs.length < stagedList.length) {
      toast(
        `Skipped ${stagedList.length - gifInputs.length} incompatible file(s) for GIF tools.`,
        gifInputs.length > 0 ? "warn" : "error",
      );
    }
    if (gifInputs.length > 0) {
      handleFilesAdded(gifInputs);
    }
  }

  onMount(() => {
    if (getSettings().engines.rememberPerToolQuality) {
      const pref = getToolPreference("gif");
      if (pref) {
        const patch: Partial<GifState> = {};
        if (typeof pref.quality === "number") patch.quality = pref.quality;
        if (pref.maxWidth === null) patch.maxWidth = 0;
        else if (typeof pref.maxWidth === "number") patch.maxWidth = pref.maxWidth;
        if (Object.keys(patch).length > 0) updateStore(patch);
      }
    }
    applyStagedFile();
  });

  $effect(() => {
    const unsubRoute = currentRoute.subscribe((r) => {
      if (r === "compress/gif") {
        applyStagedFile();
      }
    });
    const unsubStaged = stagedUniversalFile.subscribe((item) => {
      if (item && currentRoute.get() === "compress/gif") {
        applyStagedFile();
      }
    });
    return () => {
      unsubRoute();
      unsubStaged();
    };
  });

  async function compressSingle(
    entry: FileEntry,
    notify = true,
  ): Promise<{ ok: boolean; warned: boolean }> {
    if (entry.status === "compressing") return { ok: false, warned: false };

    gifStore.update((curr) => ({
      ...curr,
      files: curr.files.map((f) =>
        f.id === entry.id
          ? { ...f, status: "compressing", error: undefined, errorLog: undefined, warnings: undefined }
          : f,
      ),
    }));

    try {
      const options = gifOptions(gifStore.get());
      const res = await runScheduled(
        { kind: "gif", label: entry.name, bytes: entry.file.size },
        () => compressGif(entry.file, options),
      );
      const hasWarnings = Boolean(res.warnings && res.warnings.length > 0);

      gifStore.update((curr) => ({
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
        if (hasWarnings) {
          toast(`Compressed ${entry.name} with warnings`, "warn");
        } else {
          toast(`Compressed ${entry.name}`, "success");
        }
      }
      return { ok: true, warned: hasWarnings };
    } catch (err) {
      console.error("[gifCompress] error:", err);
      const failure = entryError(err, "GIF compression failed");
      gifStore.update((curr) => ({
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
      return { ok: false, warned: false };
    }
  }

  async function handleCompressAll() {
    isBusy = true;
    let ok = 0;
    let fail = 0;
    let warned = 0;
    try {
      const idleEntries = gifStore
        .get()
        .files.filter((f) => f.status === "idle" || f.status === "error");
      await runBatch(
        idleEntries,
        async (entry) => {
          const outcome = await compressSingle(entry, false);
          if (outcome.ok) {
            ok++;
            if (outcome.warned) warned++;
          } else {
            fail++;
          }
        },
        resolvedConcurrency(),
        { schedule: false },
      );
      if (ok > 0 && fail === 0 && warned === 0) {
        toast(`Compressed ${ok} ${ok === 1 ? "GIF" : "GIFs"}`, "success");
      } else if (ok > 0 && (fail > 0 || warned > 0)) {
        const notes: string[] = [];
        if (warned > 0) notes.push(`${warned} with warnings`);
        if (fail > 0) notes.push(`${fail} failed`);
        toast(`Compressed ${ok} ${ok === 1 ? "GIF" : "GIFs"} (${notes.join(", ")})`, "warn");
      } else if (fail > 0) {
        toast(`${fail} ${fail === 1 ? "GIF" : "GIFs"} failed to compress`, "error");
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
      fallbackExt: "gif",
    });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function handleDownloadAll() {
    const doneEntries = gifState.files.filter((f) => f.status === "done" && f.compressedBlob);
    const items = doneEntries.map((entry) => ({
      name: outputFilename(entry.name, entry.compressedBlob!, {
        suffix: "-compressed",
        fallbackExt: "gif",
      }),
      blob: entry.compressedBlob!,
    }));
    await downloadBatch(items, "gif-compressed.zip");
  }

  function handleRemove(id: string) {
    updateStore({ files: gifState.files.filter((f) => f.id !== id) });
  }

  function handleClear() {
    updateStore({ files: [] });
  }
</script>

<div class="tool-wrap cz-tool-view">
  <CompressHubHeader
    activeRoute="compress/gif"
    title="GIF Optimizer"
    description="Compress animated GIFs using FFmpeg two-pass palettegen/paletteuse optimization or convert to WebM/MP4 video (VP9, AV1, H.264)."
    icon="gif"
  />

  <div class="cz-tool-settings-bar">
    <div class="cz-setting-item">
      <QualityControl
        label="Quality"
        value={gifState.quality}
        min={10}
        max={100}
        step={1}
        unit="%"
        onChange={(v) => updateStore({ quality: v })}
      />
    </div>

    <div class="cz-setting-item">
      <span class="cz-setting-label">Output</span>
      <div class="seg" role="group" aria-label="Output format">
        <button
          type="button"
          class={!gifState.gifToVideo ? "on" : ""}
          aria-pressed={!gifState.gifToVideo}
          id="out-gif"
          onclick={() => updateStore({ gifToVideo: false })}
        >
          Optimised GIF
        </button>
        <button
          type="button"
          class={gifState.gifToVideo ? "on" : ""}
          aria-pressed={gifState.gifToVideo}
          id="out-webm"
          onclick={() => updateStore({ gifToVideo: true })}
        >
          Convert to Video
        </button>
      </div>
    </div>

    {#if gifState.gifToVideo}
      <div class="cz-setting-item">
        <label class="cz-setting-label" for="gif-video-preset">Video Format</label>
        <select
          id="gif-video-preset"
          class="cz-select"
          value={gifState.gifVideoPreset}
          onchange={(e) =>
            updateStore({
              gifVideoPreset: (e.target as HTMLSelectElement).value as GifVideoPreset,
            })}
        >
          <option value="webm-vp9">WebM (VP9)</option>
          <option value="mp4-av1">MP4 (AV1)</option>
          <option value="webm-av1">WebM (AV1)</option>
          <option value="mp4-h264">MP4 (H.264)</option>
        </select>
      </div>
    {/if}

    <div class="cz-setting-item">
      <label class="cz-setting-label" for="gif-w">Max Width</label>
      <select
        id="gif-w"
        class="cz-select"
        value={gifState.maxWidth}
        onchange={(e) => updateStore({ maxWidth: Number((e.target as HTMLSelectElement).value) })}
      >
        <option value="0">Original</option>
        <option value="720">720px</option>
        <option value="480">480px</option>
      </select>
    </div>
  </div>

  <BrowserCapabilityNotice tool="gif" />
  <FileDropzone
    accept="image/gif,.gif"
    icon="gif"
    title="Drop animated GIF files here"
    subtitle="Standard animated GIF files"
    hasFiles={gifState.files.length > 0}
    onFiles={handleFilesAdded}
  />

  {#if gifState.files.length > 0}
    <FileQueue
      files={gifState.files}
      {isBusy}
      onCompressAll={handleCompressAll}
      onDownloadAll={handleDownloadAll}
      onClear={handleClear}
      onCompressSingle={compressSingle}
      onDownloadSingle={handleDownloadSingle}
      onRemoveSingle={handleRemove}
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
  .cz-select {
    padding: 0.42rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface2);
    color: var(--text);
    font-size: 0.84rem;
    max-width: 100%;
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
    .cz-select {
      width: 100%;
      max-width: 100%;
      min-width: 0;
    }
    .cz-select {
      min-height: 40px;
      font-size: 16px;
    }
    .seg {
      width: 100%;
      display: flex;
      flex-wrap: wrap;
      border-radius: var(--r-sm);
    }
    .seg button {
      flex: 1 1 110px;
      min-height: 36px;
    }
  }
</style>
