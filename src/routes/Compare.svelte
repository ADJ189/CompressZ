<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import StudioShell, { type StudioTabItem } from "../components/StudioShell.svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import MacIcon from "../components/MacIcon.svelte";
  import { STUDIO_LABS_HUB_TOOLS } from "../lib/studioHub";
  import { decodeImageBitmap } from "../lib/imageDecode";
  import { computeComparisonMetricsAsync, renderPixelDiffRgbaAsync, type CompareMetrics } from "../lib/imageCompare";
  import { comparePdfPagePair, type PdfTextDiffLine } from "../lib/pdfTools/comparePdf";
  import { consumeStagedUniversalFile, currentRoute, currentRouteUrl, stagedUniversalFile } from "../store";
  import { makeCanvas, get2D } from "../lib/gpu";
  import { encodeCanvasBlob } from "../lib/canvasEncode";
  import { formatBytes } from "../lib/types";
  import { navigate } from "../router";
  import { toast } from "../toast";

  type ViewMode = "slide" | "toggle" | "onion" | "side" | "diff";
  type CompareKind = "image" | "pdf";

  const COMPARE_TABS: readonly StudioTabItem[] = [
    { id: "image", label: "Image Compare (SSIM / Pixel)" },
    { id: "pdf", label: "PDF Compare (Visual + Text Diff)" },
  ];

  let compareKind = $state<CompareKind>("image");
  let fileA = $state<File | null>(null);
  let fileB = $state<File | null>(null);
  let urlA = $state<string | null>(null);
  let urlB = $state<string | null>(null);
  let diffUrl = $state<string | null>(null);
  let metrics = $state<CompareMetrics | null>(null);
  let mode = $state<ViewMode>("slide");
  let splitPct = $state(50);
  let onionOpacity = $state(50);
  let toggleA = $state(true);
  let diffGain = $state(4);
  let busy = $state(false);

  // PDF Compare State
  let pdfPageNum = $state(1);
  let pdfMaxPages = $state(1);
  let pdfCheckedPage = $state<number | null>(null);
  let pdfTextDiff = $state<PdfTextDiffLine[]>([]);
  let pdfAdded = $state(0);
  let pdfRemoved = $state(0);
  let pdfUnchanged = $state(0);
  let compareGen = 0;
  let stagedPdfActive = false;

  function revoke(u: string | null) {
    if (u) URL.revokeObjectURL(u);
  }

  onDestroy(() => {
    compareGen++;
    revoke(urlA);
    revoke(urlB);
    revoke(diffUrl);
  });

  function isPdfLikeFile(file: File): boolean {
    return file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
  }

  function applyStagedFile(): boolean {
    const staged = consumeStagedUniversalFile("tools/compare");
    const stagedList = staged?.files?.length ? staged.files : staged?.file ? [staged.file] : [];
    if (stagedList.length === 0 || !staged) return false;
    const isPdf = staged.actionId === "compare-pdf" || isPdfLikeFile(stagedList[0]);
    if (isPdf) {
      stagedPdfActive = true;
      compareKind = "pdf";
    }
    const matching = stagedList.filter((f) =>
      isPdf ? isPdfLikeFile(f) : !isPdfLikeFile(f),
    );
    if (matching.length >= 2 && !fileA && !fileB) {
      void pickFile("a", [matching[0]]);
      void pickFile("b", [matching[1]]);
    } else if (matching.length >= 1) {
      void pickFile(!fileA ? "a" : "b", [matching[0]]);
    }
    return isPdf;
  }

  function syncCompareKindFromUrl(routeUrl?: string) {
    const raw = routeUrl ?? (typeof location !== "undefined" ? `tools/compare${location.search}` : "tools/compare");
    const qIdx = raw.indexOf("?");
    const search = qIdx >= 0 ? raw.slice(qIdx) : typeof location !== "undefined" ? location.search : "";
    const k = new URLSearchParams(search).get("kind");
    if (k === "pdf") {
      stagedPdfActive = false;
      switchCompareKind("pdf", { updateUrl: false });
    } else if (k === "image") {
      stagedPdfActive = false;
      switchCompareKind("image", { updateUrl: false });
    } else if (k === null) {
      // Preserve PDF mode if a staged PDF (e.g., from PdfSuite) activated "pdf" on bare /tools/compare
      const staged = stagedUniversalFile.get();
      const pendingStagedPdf =
        staged?.targetRoute === "tools/compare" &&
        staged.file &&
        (staged.actionId === "compare-pdf" || isPdfLikeFile(staged.file));
      if (!stagedPdfActive && !pendingStagedPdf) {
        switchCompareKind("image", { updateUrl: false });
      }
    }
  }

  function switchCompareKind(next: CompareKind, opts: { updateUrl?: boolean } = {}) {
    if (next === "image") stagedPdfActive = false;
    if (opts.updateUrl !== false && typeof window !== "undefined") {
      const url = new URL(window.location.href);
      if (next === "pdf") url.searchParams.set("kind", "pdf");
      else url.searchParams.delete("kind");
      const nextSearch = url.search;
      if (nextSearch !== window.location.search) {
        history.replaceState({}, "", `${url.pathname}${nextSearch}${url.hash}`);
        currentRouteUrl.set(nextSearch ? `tools/compare${nextSearch}` : "tools/compare");
      }
    }
    if (compareKind === next) return;
    compareGen++;
    compareKind = next;
    fileA = null;
    fileB = null;
    revoke(urlA);
    revoke(urlB);
    revoke(diffUrl);
    urlA = null;
    urlB = null;
    diffUrl = null;
    metrics = null;
    pdfPageNum = 1;
    pdfMaxPages = 1;
    pdfCheckedPage = null;
    pdfTextDiff = [];
  }

  onMount(() => {
    let lastHandledRouteUrl = "";
    const unsubRoute = currentRouteUrl.subscribe((r) => {
      const effective =
        r && (r === "tools/compare" || r.startsWith("tools/compare?"))
          ? r
          : typeof location !== "undefined" && currentRoute.get() === "tools/compare"
            ? `tools/compare${location.search}`
            : "";
      if (!effective || effective === lastHandledRouteUrl) return;
      const hadExplicitPdfQuery = lastHandledRouteUrl.includes("kind=pdf");
      lastHandledRouteUrl = effective;
      if (hadExplicitPdfQuery && !effective.includes("?")) {
        stagedPdfActive = false;
      }
      applyStagedFile();
      syncCompareKindFromUrl(effective);
    });
    const unsubStaged = stagedUniversalFile.subscribe((item) => {
      if (item && currentRoute.get() === "tools/compare") applyStagedFile();
    });
    return () => {
      unsubRoute();
      unsubStaged();
    };
  });

  async function rgbaToUrl(rgba: Uint8ClampedArray, w: number, h: number): Promise<string> {
    const c = makeCanvas(w, h);
    try {
      get2D(c, "images").putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
      const { blob } = await encodeCanvasBlob(c, "image/png");
      return URL.createObjectURL(blob);
    } finally {
      c.width = 0;
      c.height = 0;
    }
  }

  async function pickFile(slot: "a" | "b", files: FileList | File[] | null) {
    const file = files?.[0];
    if (!file) return;
    compareGen++;
    pdfCheckedPage = null;
    if (file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf")) {
      compareKind = "pdf";
      pdfPageNum = 1;
      pdfMaxPages = 1;
    }
    if (slot === "a") {
      revoke(urlA);
      fileA = file;
      urlA = compareKind === "image" ? URL.createObjectURL(file) : null;
    } else {
      revoke(urlB);
      fileB = file;
      urlB = compareKind === "image" ? URL.createObjectURL(file) : null;
    }
    if (fileA && fileB) {
      await computeDiff();
    }
  }

  async function computeDiff() {
    if (!fileA || !fileB) return;
    const myGen = ++compareGen;
    const snapA = fileA;
    const snapB = fileB;
    const snapKind = compareKind;
    const snapPage = pdfPageNum;
    const snapGain = diffGain;
    busy = true;
    try {
      if (snapKind === "pdf") {
        const [bytesA, bytesB] = await Promise.all([
          new Uint8Array(await snapA.arrayBuffer()),
          new Uint8Array(await snapB.arrayBuffer()),
        ]);
        if (myGen !== compareGen) return;
        let res = await comparePdfPagePair(bytesA, bytesB, snapPage, snapGain);
        if (myGen !== compareGen) return;
        const maxPages = Math.max(1, res.pageCountA, res.pageCountB);
        let checkedPage = snapPage;
        if (snapPage > maxPages) {
          checkedPage = maxPages;
          res = await comparePdfPagePair(bytesA, bytesB, maxPages, snapGain);
          if (myGen !== compareGen) return;
        }

        const [rA, rB, rD] = await Promise.allSettled([
          res.report.leftRgba && res.report.width > 0 && res.report.height > 0
            ? rgbaToUrl(res.report.leftRgba, res.report.width, res.report.height)
            : Promise.resolve(null),
          res.report.rightRgba && res.report.width > 0 && res.report.height > 0
            ? rgbaToUrl(res.report.rightRgba, res.report.width, res.report.height)
            : Promise.resolve(null),
          res.report.diffRgba && res.report.width > 0 && res.report.height > 0
            ? rgbaToUrl(res.report.diffRgba, res.report.width, res.report.height)
            : Promise.resolve(null),
        ]);
        const nextA = rA.status === "fulfilled" ? rA.value : null;
        const nextB = rB.status === "fulfilled" ? rB.value : null;
        const nextD = rD.status === "fulfilled" ? rD.value : null;
        if (rA.status === "rejected" || rB.status === "rejected" || rD.status === "rejected") {
          revoke(nextA);
          revoke(nextB);
          revoke(nextD);
          const rejected = [rA, rB, rD].find(
            (r): r is PromiseRejectedResult => r.status === "rejected",
          )!;
          throw rejected.reason;
        }
        if (myGen !== compareGen) {
          revoke(nextA);
          revoke(nextB);
          revoke(nextD);
          return;
        }

        pdfMaxPages = maxPages;
        if (snapPage > maxPages) {
          pdfPageNum = maxPages;
        }
        pdfCheckedPage = checkedPage;
        metrics = res.report.metrics;
        pdfTextDiff = res.report.textDiff;
        pdfAdded = res.report.addedLines;
        pdfRemoved = res.report.removedLines;
        pdfUnchanged = res.report.unchangedLines;
        revoke(urlA);
        urlA = nextA;
        revoke(urlB);
        urlB = nextB;
        revoke(diffUrl);
        diffUrl = nextD;
        return;
      }

      if (!urlA) urlA = URL.createObjectURL(snapA);
      if (!urlB) urlB = URL.createObjectURL(snapB);
      let bmpA: ImageBitmap | null = null;
      let bmpB: ImageBitmap | null = null;
      try {
        const [rA, rB] = await Promise.allSettled([
          decodeImageBitmap(snapA, (w) => toast(w.message, "warn")),
          decodeImageBitmap(snapB, (w) => toast(w.message, "warn")),
        ]);
        if (rA.status === "fulfilled") bmpA = rA.value;
        if (rB.status === "fulfilled") bmpB = rB.value;
        if (rA.status === "rejected") throw rA.reason;
        if (rB.status === "rejected") throw rB.reason;
        if (!bmpA || !bmpB) return;
        if (myGen !== compareGen) return;
        const maxSide = 768;
        const scale = Math.min(1, maxSide / Math.max(bmpA.width, bmpA.height, 1));
        const w = Math.max(1, Math.round(bmpA.width * scale));
        const h = Math.max(1, Math.round(bmpA.height * scale));
        const cA = makeCanvas(w, h);
        const cB = makeCanvas(w, h);
        const cD = makeCanvas(w, h);
        try {
          const ctxA = get2D(cA, "images");
          const ctxB = get2D(cB, "images");
          ctxA.drawImage(bmpA, 0, 0, w, h);
          ctxB.drawImage(bmpB, 0, 0, w, h);
          const pxA = ctxA.getImageData(0, 0, w, h).data;
          const pxB = ctxB.getImageData(0, 0, w, h).data;
          const computedMetrics = await computeComparisonMetricsAsync(pxA, pxB, w, h);
          if (myGen !== compareGen) return;
          const diffRgba = await renderPixelDiffRgbaAsync(pxA, pxB, w, h, snapGain);
          if (myGen !== compareGen) return;
          const ctxD = get2D(cD, "images");
          ctxD.putImageData(new ImageData(new Uint8ClampedArray(diffRgba), w, h), 0, 0);
          const { blob } = await encodeCanvasBlob(cD, "image/png");
          const nextD = URL.createObjectURL(blob);
          if (myGen !== compareGen) {
            revoke(nextD);
            return;
          }
          metrics = computedMetrics;
          revoke(diffUrl);
          diffUrl = nextD;
        } finally {
          cA.width = 0;
          cA.height = 0;
          cB.width = 0;
          cB.height = 0;
          cD.width = 0;
          cD.height = 0;
        }
      } finally {
        bmpA?.close();
        bmpB?.close();
      }
    } catch (err) {
      if (myGen === compareGen) {
        toast(err instanceof Error ? err.message : "Comparison failed", "error");
      }
    } finally {
      if (myGen === compareGen) {
        busy = false;
      }
    }
  }
