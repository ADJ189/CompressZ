<script lang="ts">
  import { onMount } from "svelte";
  import StudioShell, { type StudioTabItem } from "../components/StudioShell.svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import MacIcon from "../components/MacIcon.svelte";
  import { STUDIO_LABS_HUB_TOOLS } from "../lib/studioHub";
  import {
    buildBarcodePayload,
    generateBarcode,
    scanBarcodesFromImage,
    type BarcodeFormatName,
    type BarcodePayloadKind,
    type BarcodeScanResult,
  } from "../lib/barcodes";
  import { downloadBatch } from "../lib/batchDownload";
  import { runBatch } from "../lib/batch";
  import { resolvedConcurrency } from "../lib/settings";
  import { currentRouteUrl } from "../store";
  import { navigate } from "../router";
  import { copyTextWithToast, toast } from "../toast";

  const BARCODE_TABS: readonly StudioTabItem[] = [
    { id: "generate", label: "Generate Code", badge: "13" },
    { id: "scan", label: "Scan Image" },
  ];

  const FORMATS: BarcodeFormatName[] = [
    "QRCode",
    "Aztec",
    "DataMatrix",
    "PDF417",
    "Code128",
    "Code39",
    "Code93",
    "Codabar",
    "EAN13",
    "EAN8",
    "ITF",
    "UPCA",
    "UPCE",
  ];

  let activeTab = $state<"generate" | "scan">("generate");
  let format = $state<BarcodeFormatName>("QRCode");
  let payloadKind = $state<BarcodePayloadKind>("url");
  let ecLevel = $state<"L" | "M" | "Q" | "H">("M");
  let scale = $state(6);

  let fieldText = $state("https://compressly26.pages.dev");
  let wifiSsid = $state("");
  let wifiPass = $state("");
  let wifiSec = $state("WPA");
  let contactName = $state("");
  let contactPhone = $state("");
  let contactEmail = $state("");
  let geoLat = $state("37.7749");
  let geoLon = $state("-122.4194");

  let generatedSvg = $state("");
  let generatedPng = $state<Blob | null>(null);
  let isWorking = $state(false);
  let scanResults = $state<BarcodeScanResult[]>([]);

  function composeRawPayload(): string {
    if (payloadKind === "wifi") {
      return buildBarcodePayload("wifi", {
        ssid: wifiSsid,
        password: wifiPass,
        security: wifiSec,
      });
    }
    if (payloadKind === "vcard") {
      return buildBarcodePayload("vcard", {
        name: contactName,
        phone: contactPhone,
        email: contactEmail,
      });
    }
    if (payloadKind === "geo") {
      return buildBarcodePayload("geo", { lat: geoLat, lon: geoLon });
    }
    if (payloadKind === "url") {
      return buildBarcodePayload("url", { url: fieldText });
    }
    if (payloadKind === "email") {
      return buildBarcodePayload("email", { to: fieldText });
    }
    if (payloadKind === "phone") {
      return buildBarcodePayload("phone", { phone: fieldText });
    }
    return buildBarcodePayload("plain", { text: fieldText });
  }

  async function handleGenerate() {
    if (isWorking) return;
    isWorking = true;
    try {
      const text = composeRawPayload();
      const out = await generateBarcode({ text, format, scale, ecLevel });
      generatedSvg = out.svg;
      generatedPng = out.png;
      toast(`Generated ${format} code`, "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Barcode generation failed", "error");
    } finally {
      isWorking = false;
    }
  }

  async function handleScanFiles(files: File[]) {
    if (!files.length || isWorking) return;
    isWorking = true;
    try {
      const perFile: Array<Array<BarcodeScanResult & { sourceFile?: string }>> = new Array(files.length).fill([]);
      await runBatch(
        files,
        async (file, i) => {
          try {
            const hits = await scanBarcodesFromImage(file);
            perFile[i] = hits.map((h) => ({ ...h, sourceFile: files.length > 1 ? file.name : undefined }));
          } catch {
            perFile[i] = [];
          }
        },
        resolvedConcurrency(),
        (file) => ({ kind: "image", label: `scan-${file.name}`, bytes: file.size }),
      );
      const allHits = perFile.flat();
      scanResults = allHits;
      if (allHits.length === 0) {
        toast(`No QR codes or barcodes detected across ${files.length} image(s)`, "warn");
      } else {
        toast(`Decoded ${allHits.length} barcode(s) from ${files.length} image(s)`, "success");
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : "Barcode scan failed", "error");
    } finally {
      isWorking = false;
    }
  }

  function exportScannedJson() {
    if (!scanResults.length) return;
    const json = JSON.stringify(scanResults, null, 2);
    void downloadBatch(
      [{ name: "barcodes-decoded.json", blob: new Blob([json], { type: "application/json" }) }],
      "barcodes-decoded.json",
    );
  }

  function exportScannedCsv() {
    if (!scanResults.length) return;
    const esc = (s: string) => `"${s.replace(/"/g, '""')}"`;
    const rows = ["file,format,kind,text"];
    for (const r of scanResults as Array<BarcodeScanResult & { sourceFile?: string }>) {
      rows.push([esc(r.sourceFile ?? ""), esc(r.format), esc(r.parsed.kind), esc(r.text)].join(","));
    }
    void downloadBatch(
      [{ name: "barcodes-decoded.csv", blob: new Blob([rows.join("\n")], { type: "text/csv;charset=utf-8" }) }],
      "barcodes-decoded.csv",
    );
  }

  function downloadSvg() {
    if (!generatedSvg) return;
    const blob = new Blob([generatedSvg], { type: "image/svg+xml" });
    void downloadBatch([{ name: `barcode-${format.toLowerCase()}.svg`, blob }], `barcode.svg`);
  }

  function syncTabFromUrl() {
    if (typeof location === "undefined") return;
    const t = new URLSearchParams(location.search).get("tab");
    if (t === "scan" || t === "generate") activeTab = t;
  }

  onMount(() => {
    syncTabFromUrl();
    return currentRouteUrl.subscribe((r) => {
      if (r === "tools/barcodes" || r.startsWith("tools/barcodes?")) {
        syncTabFromUrl();
      }
    });
  });

  function downloadPng() {
    if (!generatedPng) return;
    void downloadBatch([{ name: `barcode-${format.toLowerCase()}.png`, blob: generatedPng }], `barcode.png`);
  }
