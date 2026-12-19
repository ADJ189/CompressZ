<script lang="ts">
  import { onMount } from "svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import FileQueue from "../components/FileQueue.svelte";
  import { audioStore, type AudioState, consumeStagedUniversalFile, currentRoute, stagedUniversalFile } from "../store";
  import { compressAudio } from "../lib/compressAudio";
  import { audioOptions } from "../lib/options";
  import { runScheduled } from "../lib/resourceManager";
import { entryError } from "../lib/engineError";
  import { uid, type FileEntry, type AudioFormat, outputFilename } from "../lib/types";
  import { downloadBatch } from "../lib/batchDownload";
  import { runBatch } from "../lib/batch";
  import CompressHubHeader from "../components/CompressHubHeader.svelte";
  import QualityControl from "../components/QualityControl.svelte";
  import BrowserCapabilityNotice from "../components/BrowserCapabilityNotice.svelte";
  import { getSettings, resolvedConcurrency } from "../lib/settings";
  import { getToolPreference, saveToolPreference } from "../lib/toolPreferences";
  import { toast } from "../toast";

  let audioState = $state<AudioState>(audioStore.get());
  let isBusy = $state(false);

  $effect(() => {
    const unsub = audioStore.subscribe((val) => {
      audioState = val;
    });
    return unsub;
  });

  function updateStore(patch: Partial<AudioState>) {
    audioStore.update((curr) => {
      const next = { ...curr, ...patch };
      if ((patch.bitrate !== undefined || patch.fmt !== undefined) && getSettings().engines.rememberPerToolQuality) {
        saveToolPreference("audio", { audioBitrate: next.bitrate, audioFormat: next.fmt });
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
      type: "audio",
    }));
    updateStore({ files: [...audioState.files, ...newEntries] });
  }

  function applyStagedFile() {
    const staged = consumeStagedUniversalFile("compress/audio");
    const stagedList = staged?.files?.length ? staged.files : staged?.file ? [staged.file] : [];
    if (stagedList.length === 0) return;
    const audios = stagedList.filter(
      (f) =>
        f.type.startsWith("audio/") ||
        /\.(mp3|m4a|aac|ogg|opus|flac|wav|wma|aiff?)$/i.test(f.name),
    );
    if (audios.length < stagedList.length) {
      toast(
        `Skipped ${stagedList.length - audios.length} non-audio file(s).`,
        audios.length > 0 ? "warn" : "error",
      );
    }
    if (audios.length > 0) {
      handleFilesAdded(audios);
    }
  }

  onMount(() => {
    if (getSettings().engines.rememberPerToolQuality) {
      const pref = getToolPreference("audio");
      if (pref) {
        const patch: Partial<AudioState> = {};
        if (typeof pref.audioBitrate === "number") patch.bitrate = pref.audioBitrate;
        if (
          pref.audioFormat === "mp3" ||
          pref.audioFormat === "aac" ||
          pref.audioFormat === "ogg" ||
          pref.audioFormat === "opus" ||
          pref.audioFormat === "flac" ||
          pref.audioFormat === "wav"
        ) {
          patch.fmt = pref.audioFormat;
        }
        if (Object.keys(patch).length > 0) updateStore(patch);
      }
    }
    applyStagedFile();
  });

  $effect(() => {
    const unsubRoute = currentRoute.subscribe((r) => {
      if (r === "compress/audio") {
        applyStagedFile();
      }
    });
    const unsubStaged = stagedUniversalFile.subscribe((item) => {
      if (item && currentRoute.get() === "compress/audio") {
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

    audioStore.update((curr) => ({
      ...curr,
      files: curr.files.map((f) =>
        f.id === entry.id ? { ...f, status: "compressing", error: undefined } : f,
      ),
    }));

    try {
      const options = audioOptions(audioStore.get());
      const res = await runScheduled(
        { kind: "audio", label: entry.name, bytes: entry.file.size },
        () => compressAudio(entry.file, options),
      );

      audioStore.update((curr) => ({
        ...curr,
        files: curr.files.map((f) =>
          f.id === entry.id
            ? {
                ...f,
                status: "done",
                compressedBlob: res.blob,
                compressedSize: res.blob.size,
                result: res,
              }
            : f,
        ),
      }));
      if (notify) toast(`Compressed ${entry.name}`, "success");
      return true;
    } catch (err) {
      console.error("[audioCompress] error:", err);
      const failure = entryError(err, "Audio compression failed");
      audioStore.update((curr) => ({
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
    }
  }

  async function handleCompressAll() {
    isBusy = true;
    let ok = 0;
    let fail = 0;
    try {
      const idleEntries = audioStore
        .get()
        .files.filter((f) => f.status === "idle" || f.status === "error");
      await runBatch(
        idleEntries,
        async (entry) => {
          if (await compressSingle(entry, false)) ok++;
          else fail++;
        },
        resolvedConcurrency(),
        { schedule: false },
      );
      if (ok > 0 && fail === 0) {
        toast(`Compressed ${ok} audio ${ok === 1 ? "file" : "files"}`, "success");
      } else if (ok > 0 && fail > 0) {
        toast(`Compressed ${ok} audio ${ok === 1 ? "file" : "files"} (${fail} failed)`, "warn");
      } else if (fail > 0) {
        toast(`${fail} audio ${fail === 1 ? "file" : "files"} failed to compress`, "error");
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
      fallbackExt: audioState.fmt,
    });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function handleDownloadAll() {
    const doneEntries = audioState.files.filter((f) => f.status === "done" && f.compressedBlob);
    const items = doneEntries.map((entry) => ({
      name: outputFilename(entry.name, entry.compressedBlob!, {
        suffix: "-compressed",
        fallbackExt: audioState.fmt,
      }),
      blob: entry.compressedBlob!,
    }));
    await downloadBatch(items, "audio-compressed.zip");
  }

  function handleRemove(id: string) {
    updateStore({ files: audioState.files.filter((f) => f.id !== id) });
  }

  function handleClear() {
    updateStore({ files: [] });
  }
</script>

<div class="tool-wrap cz-tool-view">
  <CompressHubHeader
    activeRoute="compress/audio"
    title="Audio Compressor"
    description="Optimize voice recordings, music tracks, and podcasts in your browser using FFmpeg.wasm."
    icon="audio"
  />

  <div class="cz-tool-settings-bar">
    <div class="cz-setting-item">
      <label class="cz-setting-label" for="aud-fmt">Format</label>
      <select
        id="aud-fmt"
        class="cz-select"
        value={audioState.fmt}
        onchange={(e) => updateStore({ fmt: (e.target as HTMLSelectElement).value as AudioFormat })}
      >
        <option value="mp3">MP3 (Universal)</option>
        <option value="aac">AAC (.m4a)</option>
        <option value="ogg">OGG Vorbis</option>
        <option value="opus">Opus (High efficiency)</option>
        <option value="flac">FLAC (Lossless)</option>
        <option value="wav">WAV (Uncompressed)</option>
      </select>
    </div>

    <div class="cz-setting-item">
      <QualityControl
        label="Bitrate"
        value={audioState.bitrate}
        min={64}
        max={320}
        step={32}
        unit=" kbps"
        presets={[
          { label: "Voice (64k)", value: 64 },
          { label: "Speech (96k)", value: 96 },
          { label: "Standard (128k)", value: 128 },
          { label: "Music (192k)", value: 192 },
          { label: "Max (320k)", value: 320 },
        ]}
        losslessNote={audioState.fmt === "flac" || audioState.fmt === "wav" ? "Lossless codec selected — bitrate is ignored." : ""}
        onChange={(v) => updateStore({ bitrate: v })}
      />
    </div>

    <div class="cz-setting-item">
      <label class="cz-setting-label" for="aud-rate">Sample Rate</label>
      <select
        id="aud-rate"
        class="cz-select"
        value={String(audioState.sampleRate)}
        onchange={(e) => updateStore({ sampleRate: Number((e.target as HTMLSelectElement).value) })}
      >
        <option value="0">Source (Auto)</option>
        <option value="44100">44.1 kHz</option>
        <option value="48000">48 kHz</option>
        <option value="22050">22.05 kHz (Voice)</option>
      </select>
    </div>

    <label class="cz-checkbox-label">
      <input
        type="checkbox"
        checked={audioState.stripMeta}
        onchange={(e) => updateStore({ stripMeta: (e.target as HTMLInputElement).checked })}
      />
      <span>Strip ID3 tags</span>
    </label>

    <label class="cz-checkbox-label">
      <input
        type="checkbox"
        checked={audioState.passthrough}
        onchange={(e) => updateStore({ passthrough: (e.target as HTMLInputElement).checked })}
      />
      <span>Stream copy (no re-encode)</span>
    </label>
  </div>

  <BrowserCapabilityNotice tool="audio" />
  <FileDropzone
    accept="audio/*"
    icon="audio"
    title="Drop audio files here"
    subtitle="MP3, AAC, OGG, Opus, FLAC, WAV, M4A"
    hasFiles={audioState.files.length > 0}
    onFiles={handleFilesAdded}
  />

  {#if audioState.files.length > 0}
    <FileQueue
      files={audioState.files}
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
  .cz-checkbox-label {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    font-size: 0.86rem;
    color: var(--text-2);
    cursor: pointer;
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
      min-height: 40px;
      font-size: 16px;
    }
  }
</style>