</script>

<StudioShell
  title="Image & PDF Compare Pro"
  description="Inspect images or PDF documents side-by-side, via split slider, onion-skin blend, or amplified pixel diff heatmap with SSIM, PSNR & line-by-line PDF text diff."
  icon="compare"
  tools={STUDIO_LABS_HUB_TOOLS}
  activeToolId="tools/compare"
  onSelectTool={(id) => navigate(id)}
  capabilityTool={compareKind === "pdf" ? "pdf" : "studio"}
  tabs={COMPARE_TABS}
  activeTab={compareKind}
  onSelectTab={(id) => switchCompareKind(id as CompareKind)}
  statusText={metrics ? `SSIM ${metrics.ssim.toFixed(4)} · PSNR ${Number.isFinite(metrics.psnr) ? `${metrics.psnr.toFixed(1)} dB` : "∞"}` : compareKind === "pdf" ? "PDF Visual + Text Diff" : "Image SSIM / Pixel Diff"}
  layout="single"
>
  {#snippet toolbarActions()}
    {#if compareKind === "pdf" && fileA && fileB}
      <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" disabled={busy || pdfPageNum <= 1} onclick={() => { pdfPageNum--; void computeDiff(); }}><MacIcon name="arrow-left" size={13} /> Prev</button>
      <span class="cz-opt-label">Page {pdfPageNum} / {pdfMaxPages}</span>
      <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" disabled={busy || pdfPageNum >= pdfMaxPages} onclick={() => { pdfPageNum++; void computeDiff(); }}>Next <MacIcon name="arrow-right" size={13} /></button>
    {/if}
  {/snippet}

  <div class="cz-cmp-pickers">
    <FileDropzone
      accept={compareKind === "pdf" ? "application/pdf,.pdf" : "image/*,.heic,.heif,.jxl,.qoi,.tif,.tiff,.bmp"}
      icon={compareKind === "pdf" ? "pdf" : "image"}
      title={fileA ? `Reference A: ${fileA.name}` : compareKind === "pdf" ? "Drop Reference PDF A" : "Drop Reference Image A"}
      subtitle={fileA ? formatBytes(fileA.size) : "Baseline file"}
      multiple={false}
      hasFiles={Boolean(fileA)}
      compactLabel={fileA ? `A: ${fileA.name} (${formatBytes(fileA.size)})` : "Replace File A"}
      onFiles={(files) => pickFile("a", files)}
    />
    <FileDropzone
      accept={compareKind === "pdf" ? "application/pdf,.pdf" : "image/*,.heic,.heif,.jxl,.qoi,.tif,.tiff,.bmp"}
      icon={compareKind === "pdf" ? "pdf-suite" : "images"}
      title={fileB ? `Candidate B: ${fileB.name}` : compareKind === "pdf" ? "Drop Candidate PDF B" : "Drop Candidate Image B"}
      subtitle={fileB ? formatBytes(fileB.size) : "Modified / compressed file"}
      multiple={false}
      hasFiles={Boolean(fileB)}
      compactLabel={fileB ? `B: ${fileB.name} (${formatBytes(fileB.size)})` : "Replace File B"}
      onFiles={(files) => pickFile("b", files)}
    />
  </div>

  {#if urlA || urlB}
    {#if urlA && urlB}
      <div class="cz-options-pill-bar">
        <div class="cz-segmented-track" role="tablist" aria-label="Comparison view mode">
          {#each [["slide", "Slide", "compare"], ["toggle", "Toggle", "refresh"], ["onion", "Opacity", "layers"], ["side", "Side-by-Side", "columns"], ["diff", "Pixel Diff", "eye"]] as [id, label, iconName]}
            <button
              type="button"
              role="tab"
              aria-selected={mode === id}
              class="cz-segmented-item {mode === id ? 'is-active' : ''}"
              onclick={() => (mode = id as ViewMode)}
            >
              <MacIcon name={iconName} size={13} />
              <span>{label}</span>
            </button>
          {/each}
        </div>

        {#if metrics}
          <div class="cz-cmp-pro-metrics">
            <span>SSIM <strong>{metrics.ssim.toFixed(4)}</strong></span>
            <span>PSNR <strong>{Number.isFinite(metrics.psnr) ? `${metrics.psnr.toFixed(2)} dB` : "∞"}</strong></span>
            <span>MAE <strong>{metrics.mae.toFixed(2)}</strong></span>
            <span>RMSE <strong>{metrics.rmse.toFixed(2)}</strong></span>
            <span>Diff <strong>{metrics.aePercent.toFixed(1)}%</strong></span>
          </div>
        {/if}
      </div>

      <div class="cz-card cz-pro-stage" style="--split: {splitPct}%;">
        {#if mode === "slide"}
          <img src={urlB} alt="Candidate B" class="cz-pro-img" />
          <div class="cz-pro-clip">
            <img src={urlA} alt="Reference A" class="cz-pro-img" />
          </div>
          <div class="cz-pro-line" style="left: {splitPct}%;"></div>
        {:else if mode === "toggle"}
          <button type="button" class="cz-pro-toggle" onclick={() => (toggleA = !toggleA)}>
            <img src={toggleA ? urlA : urlB} alt={toggleA ? "Image A" : "Image B"} class="cz-pro-img" />
          </button>
        {:else if mode === "onion"}
          <img src={urlA} alt="Reference A" class="cz-pro-img" />
          <img src={urlB} alt="Candidate B" class="cz-pro-img" style="opacity: {onionOpacity / 100};" />
        {:else if mode === "side"}
          <div class="cz-pro-side">
            <img src={urlA} alt="Reference A" />
            <img src={urlB} alt="Candidate B" />
          </div>
        {:else if mode === "diff" && diffUrl}
          <img src={diffUrl} alt="Pixel difference heatmap" class="cz-pro-img" />
        {/if}
      </div>

      <div class="cz-options-pill-bar">
        {#if mode === "slide"}
          <label for="pro-split" class="cz-opt-label">Split ({splitPct}%)</label>
          <input id="pro-split" type="range" min="0" max="100" bind:value={splitPct} class="cz-range-slider" />
        {:else if mode === "onion"}
          <label for="pro-onion" class="cz-opt-label">Opacity ({onionOpacity}%)</label>
          <input id="pro-onion" type="range" min="0" max="100" bind:value={onionOpacity} class="cz-range-slider" />
        {:else if mode === "diff"}
          <label for="pro-gain" class="cz-opt-label">Gain ({diffGain}x)</label>
          <input
            id="pro-gain"
            type="range"
            min="1"
            max="20"
            value={diffGain}
            class="cz-range-slider"
            oninput={(e) => {
              diffGain = Number((e.target as HTMLInputElement).value);
              void computeDiff();
            }}
          />
        {:else if mode === "toggle"}
          <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" onclick={() => (toggleA = !toggleA)}>
            <MacIcon name="refresh" size={12} />
            Showing {toggleA ? "Image A" : "Image B"} — Toggle
          </button>
        {:else}
          <span class="cz-opt-label">Side-by-side comparison active</span>
        {/if}
      </div>
    {:else}
      <div class="cz-card cz-pro-stage">
        <div class="cz-pro-side">
          {#if urlA}
            <img src={urlA} alt="Reference A" />
          {:else if compareKind === "pdf" && pdfCheckedPage !== null}
            <div class="cz-missing-page">Page {pdfCheckedPage} is absent in Reference A</div>
          {:else}
            <div class="cz-missing-page">Select Reference {compareKind === "pdf" ? "PDF" : "Image"} A to compare</div>
          {/if}
          {#if urlB}
            <img src={urlB} alt="Candidate B" />
          {:else if compareKind === "pdf" && pdfCheckedPage !== null}
            <div class="cz-missing-page">Page {pdfCheckedPage} is absent in Candidate B</div>
          {:else}
            <div class="cz-missing-page">Select Candidate {compareKind === "pdf" ? "PDF" : "Image"} B to compare</div>
          {/if}
        </div>
      </div>
    {/if}
  {/if}

  {#if compareKind === "pdf" && pdfTextDiff.length > 0}
    <div class="cz-card cz-pdf-text-diff">
      <div class="cz-pdf-diff-head">
        <strong>Extracted Text Diff (Page {pdfPageNum})</strong>
        <div class="cz-pdf-diff-counts">
          <span class="is-add">+{pdfAdded} added</span>
          <span class="is-del">-{pdfRemoved} removed</span>
          <span>{pdfUnchanged} unchanged</span>
        </div>
      </div>
      <div class="cz-pdf-diff-scroll">
        {#each pdfTextDiff as line}
          <div class="cz-diff-line is-{line.kind}">
            <span class="cz-diff-num">{line.aLineNum ?? ""}</span>
            <span class="cz-diff-num">{line.bLineNum ?? ""}</span>
            <span class="cz-diff-sigil">{line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}</span>
            <span class="cz-diff-text">{line.text}</span>
          </div>
        {/each}
      </div>
    </div>
  {/if}

  {#snippet bottomDock()}
    {#if compareKind === "pdf" && fileA && fileB}
      <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" disabled={busy || pdfPageNum <= 1} onclick={() => { pdfPageNum--; void computeDiff(); }}><MacIcon name="arrow-left" size={13} /> Prev</button>
      <span class="cz-opt-label">Page {pdfPageNum}/{pdfMaxPages}</span>
      <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" disabled={busy || pdfPageNum >= pdfMaxPages} onclick={() => { pdfPageNum++; void computeDiff(); }}>Next <MacIcon name="arrow-right" size={13} /></button>
    {:else if urlA && urlB}
      <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm {mode === 'slide' ? 'cz-btn-primary' : ''}" aria-pressed={mode === "slide"} onclick={() => (mode = "slide")}>Slide</button>
      <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm {mode === 'side' ? 'cz-btn-primary' : ''}" aria-pressed={mode === "side"} onclick={() => (mode = "side")}>Side</button>
      <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm {mode === 'diff' ? 'cz-btn-primary' : ''}" aria-pressed={mode === "diff"} onclick={() => (mode = "diff")}>Diff</button>
    {:else}
      <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" onclick={() => switchCompareKind(compareKind === "image" ? "pdf" : "image")}>
        Switch to {compareKind === "image" ? "PDF Compare" : "Image Compare"}
      </button>
    {/if}
  {/snippet}
</StudioShell>

<style>
  .cz-cmp-pickers {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: 0.85rem;
    margin-bottom: 0.9rem;
  }
  .cz-pdf-text-diff {
    margin-top: 0.9rem;
    padding: 0.85rem 1rem;
  }
  .cz-pdf-diff-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 0.6rem;
    font-size: 0.84rem;
  }
  .cz-pdf-diff-counts {
    display: flex;
    gap: 0.7rem;
    font-family: var(--mono);
    font-size: 0.76rem;
  }
  .cz-pdf-diff-counts .is-add { color: #16a34a; font-weight: 700; }
  .cz-pdf-diff-counts .is-del { color: #dc2626; font-weight: 700; }
  .cz-pdf-diff-scroll {
    max-height: 320px;
    overflow: auto;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--bg2);
    font-family: var(--mono);
    font-size: 0.76rem;
  }
  .cz-diff-line {
    display: grid;
    grid-template-columns: 2.2rem 2.2rem 1.2rem 1fr;
    gap: 0.35rem;
    padding: 0.14rem 0.5rem;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .cz-diff-line.is-add { background: rgba(22, 163, 74, 0.14); }
  .cz-diff-line.is-del { background: rgba(220, 38, 38, 0.14); }
  .cz-diff-num { color: var(--text-3); text-align: right; user-select: none; }
  .cz-diff-sigil { font-weight: 700; user-select: none; }
  .cz-cmp-pro-metrics {
    display: flex;
    flex-wrap: wrap;
    gap: 0.85rem;
    font-family: var(--mono);
    font-size: 0.78rem;
    color: var(--text-2);
  }
  .cz-pro-stage {
    position: relative;
    height: min(60dvh, 520px);
    overflow: hidden;
    margin: 0.85rem 0;
    background: repeating-conic-gradient(var(--bg2) 0% 25%, var(--surface2) 0% 50%) 50% / 16px 16px;
  }
  .cz-pro-img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
    pointer-events: none;
  }
  .cz-pro-clip {
    position: absolute;
    inset: 0;
    clip-path: inset(0 calc(100% - var(--split)) 0 0);
    pointer-events: none;
  }
  .cz-pro-line {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 2px;
    background: var(--accent);
    transform: translateX(-50%);
    pointer-events: none;
  }
  .cz-pro-toggle {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    border: none;
    background: transparent;
    cursor: pointer;
  }
  .cz-pro-side {
    position: absolute;
    inset: 0;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 4px;
  }
  .cz-pro-side img {
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
  .cz-missing-page {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1rem;
    font-size: 0.85rem;
    color: var(--text-3);
    background: var(--surface);
    border: 1px dashed var(--border-mid);
    border-radius: var(--r-sm);
  }
</style>