</script>

<StudioShell
  title="QR & Barcode Studio"
  description="Generate crisp SVG/PNG QR codes and 1D/2D barcodes across 13 formats, or scan barcodes offline from any dropped image."
  icon="qr"
  tools={STUDIO_LABS_HUB_TOOLS}
  activeToolId="tools/barcodes"
  onSelectTool={(id) => navigate(id)}
  tabs={BARCODE_TABS}
  {activeTab}
  onSelectTab={(id) => (activeTab = id as "generate" | "scan")}
  statusText={activeTab === "generate" ? `Format: ${format}` : `${scanResults.length} decoded`}
  layout="single"
>
  {#snippet toolbarActions()}
    {#if activeTab === "generate"}
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" disabled={isWorking} onclick={handleGenerate}>
        {isWorking ? "Generating…" : "Generate"}
      </button>
    {/if}
  {/snippet}

  {#if activeTab === "generate"}
    <div class="cz-qr-grid">
      <div class="cz-card cz-qr-panel">
        <div class="cz-qr-row">
          <label>
            <span>Symbology</span>
            <select class="cz-select-pill" bind:value={format}>
              {#each FORMATS as fmt}
                <option value={fmt}>{fmt}</option>
              {/each}
            </select>
          </label>
          <label>
            <span>Payload Type</span>
            <select class="cz-select-pill" bind:value={payloadKind}>
              <option value="url">URL</option>
              <option value="plain">Plain Text</option>
              <option value="wifi">Wi-Fi</option>
              <option value="vcard">Contact (vCard)</option>
              <option value="email">Email</option>
              <option value="phone">Phone</option>
              <option value="geo">Geolocation</option>
            </select>
          </label>
          <label>
            <span>Error Correction</span>
            <select class="cz-select-pill" bind:value={ecLevel}>
              <option value="L">L (7%)</option>
              <option value="M">M (15%)</option>
              <option value="Q">Q (25%)</option>
              <option value="H">H (30%)</option>
            </select>
          </label>
        </div>

        {#if payloadKind === "wifi"}
          <div class="cz-qr-fields">
            <input class="cz-input" bind:value={wifiSsid} placeholder="Network SSID" />
            <input class="cz-input" bind:value={wifiPass} placeholder="Password" />
            <select class="cz-select-pill" bind:value={wifiSec}>
              <option value="WPA">WPA/WPA2</option>
              <option value="WEP">WEP</option>
              <option value="nopass">Open (No Password)</option>
            </select>
          </div>
        {:else if payloadKind === "vcard"}
          <div class="cz-qr-fields">
            <input class="cz-input" bind:value={contactName} placeholder="Full Name" />
            <input class="cz-input" bind:value={contactPhone} placeholder="Phone" />
            <input class="cz-input" bind:value={contactEmail} placeholder="Email" />
          </div>
        {:else if payloadKind === "geo"}
          <div class="cz-qr-fields">
            <input class="cz-input" bind:value={geoLat} placeholder="Latitude" />
            <input class="cz-input" bind:value={geoLon} placeholder="Longitude" />
          </div>
        {:else}
          <textarea class="cz-textarea" rows="3" bind:value={fieldText} placeholder="Enter text, URL, email, or code digits"></textarea>
        {/if}

        <div class="cz-qr-actions">
          <button
            type="button"
            class="cz-btn cz-btn-primary cz-btn-sm cz-btn-pill"
            disabled={isWorking}
            onclick={handleGenerate}
          >
            {isWorking ? "Generating…" : "Generate Barcode"}
          </button>
          {#if generatedSvg}
            <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm cz-btn-pill" onclick={downloadSvg}>
              <MacIcon name="download" size={13} />
              <span>Download SVG</span>
            </button>
          {/if}
          {#if generatedPng}
            <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm cz-btn-pill" onclick={downloadPng}>
              <MacIcon name="download" size={13} />
              <span>Download PNG</span>
            </button>
          {/if}
        </div>
      </div>

      <div class="cz-card cz-qr-preview">
        {#if generatedSvg}
          <div class="cz-qr-svg-box">
            <img
              src={`data:image/svg+xml;utf8,${encodeURIComponent(generatedSvg)}`}
              alt="Generated {format} barcode preview"
            />
          </div>
        {:else}
          <p class="cz-muted-note">Configure your payload and click Generate Barcode to render crisp vector SVG + PNG output.</p>
        {/if}
      </div>
    </div>
  {:else}
    <FileDropzone
      accept="image/*,.png,.jpg,.jpeg,.webp,.bmp"
      icon="camera"
      title="Drop image(s) containing QR codes or 1D/2D barcodes"
      subtitle="Decodes locally in parallel via native BarcodeDetector or lazy ZXing WASM — camera stays disabled"
      multiple={true}
      hasFiles={scanResults.length > 0}
      onFiles={handleScanFiles}
    />

    {#if scanResults.length > 0}
      <div class="cz-card cz-scan-results">
        <div style="display:flex;flex-wrap:wrap;gap:0.5rem;justify-content:flex-end;">
          <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" onclick={() => copyTextWithToast(scanResults.map((r) => r.text).join("\n"), "Copied all decoded values")}>Copy All ({scanResults.length})</button>
          <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" onclick={exportScannedJson}>Export JSON</button>
          <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" onclick={exportScannedCsv}>Export CSV</button>
        </div>
        {#each scanResults as res}
          <div class="cz-scan-row">
            <div class="cz-scan-meta">
              {#if (res as BarcodeScanResult & { sourceFile?: string }).sourceFile}
                <span class="cz-status-pill">{(res as BarcodeScanResult & { sourceFile?: string }).sourceFile}</span>
              {/if}
              <span class="cz-status-pill">{res.format}</span>
              <span class="cz-status-pill is-ok">{res.parsed.kind}</span>
            </div>
            <pre class="cz-scan-raw">{res.text}</pre>
            <button
              type="button"
              class="cz-btn cz-btn-ghost cz-btn-sm"
              onclick={() => copyTextWithToast(res.text, "Copied decoded value")}
            >
              Copy Payload
            </button>
          </div>
        {/each}
      </div>
    {/if}
  {/if}

  {#snippet bottomDock()}
    {#if activeTab === "generate"}
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" disabled={isWorking} onclick={handleGenerate}>
        {isWorking ? "Generating…" : "Generate"}
      </button>
      {#if generatedSvg}
        <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" onclick={downloadSvg}>SVG</button>
      {/if}
      {#if generatedPng}
        <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" onclick={downloadPng}>PNG</button>
      {/if}
    {:else}
      <button
        type="button"
        class="cz-btn cz-btn-primary cz-btn-sm"
        disabled={scanResults.length === 0}
        onclick={() => {
          if (scanResults[0]) {
            void copyTextWithToast(scanResults[0].text, "Copied decoded value");
          }
        }}
      >
        {scanResults.length > 0 ? "Copy Decoded" : "Drop Image to Scan"}
      </button>
    {/if}
  {/snippet}
</StudioShell>

<style>
  .cz-qr-grid {
    display: grid;
    grid-template-columns: minmax(300px, 1.3fr) minmax(240px, 1fr);
    gap: 1rem;
    margin-top: 1rem;
  }
  @media (max-width: 820px) {
    .cz-qr-grid {
      grid-template-columns: 1fr;
    }
  }
  .cz-qr-panel,
  .cz-qr-preview {
    padding: 1rem 1.2rem;
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
  }
  .cz-qr-preview {
    align-items: center;
    justify-content: center;
    min-height: 240px;
  }
  .cz-qr-row,
  .cz-qr-fields {
    display: flex;
    flex-wrap: wrap;
    gap: 0.65rem;
  }
  .cz-qr-row label {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    font-size: 0.76rem;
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
    font-size: 0.86rem;
    font-family: inherit;
  }
  .cz-qr-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .cz-qr-svg-box {
    max-width: 240px;
    width: 100%;
    background: #fff;
    padding: 0.75rem;
    border-radius: var(--r, 10px);
  }
  .cz-qr-svg-box :global(img) {
    width: 100%;
    height: auto;
    display: block;
  }
  .cz-scan-results {
    margin-top: 1rem;
    padding: 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .cz-scan-row {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    padding-bottom: 0.75rem;
    border-bottom: 1px solid var(--border);
  }
  .cz-scan-meta {
    display: flex;
    gap: 0.4rem;
  }
  .cz-scan-raw {
    margin: 0;
    padding: 0.55rem 0.7rem;
    border-radius: var(--r, 8px);
    background: var(--bg2);
    font-family: var(--mono);
    font-size: 0.82rem;
    white-space: pre-wrap;
    word-break: break-all;
  }
  .cz-muted-note {
    margin: 0;
    text-align: center;
    font-size: 0.84rem;
    color: var(--text-3);
  }
</style>
