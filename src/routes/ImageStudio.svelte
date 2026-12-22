<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import StudioShell, { type StudioTabItem } from "../components/StudioShell.svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import MacIcon from "../components/MacIcon.svelte";
  import { STUDIO_LABS_HUB_TOOLS } from "../lib/studioHub";
  import { decodeImageBitmap } from "../lib/imageDecode";
  import { makeCanvas, get2D } from "../lib/gpu";
  import { encodeCanvasBlob } from "../lib/canvasEncode";
  import { detectContentBoundsWasm, sauvolaBinarizeWasm } from "../lib/wasm/imagingWasm";
  import {
    FILTER_CATALOG,
    parseCubeLut,
    type CubeLut,
    type CurvePoint,
    type FilterPresetMeta,
    type FilterStep,
  } from "../lib/filters/filterCatalog";
  import { ShaderPipeline, SHADER_PRESETS } from "../lib/filters/shaderPipeline";
  import { applyDitherRgbaAsync, rgbaToAscii, type DitherAlgorithm } from "../lib/filters/ditherAscii";
  import {
    SHAPE_MASKS,
    getShapeMaskPath,
    cropRgba,
    rotateFlipRgba,
    warpPerspectiveRgbaAsync,
    planImageGridSplit,
    type ShapeMaskId,
  } from "../lib/imageEdit/geometry";
  import { embedLsbMessage, extractLsbMessage, maxStegoCapacityBytes } from "../lib/imageEdit/watermarkStego";
  import {
    DEFAULT_DESKTOP_UNDO_MAX_BYTES,
    DEFAULT_MOBILE_UNDO_MAX_BYTES,
    DEFAULT_UNDO_MAX_ENTRIES,
    cloneCurveState,
    createStudioSnapshot,
    pushBoundedUndoSnapshot,
    type StudioCurveChannel,
    type StudioCurveState,
    type StudioSnapshot,
  } from "../lib/imageEdit/studioHistory";
  import { downloadBatch } from "../lib/batchDownload";
  import { runBatch } from "../lib/batch";
  import { runScheduled } from "../lib/resourceManager";
  import { encodeAvifWasm } from "../lib/avifEncode";
  import { supportsWebpCanvasEncode } from "../lib/browserProfile";
  import { getSettings, resolveExecutionProfile, resolvedConcurrency } from "../lib/settings";
  import ConcurrencyControl from "../components/ConcurrencyControl.svelte";
  import { currentRouteUrl } from "../store";
  import { toast } from "../toast";
  import { navigate } from "../router";

  type StudioTab = "crop" | "filters" | "shader" | "dither" | "transform" | "draw" | "stego";

  const STUDIO_TABS: readonly StudioTabItem[] = [
    { id: "filters", label: "Filters, Curves & LUT", badge: String(FILTER_CATALOG.length) },
    { id: "crop", label: "Crop & Aspect" },
    { id: "shader", label: "GLSL Shader Studio" },
    { id: "dither", label: "Dither & ASCII", badge: "14" },
    { id: "transform", label: "Warp, Masks & Split" },
    { id: "draw", label: "Watermark" },
    { id: "stego", label: "LSB Steganography" },
  ];

  const FILTER_CATEGORIES: Array<"All" | FilterPresetMeta["category"]> = [
    "All",
    "Tone & Color",
    "Film & Stylize",
    "Blur & Sharpen",
    "Edge & Artistic",
    "Retro & Glitch",
    "Accessibility",
  ];

  let activeTab = $state<StudioTab>("filters");
  let srcFile = $state<File | null>(null);
  let srcWidth = $state(0);
  let srcHeight = $state(0);
  let baseRgba = $state<Uint8ClampedArray | null>(null);
  let workingRgba = $state<Uint8ClampedArray | null>(null);
  let origUrl = $state<string | null>(null);
  let previewUrl = $state<string | null>(null);
  let usedWebGL2 = $state(false);
  let busy = $state(false);
  let destroyed = false;
  let imageGen = 0;
  let loadOrResetGen = 0;
  let editGen = 0;
  let renderGen = 0;
  let editQueue: Promise<void> = Promise.resolve();

  // Stage inspection & Undo stack
  type CurveChannel = StudioCurveChannel;
  function defaultCurveState(): StudioCurveState {
    return {
      master: { shadows: 0, mid: 0.5, highlights: 1 },
      red: { shadows: 0, mid: 0.5, highlights: 1 },
      green: { shadows: 0, mid: 0.5, highlights: 1 },
      blue: { shadows: 0, mid: 0.5, highlights: 1 },
    };
  }
  let undoStack = $state<StudioSnapshot[]>([]);
  let pendingSliderSnapshot: StudioSnapshot | null = null;
  let previewGen = 0;
  let compareSplit = $state(false);
  let comparePct = $state(50);
  let stageZoom = $state<"fit" | "actual">("fit");
  let exportFormat = $state<"image/png" | "image/webp" | "image/jpeg" | "image/avif">("image/png");
  let exportQuality = $state(90);
  let batchFiles = $state<File[]>([]);
  let batchBusy = $state(false);
  let batchProgress = $state<{ done: number; total: number }>({ done: 0, total: 0 });

  // Filters, Curves & LUT
  let filterCat = $state<"All" | FilterPresetMeta["category"]>("All");
  let filterSearch = $state("");
  let activeFilters = $state<FilterStep[]>([]);
  let lutInfo = $state<CubeLut | null>(null);
  let lutStrength = $state(1.0);

  let curveChannel = $state<CurveChannel>("master");
  let curveState = $state<StudioCurveState>(defaultCurveState());

  const filteredCatalog = $derived.by(() => {
    const q = filterSearch.trim().toLowerCase();
    return FILTER_CATALOG.filter((f) => {
      if (filterCat !== "All" && f.category !== filterCat) return false;
      if (!q) return true;
      return f.label.toLowerCase().includes(q) || f.category.toLowerCase().includes(q);
    });
  });

  // Shader Studio
  let shaderSource = $state(SHADER_PRESETS[0].fragmentSource);
  let shaderIntensity = $state(0.8);
  let shaderError = $state<string | null>(null);
  const pipeline = new ShaderPipeline();

  // Dither & ASCII
  let ditherAlgo = $state<DitherAlgorithm>("floyd-steinberg");
  let ditherLevels = $state(2);
  let ditherGray = $state(true);
  let asciiOutput = $state("");
  let asciiCols = $state(72);

  // Interactive Crop & Aspect Ratio
  type AspectPreset = "free" | "1:1" | "4:3" | "16:9" | "9:16" | "4:5";
  let cropAspect = $state<AspectPreset>("free");
  let cropX = $state(5);
  let cropY = $state(5);
  let cropW = $state(90);
  let cropH = $state(90);

  // Transform / Mask / Split
  let rotateSteps = $state<0 | 1 | 2 | 3>(0);
  let flipH = $state(false);
  let flipV = $state(false);
  let shapeMask = $state<ShapeMaskId>("none" as ShapeMaskId);
  let splitRows = $state(2);
  let splitCols = $state(2);
  let tlX = $state(0), tlY = $state(0);
  let trX = $state(100), trY = $state(0);
  let brX = $state(100), brY = $state(100);
  let blX = $state(0), blY = $state(100);

  // Draw / Watermark
  let wmText = $state("CompressZ");
  let wmOpacity = $state(0.28);
  let wmTiled = $state(true);
  let wmColor = $state("#ffffff");

  // Steganography
  let stegoMessage = $state("");
  let stegoDecoded = $state("");
  let stegoCap = $derived(srcWidth && srcHeight ? maxStegoCapacityBytes(srcWidth, srcHeight) : 0);

  function revoke(u: string | null) {
    if (u) URL.revokeObjectURL(u);
  }

  onDestroy(() => {
    destroyed = true;
    imageGen++;
    loadOrResetGen++;
    editGen++;
    renderGen++;
    previewGen++;
    pendingSliderSnapshot = null;
    revoke(origUrl);
    revoke(previewUrl);
    pipeline.dispose();
  });

  function syncTabFromUrl() {
    if (typeof location === "undefined") return;
    const t = new URLSearchParams(location.search).get("tab") as StudioTab | null;
    if (t && STUDIO_TABS.some((tab) => tab.id === t)) {
      activeTab = t;
    }
  }

  onMount(() => {
    syncTabFromUrl();
    const unsub = currentRouteUrl.subscribe((r) => {
      if (r === "studio/image" || r.startsWith("studio/image?")) syncTabFromUrl();
    });
    return unsub;
  });

  function getUndoLimits() {
    const profile = resolveExecutionProfile();
    const isConstrained =
      profile.browserProfile.formFactor === "mobile" ||
      getSettings().resourceMode === "memory-saver";
    return {
      maxEntries: DEFAULT_UNDO_MAX_ENTRIES,
      maxBytes: isConstrained
        ? DEFAULT_MOBILE_UNDO_MAX_BYTES
        : DEFAULT_DESKTOP_UNDO_MAX_BYTES,
    };
  }

  function captureSnapshot(): StudioSnapshot | null {
    if (!baseRgba || !srcWidth || !srcHeight) return null;
    return createStudioSnapshot(
      {
        baseRgba,
        workingRgba,
        width: srcWidth,
        height: srcHeight,
        activeFilters,
        lutInfo,
        lutStrength,
        curveState,
        rotateSteps,
        flipH,
        flipV,
        shaderSource,
        shaderIntensity,
      },
      undoStack[undoStack.length - 1],
    );
  }

  function commitUndoSnapshot(snap: StudioSnapshot | null) {
    if (!snap) return;
    undoStack = pushBoundedUndoSnapshot(undoStack, snap, getUndoLimits());
  }

  function beginSliderGesture() {
    if (!pendingSliderSnapshot) {
      pendingSliderSnapshot = captureSnapshot();
    }
  }

  function enqueueStudioEdit(
    task: (myImgGen: number, myResetGen: number, myEditGen: number) => Promise<void>,
  ): Promise<void> {
    const myImgGen = imageGen;
    const myResetGen = loadOrResetGen;
    const myEditGen = ++editGen;
    const next = editQueue.then(async () => {
      if (destroyed || myImgGen !== imageGen || myResetGen !== loadOrResetGen) return;
      busy = true;
      try {
        await task(myImgGen, myResetGen, myEditGen);
      } finally {
        if (!destroyed && myImgGen === imageGen) {
          busy = false;
        }
      }
    });
    editQueue = next.catch(() => {});
    return next;
  }

  async function undoLastStep() {
    if (undoStack.length === 0) return;
    const last = undoStack[undoStack.length - 1];
    if (!last) return;
    pendingSliderSnapshot = null;
    loadOrResetGen++;
    renderGen++;
    const myImgGen = imageGen;
    const myResetGen = loadOrResetGen;
    busy = true;
    try {
      undoStack = undoStack.slice(0, -1);
      srcWidth = last.width;
      srcHeight = last.height;
      baseRgba = last.baseRgba;
      workingRgba = last.workingRgba;
      activeFilters = last.activeFilters.map((f) => ({ ...f }));
      lutInfo = last.lutInfo;
      lutStrength = last.lutStrength;
      curveState = cloneCurveState(last.curveState);
      rotateSteps = last.rotateSteps;
      flipH = last.flipH;
      flipV = last.flipV;
      shaderSource = last.shaderSource;
      shaderIntensity = last.shaderIntensity;
      await renderBufferToPreview(workingRgba, srcWidth, srcHeight, myImgGen);
      if (!destroyed && myImgGen === imageGen && myResetGen === loadOrResetGen) {
        toast("Reverted last edit", "info");
      }
    } finally {
      if (!destroyed && myImgGen === imageGen) {
        busy = false;
      }
    }
  }

  async function renderBufferToBlob(rgba: Uint8ClampedArray, w: number, h: number): Promise<Blob> {
    const c = makeCanvas(w, h);
    try {
      const ctx = get2D(c, "images");
      ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
      const { blob } = await encodeCanvasBlob(c, "image/png");
      return blob;
    } finally {
      c.width = 0;
      c.height = 0;
    }
  }

  async function renderBufferToUrl(rgba: Uint8ClampedArray, w: number, h: number): Promise<string> {
    const blob = await renderBufferToBlob(rgba, w, h);
    return URL.createObjectURL(blob);
  }

  async function renderBufferToPreview(
    rgba: Uint8ClampedArray,
    w: number,
    h: number,
    expectedImageGen = imageGen,
  ) {
    const gen = ++previewGen;
    const nextUrl = await renderBufferToUrl(rgba, w, h);
    if (destroyed || gen !== previewGen || expectedImageGen !== imageGen) {
      revoke(nextUrl);
      return;
    }
    revoke(previewUrl);
    previewUrl = nextUrl;
  }

  async function loadSourceFile(files: FileList | File[] | null) {
    const fileList = files ? Array.from(files) : [];
    const file = fileList[0];
    if (!file || destroyed) return;
    batchFiles = fileList;
    const myGen = ++imageGen;
    loadOrResetGen++;
    editGen++;
    renderGen++;
    previewGen++;
    pendingSliderSnapshot = null;
    busy = true;
    let initialUrl: string | null = null;
    let initialPreviewUrl: string | null = null;
    try {
      await runScheduled(
        { kind: "image", label: file.name, bytes: file.size },
        async () => {
          const bmp = await decodeImageBitmap(file, (w) => toast(w.message, "warn"));
          try {
            if (destroyed || myGen !== imageGen) return;
            const maxDim = 1400;
            const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height, 1));
            const w = Math.max(1, Math.round(bmp.width * scale));
            const h = Math.max(1, Math.round(bmp.height * scale));
            let nextBase: Uint8ClampedArray;
            const c = makeCanvas(w, h);
            try {
              const ctx = get2D(c, "images");
              ctx.drawImage(bmp, 0, 0, w, h);
              const px = ctx.getImageData(0, 0, w, h).data;
              if (destroyed || myGen !== imageGen) return;
              nextBase = new Uint8ClampedArray(px);
            } finally {
              c.width = 0;
              c.height = 0;
            }

            const previewBlob = await renderBufferToBlob(nextBase, w, h);
            if (destroyed || myGen !== imageGen) return;
            initialUrl = URL.createObjectURL(previewBlob);
            initialPreviewUrl = URL.createObjectURL(previewBlob);
            if (destroyed || myGen !== imageGen) {
              revoke(initialUrl);
              revoke(initialPreviewUrl);
              initialUrl = null;
              initialPreviewUrl = null;
              return;
            }

            ++previewGen;
            revoke(origUrl);
            revoke(previewUrl);
            origUrl = initialUrl;
            previewUrl = initialPreviewUrl;
            initialUrl = null;
            initialPreviewUrl = null;

            srcFile = file;
            srcWidth = w;
            srcHeight = h;
            baseRgba = nextBase;
            workingRgba = nextBase;
            undoStack = [];
            cropAspect = "free";
            cropX = 5;
            cropY = 5;
            cropW = 90;
            cropH = 90;
            rotateSteps = 0;
            flipH = false;
            flipV = false;
            activeFilters = [];
            lutInfo = null;
            lutStrength = 1.0;
            shaderError = null;
            curveState = defaultCurveState();
            asciiOutput = "";
            stegoDecoded = "";
          } finally {
            bmp.close();
          }
        },
      );
    } catch (err) {
      revoke(initialUrl);
      revoke(initialPreviewUrl);
      if (!destroyed && myGen === imageGen) {
        toast(err instanceof Error ? err.message : "Failed to load image", "error");
      }
    } finally {
      if (!destroyed && myGen === imageGen) {
        busy = false;
      }
    }
  }

  function applyAspectPreset(preset: AspectPreset) {
    cropAspect = preset;
    if (preset === "free" || !srcWidth || !srcHeight) return;
    const ratioMap: Record<Exclude<AspectPreset, "free">, number> = {
      "1:1": 1,
      "4:3": 4 / 3,
      "16:9": 16 / 9,
      "9:16": 9 / 16,
      "4:5": 4 / 5,
    };
    const targetRatio = ratioMap[preset];
    let wPx = Math.min(srcWidth, Math.max(1, srcWidth * (cropW / 100)));
    let hPx = wPx / targetRatio;
    if (hPx > srcHeight) {
      hPx = srcHeight * 0.9;
      wPx = hPx * targetRatio;
    }
    if (wPx > srcWidth) {
      wPx = srcWidth * 0.9;
      hPx = wPx / targetRatio;
    }
    const nextW = Math.min(100, (wPx / srcWidth) * 100);
    const nextH = Math.min(100, (hPx / srcHeight) * 100);
    cropW = nextW;
    cropH = nextH;
    cropX = Math.max(0, (100 - nextW) / 2);
    cropY = Math.max(0, (100 - nextH) / 2);
  }

  async function autoTrimWhitespace() {
    const target = workingRgba ?? baseRgba;
    if (!target || !srcWidth || !srcHeight) return;
    const myGen = imageGen;
    busy = true;
    try {
      const bounds = await detectContentBoundsWasm(target, srcWidth, srcHeight, 16);
      if (myGen !== imageGen) return;
      if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
        toast("No solid margin whitespace detected to trim", "info");
        return;
      }
      cropAspect = "free";
      const xPct = Math.max(0, Math.floor((bounds.x / srcWidth) * 100));
      const yPct = Math.max(0, Math.floor((bounds.y / srcHeight) * 100));
      const rightPct = Math.min(100, Math.ceil(((bounds.x + bounds.width) / srcWidth) * 100));
      const bottomPct = Math.min(100, Math.ceil(((bounds.y + bounds.height) / srcHeight) * 100));
      cropX = xPct;
      cropY = yPct;
      cropW = Math.max(1, rightPct - xPct);
      cropH = Math.max(1, bottomPct - yPct);
      toast(`Auto-detected content region (${bounds.width}×${bounds.height} px)`, "success");
    } finally {
      if (myGen === imageGen) busy = false;
    }
  }

  async function applyInteractiveCrop() {
    if (!workingRgba && !baseRgba) return;
    await enqueueStudioEdit(async (myImgGen, myResetGen) => {
      const source = workingRgba ?? baseRgba;
      if (!source || !srcWidth || !srcHeight) return;
      const snap = captureSnapshot();
      const x = Math.max(0, Math.min(srcWidth - 1, Math.round((cropX / 100) * srcWidth)));
      const y = Math.max(0, Math.min(srcHeight - 1, Math.round((cropY / 100) * srcHeight)));
      const right = Math.max(
        x + 1,
        Math.min(srcWidth, Math.round(((cropX + cropW) / 100) * srcWidth)),
      );
      const bottom = Math.max(
        y + 1,
        Math.min(srcHeight, Math.round(((cropY + cropH) / 100) * srcHeight)),
      );
      const cw = right - x;
      const ch = bottom - y;
      const cropped = cropRgba(source, srcWidth, x, y, cw, ch);
      const nextBuf = new Uint8ClampedArray(cropped);
      if (destroyed || myImgGen !== imageGen || myResetGen !== loadOrResetGen) return;
      commitUndoSnapshot(snap);
      srcWidth = cw;
      srcHeight = ch;
      baseRgba = nextBuf;
      workingRgba = nextBuf;
      // Displayed effects (filters, LUT, tone curve, Sauvola, dither, warp, mask, watermark, shader)
      // are now baked into the cropped pixels; reset the live effect stack so rerenders don't reapply them.
      activeFilters = [];
      lutInfo = null;
      lutStrength = 1.0;
      rotateSteps = 0;
      flipH = false;
      flipV = false;
      curveState = defaultCurveState();
      cropX = 0;
      cropY = 0;
      cropW = 100;
      cropH = 100;
      await renderBufferToPreview(nextBuf, cw, ch, myImgGen);
      if (!destroyed && myImgGen === imageGen && myResetGen === loadOrResetGen) {
        toast(`Cropped image to ${cw}×${ch}`, "success");
      }
    });
  }

  async function runSauvolaCleanFilter() {
    if ((!workingRgba && !baseRgba) || !srcWidth || !srcHeight) return;
    await enqueueStudioEdit(async (myImgGen, myResetGen) => {
      const target = workingRgba ?? baseRgba;
      if (!target || !srcWidth || !srcHeight) return;
      const snap = captureSnapshot();
      const w = srcWidth;
      const h = srcHeight;
      const bin = await runScheduled(
        { kind: "image", label: "sauvola-clean", pixels: w * h },
        () => sauvolaBinarizeWasm(target, w, h, 12, 0.22),
      );
      if (destroyed || myImgGen !== imageGen || myResetGen !== loadOrResetGen) return;
      if (bin) {
        const nextWorking = new Uint8ClampedArray(bin);
        commitUndoSnapshot(snap);
        workingRgba = nextWorking;
        await renderBufferToPreview(nextWorking, w, h, myImgGen);
        if (!destroyed && myImgGen === imageGen && myResetGen === loadOrResetGen) {
          toast("Applied Rust Sauvola adaptive scan cleanup", "success");
        }
      }
    });
  }

  function channelCurvePoints(c: { shadows: number; mid: number; highlights: number }): CurvePoint[] | undefined {
    if (Math.abs(c.shadows) < 0.01 && Math.abs(c.mid - 0.5) < 0.01 && Math.abs(c.highlights - 1) < 0.01) {
      return undefined;
    }
    return [
      { x: 0, y: c.shadows },
      { x: 0.5, y: c.mid },
      { x: 1, y: c.highlights },
    ];
  }

  async function applyPipelineToBase(base: Uint8ClampedArray, w: number, h: number, includeShader: boolean) {
    const master = channelCurvePoints(curveState.master);
    const red = channelCurvePoints(curveState.red);
    const green = channelCurvePoints(curveState.green);
    const blue = channelCurvePoints(curveState.blue);
    const hasCurves = Boolean(master || red || green || blue);
    return pipeline.processRgbaAsync(
      base,
      w,
      h,
      {
        filters: activeFilters,
        curves: hasCurves ? { master, red, green, blue } : undefined,
        cubeLut: lutInfo,
        lutStrength,
      },
      includeShader ? { fragmentSource: shaderSource, intensity: shaderIntensity, time: 0.5 } : null,
      resolveExecutionProfile().webGpuComputeEnabled,
    );
  }

  async function runFilterAndShaderRender(
    includeShader = activeTab === "shader",
    pendingSnap: StudioSnapshot | null = null,
  ) {
    if (!baseRgba || !srcWidth || !srcHeight) return;
    const myRenderGen = ++renderGen;
    await enqueueStudioEdit(async (myImgGen, myResetGen) => {
      if (destroyed || myImgGen !== imageGen || myResetGen !== loadOrResetGen || myRenderGen !== renderGen) {
        return;
      }
      if (!baseRgba || !srcWidth || !srcHeight) return;
      shaderError = null;
      const res = await applyPipelineToBase(baseRgba, srcWidth, srcHeight, includeShader);
      if (destroyed || myImgGen !== imageGen || myResetGen !== loadOrResetGen || myRenderGen !== renderGen) {
        return;
      }
      if (res.shaderError) shaderError = res.shaderError;
      usedWebGL2 = res.usedWebGL2;
      if (pendingSnap) {
        commitUndoSnapshot(pendingSnap);
      }
      workingRgba = res.rgba;
      await renderBufferToPreview(res.rgba, srcWidth, srcHeight, myImgGen);
    });
  }

  function addFilter(kind: FilterStep["kind"]) {
    if (!baseRgba || busy) return;
    const snap = captureSnapshot();
    const meta = FILTER_CATALOG.find((m) => m.kind === kind);
    activeFilters = [
      ...activeFilters,
      { id: `${kind}-${Date.now()}`, kind, intensity: meta?.defaultIntensity ?? 0.5, enabled: true },
    ];
    commitUndoSnapshot(snap);
    void runFilterAndShaderRender();
  }

  function removeFilter(id: string) {
    if (!baseRgba || busy) return;
    const snap = captureSnapshot();
    activeFilters = activeFilters.filter((f) => f.id !== id);
    commitUndoSnapshot(snap);
    void runFilterAndShaderRender();
  }

  function toggleFilterEnabled(id: string, enabled: boolean) {
    if (!baseRgba || busy) return;
    const snap = captureSnapshot();
    activeFilters = activeFilters.map((f) => (f.id === id ? { ...f, enabled } : f));
    commitUndoSnapshot(snap);
    void runFilterAndShaderRender();
  }

  function updateFilterIntensity(id: string, intensity: number) {
    beginSliderGesture();
    activeFilters = activeFilters.map((f) => (f.id === id ? { ...f, intensity } : f));
  }

  function updateCurveField(ch: CurveChannel, field: "shadows" | "mid" | "highlights", value: number) {
    beginSliderGesture();
    curveState = {
      ...curveState,
      [ch]: { ...curveState[ch], [field]: value },
    };
  }

  function commitSliderGesture() {
    const snap = pendingSliderSnapshot;
    pendingSliderSnapshot = null;
    if (snap) commitUndoSnapshot(snap);
    void runFilterAndShaderRender();
  }

  function runShaderPass() {
    if (!baseRgba || busy) return;
    const snap = captureSnapshot();
    commitUndoSnapshot(snap);
    void runFilterAndShaderRender(true);
  }

  async function loadCubeFile(files: FileList | null) {
    const f = files?.[0];
    if (!f || !baseRgba) return;
    const myImgGen = imageGen;
    const myResetGen = loadOrResetGen;
    try {
      const parsed = parseCubeLut(await f.text());
      if (destroyed || myImgGen !== imageGen || myResetGen !== loadOrResetGen) return;
      const snap = captureSnapshot();
      lutInfo = parsed;
      commitUndoSnapshot(snap);
      toast(`Loaded LUT: ${parsed.title} (${parsed.size}x${parsed.size}x${parsed.size})`, "success");
      await runFilterAndShaderRender();
    } catch (err) {
      if (!destroyed && myImgGen === imageGen && myResetGen === loadOrResetGen) {
        toast(err instanceof Error ? err.message : "Invalid .cube LUT", "error");
      }
    }
  }

  async function applyDitherPass() {
    if (!baseRgba) return;
    const algo = ditherAlgo;
    const levels = ditherLevels;
    const grayscale = ditherGray;
    await enqueueStudioEdit(async (myImgGen, myResetGen) => {
      const src = workingRgba ?? baseRgba;
      if (!src || !srcWidth || !srcHeight) return;
      const snap = captureSnapshot();
      const w = srcWidth;
      const h = srcHeight;
      const out = await runScheduled(
        { kind: "image", label: `dither-${algo}`, pixels: w * h },
        () => applyDitherRgbaAsync(src, w, h, { algorithm: algo, levels, grayscale }),
      );
      if (destroyed || myImgGen !== imageGen || myResetGen !== loadOrResetGen) return;
      commitUndoSnapshot(snap);
      workingRgba = out;
      await renderBufferToPreview(out, w, h, myImgGen);
    });
  }

  function generateAscii() {
    const target = workingRgba ?? baseRgba;
    if (!target) return;
    asciiOutput = rgbaToAscii(target, srcWidth, srcHeight, { columns: asciiCols, charset: "dense" });
  }

  async function applyRotationFlip(
    deltaRotate: 0 | 1 | 2 | 3,
    toggleFlipH: boolean,
    toggleFlipV: boolean,
  ) {
    if (!baseRgba) return;
    await enqueueStudioEdit(async (myImgGen, myResetGen) => {
      if (!baseRgba || !srcWidth || !srcHeight) return;
      const snap = captureSnapshot();
      const res = rotateFlipRgba(
        baseRgba,
        srcWidth,
        srcHeight,
        deltaRotate,
        toggleFlipH,
        toggleFlipV,
      );
      if (destroyed || myImgGen !== imageGen || myResetGen !== loadOrResetGen) return;
      commitUndoSnapshot(snap);
      rotateSteps = ((rotateSteps + deltaRotate) % 4) as 0 | 1 | 2 | 3;
      if (toggleFlipH) flipH = !flipH;
      if (toggleFlipV) flipV = !flipV;
      srcWidth = res.width;
      srcHeight = res.height;
      baseRgba = res.rgba;
      const hasLiveEffects =
        activeFilters.length > 0 ||
        lutInfo !== null ||
        Boolean(
          channelCurvePoints(curveState.master) ||
            channelCurvePoints(curveState.red) ||
            channelCurvePoints(curveState.green) ||
            channelCurvePoints(curveState.blue),
        );
      if (hasLiveEffects) {
        const graded = await applyPipelineToBase(res.rgba, res.width, res.height, false);
        if (destroyed || myImgGen !== imageGen || myResetGen !== loadOrResetGen) {
          return;
        }
        usedWebGL2 = graded.usedWebGL2;
        workingRgba = graded.rgba;
      } else {
        workingRgba = res.rgba;
      }
      await renderBufferToPreview(workingRgba, res.width, res.height, myImgGen);
    });
  }

  async function applyPerspectiveWarp() {
    if (!baseRgba) return;
    const snapCoords = { tlX, tlY, trX, trY, brX, brY, blX, blY };
    await enqueueStudioEdit(async (myImgGen, myResetGen) => {
      const src = workingRgba ?? baseRgba;
      if (!src || !srcWidth || !srcHeight) return;
      const snap = captureSnapshot();
      const w = srcWidth;
      const h = srcHeight;
      const pts: [{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }, { x: number; y: number }] = [
        { x: (snapCoords.tlX / 100) * (w - 1), y: (snapCoords.tlY / 100) * (h - 1) },
        { x: (snapCoords.trX / 100) * (w - 1), y: (snapCoords.trY / 100) * (h - 1) },
        { x: (snapCoords.brX / 100) * (w - 1), y: (snapCoords.brY / 100) * (h - 1) },
        { x: (snapCoords.blX / 100) * (w - 1), y: (snapCoords.blY / 100) * (h - 1) },
      ];
      const warped = await runScheduled(
        { kind: "image", label: "perspective-warp", pixels: w * h },
        () => warpPerspectiveRgbaAsync(src, w, h, pts, w, h),
      );
      if (destroyed || myImgGen !== imageGen || myResetGen !== loadOrResetGen) return;
      commitUndoSnapshot(snap);
      workingRgba = warped;
      await renderBufferToPreview(warped, w, h, myImgGen);
    });
  }

  async function applyShapeMaskExport() {
    if (!workingRgba || (shapeMask as string) === "none") return;
    const selectedMask = shapeMask;
    await enqueueStudioEdit(async (myImgGen, myResetGen) => {
      if (!workingRgba || !srcWidth || !srcHeight) return;
      const snap = captureSnapshot();
      const w = srcWidth;
      const h = srcHeight;
      const c = makeCanvas(w, h);
      try {
        const ctx = get2D(c, "images");
        const srcC = makeCanvas(w, h);
        try {
          get2D(srcC, "images").putImageData(new ImageData(new Uint8ClampedArray(workingRgba), w, h), 0, 0);
          const path = new Path2D(getShapeMaskPath(selectedMask, w, h));
          ctx.clearRect(0, 0, w, h);
          ctx.save();
          ctx.clip(path);
          ctx.drawImage(srcC, 0, 0);
          ctx.restore();
          const clipped = new Uint8ClampedArray(ctx.getImageData(0, 0, w, h).data);
          if (destroyed || myImgGen !== imageGen || myResetGen !== loadOrResetGen) return;
          commitUndoSnapshot(snap);
          workingRgba = clipped;
          await renderBufferToPreview(clipped, w, h, myImgGen);
        } finally {
          srcC.width = 0;
          srcC.height = 0;
        }
      } finally {
        c.width = 0;
        c.height = 0;
      }
    });
  }

  async function exportGridSplitZip() {
    const target = workingRgba ?? baseRgba;
    if (!target || !srcWidth || !srcHeight) return;
    const snapPixels = new Uint8ClampedArray(target);
    const snapW = srcWidth;
    const snapH = srcHeight;
    const rows = splitRows;
    const cols = splitCols;
    await runScheduled(
      { kind: "image", label: "grid-split", pixels: snapW * snapH },
      async () => {
        const tiles = planImageGridSplit(snapW, snapH, rows, cols, "slice");
        const items: Array<{ name: string; blob: Blob }> = [];
        for (const tile of tiles) {
          const rgba = cropRgba(snapPixels, snapW, tile.x, tile.y, tile.width, tile.height);
          const c = makeCanvas(tile.width, tile.height);
          try {
            get2D(c, "images").putImageData(new ImageData(new Uint8ClampedArray(rgba), tile.width, tile.height), 0, 0);
            const { blob } = await encodeCanvasBlob(c, "image/png");
            items.push({ name: tile.filename, blob });
          } finally {
            c.width = 0;
            c.height = 0;
          }
        }
        await downloadBatch(items, "image-grid-slices.zip");
        if (!destroyed) toast(`Exported ${items.length} tiles`, "success");
      },
    );
  }

  async function applyWatermarkOverlay() {
    if ((!workingRgba && !baseRgba) || !wmText.trim()) return;
    const text = wmText;
    const opacity = wmOpacity;
    const tiled = wmTiled;
    const color = wmColor;
    await enqueueStudioEdit(async (myImgGen, myResetGen) => {
      const target = workingRgba ?? baseRgba;
      if (!target || !srcWidth || !srcHeight) return;
      const snap = captureSnapshot();
      const w = srcWidth;
      const h = srcHeight;
      const c = makeCanvas(w, h);
      try {
        const ctx = get2D(c, "images");
        ctx.putImageData(new ImageData(new Uint8ClampedArray(target), w, h), 0, 0);
        ctx.save();
        ctx.globalAlpha = opacity;
        ctx.fillStyle = color;
        const fontSize = Math.max(16, Math.round(Math.min(w, h) * 0.06));
        ctx.font = `600 ${fontSize}px system-ui, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        if (tiled) {
          const stepX = Math.max(140, fontSize * text.length * 0.9);
          const stepY = Math.max(100, fontSize * 3);
          for (let y = stepY / 2; y < h + stepY; y += stepY) {
            for (let x = stepX / 2; x < w + stepX; x += stepX) {
              ctx.save();
              ctx.translate(x, y);
              ctx.rotate(-0.45);
              ctx.fillText(text, 0, 0);
              ctx.restore();
            }
          }
        } else {
          ctx.fillText(text, w / 2, h / 2);
        }
        ctx.restore();
        const px = new Uint8ClampedArray(ctx.getImageData(0, 0, w, h).data);
        if (destroyed || myImgGen !== imageGen || myResetGen !== loadOrResetGen) return;
        commitUndoSnapshot(snap);
        workingRgba = px;
        await renderBufferToPreview(px, w, h, myImgGen);
      } finally {
        c.width = 0;
        c.height = 0;
      }
    });
  }

  async function encodeStego() {
    if ((!workingRgba && !baseRgba) || !stegoMessage.trim()) return;
    const message = stegoMessage;
    await enqueueStudioEdit(async (myImgGen, myResetGen) => {
      const target = workingRgba ?? baseRgba;
      if (!target || !srcWidth || !srcHeight) return;
      try {
        const snap = captureSnapshot();
        const w = srcWidth;
        const h = srcHeight;
        const encoded = embedLsbMessage(target, w, h, message);
        if (destroyed || myImgGen !== imageGen || myResetGen !== loadOrResetGen) return;
        commitUndoSnapshot(snap);
        workingRgba = encoded;
        await renderBufferToPreview(encoded, w, h, myImgGen);
        if (!destroyed && myImgGen === imageGen && myResetGen === loadOrResetGen) {
          toast("Hidden message embedded in PNG LSB channels", "success");
        }
      } catch (err) {
        if (!destroyed && myImgGen === imageGen) {
          toast(err instanceof Error ? err.message : "Stego encode failed", "error");
        }
      }
    });
  }

  function decodeStego() {
    const target = workingRgba ?? baseRgba;
    if (!target) return;
    const res = extractLsbMessage(target);
    stegoDecoded = res.found && res.crcValid
      ? res.message
      : res.error || "No CZSG stego payload detected.";
  }

  function resetAll() {
    if (!baseRgba || busy) return;
    pendingSliderSnapshot = null;
    const snap = captureSnapshot();
    commitUndoSnapshot(snap);
    loadOrResetGen++;
    renderGen++;
    activeFilters = [];
    lutInfo = null;
    lutStrength = 1.0;
    shaderError = null;
    curveState = defaultCurveState();
    workingRgba = baseRgba;
    void renderBufferToPreview(baseRgba, srcWidth, srcHeight, imageGen);
  }

  async function encodeStudioBuffer(
    rgba: Uint8ClampedArray,
    w: number,
    h: number,
    format: "image/png" | "image/webp" | "image/jpeg" | "image/avif",
    qualityPct: number,
  ): Promise<{ blob: Blob; ext: string; fallbackNote?: string }> {
    const extMap: Record<string, string> = {
      "image/png": "png",
      "image/webp": "webp",
      "image/jpeg": "jpg",
      "image/avif": "avif",
    };
    const qualityUnit = Math.max(0.1, Math.min(1, qualityPct / 100));

    if (format === "image/avif") {
      try {
        const avifBlob = await encodeAvifWasm(
          new ImageData(new Uint8ClampedArray(rgba), w, h),
          qualityUnit,
        );
        return { blob: avifBlob, ext: "avif" };
      } catch (err) {
        const fallbackFormat: "image/webp" | "image/jpeg" = supportsWebpCanvasEncode()
          ? "image/webp"
          : "image/jpeg";
        const c = makeCanvas(w, h);
        try {
          get2D(c, "images").putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
          const { blob } = await encodeCanvasBlob(c, fallbackFormat, qualityUnit);
          const actualType = blob.type || fallbackFormat;
          const fallbackExt = extMap[actualType] ?? "jpg";
          return {
            blob,
            ext: fallbackExt,
            fallbackNote: `AVIF WASM unavailable (${err instanceof Error ? err.message : "unsupported"}); exported as ${fallbackExt.toUpperCase()}`,
          };
        } finally {
          c.width = 0;
          c.height = 0;
        }
      }
    }

    const canvasTarget =
      format === "image/webp" && !supportsWebpCanvasEncode() ? "image/png" : format;
    const c = makeCanvas(w, h);
    try {
      get2D(c, "images").putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
      const { blob } = await encodeCanvasBlob(c, canvasTarget, qualityUnit);
      const actualType = blob.type || canvasTarget;
      const ext = extMap[actualType] ?? "png";
      const fallbackNote =
        canvasTarget !== format
          ? `Native WebP encoder unavailable; exported as ${ext.toUpperCase()}`
          : undefined;
      return { blob, ext, fallbackNote };
    } finally {
      c.width = 0;
      c.height = 0;
    }
  }

  async function downloadExport() {
    const target = workingRgba ?? baseRgba;
    if (!target || !srcWidth || !srcHeight) return;
    const snapPixels = new Uint8ClampedArray(target);
    const snapW = srcWidth;
    const snapH = srcHeight;
    const snapFileName = srcFile?.name || "studio-output";
    const snapFormat = exportFormat;
    const snapQuality = exportQuality;
    await runScheduled(
      { kind: "image", label: `export-${snapFileName}`, pixels: snapW * snapH },
      async () => {
        const { blob, ext, fallbackNote } = await encodeStudioBuffer(
          snapPixels,
          snapW,
          snapH,
          snapFormat,
          snapQuality,
        );
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        const stem = snapFileName.replace(/\.[^.]+$/, "");
        a.download = `${stem}-studio.${ext}`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        if (!destroyed) {
          if (fallbackNote) toast(fallbackNote, "warn");
          else toast(`Exported ${ext.toUpperCase()} (${snapW}×${snapH})`, "success");
        }
      },
    );
  }

  async function batchApplyAndExport() {
    if (batchFiles.length === 0 || batchBusy || busy) return;
    batchBusy = true;
    const filesSnapshot = [...batchFiles];
    batchProgress = { done: 0, total: filesSnapshot.length };
    const snapFormat = exportFormat;
    const snapQuality = exportQuality;
    const snapFilters = activeFilters.map((f) => ({ ...f }));
    const snapLut = lutInfo;
    const snapLutStrength = lutStrength;
    const snapCurves = cloneCurveState(curveState);
    const includeShader = activeTab === "shader";
    const snapShaderSource = shaderSource;
    const snapShaderIntensity = shaderIntensity;

    const results: Array<{ name: string; blob: Blob } | null> = new Array(filesSnapshot.length).fill(null);
    let failCount = 0;
    let fallbackSeen: string | undefined;

    try {
      const bp = resolveExecutionProfile().browserProfile;
      const maxDim = Math.min(2048, bp.canvas.maxCanvasDim);

      await runBatch(
        filesSnapshot,
        async (file, idx) => {
          if (destroyed) return;
          try {
            const bmp = await decodeImageBitmap(file, (w) => toast(w.message, "warn"));
            let w: number;
            let h: number;
            let rawPx: Uint8ClampedArray;
            try {
              const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height, 1));
              w = Math.max(1, Math.round(bmp.width * scale));
              h = Math.max(1, Math.round(bmp.height * scale));
              const c = makeCanvas(w, h);
              try {
                const ctx = get2D(c, "images");
                ctx.drawImage(bmp, 0, 0, w, h);
                rawPx = new Uint8ClampedArray(ctx.getImageData(0, 0, w, h).data);
              } finally {
                c.width = 0;
                c.height = 0;
              }
            } finally {
              bmp.close();
            }

            const master = channelCurvePoints(snapCurves.master);
            const red = channelCurvePoints(snapCurves.red);
            const green = channelCurvePoints(snapCurves.green);
            const blue = channelCurvePoints(snapCurves.blue);
            const hasCurves = Boolean(master || red || green || blue);
            const hasPipeline = snapFilters.length > 0 || Boolean(snapLut) || hasCurves || includeShader;

            const graded = hasPipeline
              ? (
                  await pipeline.processRgbaAsync(
                    rawPx,
                    w,
                    h,
                    {
                      filters: snapFilters,
                      curves: hasCurves ? { master, red, green, blue } : undefined,
                      cubeLut: snapLut,
                      lutStrength: snapLutStrength,
                    },
                    includeShader ? { fragmentSource: snapShaderSource, intensity: snapShaderIntensity, time: 0.5 } : null,
                    resolveExecutionProfile().webGpuComputeEnabled,
                  )
                ).rgba
              : rawPx;

            const { blob, ext, fallbackNote } = await encodeStudioBuffer(
              graded,
              w,
              h,
              snapFormat,
              snapQuality,
            );
            if (fallbackNote) fallbackSeen = fallbackNote;
            const stem = file.name.replace(/\.[^.]+$/, "");
            results[idx] = { name: `${stem}-studio.${ext}`, blob };
          } catch (err) {
            failCount++;
            console.error("[imageStudio batch]", file.name, err);
          } finally {
            batchProgress = { done: batchProgress.done + 1, total: filesSnapshot.length };
          }
        },
        resolvedConcurrency(),
        (file) => ({ kind: "image", label: `studio-${file.name}`, bytes: file.size }),
      );

      const ready = results.filter((r): r is { name: string; blob: Blob } => r !== null);
      if (ready.length > 0) {
        await downloadBatch(ready, "studio-batch.zip");
        if (fallbackSeen) {
          toast(`Exported ${ready.length} image(s) (${fallbackSeen})`, "warn");
        } else if (failCount > 0) {
          toast(`Exported ${ready.length} image(s); ${failCount} failed`, "warn");
        } else {
          toast(`Batch exported ${ready.length} ${ready.length === 1 ? "image" : "images"}`, "success");
        }
      } else {
        toast("Batch export failed for all queued images", "error");
      }
    } finally {
      if (!destroyed) batchBusy = false;
    }
  }
</script>

<StudioShell
  title="Image Studio Pro"
  description="Non-destructive 50-filter GPU pipeline, .cube 3D LUTs, R/G/B Tone Curves, custom GLSL ES 3.00 shaders, 14 dithers, perspective warp, watermarks & LSB steganography."
  icon="studio"
  tools={STUDIO_LABS_HUB_TOOLS}
  activeToolId="studio/image"
  onSelectTool={(id) => navigate(id)}
  capabilityTool="studio"
  tabs={STUDIO_TABS}
  {activeTab}
  onSelectTab={(id) => (activeTab = id as StudioTab)}
  statusText={srcFile ? `${srcFile.name} · ${srcWidth}×${srcHeight} px` : "Drop an image to begin"}
  badgeText={usedWebGL2 ? "WebGL2 GPU" : ""}
  layout="split"
  stageFirstOnMobile={true}
>
  {#snippet intake()}
    <div class="cz-card cz-studio-bar">
      <div style="flex: 1 1 320px;">
        <FileDropzone
          accept="image/*,.jxl,.qoi,.tif,.tiff,.bmp,.heic"
          icon="studio"
          title="Open Image in Studio Pro"
          subtitle="PNG, JPEG, WebP, JXL, QOI, TIFF, BMP, HEIC · Single or batch queue"
          multiple={true}
          hasFiles={Boolean(srcFile)}
          compactLabel={batchFiles.length > 1
            ? `Loaded: ${batchFiles.length} images (previewing ${srcFile?.name}) · Change`
            : srcFile
              ? `Loaded: ${srcFile.name} (${srcWidth}×${srcHeight}) · Change`
              : "Open another image"}
          onFiles={(files) => loadSourceFile(files)}
        />
      </div>
      <div class="cz-studio-export-bar">
        <select class="cz-select-pill" aria-label="Export format" bind:value={exportFormat}>
          <option value="image/png">PNG (Lossless)</option>
          <option value="image/webp">WebP</option>
          <option value="image/jpeg">JPEG</option>
          <option value="image/avif">AVIF</option>
        </select>
        {#if exportFormat !== "image/png"}
          <label class="cz-inline-qual">
            <span>Q {exportQuality}</span>
            <input type="range" min="30" max="100" bind:value={exportQuality} />
          </label>
        {/if}
        <ConcurrencyControl compact />
        <button type="button" class="cz-btn cz-btn-primary" disabled={!workingRgba || busy || batchBusy} onclick={downloadExport}>
          Export {exportFormat === "image/png" ? "PNG" : exportFormat.split("/")[1].toUpperCase()}
        </button>
        {#if batchFiles.length > 1}
          <button
            type="button"
            class="cz-btn cz-btn-secondary"
            disabled={busy || batchBusy}
            onclick={batchApplyAndExport}
          >
            {batchBusy ? `Batch (${batchProgress.done}/${batchProgress.total})…` : `Batch Export (.zip) (${batchFiles.length})`}
          </button>
        {/if}
      </div>
    </div>
  {/snippet}

  {#snippet toolbarActions()}
    <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" disabled={undoStack.length === 0 || busy} onclick={undoLastStep}>
      <MacIcon name="undo" size={14} />
      <span>Undo{undoStack.length ? ` (${undoStack.length})` : ""}</span>
    </button>
    <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" disabled={!baseRgba || busy} onclick={runSauvolaCleanFilter}>
      Sauvola Scan
    </button>
    <button
      type="button"
      class="cz-btn cz-btn-sm {compareSplit ? 'cz-btn-primary' : 'cz-btn-ghost'}"
      disabled={!previewUrl || !origUrl}
      onclick={() => (compareSplit = !compareSplit)}
    >
      <MacIcon name="compare" size={14} />
      <span>Compare</span>
    </button>
    <button
      type="button"
      class="cz-btn cz-btn-ghost cz-btn-sm"
      disabled={!previewUrl}
      onclick={() => (stageZoom = stageZoom === "fit" ? "actual" : "fit")}
    >
      {stageZoom === "fit" ? "100% Zoom" : "Fit View"}
    </button>
    <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" disabled={!baseRgba || busy} onclick={resetAll}>Reset</button>
  {/snippet}

  {#snippet controls()}
    {#if activeTab === "crop"}
      <div class="cz-field">
        <span>Aspect Ratio Preset</span>
        <div class="cz-row-btns">
          {#each ["free", "1:1", "4:3", "16:9", "9:16", "4:5"] as preset}
            <button
              type="button"
              class="cz-btn cz-btn-sm {cropAspect === preset ? 'cz-btn-primary' : ''}"
              disabled={!workingRgba}
              onclick={() => applyAspectPreset(preset as AspectPreset)}
            >
              {preset === "free" ? "Free" : preset}
            </button>
          {/each}
        </div>
      </div>
      <div class="cz-corner-grid">
        <label>X ({cropX}%) <input type="number" min="0" max="95" bind:value={cropX} /></label>
        <label>Y ({cropY}%) <input type="number" min="0" max="95" bind:value={cropY} /></label>
        <label>Width ({cropW}%) <input type="number" min="5" max="100" bind:value={cropW} /></label>
        <label>Height ({cropH}%) <input type="number" min="5" max="100" bind:value={cropH} /></label>
      </div>
      <div class="cz-row-btns">
        <button type="button" class="cz-btn" disabled={!workingRgba || busy} onclick={autoTrimWhitespace}>Auto-Trim Whitespace (Rust)</button>
        <button type="button" class="cz-btn cz-btn-primary" disabled={!workingRgba || busy} onclick={applyInteractiveCrop}>Apply Crop</button>
      </div>
    {:else if activeTab === "filters"}
      <div class="cz-field">
        <span>Filter Browser ({filteredCatalog.length} / {FILTER_CATALOG.length})</span>
        <input type="search" class="cz-input" placeholder="Search 50 filters (e.g. Noir, Clarity, Blur, Protanopia)..." bind:value={filterSearch} />
        <div class="cz-chip-rail">
          {#each FILTER_CATEGORIES as cat}
            <button
              type="button"
              class="cz-chip-btn {filterCat === cat ? 'is-active' : ''}"
              onclick={() => (filterCat = cat)}
            >
              {cat}
            </button>
          {/each}
        </div>
        <div class="cz-filter-chips-grid">
          {#each filteredCatalog.slice(0, 18) as f}
            <button
              type="button"
              class="cz-filter-pick-btn"
              disabled={!baseRgba || busy}
              onclick={() => addFilter(f.kind)}
              title="{f.category}: {f.label}"
            >
              + {f.label}
            </button>
          {/each}
        </div>
        <select aria-label="Full filter list" disabled={!baseRgba || busy} onchange={(e) => {
          const v = (e.target as HTMLSelectElement).value;
          if (v) { addFilter(v as FilterStep["kind"]); (e.target as HTMLSelectElement).value = ""; }
        }}>
          <option value="">All {filteredCatalog.length} matching filters...</option>
          {#each filteredCatalog as f}
            <option value={f.kind}>{f.category}: {f.label}</option>
          {/each}
        </select>
      </div>

      {#each activeFilters as step}
        {@const meta = FILTER_CATALOG.find((m) => m.kind === step.kind)}
        <div class="cz-filter-row">
          <label class="cz-filter-toggle">
            <input
              type="checkbox"
              checked={step.enabled !== false}
              disabled={busy}
              onchange={(e) => toggleFilterEnabled(step.id, (e.target as HTMLInputElement).checked)}
            />
            <span>{meta?.label ?? step.kind}: <strong>{step.intensity}</strong></span>
          </label>
          <button type="button" class="cz-btn cz-btn-sm" disabled={busy} onclick={() => removeFilter(step.id)}>Remove</button>
          <input
            type="range"
            class="cz-filter-slider"
            min={meta?.min ?? -1}
            max={meta?.max ?? 1}
            step={meta?.step ?? 0.05}
            value={step.intensity}
            disabled={busy}
            oninput={(e) => updateFilterIntensity(step.id, Number((e.target as HTMLInputElement).value))}
            onchange={commitSliderGesture}
          />
        </div>
      {/each}

      <div class="cz-curves-box">
        <div class="cz-curves-head">
          <span>Tone Curves</span>
          <div class="cz-segmented-track" role="tablist" aria-label="Tone curve channel">
            {#each [["master", "RGB"], ["red", "R"], ["green", "G"], ["blue", "B"]] as [ch, label]}
              <button
                type="button"
                role="tab"
                aria-selected={curveChannel === ch}
                class="cz-segmented-item {curveChannel === ch ? 'is-active' : ''}"
                onclick={() => (curveChannel = ch as CurveChannel)}
              >
                {label}
              </button>
            {/each}
          </div>
        </div>
        <label class="cz-field">
          <span>Shadows ({curveState[curveChannel].shadows.toFixed(2)})</span>
          <input
            type="range"
            min="0"
            max="0.5"
            step="0.02"
            value={curveState[curveChannel].shadows}
            disabled={!baseRgba || busy}
            oninput={(e) => updateCurveField(curveChannel, "shadows", Number((e.target as HTMLInputElement).value))}
            onchange={commitSliderGesture}
          />
        </label>
        <label class="cz-field">
          <span>Midtones ({curveState[curveChannel].mid.toFixed(2)})</span>
          <input
            type="range"
            min="0.1"
            max="0.9"
            step="0.02"
            value={curveState[curveChannel].mid}
            disabled={!baseRgba || busy}
            oninput={(e) => updateCurveField(curveChannel, "mid", Number((e.target as HTMLInputElement).value))}
            onchange={commitSliderGesture}
          />
        </label>
        <label class="cz-field">
          <span>Highlights ({curveState[curveChannel].highlights.toFixed(2)})</span>
          <input
            type="range"
            min="0.5"
            max="1"
            step="0.02"
            value={curveState[curveChannel].highlights}
            disabled={!baseRgba || busy}
            oninput={(e) => updateCurveField(curveChannel, "highlights", Number((e.target as HTMLInputElement).value))}
            onchange={commitSliderGesture}
          />
        </label>
      </div>

      <div class="cz-field">
        <span>Import 3D .cube LUT {lutInfo ? `(${lutInfo.title})` : ""}</span>
        <input type="file" accept=".cube" disabled={!baseRgba || busy} onchange={(e) => loadCubeFile((e.target as HTMLInputElement).files)} />
        {#if lutInfo}
          <input
            type="range"
            min="0"
            max="1"
            step="0.05"
            value={lutStrength}
            disabled={!baseRgba || busy}
            oninput={(e) => {
              beginSliderGesture();
              lutStrength = Number((e.target as HTMLInputElement).value);
            }}
            onchange={commitSliderGesture}
          />
        {/if}
      </div>
    {:else if activeTab === "shader"}
      <label class="cz-field">
        <span>Shader Preset</span>
        <select onchange={(e) => {
          const p = SHADER_PRESETS.find((x) => x.id === (e.target as HTMLSelectElement).value);
          if (p) shaderSource = p.fragmentSource;
        }}>
          {#each SHADER_PRESETS as preset}
            <option value={preset.id}>{preset.name}</option>
          {/each}
        </select>
      </label>
      <label class="cz-field">
        <span>Intensity ({shaderIntensity.toFixed(2)})</span>
        <input type="range" min="0" max="1" step="0.05" bind:value={shaderIntensity} />
      </label>
      <textarea class="cz-code-box" rows="9" bind:value={shaderSource}></textarea>
      {#if shaderError}
        <p class="cz-err-note">{shaderError}</p>
      {/if}
      <button type="button" class="cz-btn cz-btn-primary" disabled={!baseRgba || busy} onclick={runShaderPass}>Run GLSL Pass</button>
    {:else if activeTab === "dither"}
      <label class="cz-field">
        <span>Dither Algorithm (14 engines)</span>
        <select bind:value={ditherAlgo}>
          <option value="floyd-steinberg">Floyd-Steinberg (Serpentine)</option>
          <option value="atkinson">Atkinson (Retro Mac)</option>
          <option value="ostromoukhov">Ostromoukhov Variable</option>
          <option value="jarvis-judice-ninke">Jarvis-Judice-Ninke</option>
          <option value="stucki">Stucki</option>
          <option value="burkes">Burkes</option>
          <option value="sierra">Sierra</option>
          <option value="sierra-lite">Sierra Lite</option>
          <option value="bayer-2x2">Bayer 2x2</option>
          <option value="bayer-4x4">Bayer 4x4</option>
          <option value="bayer-8x8">Bayer 8x8</option>
          <option value="bayer-16x16">Bayer 16x16</option>
          <option value="clustered-dot-4x4">Clustered Dot 4x4</option>
          <option value="ign">Interleaved Gradient Noise (IGN)</option>
        </select>
      </label>
      <label class="cz-field">
        <span>Channel Levels: {ditherLevels}</span>
        <input type="range" min="2" max="16" step="1" bind:value={ditherLevels} />
      </label>
      <label class="cz-check">
        <input type="checkbox" bind:checked={ditherGray} />
        <span>1-Bit / Grayscale Output</span>
      </label>
      <div class="cz-row-btns">
        <button type="button" class="cz-btn cz-btn-primary" disabled={!baseRgba || busy} onclick={applyDitherPass}>Apply Dither</button>
        <button type="button" class="cz-btn" disabled={!baseRgba || busy} onclick={generateAscii}>Render ASCII Art ({asciiCols} cols)</button>
      </div>
      {#if asciiOutput}
        <pre class="cz-ascii-out">{asciiOutput}</pre>
      {/if}
    {:else if activeTab === "transform"}
      <div class="cz-row-btns">
        <button type="button" class="cz-btn" disabled={!baseRgba || busy} onclick={() => void applyRotationFlip(1, false, false)}>Rotate +90°</button>
        <button type="button" class="cz-btn" disabled={!baseRgba || busy} onclick={() => void applyRotationFlip(0, true, false)}>Flip H</button>
        <button type="button" class="cz-btn" disabled={!baseRgba || busy} onclick={() => void applyRotationFlip(0, false, true)}>Flip V</button>
      </div>

      <label class="cz-field">
        <span>Shape Mask ({SHAPE_MASKS.length} vector masks)</span>
        <select bind:value={shapeMask}>
          <option value="none">None</option>
          {#each SHAPE_MASKS as m}
            <option value={m.id}>{m.label}</option>
          {/each}
        </select>
      </label>
      <button type="button" class="cz-btn" disabled={!workingRgba || (shapeMask as string) === "none" || busy} onclick={applyShapeMaskExport}>Clip to Shape Mask</button>

      <div class="cz-field">
        <span>4-Corner Perspective Warp (% coords)</span>
        <div class="cz-corner-grid">
          <label>TL X <input type="number" min="0" max="100" bind:value={tlX} /></label>
          <label>TL Y <input type="number" min="0" max="100" bind:value={tlY} /></label>
          <label>TR X <input type="number" min="0" max="100" bind:value={trX} /></label>
          <label>TR Y <input type="number" min="0" max="100" bind:value={trY} /></label>
          <label>BR X <input type="number" min="0" max="100" bind:value={brX} /></label>
          <label>BR Y <input type="number" min="0" max="100" bind:value={brY} /></label>
          <label>BL X <input type="number" min="0" max="100" bind:value={blX} /></label>
          <label>BL Y <input type="number" min="0" max="100" bind:value={blY} /></label>
        </div>
        <button type="button" class="cz-btn" disabled={!baseRgba || busy} onclick={applyPerspectiveWarp}>Warp Quad to Frame</button>
      </div>

      <div class="cz-row-btns">
        <label>Rows <input type="number" min="1" max="10" bind:value={splitRows} style="width:54px" /></label>
        <label>Cols <input type="number" min="1" max="10" bind:value={splitCols} style="width:54px" /></label>
        <button type="button" class="cz-btn cz-btn-primary" disabled={!workingRgba || busy} onclick={exportGridSplitZip}>Split Grid ZIP</button>
      </div>
    {:else if activeTab === "draw"}
      <label class="cz-field">
        <span>Watermark Text</span>
        <input type="text" bind:value={wmText} />
      </label>
      <label class="cz-field">
        <span>Opacity ({Math.round(wmOpacity * 100)}%)</span>
        <input type="range" min="0.05" max="1" step="0.05" bind:value={wmOpacity} />
      </label>
      <label class="cz-field">
        <span>Color <input type="color" bind:value={wmColor} /></span>
      </label>
      <label class="cz-check">
        <input type="checkbox" bind:checked={wmTiled} />
        <span>Tile Diagonally Across Canvas</span>
      </label>
      <button type="button" class="cz-btn cz-btn-primary" disabled={!workingRgba || busy} onclick={applyWatermarkOverlay}>Stamp Watermark</button>
    {:else if activeTab === "stego"}
      <p class="cz-opt-label">Embeds encrypted-checksummed UTF-8 data into lossless PNG LSB channels (Capacity: {stegoCap} bytes).</p>
      <textarea rows="4" placeholder="Secret message to embed in PNG..." bind:value={stegoMessage}></textarea>
      <div class="cz-row-btns">
        <button type="button" class="cz-btn cz-btn-primary" disabled={!workingRgba || !stegoMessage.trim() || busy} onclick={encodeStego}>Embed Secret in Pixels</button>
        <button type="button" class="cz-btn" disabled={!workingRgba || busy} onclick={decodeStego}>Extract Secret from Image</button>
      </div>
      {#if stegoDecoded}
        <pre class="cz-ascii-out">{stegoDecoded}</pre>
      {/if}
    {/if}
  {/snippet}

  {#snippet stage()}
    {#if previewUrl}
      <div class="cz-studio-stage-inner" class:is-actual={stageZoom === "actual"}>
        {#if compareSplit && origUrl}
          <div class="cz-studio-compare-wrap" class:is-actual={stageZoom === "actual"} style="--split: {comparePct}%;">
            <img src={previewUrl} alt="Studio canvas preview" class:is-actual={stageZoom === "actual"} />
            <div class="cz-studio-compare-clip">
              <img src={origUrl} alt="Original source" class:is-actual={stageZoom === "actual"} />
            </div>
            <div class="cz-studio-compare-divider" style="left: {comparePct}%;"></div>
          </div>
          <label class="cz-studio-compare-slider">
            <span>Original / Edited ({comparePct}%)</span>
            <input type="range" min="0" max="100" bind:value={comparePct} />
          </label>
        {:else}
          <div class="cz-studio-canvas-wrap" class:is-actual={stageZoom === "actual"}>
            <img src={previewUrl} alt="Studio canvas preview" class:is-actual={stageZoom === "actual"} />
            {#if activeTab === "crop"}
              <div
                class="cz-studio-crop-box"
                style={`left:${cropX}%;top:${cropY}%;width:${cropW}%;height:${cropH}%;`}
                aria-hidden="true"
              ></div>
            {/if}
          </div>
        {/if}
      </div>
    {:else}
      <div class="cz-empty-stage">Upload or drop an image above to open it in the non-destructive studio canvas.</div>
    {/if}
  {/snippet}

  {#snippet bottomDock()}
    <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" disabled={undoStack.length === 0 || busy} onclick={undoLastStep}>Undo</button>
    <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" disabled={!baseRgba || busy} onclick={resetAll}>Reset</button>
    <button type="button" class="cz-btn cz-btn-primary cz-btn-sm" disabled={!workingRgba || busy} onclick={downloadExport}>Export</button>
  {/snippet}
</StudioShell>

<style>
  .cz-studio-bar {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.75rem;
    padding: 0.85rem 1rem;
  }
  .cz-studio-export-bar,
  .cz-row-btns {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: center;
  }
  .cz-inline-qual {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    font-family: var(--mono);
    font-size: 0.75rem;
    color: var(--text-2);
  }
  .cz-inline-qual input {
    width: 72px;
  }
  .cz-field {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    font-size: 0.84rem;
  }
  .cz-chip-rail {
    display: flex;
    flex-wrap: wrap;
    gap: 0.3rem;
  }
  .cz-filter-chips-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 0.3rem;
    max-height: 112px;
    overflow-y: auto;
    padding: 0.3rem;
    border-radius: var(--r-sm);
    background: var(--surface2);
    border: 1px solid var(--border);
  }
  .cz-filter-pick-btn {
    padding: 0.2rem 0.52rem;
    border-radius: 9999px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-2);
    font-size: 0.74rem;
    font-weight: 500;
    cursor: pointer;
    transition: border-color var(--t), color var(--t), background var(--t);
  }
  .cz-filter-pick-btn:hover:not(:disabled) {
    border-color: var(--accent);
    color: var(--accent-ink, var(--accent));
    background: var(--accent-soft);
  }
  .cz-check {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.84rem;
  }
  .cz-filter-row {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 0.35rem;
    padding: 0.5rem;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    background: var(--surface2);
    font-size: 0.8rem;
  }
  .cz-filter-toggle {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
  }
  .cz-filter-slider {
    grid-column: 1 / -1;
  }
  .cz-curves-box {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    padding: 0.65rem;
    border-radius: var(--r-sm);
    background: var(--surface2);
    border: 1px solid var(--border);
  }
  .cz-curves-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    font-size: 0.82rem;
    font-weight: 600;
  }
  .cz-studio-stage-inner {
    width: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.75rem;
    overflow: auto;
  }
  .cz-studio-stage-inner img {
    max-width: 100%;
    max-height: 64dvh;
    object-fit: contain;
    display: block;
    border-radius: var(--r-sm);
  }
  .cz-studio-stage-inner.is-actual {
    align-items: flex-start;
    max-height: 70dvh;
    overflow: auto;
  }
  .cz-studio-stage-inner img.is-actual {
    max-width: none;
    max-height: none;
  }
  .cz-studio-canvas-wrap,
  .cz-studio-compare-wrap {
    position: relative;
    display: inline-block;
    max-width: 100%;
    overflow: hidden;
    border-radius: var(--r-sm);
  }
  .cz-studio-canvas-wrap.is-actual,
  .cz-studio-compare-wrap.is-actual {
    max-width: none;
    flex-shrink: 0;
    margin: 0 auto;
  }
  .cz-studio-compare-clip {
    position: absolute;
    inset: 0;
    clip-path: inset(0 calc(100% - var(--split, 50%)) 0 0);
    pointer-events: none;
  }
  .cz-studio-compare-divider {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 2px;
    background: var(--accent);
    box-shadow: 0 0 8px rgba(0, 0, 0, 0.5);
    pointer-events: none;
  }
  .cz-studio-compare-slider {
    display: flex;
    align-items: center;
    gap: 0.65rem;
    font-size: 0.78rem;
    font-family: var(--mono);
    padding: 0.35rem 0.75rem;
    border-radius: 9999px;
    background: var(--surface);
    border: 1px solid var(--border);
  }
  .cz-studio-crop-box {
    position: absolute;
    border: 2px dashed var(--accent-solid, #10b981);
    box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.35);
    pointer-events: none;
    overflow: hidden;
  }
  .cz-empty-stage {
    color: var(--text-2);
    font-size: 0.9rem;
    text-align: center;
    max-width: 34ch;
  }
  .cz-code-box, .cz-ascii-out {
    font-family: var(--mono);
    font-size: 0.72rem;
    line-height: 1.25;
    padding: 0.55rem;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--bg2);
    overflow: auto;
    max-height: 220px;
  }
  .cz-corner-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.35rem;
  }
  .cz-corner-grid label {
    display: flex;
    justify-content: space-between;
    font-size: 0.76rem;
    gap: 0.25rem;
  }
  .cz-corner-grid input {
    width: 64px;
  }
  .cz-err-note {
    color: var(--rose, #ef4444);
    font-size: 0.8rem;
  }
</style>
