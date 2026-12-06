<script lang="ts">
  import { onMount } from "svelte";
  import HubHeader from "../components/HubHeader.svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import MacIcon from "../components/MacIcon.svelte";
  import { previewBatchRename, type RenameCaseTransform } from "../lib/batchRename";
  import { computeHashes, compareHash, HASH_ALGO_LABELS, type HashAlgoId } from "../lib/hashTools";
  import { bytesToDataUri, decodeBase64Payload } from "../lib/base64Tools";
  import { downloadBatch } from "../lib/batchDownload";
  import { extensionForMime, formatBytes } from "../lib/types";
  import { navigate } from "../router";
  import { toast } from "../toast";

  const TOOLS = [
    { id: "compress/images", name: "Compress Images", icon: "image", desc: "WebP, AVIF, JXL & more" },
    { id: "image/exif", name: "EXIF & Metadata", icon: "metadata", desc: "Lossless inspect & strip" },
    { id: "tools/compare", name: "Compare Pro", icon: "compare", desc: "SSIM, PSNR & Pixel Diff" },
    { id: "tools/barcodes", name: "QR & Barcodes", icon: "qr", desc: "Scan & generate 13 codes" },
    { id: "tools/utilities", name: "Batch & Hash Tools", icon: "tools", desc: "Rename, Hashes, Base64" },
  ];

  type UtilityTab = "rename" | "hash" | "base64";
  let activeTab = $state<UtilityTab>("rename");

  function syncTabFromUrl() {
    if (typeof location === "undefined") return;
    const t = new URLSearchParams(location.search).get("tab");
    if (t === "hash" || t === "base64" || t === "rename") {
      activeTab = t;
    }
  }

  onMount(syncTabFromUrl);

  // ── Batch Rename ───────────────────────────────────────────────────
  let renameFiles = $state<File[]>([]);
  let renamePattern = $state("{name}_{n:03}.{ext}");
  let renameCase = $state<RenameCaseTransform>("none");

  const renamePreviews = $derived(
    previewBatchRename(
      renameFiles.map((f) => ({ originalName: f.name, size: f.size })),
      renamePattern,
      { caseTransform: renameCase },
    ),
  );

  async function downloadRenamedZip() {
    if (!renameFiles.length) return;
    const items = renameFiles.map((f, idx) => ({
      name: renamePreviews[idx].renamed,
      blob: f,
    }));
    await downloadBatch(items, "compressz-renamed.zip");
    toast(`Packaged ${items.length} renamed file(s)`, "success");
  }

  // ── Checksum & Hash Suite ──────────────────────────────────────────
  const ALL_ALGOS: HashAlgoId[] = [
    "sha256",
    "sha512",
    "blake3",
    "blake2b",
    "sha3_256",
    "md5",
    "sha1",
    "crc32",
  ];
  let hashInputText = $state("");
  let hashFileName = $state<string | null>(null);
  let hashResults = $state<Partial<Record<HashAlgoId, string>>>({});
  let expectedHash = $state("");

  const hashMatch = $derived.by(() => {
    const exp = expectedHash.trim();
    if (!exp) return null;
    return Object.entries(hashResults).find(([, val]) => val && compareHash(val, exp))?.[0] ?? false;
  });

  async function runHashBytes(bytes: Uint8Array, label: string | null) {
    hashFileName = label;
    hashResults = await computeHashes(bytes, ALL_ALGOS);
  }

  async function handleHashFile(files: File[]) {
    if (!files.length) return;
    const buf = new Uint8Array(await files[0].arrayBuffer());
    await runHashBytes(buf, `${files[0].name} (${formatBytes(files[0].size)})`);
  }

  // ── Base64 Studio ──────────────────────────────────────────────────
  let base64Text = $state("");
  let decodedMime = $state("");
  let decodedBytes = $state<Uint8Array | null>(null);

  async function handleEncodeFileToBase64(files: File[]) {
    if (!files.length) return;
    const f = files[0];
    const bytes = new Uint8Array(await f.arrayBuffer());
    base64Text = bytesToDataUri(bytes, f.type || "application/octet-stream");
    decodedBytes = bytes;
    decodedMime = f.type || "application/octet-stream";
    toast(`Encoded ${f.name} to Data URI`, "success");
  }

  function handleDecodeBase64() {
    try {
      const res = decodeBase64Payload(base64Text);
      decodedBytes = res.bytes;
      decodedMime = res.mime;
      toast(`Decoded ${formatBytes(res.bytes.length)} (${res.mime})`, "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Invalid Base64 input", "error");
    }
  }

  function downloadDecodedBase64() {
    if (!decodedBytes) return;
    const ext = extensionForMime(decodedMime) ?? "bin";
    const blob = new Blob([decodedBytes as BlobPart], { type: decodedMime || "application/octet-stream" });
    void downloadBatch([{ name: `decoded.${ext}`, blob }], `decoded.${ext}`);
  }
