<script lang="ts">
  import { onMount } from "svelte";
  import StudioShell from "../components/StudioShell.svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import MacIcon from "../components/MacIcon.svelte";
  import { STUDIO_LABS_HUB_TOOLS } from "../lib/studioHub";
  import {
    estimateJpegExifApp1Bytes,
    inspectImageMetadata,
    MAX_JPEG_EXIF_APP1_BYTES,
    MAX_JPEG_EXIF_FIELD_CHARS,
    stripImageMetadataLossless,
    updateJpegExifTags,
    type ImageMetadataReport,
  } from "../lib/exif";
  import { downloadBatch } from "../lib/batchDownload";
  import { runBatch } from "../lib/batch";
  import { resolvedConcurrency } from "../lib/settings";
  import { formatBytes, uid } from "../lib/types";
  import { consumeStagedUniversalFile, currentRoute, stagedUniversalFile } from "../store";
  import { navigate } from "../router";
  import { toast } from "../toast";

  interface ExifQueueItem {
    id: string;
    file: File;
    name: string;
    size: number;
    report: ImageMetadataReport | null;
    sourceTags?: Record<string, string>;
    error?: string;
    cleanedBlob?: Blob;
    strippedSegments?: string[];
  }

  let items = $state<ExifQueueItem[]>([]);
  let selectedId = $state<string | null>(null);
  let stripIcc = $state(false);
  let isBusy = $state(false);

  let patchArtist = $state("");
  let patchCopyright = $state("");
  let patchDescription = $state("");
  let patchSoftware = $state("");

  const selectedItem = $derived(items.find((i) => i.id === selectedId) ?? items[0] ?? null);
  const estimatedApp1Bytes = $derived(
    selectedItem?.report?.format === "jpeg"
      ? estimateJpegExifApp1Bytes(selectedItem.sourceTags ?? selectedItem.report.tags, {
          artist: patchArtist,
          copyright: patchCopyright,
          description: patchDescription,
          software: patchSoftware,
        })
      : 0,
  );
  const exifOverLimit = $derived(estimatedApp1Bytes > MAX_JPEG_EXIF_APP1_BYTES);

  async function addFiles(files: File[]) {
    if (!files.length) return;
    const added: Array<ExifQueueItem | null> = new Array(files.length).fill(null);
    await runBatch(
      files,
      async (file, i) => {
        const id = uid();
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const report = inspectImageMetadata(bytes, file.type);
          added[i] = { id, file, name: file.name, size: file.size, report, sourceTags: report.tags };
        } catch (err) {
          added[i] = {
            id,
            file,
            name: file.name,
            size: file.size,
            report: null,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
      resolvedConcurrency(),
      (file) => ({ kind: "image", label: `exif-${file.name}`, bytes: file.size }),
    );
    const validAdded = added.filter((x): x is ExifQueueItem => x !== null);
    items = [...items, ...validAdded];
    if (!selectedId) {
      const firstWithReport = validAdded.find((x) => x.report) ?? validAdded[0];
      if (firstWithReport) selectItem(firstWithReport.id, firstWithReport.report);
    }
  }

  function selectItem(id: string, reportOverride?: ImageMetadataReport | null) {
    selectedId = id;
    const item = items.find((i) => i.id === id);
    const rep = reportOverride ?? item?.report;
    patchArtist = rep?.tags.Artist ?? "";
    patchCopyright = rep?.tags.Copyright ?? "";
    patchDescription = rep?.tags.ImageDescription ?? "";
    patchSoftware = rep?.tags.Software ?? "";
  }

  function applyStaged() {
    const staged = consumeStagedUniversalFile("image/exif");
    const stagedList = staged?.files?.length ? staged.files : staged?.file ? [staged.file] : [];
    if (stagedList.length > 0) {
      const images = stagedList.filter(
        (f) => f.type.startsWith("image/") || /\.(jpe?g|png|webp|tiff?|heic|heif)$/i.test(f.name),
      );
      if (images.length > 0) void addFiles(images);
    }
  }

  onMount(() => {
    applyStaged();
  });

  $effect(() => {
    const unsubRoute = currentRoute.subscribe((r) => {
      if (r === "image/exif") applyStaged();
    });
    const unsubStaged = stagedUniversalFile.subscribe((s) => {
      if (s && currentRoute.get() === "image/exif") applyStaged();
    });
    return () => {
      unsubRoute();
      unsubStaged();
    };
  });

  async function stripAllFiles() {
    if (!items.length || isBusy) return;
    isBusy = true;
    const stripIccSnapshot = stripIcc;
    const snapshot = [...items];
    let ok = 0;
    try {
      const next: Array<ExifQueueItem | null> = new Array(snapshot.length).fill(null);
      await runBatch(
        snapshot,
        async (item, i) => {
          try {
            const raw = new Uint8Array(await item.file.arrayBuffer());
            const res = stripImageMetadataLossless(raw, item.file.type, { stripIcc: stripIccSnapshot });
            const cleanedBlob = new Blob([res.bytes as BlobPart], {
              type: item.file.type || "application/octet-stream",
            });
            const refreshed = inspectImageMetadata(res.bytes, item.file.type);
            next[i] = {
              ...item,
              report: refreshed,
              cleanedBlob,
              strippedSegments: res.strippedSegments,
              error: undefined,
            };
            ok++;
          } catch (err) {
            next[i] = {
              ...item,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        },
        resolvedConcurrency(),
        (item) => ({ kind: "image", label: `strip-${item.name}`, bytes: item.size }),
      );
      items = next.filter((x): x is ExifQueueItem => x !== null);
      toast(`Losslessly stripped metadata from ${ok} file(s)`, "success");
    } finally {
      isBusy = false;
    }
  }

  async function saveEditedTags() {
    const target = selectedItem;
    if (!target || target.report?.format !== "jpeg" || isBusy) return;
    if (exifOverLimit) {
      toast(
        `EXIF metadata exceeds the maximum JPEG APP1 segment size (65,535 bytes; got ${estimatedApp1Bytes.toLocaleString()} bytes). Shorten text fields and try again.`,
        "error",
      );
      return;
    }
    isBusy = true;
    try {
      const raw = new Uint8Array(await target.file.arrayBuffer());
      const updated = updateJpegExifTags(raw, {
        artist: patchArtist,
        copyright: patchCopyright,
        description: patchDescription,
        software: patchSoftware,
      });
      const blob = new Blob([updated as BlobPart], { type: "image/jpeg" });
      const refreshed = inspectImageMetadata(updated, "image/jpeg");
      items = items.map((it) =>
        it.id === target.id
          ? { ...it, report: refreshed, cleanedBlob: blob, strippedSegments: ["Updated EXIF"] }
          : it,
      );
      toast(`Updated JPEG EXIF tags on ${target.name}`, "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to update EXIF", "error");
    } finally {
      isBusy = false;
    }
  }

  async function downloadAllCleaned() {
    const ready = items
      .filter((i) => i.cleanedBlob)
      .map((i) => ({ name: i.name, blob: i.cleanedBlob! }));
    if (!ready.length) return;
    await downloadBatch(ready, "compressz-clean-exif.zip");
  }

  const MAX_EXIF_DISPLAY_CHARS = 4_096;
  const formatTagDisplay = (value: string): string =>
    value.length > MAX_EXIF_DISPLAY_CHARS
      ? `${value.slice(0, MAX_EXIF_DISPLAY_CHARS)}… (${value.length.toLocaleString()} chars)`
      : value;

  function downloadSingle(item: ExifQueueItem) {
    if (!item.cleanedBlob) return;
    void downloadBatch([{ name: item.name, blob: item.cleanedBlob }], item.name);
  }
</script>

<StudioShell
  title="EXIF & Metadata Lab"
  description="Inspect EXIF, GPS, IPTC, and XMP tags, edit JPEG metadata, or strip privacy identifiers losslessly without re-encoding pixels."
  icon="metadata"
  tools={STUDIO_LABS_HUB_TOOLS}
  activeToolId="image/exif"
  onSelectTool={(id) => navigate(id)}
  statusText={items.length ? `${items.length} file(s) queued` : "Drop JPEG, PNG, or WebP"}
  layout="single"
>
  {#snippet toolbarActions()}
    <label class="cz-opt-group cz-svg-toggle">
      <input type="checkbox" bind:checked={stripIcc} />
      <span class="cz-opt-label">Strip ICC</span>
    </label>
    <button
      type="button"
      class="cz-btn cz-btn-primary cz-btn-sm cz-btn-pill"
      disabled={!items.length || isBusy}
      onclick={stripAllFiles}
    >
      {isBusy ? "Processing…" : "Strip Metadata Losslessly"}
    </button>
    {#if items.some((i) => i.cleanedBlob)}
      <button
        type="button"
        class="cz-btn cz-btn-ghost cz-btn-sm cz-btn-pill"
        onclick={downloadAllCleaned}
      >
        <MacIcon name="download" size={14} />
        <span>Download Clean</span>
      </button>
    {/if}
    {#if items.length > 0}
      <button
        type="button"
        class="cz-btn cz-btn-ghost cz-btn-sm"
        onclick={() => {
          items = [];
          selectedId = null;
        }}
      >
        Clear
      </button>
    {/if}
  {/snippet}

  <FileDropzone
    accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
    icon="tag"
    title="Drop JPEG, PNG, or WebP images to inspect or strip EXIF"
    subtitle="Lossless container editing — compressed pixel streams stay untouched"
    hasFiles={items.length > 0}
    onFiles={addFiles}
  />

  {#if items.length > 0}
    <div class="cz-exif-grid">
      <div class="cz-card cz-exif-list" role="list" aria-label="Queued images">
        {#each items as item (item.id)}
          <button
            type="button"
            class="cz-exif-row {selectedItem?.id === item.id ? 'is-selected' : ''}"
            onclick={() => selectItem(item.id)}
          >
            <div class="cz-exif-row-main">
              <strong class="cz-exif-name">{item.name}</strong>
              <span class="cz-exif-meta">
                {formatBytes(item.size)}
                {#if item.cleanedBlob}
                  → {formatBytes(item.cleanedBlob.size)}
                {/if}
              </span>
            </div>
            <div class="cz-exif-badges">
              {#if item.report?.hasGps}
                <span class="cz-status-pill is-warn">GPS</span>
              {/if}
              {#if item.report?.hasExif}
                <span class="cz-status-pill">EXIF</span>
              {:else if item.report && !item.error}
                <span class="cz-status-pill is-ok">Clean</span>
              {/if}
              {#if item.cleanedBlob}
                <span
                  class="cz-btn cz-btn-ghost cz-btn-sm"
                  role="button"
                  tabindex="0"
                  onclick={(e) => {
                    e.stopPropagation();
                    downloadSingle(item);
                  }}
                  onkeydown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      e.stopPropagation();
                      downloadSingle(item);
                    }
                  }}
                >
                  Save
                </span>
              {/if}
            </div>
          </button>
        {/each}
      </div>

      {#if selectedItem}
        <div class="cz-card cz-exif-detail">
          <h3>{selectedItem.name}</h3>
          {#if selectedItem.error}
            <p class="cz-error-text">{selectedItem.error}</p>
          {:else if selectedItem.report}
            <div class="cz-exif-flags">
              <span>Format: <strong>{selectedItem.report.format.toUpperCase()}</strong></span>
              <span>GPS: <strong>{selectedItem.report.hasGps ? "Present" : "None"}</strong></span>
              <span>EXIF: <strong>{selectedItem.report.hasExif ? "Yes" : "No"}</strong></span>
              <span>XMP/IPTC: <strong>{selectedItem.report.hasXmp || selectedItem.report.hasIptc ? "Yes" : "No"}</strong></span>
            </div>

            {#if selectedItem.strippedSegments?.length}
              <p class="cz-muted-note">
                Updated / stripped: {selectedItem.strippedSegments.join(", ")}
              </p>
            {/if}

            {#if Object.keys(selectedItem.report.tags).length > 0}
              <table class="cz-exif-table">
                <thead>
                  <tr><th>Tag</th><th>Value</th></tr>
                </thead>
                <tbody>
                  {#each Object.entries(selectedItem.report.tags) as [k, v]}
                    <tr>
                      <td class="cz-mono">{k}</td>
                      <td>{formatTagDisplay(v)}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            {:else}
              <p class="cz-muted-note">No EXIF, GPS, or text metadata tags detected in this file.</p>
            {/if}

            {#if selectedItem.report.format === "jpeg"}
              <div class="cz-exif-edit-box">
                <h4>Edit JPEG EXIF Tags (Lossless)</h4>
                <div class="cz-exif-form">
                  <label>
                    <span>Artist</span>
                    <input type="text" class="cz-input" maxlength={MAX_JPEG_EXIF_FIELD_CHARS} bind:value={patchArtist} placeholder="Author / Photographer" />
                  </label>
                  <label>
                    <span>Copyright</span>
                    <input type="text" class="cz-input" maxlength={MAX_JPEG_EXIF_FIELD_CHARS} bind:value={patchCopyright} placeholder="© 2026" />
                  </label>
                  <label>
                    <span>Description</span>
                    <input type="text" class="cz-input" maxlength={MAX_JPEG_EXIF_FIELD_CHARS} bind:value={patchDescription} placeholder="Caption" />
                  </label>
                  <label>
                    <span>Software</span>
                    <input type="text" class="cz-input" maxlength={MAX_JPEG_EXIF_FIELD_CHARS} bind:value={patchSoftware} placeholder="Editor" />
                  </label>
                </div>
                {#if exifOverLimit}
                  <p class="cz-muted-note" role="alert">
                    Combined EXIF metadata is {estimatedApp1Bytes.toLocaleString()} bytes (JPEG APP1 limit is {MAX_JPEG_EXIF_APP1_BYTES.toLocaleString()} bytes). Shorten text fields before applying.
                  </p>
                {/if}
                <button
                  type="button"
                  class="cz-btn cz-btn-primary cz-btn-sm cz-btn-pill"
                  disabled={isBusy || exifOverLimit}
                  onclick={saveEditedTags}
                >
                  Apply JPEG Tags
                </button>
              </div>
            {/if}
          {/if}
        </div>
      {/if}
    </div>
  {/if}

  {#snippet bottomDock()}
    <button
      type="button"
      class="cz-btn cz-btn-primary cz-btn-sm"
      disabled={!items.length || isBusy}
      onclick={stripAllFiles}
    >
      {isBusy ? "Processing…" : "Strip EXIF"}
    </button>
    {#if items.some((i) => i.cleanedBlob)}
      <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" onclick={downloadAllCleaned}>
        Download Clean
      </button>
    {/if}
  {/snippet}
</StudioShell>

<style>
  .cz-exif-grid {
    display: grid;
    grid-template-columns: minmax(260px, 1fr) minmax(320px, 1.5fr);
    gap: 1rem;
    margin-top: 1rem;
  }
  @media (max-width: 820px) {
    .cz-exif-grid {
      grid-template-columns: 1fr;
    }
  }
  .cz-exif-list {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    padding: 0.75rem;
  }
  .cz-exif-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.65rem;
    padding: 0.65rem 0.75rem;
    border-radius: var(--r, 10px);
    border: 1px solid var(--border);
    background: var(--surface2);
    color: var(--text);
    text-align: left;
    cursor: pointer;
  }
  .cz-exif-row.is-selected {
    border-color: var(--accent);
    background: var(--surface);
  }
  .cz-exif-row-main {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }
  .cz-exif-name {
    font-size: 0.85rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cz-exif-meta {
    font-size: 0.75rem;
    font-family: var(--mono);
    color: var(--text-3);
  }
  .cz-exif-badges {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    flex-shrink: 0;
  }
  .cz-exif-detail {
    padding: 1rem 1.2rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .cz-exif-detail h3 {
    margin: 0;
    font-size: 1rem;
    overflow-wrap: break-word;
  }
  .cz-exif-flags {
    display: flex;
    flex-wrap: wrap;
    gap: 0.85rem;
    font-size: 0.8rem;
    color: var(--text-2);
  }
  .cz-exif-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.82rem;
  }
  .cz-exif-table th,
  .cz-exif-table td {
    padding: 0.45rem 0.5rem;
    border-bottom: 1px solid var(--border);
    text-align: left;
    word-break: break-word;
  }
  .cz-mono {
    font-family: var(--mono);
    color: var(--text-2);
  }
  .cz-exif-edit-box {
    margin-top: 0.5rem;
    padding-top: 0.85rem;
    border-top: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .cz-exif-edit-box h4 {
    margin: 0;
    font-size: 0.88rem;
  }
  .cz-exif-form {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 0.6rem;
  }
  .cz-exif-form label {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    font-size: 0.76rem;
    color: var(--text-2);
  }
  .cz-input {
    padding: 0.45rem 0.65rem;
    border-radius: var(--r, 8px);
    border: 1px solid var(--border);
    background: var(--bg2);
    color: var(--text);
    font-size: 0.84rem;
  }
  .cz-muted-note {
    margin: 0;
    font-size: 0.82rem;
    color: var(--text-3);
  }
  .cz-error-text {
    color: var(--danger, #dc2626);
    font-size: 0.85rem;
  }
</style>
