<script lang="ts">
  import { onMount } from "svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import FileQueue from "../components/FileQueue.svelte";
  import { videoStore, type VideoState, consumeStagedUniversalFile, currentRoute, stagedUniversalFile } from "../store";
  import { compressVideo } from "../lib/compressVideo";
  import { videoOptions, videoQualityFromCrf, videoCrfFromQuality } from "../lib/options";
  import { runScheduled } from "../lib/resourceManager";
import { entryError } from "../lib/engineError";
  import { isAbortError, uid, type FileEntry, type VideoCodec, outputFilename } from "../lib/types";
  import { downloadBatch, exceedsZipLimit } from "../lib/batchDownload";
  import { runBatch } from "../lib/batch";
  import ConcurrencyControl from "../components/ConcurrencyControl.svelte";
  import { toast } from "../toast";
  import WarningBanner from "../components/WarningBanner.svelte";
  import CompressHubHeader from "../components/CompressHubHeader.svelte";
  import QualityControl from "../components/QualityControl.svelte";
  import BrowserCapabilityNotice from "../components/BrowserCapabilityNotice.svelte";
  import { getSettings, resolvedConcurrency } from "../lib/settings";
  import { getToolPreference, saveToolPreference } from "../lib/toolPreferences";
  import {
    findVideoCodecProbe,
    formatCodecAccelBadge,
    probeHardwareCapabilities,
    type HardwareCapabilityReport,
  } from "../lib/hardwareProbe";

  let videoState = $state<VideoState>(videoStore.get());
  let isBusy = $state(false);
  let showAdvanced = $state(false);
  let hwReport = $state<HardwareCapabilityReport | null>(null);
  const activeCodecBadge = $derived(
    formatCodecAccelBadge(findVideoCodecProbe(hwReport, videoState.codec)),
  );
  const activeControllers = new Map<string, AbortController>();
  const queueWarnings = $derived(videoState.files.flatMap((f) => f.warnings ?? []));

  $effect(() => {
    const unsub = videoStore.subscribe((val) => {
      videoState = val;
    });
    return unsub;
  });

  function updateStore(patch: Partial<VideoState>) {
    videoStore.update((curr) => {
      const next = { ...curr, ...patch };
      if (
        (patch.crfQuality !== undefined || patch.codec !== undefined || patch.preset !== undefined || patch.maxWidth !== undefined) &&
        getSettings().engines.rememberPerToolQuality
      ) {
        saveToolPreference("video", {
          quality: next.crfQuality,
          videoCodec: next.codec,
          preset: next.preset,
          maxWidth: next.maxWidth > 0 ? next.maxWidth : null,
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
      type: "video",
    }));
    updateStore({ files: [...videoState.files, ...newEntries] });
  }

  function applyStagedFile() {
    const staged = consumeStagedUniversalFile("compress/video");
    const stagedList = staged?.files?.length ? staged.files : staged?.file ? [staged.file] : [];
    if (stagedList.length === 0) return;
    const videos = stagedList.filter(
      (f) =>
        f.type.startsWith("video/") ||
        /\.(mp4|webm|mov|mkv|avi|m4v|3gp|ts|mts|flv|wmv|ogv|gif)$/i.test(f.name),
    );
    if (videos.length < stagedList.length) {
      toast(
        `Skipped ${stagedList.length - videos.length} unsupported file(s) for video compression.`,
        videos.length > 0 ? "warn" : "error",
      );
    }
    if (videos.length > 0) {
      handleFilesAdded(videos);
    }
  }

  onMount(() => {
    if (getSettings().engines.rememberPerToolQuality) {
      const pref = getToolPreference("video");
      if (pref) {
        const patch: Partial<VideoState> = {};
        if (typeof pref.quality === "number") patch.crfQuality = pref.quality;
        if (pref.videoCodec === "h264" || pref.videoCodec === "h265" || pref.videoCodec === "vp9" || pref.videoCodec === "vp8" || pref.videoCodec === "av1") {
          patch.codec = pref.videoCodec;
        }
        if (pref.preset === "auto" || pref.preset === "ultrafast" || pref.preset === "fast" || pref.preset === "medium" || pref.preset === "slow") {
          patch.preset = pref.preset;
        }
        if (typeof pref.maxWidth === "number") patch.maxWidth = pref.maxWidth;
        if (Object.keys(patch).length > 0) updateStore(patch);
      }
    }
    applyStagedFile();
    void probeHardwareCapabilities().then((r) => {
      hwReport = r;
    });
  });

  $effect(() => {
    const unsubRoute = currentRoute.subscribe((r) => {
      if (r === "compress/video") {
        applyStagedFile();
      }
    });
    const unsubStaged = stagedUniversalFile.subscribe((item) => {
      if (item && currentRoute.get() === "compress/video") {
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

    videoStore.update((curr) => ({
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
      const options = videoOptions(videoStore.get());
      const res = await runScheduled(
        { kind: "video", label: entry.name, bytes: entry.file.size },
        () => compressVideo(entry.file, options),
        { signal: controller.signal },
      );

      videoStore.update((curr) => ({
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
          toast(`Compressed ${entry.name} with engine fallback notices`, "warn");
        } else {
          toast(`Compressed ${entry.name}`, "success");
        }
      }
      return true;
    } catch (err) {
      if (isAbortError(err)) {
        videoStore.update((curr) => ({
          ...curr,
          files: curr.files.map((f) =>
            f.id === entry.id ? { ...f, status: "idle", error: undefined } : f,
          ),
        }));
        if (notify) toast(`Cancelled ${entry.name}`, "info");
        return false;
      }
      console.error("[videoCompress] error:", err);
      const failure = entryError(err, "Video compression failed");
      videoStore.update((curr) => ({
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
      const idleEntries = videoStore
        .get()
        .files.filter((f) => f.status === "idle" || f.status === "error");
      await runBatch(
        idleEntries,
        async (entry) => {
          if (await compressSingle(entry, false)) {
            ok++;
            processedIds.add(entry.id);
          } else if (!videoStore.get().files.find((f) => f.id === entry.id && f.status === "idle")) {
            fail++;
          }
        },
        resolvedConcurrency(),
        { schedule: false },
      );
      const hasWarnings = videoStore
        .get()
        .files.some(
          (f) => processedIds.has(f.id) && f.status === "done" && f.warnings && f.warnings.length > 0,
        );
      if (ok > 0 && fail === 0) {
        toast(
          hasWarnings
            ? `Compressed ${ok} ${ok === 1 ? "video" : "videos"} with engine fallback notices`
            : `Compressed ${ok} ${ok === 1 ? "video" : "videos"}`,
          hasWarnings ? "warn" : "success",
        );
      } else if (ok > 0 && fail > 0) {
        toast(`Compressed ${ok} ${ok === 1 ? "video" : "videos"} (${fail} failed)`, "warn");
      } else if (fail > 0) {
        toast(`${fail} ${fail === 1 ? "video" : "videos"} failed to compress`, "error");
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
      fallbackExt: videoState.codec.includes("vp") ? "webm" : "mp4",
    });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function handleDownloadAll() {
    const doneEntries = videoState.files.filter((f) => f.status === "done" && f.compressedBlob);
    const items = doneEntries.map((entry) => ({
      name: outputFilename(entry.name, entry.compressedBlob!, {
        suffix: "-compressed",
        fallbackExt: videoState.codec.includes("vp") ? "webm" : "mp4",
      }),
      blob: entry.compressedBlob!,
    }));
    if (exceedsZipLimit(items.map((it) => ({ name: it.name, size: it.blob.size })))) {
      toast("Batch exceeds 4 GiB ZIP limit; downloading files individually", "info");
    }
    await downloadBatch(items, "video-compressed.zip");
  }

  function handleCancelSingle(id: string) {
    activeControllers.get(id)?.abort();
  }

  function handleRemove(id: string) {
    activeControllers.get(id)?.abort();
    updateStore({ files: videoState.files.filter((f) => f.id !== id) });
  }

  function handleClear() {
    for (const c of activeControllers.values()) c.abort();
    activeControllers.clear();
    updateStore({ files: [] });
  }
</script>

<div class="tool-wrap cz-tool-view">
  <CompressHubHeader
    activeRoute="compress/video"
    title="Video Compressor"
    description="Browser-native video compression via WebCodecs + Mediabunny with seamless FFmpeg.wasm fallback. Processes entirely within this browser tab."
    icon="video"
  />

  <div class="cz-tool-settings-bar">
    <div class="cz-setting-item">
      <label class="cz-setting-label" for="vid-codec">Codec</label>
      <select
        id="vid-codec"
        class="cz-select"
        value={videoState.codec}
        onchange={(e) => updateStore({ codec: (e.target as HTMLSelectElement).value as VideoCodec })}
      >
        <option value="h264">H.264 (MP4, Universal)</option>
        <option value="h265">H.265 / HEVC (MP4, High efficiency)</option>
        <option value="vp9">VP9 (WebM)</option>
        <option value="av1">AV1 (MP4/WebM, Next-gen)</option>
      </select>
      <span class="cz-hint" aria-live="polite">{activeCodecBadge}</span>
    </div>

    <div class="cz-setting-item">
      <QualityControl
        label={`Quality (CRF ${videoCrfFromQuality(videoState.crfQuality)})`}
        value={videoState.crfQuality}
        min={25}
        max={100}
        step={1}
        unit="%"
        presets={[
          { label: "Small (55%)", value: 55 },
          { label: "Balanced (75%)", value: 75 },
          { label: "Crisp (88%)", value: 88 },
          { label: "Near-Lossless", value: 96 },
        ]}
        onChange={(v) => updateStore({ crfQuality: v })}
      />
    </div>

    <div class="cz-setting-item">
      <label class="cz-setting-label" for="vid-preset">Speed</label>
      <select
        id="vid-preset"
        class="cz-select"
        value={videoState.preset}
        onchange={(e) => updateStore({ preset: (e.target as HTMLSelectElement).value as any })}
      >
        <option value="auto">Auto (Device default)</option>
        <option value="ultrafast">Ultrafast</option>
        <option value="fast">Fast</option>
        <option value="medium">Medium</option>
        <option value="slow">Slow</option>
      </select>
    </div>

    <div class="cz-setting-item">
      <label class="cz-setting-label" for="vid-res">Resolution</label>
      <select
        id="vid-res"
        class="cz-select"
        value={videoState.maxWidth}
        onchange={(e) => updateStore({ maxWidth: Number((e.target as HTMLSelectElement).value) })}
      >
        <option value="0">Original (No downscale)</option>
        <option value="1920">1080p (Max 1920px)</option>
        <option value="1280">720p (Max 1280px)</option>
        <option value="854">480p (Max 854px)</option>
      </select>
    </div>

    <button
      type="button"
      class="cz-btn cz-btn-ghost cz-btn-sm"
      aria-expanded={showAdvanced}
      onclick={() => (showAdvanced = !showAdvanced)}
    >
      {showAdvanced ? "Hide Advanced" : "Advanced Options"}
    </button>

    <div class="cz-setting-item">
      <ConcurrencyControl compact />
    </div>
  </div>

  {#if showAdvanced}
    <div class="cz-tool-settings-bar cz-video-adv">
      <div class="cz-setting-item">
        <label class="cz-setting-label" for="vid-mode">Rate Control</label>
        <select
          id="vid-mode"
          class="cz-select"
          value={videoState.mode}
          onchange={(e) => {
            const nextMode = (e.target as HTMLSelectElement).value as VideoState["mode"];
            updateStore({
              mode: nextMode,
              ...(nextMode === "targetSize" && !(videoState.targetSizeMB > 0)
                ? { targetSizeMB: 10 }
                : {}),
            });
          }}
        >
          <option value="crf">Constant Quality (CRF)</option>
          <option value="bitrate">Target Bitrate (kbps)</option>
          <option value="targetSize">Target File Size (MB)</option>
        </select>
      </div>

      {#if videoState.mode === "bitrate"}
        <div class="cz-setting-item">
          <label class="cz-setting-label" for="vid-bitrate">Bitrate (kbps)</label>
          <input
            id="vid-bitrate"
            type="number"
            min="200"
            step="100"
            class="cz-input-sm"
            value={videoState.bitrate}
            oninput={(e) => updateStore({ bitrate: Math.max(200, Number((e.target as HTMLInputElement).value) || 2000) })}
          />
        </div>
      {:else if videoState.mode === "targetSize"}
        <div class="cz-setting-item">
          <label class="cz-setting-label" for="vid-target-mb">Target (MB)</label>
          <input
            id="vid-target-mb"
            type="number"
            min="1"
            step="1"
            class="cz-input-sm"
            value={videoState.targetSizeMB || 10}
            oninput={(e) => updateStore({ targetSizeMB: Math.max(1, Number((e.target as HTMLInputElement).value) || 10) })}
          />
        </div>
      {/if}

      <div class="cz-setting-item">
        <label class="cz-setting-label" for="vid-fps">FPS Cap</label>
        <select
          id="vid-fps"
          class="cz-select"
          value={String(videoState.fps)}
          onchange={(e) => updateStore({ fps: Number((e.target as HTMLSelectElement).value) })}
        >
          <option value="0">Native</option>
          <option value="60">60 fps</option>
          <option value="30">30 fps</option>
          <option value="24">24 fps</option>
        </select>
      </div>

      <div class="cz-setting-item">
        <label class="cz-setting-label" for="vid-aud-tracks">Audio Tracks</label>
        <select
          id="vid-aud-tracks"
          class="cz-select"
          value={videoState.audioTrackMode}
          onchange={(e) => updateStore({ audioTrackMode: (e.target as HTMLSelectElement).value as "first" | "all" })}
        >
          <option value="first">First track</option>
          <option value="all">Keep all (.mkv)</option>
        </select>
      </div>

      <div class="cz-setting-item">
        <label class="cz-setting-label" for="vid-subs">Subtitles</label>
        <select
          id="vid-subs"
          class="cz-select"
          value={videoState.subtitleMode}
          onchange={(e) => updateStore({ subtitleMode: (e.target as HTMLSelectElement).value as "none" | "all" })}
        >
          <option value="none">None</option>
          <option value="all">Passthrough (.mkv)</option>
        </select>
      </div>

      <label class="cz-checkbox-label">
        <input
          type="checkbox"
          checked={videoState.twoPass}
          onchange={(e) => updateStore({ twoPass: (e.target as HTMLInputElement).checked })}
        />
        <span>Two-pass</span>
      </label>
      <label class="cz-checkbox-label">
        <input
          type="checkbox"
          checked={videoState.tenBit}
          onchange={(e) => updateStore({ tenBit: (e.target as HTMLInputElement).checked })}
        />
        <span>10-bit</span>
      </label>
      <label class="cz-checkbox-label">
        <input
          type="checkbox"
          checked={videoState.proxy}
          onchange={(e) => updateStore({ proxy: (e.target as HTMLInputElement).checked })}
        />
        <span>Edit proxy</span>
      </label>
      <div class="cz-setting-item">
        <label class="cz-setting-label" for="vid-trim-start">Trim Start (sec)</label>
        <input
          id="vid-trim-start"
          type="number"
          min="0"
          step="0.5"
          placeholder="0"
          class="cz-input-sm"
          value={videoState.trimStartSec ?? ""}
          oninput={(e) => {
            const raw = (e.target as HTMLInputElement).value.trim();
            updateStore({ trimStartSec: raw === "" ? undefined : Math.max(0, Number(raw) || 0) });
          }}
        />
      </div>

      <div class="cz-setting-item">
        <label class="cz-setting-label" for="vid-trim-end">Trim End (sec)</label>
        <input
          id="vid-trim-end"
          type="number"
          min="0"
          step="0.5"
          placeholder="End"
          class="cz-input-sm"
          value={videoState.trimEndSec ?? ""}
          oninput={(e) => {
            const raw = (e.target as HTMLInputElement).value.trim();
            updateStore({ trimEndSec: raw === "" ? undefined : Math.max(0, Number(raw) || 0) });
          }}
        />
      </div>

      <label class="cz-checkbox-label">
        <input
          type="checkbox"
          checked={videoState.muteAudio ?? false}
          onchange={(e) => updateStore({ muteAudio: (e.target as HTMLInputElement).checked })}
        />
        <span>Mute audio</span>
      </label>

      <label class="cz-checkbox-label">
        <input
          type="checkbox"
          checked={videoState.audioPassthrough}
          onchange={(e) => updateStore({ audioPassthrough: (e.target as HTMLInputElement).checked })}
        />
        <span>Copy audio</span>
      </label>
    </div>
  {/if}

  <BrowserCapabilityNotice tool="video" />
  <FileDropzone
    accept="video/*"
    icon="video"
    title="Drop video files here"
    subtitle="MP4, WebM, MOV, MKV, AVI"
    hasFiles={videoState.files.length > 0}
    onFiles={handleFilesAdded}
  />

  <WarningBanner warnings={queueWarnings} />

  {#if videoState.files.length > 0}
    <FileQueue
      files={videoState.files}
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
  .cz-input-sm {
    width: 88px;
    padding: 0.38rem 0.6rem;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface2);
    color: var(--text);
    font-size: 0.84rem;
  }
  .cz-checkbox-label {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.84rem;
    color: var(--text-2);
    cursor: pointer;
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
    flex-wrap: wrap;
    align-items: center;
    gap: 0.6rem;
    min-width: 0;
    max-width: 100%;
  }
  .cz-hint {
    font-size: 0.78rem;
    color: var(--text-3);
    min-width: 0;
    max-width: 100%;
    overflow-wrap: anywhere;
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
  }
</style>