</script>

<div class="cz-page">
  <HubHeader
    title="Batch, Hash & Base64 Utilities"
    description="Pattern-based batch file renamer, multi-algorithm checksum calculator & verifier, and Base64 / Data URI encoder-decoder."
    icon="tools"
    tools={TOOLS}
    activeToolId="tools/utilities"
    onSelectTool={(id) => navigate(id)}
  />

  <div class="cz-options-pill-bar">
    <div class="cz-segmented-track" role="tablist" aria-label="Utility tool">
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === "rename"}
        class="cz-segmented-item {activeTab === 'rename' ? 'is-active' : ''}"
        onclick={() => (activeTab = "rename")}
      >
        Batch Rename
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === "hash"}
        class="cz-segmented-item {activeTab === 'hash' ? 'is-active' : ''}"
        onclick={() => (activeTab = "hash")}
      >
        Checksums & Hashes
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === "base64"}
        class="cz-segmented-item {activeTab === 'base64' ? 'is-active' : ''}"
        onclick={() => (activeTab = "base64")}
      >
        Base64 / Data URI
      </button>
    </div>
  </div>

  {#if activeTab === "rename"}
    <div class="cz-card cz-util-card">
      <div class="cz-util-row">
        <label class="cz-util-field">
          <span>Pattern (tokens: <code>{"{name}"}</code>, <code>{"{ext}"}</code>, <code>{"{n:03}"}</code>, <code>{"{date}"}</code>, <code>{"{size}"}</code>, <code>{"{rand:6}"}</code>)</span>
          <input class="cz-input" bind:value={renamePattern} />
        </label>
        <label class="cz-util-field-sm">
          <span>Case</span>
          <select class="cz-select-pill" bind:value={renameCase}>
            <option value="none">Original</option>
            <option value="lower">lowercase</option>
            <option value="upper">UPPERCASE</option>
            <option value="kebab">kebab-case</option>
            <option value="snake">snake_case</option>
          </select>
        </label>
        <button
          type="button"
          class="cz-btn cz-btn-primary cz-btn-sm cz-btn-pill"
          disabled={!renameFiles.length}
          onclick={downloadRenamedZip}
        >
          <MacIcon name="download" size={13} />
          <span>Download Renamed</span>
        </button>
      </div>

      <FileDropzone
        accept="*/*"
        icon="📝"
        title="Drop files to rename by pattern"
        subtitle="Collision-free live preview; exports cleanly as ZIP or single file"
        hasFiles={renameFiles.length > 0}
        onFiles={(files) => (renameFiles = [...renameFiles, ...files])}
      />

      {#if renamePreviews.length > 0}
        <table class="cz-util-table">
          <thead>
            <tr><th>Original</th><th>Renamed</th></tr>
          </thead>
          <tbody>
            {#each renamePreviews as row}
              <tr>
                <td>{row.originalName}</td>
                <td class="cz-mono">{row.renamed}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    </div>
  {:else if activeTab === "hash"}
    <div class="cz-card cz-util-card">
      <FileDropzone
        accept="*/*"
        icon="🔐"
        title="Drop any file to compute SHA-256, SHA-512, BLAKE3, BLAKE2b, SHA3, MD5, CRC-32"
        subtitle="Computed 100% locally via WebCrypto, WASM CRC-32 & @noble/hashes"
        hasFiles={Boolean(hashFileName)}
        onFiles={handleHashFile}
      />

      <div class="cz-util-row">
        <input
          class="cz-input"
          bind:value={hashInputText}
          placeholder="Or type/paste UTF-8 text to hash…"
        />
        <button
          type="button"
          class="cz-btn cz-btn-primary cz-btn-sm cz-btn-pill"
          onclick={() => runHashBytes(new TextEncoder().encode(hashInputText), "Text input")}
        >
          Hash Text
        </button>
      </div>

      <div class="cz-util-row">
        <input
          class="cz-input"
          bind:value={expectedHash}
          placeholder="Verify against expected checksum (paste hex digest)…"
        />
        {#if hashMatch !== null}
          <span class="cz-status-pill {hashMatch ? 'is-ok' : 'is-warn'}">
            {hashMatch ? `Matches ${HASH_ALGO_LABELS[hashMatch as HashAlgoId]}` : "No Match"}
          </span>
        {/if}
      </div>

      {#if Object.keys(hashResults).length > 0}
        <table class="cz-util-table">
          <thead>
            <tr><th>Algorithm</th><th>Digest ({hashFileName ?? "Input"})</th></tr>
          </thead>
          <tbody>
            {#each ALL_ALGOS as algo}
              {#if hashResults[algo]}
                <tr>
                  <td><strong>{HASH_ALGO_LABELS[algo]}</strong></td>
                  <td class="cz-mono">{hashResults[algo]}</td>
                </tr>
              {/if}
            {/each}
          </tbody>
        </table>
      {/if}
    </div>
  {:else}
    <div class="cz-card cz-util-card">
      <FileDropzone
        accept="*/*"
        icon="🧬"
        title="Drop an image or file to encode as Base64 / Data URI"
        subtitle="Or paste Base64 / Data URI text below to decode and preview"
        hasFiles={Boolean(base64Text)}
        onFiles={handleEncodeFileToBase64}
      />
      <textarea
        class="cz-textarea"
        rows="6"
        bind:value={base64Text}
        placeholder="Paste Base64 or data:image/png;base64,... here"
      ></textarea>
      <div class="cz-util-row">
        <button type="button" class="cz-btn cz-btn-primary cz-btn-sm cz-btn-pill" onclick={handleDecodeBase64}>
          Decode Base64
        </button>
        {#if base64Text}
          <button
            type="button"
            class="cz-btn cz-btn-ghost cz-btn-sm cz-btn-pill"
            onclick={() => {
              void navigator.clipboard?.writeText(base64Text);
              toast("Copied Base64 to clipboard", "success");
            }}
          >
            Copy Base64
          </button>
        {/if}
        {#if decodedBytes}
          <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm cz-btn-pill" onclick={downloadDecodedBase64}>
            <MacIcon name="download" size={13} />
            <span>Download ({decodedMime || "binary"}, {formatBytes(decodedBytes.length)})</span>
          </button>
        {/if}
      </div>
    </div>
  {/if}
</div>

<style>
  .cz-util-card {
    padding: 1rem 1.2rem;
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
    margin-top: 0.85rem;
  }
  .cz-util-row {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 0.65rem;
  }
  .cz-util-field {
    flex: 1 1 280px;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    font-size: 0.78rem;
    color: var(--text-2);
  }
  .cz-util-field-sm {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    font-size: 0.78rem;
    color: var(--text-2);
  }
  .cz-input,
  .cz-textarea {
    width: 100%;
    padding: 0.5rem 0.7rem;
    border-radius: var(--r, 8px);
    border: 1px solid var(--border);
    background: var(--bg2);
    color: var(--text);
    font-size: 0.84rem;
    font-family: var(--mono);
  }
  .cz-util-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.82rem;
  }
  .cz-util-table th,
  .cz-util-table td {
    padding: 0.45rem 0.55rem;
    border-bottom: 1px solid var(--border);
    text-align: left;
    word-break: break-all;
  }
  .cz-mono {
    font-family: var(--mono);
  }
</style>
