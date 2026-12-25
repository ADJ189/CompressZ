<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import StudioShell, { type StudioTabItem } from "../components/StudioShell.svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import { STUDIO_LABS_HUB_TOOLS } from "../lib/studioHub";
  import { decodeImageBitmap } from "../lib/imageDecode";
  import { makeCanvas, get2D } from "../lib/gpu";
  import { encodeCanvasBlob } from "../lib/canvasEncode";
  import { encodeAvifWasm } from "../lib/avifEncode";
  import { supportsWebpCanvasEncode } from "../lib/browserProfile";
  import { downloadBatch } from "../lib/batchDownload";
  import { runBatch } from "../lib/batch";
  import { resolvedConcurrency } from "../lib/settings";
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
  import { currentRouteUrl } from "../store";
  import { navigate } from "../router";
  import { toast } from "../toast";

  type BatchTab = "collage" | "stitch" | "code" | "presets" | "duplicates";
  type PreviewTab = "collage" | "stitch" | "presets";

  const LAYOUT_TABS: readonly StudioTabItem[] = [
    { id: "collage", label: "Collage Maker" },
    { id: "stitch", label: "Image Stitch" },
    { id: "code", label: "Code Card Generator" },
    { id: "presets", label: "61 Social Presets", badge: "61" },
    { id: "duplicates", label: "Duplicate Finder (dHash)" },
  ];

  let activeTab = $state<BatchTab>("collage");
  let files = $state<File[]>([]);
  let tabPreviews = $state<Record<PreviewTab, string | null>>({
    collage: null,
    stitch: null,
    presets: null,
  });
  let destroyed = false;
  let renderGen: Record<PreviewTab, number> = { collage: 0, stitch: 0, presets: 0 };
  let activePreviewUrl = $derived(
    activeTab === "collage" || activeTab === "stitch" || activeTab === "presets"
      ? tabPreviews[activeTab]
      : null,
  );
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
  let codeLineNumbers = $state(true);
  let codePadding = $state(36);
  let clampedCodePadding = $derived(
    Math.max(12, Math.min(80, Math.round(Number.isFinite(Number(codePadding)) ? Number(codePadding) : 36))),
  );
  let codeSvg = $derived(renderCodePreviewSvg(codeText, codeLang, codeThemeId, codeTitle, codeLineNumbers, clampedCodePadding));
  let codeSvgDataUrl = $derived(`data:image/svg+xml;utf8,${encodeURIComponent(codeSvg)}`);

  // Social Presets
  let selectedPresetId = $state(SOCIAL_EXPORT_PRESETS[0].id);
  let presetSearch = $state("");
  let presetPlatform = $state("All");
  let presetFit = $state<"contain" | "cover">("contain");
  let presetFormat = $state<"image/png" | "image/webp" | "image/jpeg" | "image/avif">("image/png");
  let presetQuality = $state(90);
  let batchPresetsBusy = $state(false);
  const presetPlatforms = $derived(["All", ...Array.from(new Set(SOCIAL_EXPORT_PRESETS.map((p) => p.platform)))]);
  let filteredPresets = $derived(
    SOCIAL_EXPORT_PRESETS.filter((p) => {
      if (presetPlatform !== "All" && p.platform !== presetPlatform) return false;
      return `${p.platform} ${p.name}`.toLowerCase().includes(presetSearch.trim().toLowerCase());
    }),
  );

  $effect(() => {
    if (filteredPresets.length > 0 && !filteredPresets.some((p) => p.id === selectedPresetId)) {
      selectedPresetId = filteredPresets[0].id;
    }
  });

  // Duplicates
  let dupClusters = $state<DuplicateCluster[]>([]);
  let maxHamming = $state(10);
  let scanningDupes = $state(false);

  function revoke(u: string | null) {
    if (u) URL.revokeObjectURL(u);
  }

  function syncTabFromUrl() {
    if (typeof location === "undefined") return;
    const t = new URLSearchParams(location.search).get("tab") as BatchTab | null;
    if (t && LAYOUT_TABS.some((tab) => tab.id === t)) {
      activeTab = t;
    }
  }

  onMount(() => {
    syncTabFromUrl();
    const unsub = currentRouteUrl.subscribe((r) => {
      if (r === "studio/batch" || r.startsWith("studio/batch?")) syncTabFromUrl();
    });
    return unsub;
  });

  function clearTabPreviews() {
    revoke(tabPreviews.collage);
    revoke(tabPreviews.stitch);
    revoke(tabPreviews.presets);
    tabPreviews = { collage: null, stitch: null, presets: null };
  }

  function commitTabPreview(tab: PreviewTab, nextUrl: string, expectedGen: number) {
    if (destroyed || expectedGen !== renderGen[tab]) {
      revoke(nextUrl);
      return;
    }
    revoke(tabPreviews[tab]);
    tabPreviews = { ...tabPreviews, [tab]: nextUrl };
  }

  onDestroy(() => {
    destroyed = true;
    renderGen.collage++;
    renderGen.stitch++;
    renderGen.presets++;
    clearTabPreviews();
  });

  function handleFiles(list: FileList | File[] | null) {
    if (!list?.length) return;
    renderGen.collage++;
    renderGen.stitch++;
    renderGen.presets++;
    clearTabPreviews();
    dupClusters = [];
    files = Array.from(list);
  }

  async function renderCollage() {
    if (!files.length || destroyed) return;
    const myGen = ++renderGen.collage;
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
        const bmp = await decodeImageBitmap(files[i], (w) => toast(w.message, "warn"));
        try {
          if (destroyed || myGen !== renderGen.collage) return;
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
      commitTabPreview("collage", URL.createObjectURL(blob), myGen);
    } finally {
      c.width = 0;
      c.height = 0;
    }
  }

  async function renderStitch() {
    if (!files.length || destroyed) return;
    const myGen = ++renderGen.stitch;
    const settled = await Promise.allSettled(
      files.map((f) => decodeImageBitmap(f, (w) => toast(w.message, "warn"))),
    );
    const bitmaps: ImageBitmap[] = [];
    let firstErr: unknown = null;
    for (const r of settled) {
      if (r.status === "fulfilled") bitmaps.push(r.value);
      else if (firstErr === null) firstErr = r.reason;
    }
    try {
      if (firstErr !== null) throw firstErr;
      if (destroyed || myGen !== renderGen.stitch) return;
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
        commitTabPreview("stitch", URL.createObjectURL(blob), myGen);
      } finally {
        c.width = 0;
        c.height = 0;
      }
    } finally {
      for (const b of bitmaps) b.close();
    }
  }

  async function renderSingleSocialPreset(
    file: File,
    preset: (typeof SOCIAL_EXPORT_PRESETS)[number],
    fit: "contain" | "cover",
    bg: string,
    format: "image/png" | "image/webp" | "image/jpeg" | "image/avif",
    qualityPct: number,
  ): Promise<{ blob: Blob; ext: string }> {
    const extMap: Record<string, string> = {
      "image/png": "png",
      "image/webp": "webp",
      "image/jpeg": "jpg",
      "image/avif": "avif",
    };
    const qualityUnit = Math.max(0.1, Math.min(1, qualityPct / 100));
    const bmp = await decodeImageBitmap(file, (w) => toast(w.message, "warn"));
    try {
      const c = makeCanvas(preset.width, preset.height);
      try {
        const ctx = get2D(c, "images");
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, preset.width, preset.height);
        const scale =
          fit === "cover"
            ? Math.max(preset.width / bmp.width, preset.height / bmp.height)
            : Math.min(preset.width / bmp.width, preset.height / bmp.height);
        const dw = bmp.width * scale;
        const dh = bmp.height * scale;
        ctx.drawImage(bmp, (preset.width - dw) / 2, (preset.height - dh) / 2, dw, dh);

        if (format === "image/avif") {
          try {
            const imgData = ctx.getImageData(0, 0, preset.width, preset.height);
            const avifBlob = await encodeAvifWasm(imgData, qualityUnit);
            return { blob: avifBlob, ext: "avif" };
          } catch {
            const fallback = supportsWebpCanvasEncode() ? "image/webp" : "image/jpeg";
            const { blob } = await encodeCanvasBlob(c, fallback, qualityUnit);
            return { blob, ext: extMap[blob.type || fallback] ?? "jpg" };
          }
        }
        const target = format === "image/webp" && !supportsWebpCanvasEncode() ? "image/png" : format;
        const { blob } = await encodeCanvasBlob(c, target, qualityUnit);
        return { blob, ext: extMap[blob.type || target] ?? "png" };
      } finally {
        c.width = 0;
        c.height = 0;
      }
    } finally {
      bmp.close();
    }
  }

  async function renderSocialResize() {
    const file = files[0];
    const preset = SOCIAL_EXPORT_PRESETS.find((p) => p.id === selectedPresetId);
    if (!file || !preset || destroyed) return;
    const myGen = ++renderGen.presets;
    const { blob } = await renderSingleSocialPreset(
      file,
      preset,
      presetFit,
      collageBg,
      presetFormat,
      presetQuality,
    );
    if (destroyed || myGen !== renderGen.presets) return;
    commitTabPreview("presets", URL.createObjectURL(blob), myGen);
  }

  async function batchRenderSocialResize() {
    const preset = SOCIAL_EXPORT_PRESETS.find((p) => p.id === selectedPresetId);
    if (!files.length || !preset || batchPresetsBusy || destroyed) return;
    batchPresetsBusy = true;
    const snapshot = [...files];
    const out: Array<{ name: string; blob: Blob } | null> = new Array(snapshot.length).fill(null);
    let failCount = 0;
    try {
      await runBatch(
        snapshot,
        async (file, i) => {
          if (destroyed) return;
          try {
            const { blob, ext } = await renderSingleSocialPreset(
              file,
              preset,
              presetFit,
              collageBg,
              presetFormat,
              presetQuality,
            );
            const stem = file.name.replace(/\.[^.]+$/, "");
            out[i] = { name: `${stem}-${preset.id}.${ext}`, blob };
          } catch {
            failCount++;
          }
        },
        resolvedConcurrency(),
        (file) => ({ kind: "image", label: `preset-${file.name}`, bytes: file.size }),
      );
      const ready = out.filter((x): x is { name: string; blob: Blob } => x !== null);
      if (ready.length > 0) {
        await downloadBatch(ready, `social-${preset.id}-batch.zip`);
        toast(
          failCount > 0
            ? `Exported ${ready.length} framed image(s); ${failCount} failed`
            : `Exported ${ready.length} framed image(s)`,
          failCount > 0 ? "warn" : "success",
        );
      } else {
        toast("Batch social preset export failed", "error");
      }
    } finally {
      if (!destroyed) batchPresetsBusy = false;
    }
  }

  async function scanDuplicates() {
    if (files.length < 2) {
      toast("Select at least 2 images to scan duplicates", "warn");
      return;
    }
    scanningDupes = true;
    try {
      const snapshot = [...files];
      const candidates: Array<DuplicateCandidate | null> = new Array(snapshot.length).fill(null);
      await runBatch(
        snapshot,
        async (f, i) => {
          const bytes = new Uint8Array(await f.arrayBuffer());
          const { sha256: sha } = await computeHashes(bytes, ["sha256"]);
          const bmp = await decodeImageBitmap(f, (w) => toast(w.message, "warn"));
          try {
            const c = makeCanvas(64, 64);
            try {
              const ctx = get2D(c, "images");
              ctx.drawImage(bmp, 0, 0, 64, 64);
              const rgba = ctx.getImageData(0, 0, 64, 64).data;
              const dhash64 = await computeDHash64Async(rgba, 64, 64);
              candidates[i] = {
                id: `${i}-${f.name}`,
                name: f.name,
                bytes: f.size,
                width: bmp.width,
                height: bmp.height,
                sha256: sha,
                dhash64,
              };
            } finally {
              c.width = 0;
              c.height = 0;
            }
          } finally {
            bmp.close();
          }
        },
        resolvedConcurrency(),
        (f) => ({ kind: "image", label: `dhash-${f.name}`, bytes: f.size }),
      );
      dupClusters = clusterDuplicates(
        candidates.filter((c): c is DuplicateCandidate => c !== null),
        maxHamming,
      );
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

<StudioShell
  title="Collage, Stitch &amp; Layout Lab"
  description="Multi-image Collages, Stitch, Social Presets (61 targets), Code Snippet Social Cards, and perceptual dHash64 Duplicate Finder."
  icon="tools"
  tools={STUDIO_LABS_HUB_TOOLS}
  activeToolId="studio/batch"
  onSelectTool={(id) => navigate(id)}
  capabilityTool="studio"
  tabs={LAYOUT_TABS}
  {activeTab}
  onSelectTab={(id) => (activeTab = id as BatchTab)}
  statusText={files.length ? `${files.length} image(s) queued` : "Drop images or build a code card"}
  layout="single"
>
  {#snippet intake()}
    <div class="cz-card cz-batch-top">
      <div style="flex: 1 1 320px;">
        <FileDropzone
          accept="image/*"
          icon="collage"
          title="Drop multiple images to Collage, Stitch, Social-Resize or Find Duplicates"
          subtitle="Or paste from clipboard · Perceptual dHash64 runs locally in Rust WASM"
          multiple={true}
          hasFiles={files.length > 0}
          compactLabel={`${files.length} image(s) loaded · Replace images`}
          onFiles={(picked) => handleFiles(picked)}
        />
      </div>
      {#if activePreviewUrl}
        <button type="button" class="cz-btn cz-btn-primary" onclick={() => downloadBlobUrl(activePreviewUrl, `layout-${activeTab}.png`)}>Download Rendered PNG</button>
      {/if}
    </div>
  {/snippet}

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
      {#if tabPreviews.collage}
        <img class="cz-out-img" src={tabPreviews.collage} alt="Collage output" />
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
      {#if tabPreviews.stitch}
        <img class="cz-out-img" src={tabPreviews.stitch} alt="Stitched output" />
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
        <label>Padding <input type="number" min="12" max="80" bind:value={codePadding} style="width:64px" /></label>
        <label class="cz-inline-check"><input type="checkbox" bind:checked={codeLineNumbers} /> <span>Line Numbers</span></label>
        <button type="button" class="cz-btn cz-btn-primary" onclick={downloadCodeSvg}>Export SVG Card</button>
      </div>
      <textarea class="cz-code-input" rows="6" bind:value={codeText}></textarea>
      <img class="cz-out-img" src={codeSvgDataUrl} alt="Rendered syntax highlighted code preview" />
    </div>
  {:else if activeTab === "presets"}
    <div class="cz-card cz-panel">
      <div class="cz-chip-rail">
        {#each presetPlatforms as plat}
          <button type="button" class="cz-chip-btn {presetPlatform === plat ? 'is-active' : ''}" onclick={() => (presetPlatform = plat)}>
            {plat}
          </button>
        {/each}
      </div>
      <div class="cz-form-row">
        <input type="search" placeholder="Search 61 presets (Instagram, YouTube, Discord, A4)..." bind:value={presetSearch} />
        <select bind:value={selectedPresetId}>
          {#each filteredPresets as p}
            <option value={p.id}>{p.platform}: {p.name} ({p.width}x{p.height})</option>
          {/each}
        </select>
        <select bind:value={presetFit} aria-label="Framing mode">
          <option value="contain">Contain (Letterbox)</option>
          <option value="cover">Cover (Fill Crop)</option>
        </select>
        <select bind:value={presetFormat} aria-label="Social export format">
          <option value="image/png">PNG</option>
          <option value="image/webp">WebP</option>
          <option value="image/jpeg">JPEG</option>
          <option value="image/avif">AVIF</option>
        </select>
        {#if presetFormat !== "image/png"}
          <label style="flex-direction:row;align-items:center;gap:0.35rem;">Q {presetQuality}
            <input type="range" min="30" max="100" bind:value={presetQuality} style="width:76px;" />
          </label>
        {/if}
        <button type="button" class="cz-btn cz-btn-primary" disabled={!files.length || filteredPresets.length === 0 || batchPresetsBusy} onclick={renderSocialResize}>Frame First Image</button>
        {#if files.length > 1}
          <button type="button" class="cz-btn cz-btn-secondary" disabled={filteredPresets.length === 0 || batchPresetsBusy} onclick={batchRenderSocialResize}>
            {batchPresetsBusy ? "Exporting…" : `Batch Resize All (.zip) (${files.length})`}
          </button>
        {/if}
      </div>
      {#if tabPreviews.presets}
        <img class="cz-out-img" src={tabPreviews.presets} alt="Framed social export" />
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

  {#snippet bottomDock()}
    {#if activeTab === "collage"}
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" disabled={!files.length} onclick={renderCollage}>Build Collage</button>
      {#if tabPreviews.collage}
        <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" onclick={() => downloadBlobUrl(tabPreviews.collage, "layout-collage.png")}>Save PNG</button>
      {/if}
    {:else if activeTab === "stitch"}
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" disabled={!files.length} onclick={renderStitch}>Join Images</button>
      {#if tabPreviews.stitch}
        <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" onclick={() => downloadBlobUrl(tabPreviews.stitch, "layout-stitch.png")}>Save PNG</button>
      {/if}
    {:else if activeTab === "code"}
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" onclick={downloadCodeSvg}>Save SVG Card</button>
    {:else if activeTab === "presets"}
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" disabled={!files.length || filteredPresets.length === 0} onclick={renderSocialResize}>Apply Preset</button>
      {#if tabPreviews.presets}
        <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" onclick={() => downloadBlobUrl(tabPreviews.presets, "layout-presets.png")}>Save PNG</button>
      {/if}
    {:else if activeTab === "duplicates"}
      <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" disabled={files.length < 2 || scanningDupes} onclick={scanDuplicates}>
        {scanningDupes ? "Scanning..." : "Run Scan"}
      </button>
    {/if}
  {/snippet}
</StudioShell>

<style>
  .cz-batch-top {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    padding: 0.85rem 1rem;
    gap: 0.75rem;
  }
  .cz-panel {
    padding: 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
  }
  .cz-chip-rail {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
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
  .cz-form-row label.cz-inline-check {
    flex-direction: row;
    align-items: center;
    gap: 0.4rem;
    padding-bottom: 0.35rem;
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
    max-height: 60dvh;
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
