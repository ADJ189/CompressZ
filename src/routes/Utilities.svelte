<script lang="ts">
  import { onMount } from "svelte";
  import StudioShell, { type StudioTabItem } from "../components/StudioShell.svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import MacIcon from "../components/MacIcon.svelte";
  import { STUDIO_LABS_HUB_TOOLS } from "../lib/studioHub";
  import { previewBatchRename, type RenameCaseTransform } from "../lib/batchRename";
  import { computeHashes, compareHash, HASH_ALGO_LABELS, type HashAlgoId } from "../lib/hashTools";
  import { bytesToDataUri, decodeBase64Payload } from "../lib/base64Tools";
  import {
    diffStructuredText,
    formatAndConvertStructuredData,
    type DataDiffReport,
    type DataFormat,
  } from "../lib/structuredData";
  import { downloadBatch } from "../lib/batchDownload";
  import { runBatch } from "../lib/batch";
  import { resolvedConcurrency } from "../lib/settings";
  import { extensionForMime, formatBytes } from "../lib/types";
  import { currentRouteUrl } from "../store";
  import { navigate } from "../router";
  import { copyTextWithToast, toast } from "../toast";

  const UTIL_TABS: readonly StudioTabItem[] = [
    { id: "rename", label: "Batch Rename" },
    { id: "hash", label: "Checksums & Hashes" },
    { id: "base64", label: "Base64 / Data URI" },
    { id: "data", label: "Data Format & Diff" },
  ];

  type UtilityTab = "rename" | "hash" | "base64" | "data";
  let activeTab = $state<UtilityTab>("rename");

  function syncTabFromUrl() {
    if (typeof location === "undefined") return;
    const t = new URLSearchParams(location.search).get("tab");
    if (t === "hash" || t === "base64" || t === "rename" || t === "data") {
      activeTab = t;
    }
  }

  onMount(() => {
    syncTabFromUrl();
    return currentRouteUrl.subscribe((r) => {
      if (r === "tools/utilities" || r.startsWith("tools/utilities?")) syncTabFromUrl();
    });
  });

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
  let batchHashRows = $state<Array<{ name: string; size: number; hashes: Partial<Record<HashAlgoId, string>> }>>([]);
  let expectedHash = $state("");

  const hashMatch = $derived.by(() => {
    const exp = expectedHash.trim();
    if (!exp) return null;
    return Object.entries(hashResults).find(([, val]) => val && compareHash(val, exp))?.[0] ?? false;
  });

  async function runHashBytes(bytes: Uint8Array, label: string | null) {
    hashFileName = label;
    batchHashRows = [];
    hashResults = await computeHashes(bytes, ALL_ALGOS);
  }

  async function handleHashFile(files: File[]) {
    if (!files.length) return;
    const rows: Array<{ name: string; size: number; hashes: Partial<Record<HashAlgoId, string>> } | null> = new Array(files.length).fill(null);
    await runBatch(
      files,
      async (file, i) => {
        const buf = new Uint8Array(await file.arrayBuffer());
        const hashes = await computeHashes(buf, ALL_ALGOS);
        rows[i] = { name: file.name, size: file.size, hashes };
      },
      resolvedConcurrency(),
      (file) => ({ kind: "document", label: `hash-${file.name}`, bytes: file.size }),
    );
    const valid = rows.filter((r): r is { name: string; size: number; hashes: Partial<Record<HashAlgoId, string>> } => r !== null);
    batchHashRows = valid;
    if (valid[0]) {
      hashFileName =
        valid.length === 1
          ? `${valid[0].name} (${formatBytes(valid[0].size)})`
          : `${valid.length} files hashed (showing ${valid[0].name})`;
      hashResults = valid[0].hashes;
    }
  }

  function downloadSha256Manifest() {
    if (!batchHashRows.length) return;
    const lines = batchHashRows
      .filter((r) => r.hashes.sha256)
      .map((r) => `${r.hashes.sha256}  ${r.name}`);
    void downloadBatch(
      [{ name: "CHECKSUMS.sha256", blob: new Blob([lines.join("\n") + "\n"], { type: "text/plain;charset=utf-8" }) }],
      "CHECKSUMS.sha256",
    );
  }

  // ── Base64 Studio ──────────────────────────────────────────────────
  let base64Text = $state("");
  let decodedMime = $state("");
  let decodedBytes = $state<Uint8Array | null>(null);
  let batchBase64Items = $state<Array<{ name: string; dataUri: string }>>([]);

  async function handleEncodeFileToBase64(files: File[]) {
    if (!files.length) return;
    const rows: Array<{ name: string; dataUri: string; bytes: Uint8Array; mime: string } | null> = new Array(files.length).fill(null);
    await runBatch(
      files,
      async (f, i) => {
        const bytes = new Uint8Array(await f.arrayBuffer());
        const mime = f.type || "application/octet-stream";
        rows[i] = { name: f.name, dataUri: bytesToDataUri(bytes, mime), bytes, mime };
      },
      resolvedConcurrency(),
      (f) => ({ kind: "document", label: `base64-${f.name}`, bytes: f.size }),
    );
    const valid = rows.filter((r): r is { name: string; dataUri: string; bytes: Uint8Array; mime: string } => r !== null);
    batchBase64Items = valid.map(({ name, dataUri }) => ({ name, dataUri }));
    if (valid[0]) {
      base64Text = valid[0].dataUri;
      decodedBytes = valid[0].bytes;
      decodedMime = valid[0].mime;
      toast(
        valid.length > 1
          ? `Encoded ${valid.length} files to Data URIs`
          : `Encoded ${valid[0].name} to Data URI`,
        "success",
      );
    }
  }

  async function downloadBatchBase64Zip() {
    if (!batchBase64Items.length) return;
    const items = batchBase64Items.map((it) => ({
      name: `${it.name}.base64.txt`,
      blob: new Blob([it.dataUri], { type: "text/plain;charset=utf-8" }),
    }));
    await downloadBatch(items, "base64-encoded.zip");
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

  // ── Structured Data Formatter & Line Diff ──────────────────────────
  let dataMode = $state<"format" | "diff">("format");
  let dataInput = $state('{\n  "project": "CompressZ",\n  "offline": true,\n  "engines": ["Rust WASM", "WebCodecs", "FFmpeg.wasm"]\n}');
  let dataInFormat = $state<DataFormat | "auto">("auto");
  let dataOutFormat = $state<DataFormat>("json");
  let dataMinify = $state(false);
  let dataSortKeys = $state(false);
  let dataSanitizeFormulas = $state(true);

  const formattedDataResult = $derived(
    formatAndConvertStructuredData(dataInput, {
      inputFormat: dataInFormat,
      outputFormat: dataOutFormat,
      minify: dataMinify,
      sortKeys: dataSortKeys,
      sanitizeFormulas: dataSanitizeFormulas,
    }),
  );

  let diffTextA = $state('{\n  "version": "1.0",\n  "compression": "webp",\n  "quality": 82\n}');
  let diffTextB = $state('{\n  "version": "2.0",\n  "compression": "avif",\n  "quality": 82,\n  "lossless": false\n}');
  let diffNormalizeJson = $state(true);
  let diffReport = $state<DataDiffReport>({ lines: [], added: 0, removed: 0, unchanged: 0 });
  let dataDropGen = 0;

  function hasUnsafeJsonInteger(src: string): boolean {
    let inString = false;
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (inString) {
        if (ch === "\\") {
          i++;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === "-" || (ch >= "0" && ch <= "9")) {
        const start = i;
        if (ch === "-") i++;
        while (i < src.length && src[i] >= "0" && src[i] <= "9") i++;
        const next = src[i];
        if (next === "." || next === "e" || next === "E") {
          while (i < src.length && /[0-9eE+.-]/.test(src[i])) i++;
          i--;
          continue;
        }
        const token = src.slice(start, i);
        i--;
        if (/^-?\d+$/.test(token) && !Number.isSafeInteger(Number(token))) {
          return true;
        }
      }
    }
    return false;
  }

  async function runStructuredDiff() {
    let a = diffTextA;
    let b = diffTextB;
    if (diffNormalizeJson && !hasUnsafeJsonInteger(a) && !hasUnsafeJsonInteger(b)) {
      const ra = formatAndConvertStructuredData(a, {
        inputFormat: "json",
        outputFormat: "json",
        sortKeys: true,
      });
      const rb = formatAndConvertStructuredData(b, {
        inputFormat: "json",
        outputFormat: "json",
        sortKeys: true,
      });
      if (ra.valid) a = ra.output;
      if (rb.valid) b = rb.output;
    }
    diffReport = await diffStructuredText(a, b);
  }

  $effect(() => {
    void diffTextA;
    void diffTextB;
    void diffNormalizeJson;
    void runStructuredDiff();
  });

  async function handleDataFileDrop(files: File[]) {
    const f = files[0];
    if (!f) return;
    const myGen = ++dataDropGen;
    try {
      const text = await f.text();
      if (myGen === dataDropGen) {
        dataInput = text;
      }
    } catch (err) {
      if (myGen === dataDropGen) {
        toast(err instanceof Error ? err.message : "Failed to read dropped file", "error");
      }
    }
  }
</script>

<StudioShell
  title="Batch, Hash, Data & Diff Utilities"
  description="Pattern-based batch file renamer, BLAKE3/SHA-256 checksum verifier, Base64 codec, and JSON/CSV/YAML/XML formatter + diff."
  icon="tools"
  tools={STUDIO_LABS_HUB_TOOLS}
  activeToolId="tools/utilities"
  onSelectTool={(id) => navigate(id)}
  tabs={UTIL_TABS}
  {activeTab}
  onSelectTab={(id) => (activeTab = id as UtilityTab)}
  statusText={activeTab === "rename" ? `${renameFiles.length} file(s)` : activeTab === "hash" ? (hashFileName ?? "Ready") : activeTab === "data" ? `Format: ${dataOutFormat.toUpperCase()}` : "Base64 / Data URI"}
  layout="single"
>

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
        icon="file-text"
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
        icon="hash"
        title="Drop file(s) to compute SHA-256, SHA-512, BLAKE3, BLAKE2b, SHA3, MD5, CRC-32"
        subtitle="Computed 100% locally via WebCrypto, WASM CRC-32 & @noble/hashes"
        multiple={true}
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

      {#if batchHashRows.length > 1}
        <div class="cz-util-row" style="justify-content:space-between;align-items:center;">
          <strong>{batchHashRows.length} Files Hashed (SHA-256 &amp; BLAKE3)</strong>
          <button type="button" class="cz-btn cz-btn-secondary cz-btn-sm cz-btn-pill" onclick={downloadSha256Manifest}>
            Download CHECKSUMS.sha256
          </button>
        </div>
        <table class="cz-util-table">
          <thead>
            <tr><th>File</th><th>SHA-256</th></tr>
          </thead>
          <tbody>
            {#each batchHashRows as row}
              <tr>
                <td>{row.name} ({formatBytes(row.size)})</td>
                <td class="cz-mono">{row.hashes.sha256 ?? ""}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}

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
  {:else if activeTab === "base64"}
    <div class="cz-card cz-util-card">
      <FileDropzone
        accept="*/*"
        icon="html"
        title="Drop file(s) to encode as Base64 / Data URI"
        subtitle="Or paste Base64 / Data URI text below to decode and preview"
        multiple={true}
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
        {#if batchBase64Items.length > 1}
          <button
            type="button"
            class="cz-btn cz-btn-secondary cz-btn-sm cz-btn-pill"
            onclick={downloadBatchBase64Zip}
          >
            Download All (.zip) ({batchBase64Items.length})
          </button>
        {/if}
        {#if base64Text}
          <button
            type="button"
            class="cz-btn cz-btn-ghost cz-btn-sm cz-btn-pill"
            onclick={() => copyTextWithToast(base64Text, "Copied Base64 to clipboard")}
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
  {:else if activeTab === "data"}
    <div class="cz-card cz-util-card">
      <div class="cz-util-row" style="justify-content:space-between;">
        <div class="cz-segmented-track" role="tablist" aria-label="Structured data mode">
          <button type="button" role="tab" aria-selected={dataMode === "format"} class="cz-segmented-item {dataMode === 'format' ? 'is-active' : ''}" onclick={() => (dataMode = "format")}>
            Format & Convert
          </button>
          <button type="button" role="tab" aria-selected={dataMode === "diff"} class="cz-segmented-item {dataMode === 'diff' ? 'is-active' : ''}" onclick={() => (dataMode = "diff")}>
            Line & JSON Diff (Rust WASM)
          </button>
        </div>
      </div>

      {#if dataMode === "format"}
        <FileDropzone
          accept=".json,.csv,.yaml,.yml,.xml,application/json,text/csv,text/xml"
          icon="docs"
          title="Drop JSON, CSV, YAML, or XML file (or paste below)"
          subtitle="Validates, prettifies, minifies & cross-converts offline"
          multiple={false}
          hasFiles={false}
          onFiles={handleDataFileDrop}
        />
        <div class="cz-util-row">
          <label class="cz-util-field-sm">
            <span>Input</span>
            <select class="cz-select-pill" bind:value={dataInFormat}>
              <option value="auto">Auto-detect ({formattedDataResult.detectedFormat.toUpperCase()})</option>
              <option value="json">JSON</option>
              <option value="csv">CSV</option>
              <option value="yaml">YAML</option>
              <option value="xml">XML</option>
            </select>
          </label>
          <label class="cz-util-field-sm">
            <span>Convert To</span>
            <select class="cz-select-pill" bind:value={dataOutFormat}>
              <option value="json">JSON</option>
              <option value="csv">CSV</option>
              <option value="yaml">YAML</option>
              <option value="xml">XML</option>
            </select>
          </label>
          <label class="cz-check-inline">
            <input type="checkbox" bind:checked={dataMinify} />
            <span>Minify</span>
          </label>
          <label class="cz-check-inline">
            <input type="checkbox" bind:checked={dataSortKeys} />
            <span>Sort Keys</span>
          </label>
          {#if dataOutFormat === "csv"}
            <label class="cz-check-inline" title="Prefixes formula-like cells (=, +, -, @, tab, CR) with ' to prevent spreadsheet execution">
              <input type="checkbox" bind:checked={dataSanitizeFormulas} />
              <span>Escape CSV Formulas</span>
            </label>
          {/if}
        </div>

        <div class="cz-data-split">
          <textarea
            class="cz-textarea cz-mono"
            rows="10"
            bind:value={dataInput}
            oninput={() => {
              dataDropGen++;
            }}
            aria-label="Structured data input"
          ></textarea>
          <textarea
            class="cz-textarea cz-mono"
            rows="10"
            readonly
            value={formattedDataResult.valid ? formattedDataResult.output : `Error: ${formattedDataResult.error}`}
            aria-label="Formatted structured data output"
          ></textarea>
        </div>

        <div class="cz-util-row">
          <button
            type="button"
            class="cz-btn cz-btn-primary cz-btn-sm cz-btn-pill"
            disabled={!formattedDataResult.valid}
            onclick={() => copyTextWithToast(formattedDataResult.output, "Copied formatted output")}
          >
            Copy Output
          </button>
          <button
            type="button"
            class="cz-btn cz-btn-secondary cz-btn-sm cz-btn-pill"
            disabled={!formattedDataResult.valid}
            onclick={() => {
              const ext = dataOutFormat;
              const blob = new Blob([formattedDataResult.output], { type: "text/plain;charset=utf-8" });
              void downloadBatch([{ name: `formatted.${ext}`, blob }], `formatted.${ext}`);
            }}
          >
            Download .{dataOutFormat}
          </button>
        </div>
      {:else}
        <label class="cz-check-inline">
          <input type="checkbox" bind:checked={diffNormalizeJson} />
          <span>Pretty-sort JSON inputs before diffing</span>
        </label>
        <div class="cz-data-split">
          <textarea class="cz-textarea cz-mono" rows="7" bind:value={diffTextA} aria-label="Original text or JSON"></textarea>
          <textarea class="cz-textarea cz-mono" rows="7" bind:value={diffTextB} aria-label="Modified text or JSON"></textarea>
        </div>
        <div class="cz-util-row">
          <strong style="font-size:0.8rem;">+{diffReport.added} added · -{diffReport.removed} removed · {diffReport.unchanged} unchanged</strong>
        </div>
        <div class="cz-data-diff-box">
          {#each diffReport.lines as l}
            <div class="cz-data-diff-line is-{l.kind}">
              <span class="cz-diff-ln">{l.aLineNum ?? ""}</span>
              <span class="cz-diff-ln">{l.bLineNum ?? ""}</span>
              <span class="cz-diff-mark">{l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}</span>
              <span>{l.text}</span>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {/if}

  {#snippet bottomDock()}
    {#if activeTab === "rename"}
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" disabled={!renameFiles.length} onclick={downloadRenamedZip}>Save Renamed ZIP</button>
    {:else if activeTab === "hash"}
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" onclick={() => runHashBytes(new TextEncoder().encode(hashInputText), "Text input")}>Compute Hash</button>
    {:else if activeTab === "base64"}
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" onclick={handleDecodeBase64}>Run Decode</button>
      {#if decodedBytes}
        <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" onclick={downloadDecodedBase64}>Save Decoded</button>
      {/if}
    {:else if activeTab === "data"}
      {#if dataMode === "format"}
        <button
          type="button"
          class="cz-btn cz-btn-ghost cz-btn-sm"
          disabled={!formattedDataResult.valid}
          onclick={() => copyTextWithToast(formattedDataResult.output, "Copied formatted output")}
        >Copy Result</button>
        <button
          type="button"
          class="cz-btn cz-btn-primary cz-btn-sm"
          disabled={!formattedDataResult.valid}
          onclick={() => {
            const ext = dataOutFormat;
            const blob = new Blob([formattedDataResult.output], { type: "text/plain;charset=utf-8" });
            void downloadBatch([{ name: `formatted.${ext}`, blob }], `formatted.${ext}`);
          }}
        >Save .{dataOutFormat}</button>
      {:else}
        <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" onclick={() => (dataMode = "format")}>Format View</button>
        <span class="cz-opt-label">+{diffReport.added} / -{diffReport.removed}</span>
      {/if}
    {/if}
  {/snippet}
</StudioShell>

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
  .cz-check-inline {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.8rem;
    color: var(--text);
  }
  .cz-data-split {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: 0.75rem;
  }
  .cz-data-diff-box {
    max-height: 280px;
    overflow: auto;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--bg2);
    font-family: var(--mono);
    font-size: 0.76rem;
  }
  .cz-data-diff-line {
    display: grid;
    grid-template-columns: 2.2rem 2.2rem 1.2rem 1fr;
    gap: 0.35rem;
    padding: 0.14rem 0.5rem;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .cz-data-diff-line.is-add { background: rgba(22, 163, 74, 0.14); }
  .cz-data-diff-line.is-del { background: rgba(220, 38, 38, 0.14); }
  .cz-diff-ln { color: var(--text-3); text-align: right; user-select: none; }
  .cz-diff-mark { font-weight: 700; user-select: none; }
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
