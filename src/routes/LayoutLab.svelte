<script lang="ts">
  import { onDestroy } from "svelte";
  import HubHeader from "../components/HubHeader.svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import BrowserCapabilityNotice from "../components/BrowserCapabilityNotice.svelte";
  import { decodeImageBitmap } from "../lib/imageDecode";
  import { makeCanvas, get2D } from "../lib/gpu";
  import { encodeCanvasBlob } from "../lib/canvasEncode";
  import {
    planCollageLayout,
    planStitchLayout,
    SOCIAL_EXPORT_PRESETS,
    CODE_THEMES,
    renderCodePreviewSvg,
    type CodeLanguage,
    type StitchDirection,
  } from "../lib/layout/collageStitch";
  import { computeDHash64Async, clusterDuplicates, type DuplicateCandidate, type DuplicateCluster } from "../lib/duplicateFinder";
  import { computeHashes } from "../lib/hashTools";
  import { formatBytes } from "../lib/types";
  import { navigate } from "../router";
  import { toast } from "../toast";

  type BatchTab = "collage" | "stitch" | "code" | "presets" | "duplicates";

  const HUB_TOOLS = [
    { id: "studio/batch", name: "Collage & Layout Lab", icon: "tools", desc: "Collages, Stitch, Code & Dupes" },
    { id: "studio/image", name: "Image Studio Pro", icon: "studio", desc: "Filters, LUTs & Shaders" },
    { id: "tools/color", name: "Color & Vector Lab", icon: "svg", desc: "42 Palettes & SVG Tracer" },
    { id: "ai/images", name: "AI Vision Lab", icon: "ocr", desc: "BG Remove, Depth & Doc Scan" },
  ];

  let activeTab = $state<BatchTab>("collage");
  let files = $state<File[]>([]);
  let previewUrl = $state<string | null>(null);
  let collageWidth = $state(1200);
  let collageHeight = $state(1200);
  let collageSpacing = $state(16);
  let collageRadius = $state(16);
  let collageBg = $state("#0f172a");

  let stitchDir = $state<StitchDirection>("horizontal");
  let stitchGap = $state(12);

  // Code preview
  let codeText = $state(`function greet(name: string): string {\n  return \`Hello, \${name}!\`;\n}\nconsole.log(greet("CompressZ"));`);
  let codeLang = $state<CodeLanguage>("typescript");
  let codeThemeId = $state(CODE_THEMES[0].id);
  let codeTitle = $state("snippet.ts");
  let codeSvg = $derived(renderCodePreviewSvg(codeText, codeLang, codeThemeId, codeTitle, true, 36));
  let codeSvgDataUrl = $derived(`data:image/svg+xml;utf8,${encodeURIComponent(codeSvg)}`);

  // Social Presets
  let selectedPresetId = $state(SOCIAL_EXPORT_PRESETS[0].id);
  let presetSearch = $state("");
  let filteredPresets = $derived(
    SOCIAL_EXPORT_PRESETS.filter((p) =>
      `${p.platform} ${p.name}`.toLowerCase().includes(presetSearch.trim().toLowerCase()),
    ),
  );

  // Duplicates
  let dupClusters = $state<DuplicateCluster[]>([]);
  let maxHamming = $state(10);
  let scanningDupes = $state(false);

  function revoke(u: string | null) {
    if (u) URL.revokeObjectURL(u);
  }

  onDestroy(() => revoke(previewUrl));

  function handleFiles(list: FileList | File[] | null) {
    if (!list?.length) return;
    files = Array.from(list);
  }

  async function renderCollage() {
    if (!files.length) return;
    const c = makeCanvas(collageWidth, collageHeight);
    try {
      const ctx = get2D(c, "images");
      ctx.fillStyle = collageBg;
      ctx.fillRect(0, 0, collageWidth, collageHeight);
      const slots = planCollageLayout({
        count: files.length,
        canvasWidth: collageWidth,
        canvasHeight: collageHeight,
        padding: collageSpacing,
        spacing: collageSpacing,
        cornerRadius: collageRadius,
      });

      for (let i = 0; i < slots.length && i < files.length; i++) {
        const s = slots[i];
        const bmp = await decodeImageBitmap(files[i]);
        try {
          ctx.save();
          ctx.beginPath();
          ctx.roundRect(s.x, s.y, s.width, s.height, s.cornerRadius);
          ctx.clip();
          const scale = Math.max(s.width / bmp.width, s.height / bmp.height);
          const dw = bmp.width * scale;
          const dh = bmp.height * scale;
          ctx.drawImage(bmp, s.x + (s.width - dw) / 2, s.y + (s.height - dh) / 2, dw, dh);
          ctx.restore();
        } finally {
          bmp.close();
        }
      }
      const { blob } = await encodeCanvasBlob(c, "image/png");
      revoke(previewUrl);
      previewUrl = URL.createObjectURL(blob);
    } finally {
      c.width = 0;
      c.height = 0;
    }
  }

  async function renderStitch() {
    if (!files.length) return;
    const bitmaps = await Promise.all(files.map((f) => decodeImageBitmap(f)));
    try {
      const plan = planStitchLayout(
        bitmaps.map((b) => ({ width: b.width, height: b.height })),
        stitchDir,
        stitchGap,
        true,
      );
      const c = makeCanvas(Math.min(4096, plan.canvasWidth), Math.min(4096, plan.canvasHeight));
      try {
        const sx = c.width / Math.max(1, plan.canvasWidth);
        const sy = c.height / Math.max(1, plan.canvasHeight);
        const ctx = get2D(c, "images");
        ctx.fillStyle = collageBg;
        ctx.fillRect(0, 0, c.width, c.height);
        for (const p of plan.placements) {
          ctx.drawImage(bitmaps[p.index], p.x * sx, p.y * sy, p.width * sx, p.height * sy);
        }
        const { blob } = await encodeCanvasBlob(c, "image/png");
        revoke(previewUrl);
        previewUrl = URL.createObjectURL(blob);
      } finally {
        c.width = 0;
        c.height = 0;
      }
    } finally {
      for (const b of bitmaps) b.close();
    }
  }

  async function renderSocialResize() {
    const file = files[0];
    const preset = SOCIAL_EXPORT_PRESETS.find((p) => p.id === selectedPresetId);
    if (!file || !preset) return;
    const bmp = await decodeImageBitmap(file);
    try {
      const c = makeCanvas(preset.width, preset.height);
      try {
        const ctx = get2D(c, "images");
        ctx.fillStyle = collageBg;
        ctx.fillRect(0, 0, preset.width, preset.height);
        const scale = Math.min(preset.width / bmp.width, preset.height / bmp.height);
        const dw = bmp.width * scale;
        const dh = bmp.height * scale;
        ctx.drawImage(bmp, (preset.width - dw) / 2, (preset.height - dh) / 2, dw, dh);
        const { blob } = await encodeCanvasBlob(c, "image/png");
        revoke(previewUrl);
        previewUrl = URL.createObjectURL(blob);
      } finally {
        c.width = 0;
        c.height = 0;
      }
    } finally {
      bmp.close();
    }
  }

  async function scanDuplicates() {
    if (files.length < 2) {
      toast("Select at least 2 images to scan duplicates", "warn");
      return;
    }
    scanningDupes = true;
    try {
      const candidates: DuplicateCandidate[] = [];
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const bytes = new Uint8Array(await f.arrayBuffer());
        const { sha256: sha } = await computeHashes(bytes, ["sha256"]);
        const bmp = await decodeImageBitmap(f);
        try {
          const c = makeCanvas(64, 64);
          try {
            const ctx = get2D(c, "images");
            ctx.drawImage(bmp, 0, 0, 64, 64);
            const rgba = ctx.getImageData(0, 0, 64, 64).data;
            const dhash64 = await computeDHash64Async(rgba, 64, 64);
            candidates.push({
              id: `${i}-${f.name}`,
              name: f.name,
              bytes: f.size,
              width: bmp.width,
              height: bmp.height,
              sha256: sha,
              dhash64,
            });
          } finally {
            c.width = 0;
            c.height = 0;
          }
        } finally {
          bmp.close();
        }
      }
      dupClusters = clusterDuplicates(candidates, maxHamming);
    } finally {
      scanningDupes = false;
    }
  }

  function downloadBlobUrl(url: string | null, filename: string) {
    if (!url) return;
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
  }

  function downloadCodeSvg() {
    const blob = new Blob([codeSvg], { type: "image/svg+xml" });
    const url = URL.createObjectURL(blob);
    downloadBlobUrl(url, `${codeTitle || "snippet"}.svg`);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
</script>

<div class="cz-page">
  <HubHeader
    title="Collage, Stitch &amp; Layout Lab"
    description="Multi-image Collages, Stitch, Social Presets (61 targets), Code Snippet Social Cards, and perceptual dHash64 Duplicate Finder."
    icon="tools"
    tools={HUB_TOOLS}
    activeToolId="studio/batch"
    onSelectTool={(id) => navigate(id)}
  />

  <BrowserCapabilityNotice tool="studio" />

  <div class="cz-card cz-batch-top">
    <div style="flex: 1 1 320px;">
      <FileDropzone
        accept="image/*"
        icon="🧩"
        title="Drop multiple images to Collage, Stitch, Social-Resize or Find Duplicates"
        subtitle="Or paste from clipboard · Perceptual dHash64 runs locally in Rust WASM"
        multiple={true}
        hasFiles={files.length > 0}
        compactLabel={`${files.length} image(s) loaded · Replace images`}
        onFiles={(picked) => handleFiles(picked)}
      />
    </div>
    {#if previewUrl}
      <button type="button" class="cz-btn cz-btn-primary" onclick={() => downloadBlobUrl(previewUrl, `layout-${activeTab}.png`)}>Download Rendered PNG</button>
    {/if}
  </div>

  <div class="cz-tabs" role="tablist">
    <button type="button" class="cz-tab" class:active={activeTab === "collage"} onclick={() => (activeTab = "collage")}>Collage Maker</button>
    <button type="button" class="cz-tab" class:active={activeTab === "stitch"} onclick={() => (activeTab = "stitch")}>Image Stitch</button>
    <button type="button" class="cz-tab" class:active={activeTab === "code"} onclick={() => (activeTab = "code")}>Code Card Generator</button>
    <button type="button" class="cz-tab" class:active={activeTab === "presets"} onclick={() => (activeTab = "presets")}>61 Social Presets</button>
    <button type="button" class="cz-tab" class:active={activeTab === "duplicates"} onclick={() => (activeTab = "duplicates")}>Duplicate Finder (dHash)</button>
  </div>

  {#if activeTab === "collage"}
    <div class="cz-card cz-panel">
      <div class="cz-form-row">
        <label>Width <input type="number" bind:value={collageWidth} /></label>
        <label>Height <input type="number" bind:value={collageHeight} /></label>
        <label>Gap <input type="number" bind:value={collageSpacing} /></label>
        <label>Radius <input type="number" bind:value={collageRadius} /></label>
        <label>BG <input type="color" bind:value={collageBg} /></label>
        <button type="button" class="cz-btn cz-btn-primary" disabled={!files.length} onclick={renderCollage}>Render Collage</button>
      </div>
      {#if previewUrl}
        <img class="cz-out-img" src={previewUrl} alt="Collage output" />
      {/if}
    </div>
  {:else if activeTab === "stitch"}
    <div class="cz-card cz-panel">
      <div class="cz-form-row">
        <label>Direction
          <select bind:value={stitchDir}>
            <option value="horizontal">Horizontal Strip</option>
            <option value="vertical">Vertical Stack</option>
            <option value="grid">Auto Grid</option>
          </select>
        </label>
        <label>Gap <input type="number" min="0" max="200" bind:value={stitchGap} /></label>
        <button type="button" class="cz-btn cz-btn-primary" disabled={!files.length} onclick={renderStitch}>Stitch Images</button>
      </div>
      {#if previewUrl}
        <img class="cz-out-img" src={previewUrl} alt="Stitched output" />
      {/if}
    </div>
  {:else if activeTab === "code"}
    <div class="cz-card cz-panel">
      <div class="cz-form-row">
        <label>Language
          <select bind:value={codeLang}>
            <option value="typescript">TypeScript</option>
            <option value="javascript">JavaScript</option>
            <option value="python">Python</option>
            <option value="rust">Rust</option>
            <option value="html">HTML</option>
            <option value="css">CSS</option>
            <option value="sql">SQL</option>
            <option value="bash">Bash</option>
          </select>
        </label>
        <label>Theme
          <select bind:value={codeThemeId}>
            {#each CODE_THEMES as th}
              <option value={th.id}>{th.name}</option>
            {/each}
          </select>
        </label>
        <label>Filename <input type="text" bind:value={codeTitle} /></label>
        <button type="button" class="cz-btn cz-btn-primary" onclick={downloadCodeSvg}>Export SVG Card</button>
      </div>
      <textarea class="cz-code-input" rows="6" bind:value={codeText}></textarea>
      <img class="cz-out-img" src={codeSvgDataUrl} alt="Rendered syntax highlighted code preview" />
    </div>
  {:else if activeTab === "presets"}
    <div class="cz-card cz-panel">
      <div class="cz-form-row">
        <input type="search" placeholder="Search 61 presets (Instagram, YouTube, Discord, A4)..." bind:value={presetSearch} />
        <select bind:value={selectedPresetId}>
          {#each filteredPresets as p}
            <option value={p.id}>{p.platform}: {p.name} ({p.width}x{p.height})</option>
          {/each}
        </select>
        <button type="button" class="cz-btn cz-btn-primary" disabled={!files.length} onclick={renderSocialResize}>Frame First Image</button>
      </div>
      {#if previewUrl}
        <img class="cz-out-img" src={previewUrl} alt="Framed social export" />
      {/if}
    </div>
  {:else if activeTab === "duplicates"}
    <div class="cz-card cz-panel">
      <div class="cz-form-row">
        <label>Sensitivity (Max Hamming Distance: {maxHamming})
          <input type="range" min="0" max="24" bind:value={maxHamming} />
        </label>
        <button type="button" class="cz-btn cz-btn-primary" disabled={files.length < 2 || scanningDupes} onclick={scanDuplicates}>
          {scanningDupes ? "Scanning..." : "Scan Exact & Near Duplicates"}
        </button>
      </div>
      {#if dupClusters.length === 0}
        <p class="cz-opt-label">No duplicate clusters yet — select 2+ images above and run Scan.</p>
      {:else}
        {#each dupClusters as cl}
          <div class="cz-cluster">
            <strong>{cl.kind === "exact" ? "Exact SHA-256 Match" : `Near Match (dist ≤ ${cl.maxDistance})`}</strong>
            <ul>
              {#each cl.items as item}
                <li>
                  {item.name} — {item.width}x{item.height} ({formatBytes(item.bytes)})
                  {#if item.id === cl.keepId}<strong>[Recommended Keep]</strong>{/if}
                </li>
              {/each}
            </ul>
          </div>
        {/each}
      {/if}
    </div>
  {/if}
</div>

<style>
  .cz-batch-top {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    padding: 0.85rem 1rem;
    gap: 0.75rem;
    margin-bottom: 0.85rem;
  }
  .cz-tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
    margin-bottom: 0.85rem;
  }
  .cz-tab {
    padding: 0.45rem 0.85rem;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-2);
    cursor: pointer;
    font-size: 0.84rem;
  }
  .cz-tab.active {
    background: var(--highlight-bg, var(--accent-soft));
    color: var(--highlight-fg, var(--accent-ink));
    border-color: var(--highlight-border, var(--accent));
    font-weight: 700;
  }
  .cz-panel {
    padding: 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
  }
  .cz-form-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.65rem;
    align-items: flex-end;
  }
  .cz-form-row label {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    font-size: 0.8rem;
  }
  .cz-code-input {
    font-family: var(--mono);
    font-size: 0.82rem;
    padding: 0.65rem;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--bg2);
  }
  .cz-out-img {
    max-width: 100%;
    max-height: 55dvh;
    object-fit: contain;
    border-radius: 8px;
    border: 1px solid var(--border);
  }
  .cz-cluster {
    padding: 0.65rem;
    border: 1px solid var(--border);
    border-radius: 8px;
  }
</style>
