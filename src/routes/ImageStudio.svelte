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
  import { downloadBatch } from "../lib/batchDownload";
  import { currentRoute } from "../store";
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
  let imageGen = 0;

  // Stage inspection & Undo stack
  type CurveChannel = "master" | "red" | "green" | "blue";
  interface StudioSnapshot {
    baseRgba: Uint8ClampedArray;
    workingRgba: Uint8ClampedArray;
    width: number;
    height: number;
    activeFilters: FilterStep[];
    lutInfo: CubeLut | null;
    lutStrength: number;
    curveState: Record<CurveChannel, { shadows: number; mid: number; highlights: number }>;
  }
  let undoStack = $state<StudioSnapshot[]>([]);
  let previewGen = 0;
  let compareSplit = $state(false);
  let comparePct = $state(50);
  let stageZoom = $state<"fit" | "actual">("fit");
  let exportFormat = $state<"image/png" | "image/webp" | "image/jpeg" | "image/avif">("image/png");
  let exportQuality = $state(90);

  // Filters, Curves & LUT
  let filterCat = $state<"All" | FilterPresetMeta["category"]>("All");
  let filterSearch = $state("");
  let activeFilters = $state<FilterStep[]>([]);
  let lutInfo = $state<CubeLut | null>(null);
  let lutStrength = $state(1.0);

  let curveChannel = $state<CurveChannel>("master");
  let curveState = $state<Record<CurveChannel, { shadows: number; mid: number; highlights: number }>>({
    master: { shadows: 0, mid: 0.5, highlights: 1 },
    red: { shadows: 0, mid: 0.5, highlights: 1 },
    green: { shadows: 0, mid: 0.5, highlights: 1 },
    blue: { shadows: 0, mid: 0.5, highlights: 1 },
  });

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
    const unsub = currentRoute.subscribe((r) => {
      if (r === "studio/image") syncTabFromUrl();
    });
    return unsub;
  });

  function cloneCurveState(
    c: Record<CurveChannel, { shadows: number; mid: number; highlights: number }>,
  ): Record<CurveChannel, { shadows: number; mid: number; highlights: number }> {
    return {
      master: { ...c.master },
      red: { ...c.red },
      green: { ...c.green },
      blue: { ...c.blue },
    };
  }

  function pushUndoSnapshot() {
    if (!baseRgba || !srcWidth || !srcHeight) return;
    const working = workingRgba ?? baseRgba;
    undoStack = [
      ...undoStack.slice(-7),
      {
        baseRgba: new Uint8ClampedArray(baseRgba),
        workingRgba: new Uint8ClampedArray(working),
        width: srcWidth,
        height: srcHeight,
        activeFilters: activeFilters.map((f) => ({ ...f })),
        lutInfo,
        lutStrength,
        curveState: cloneCurveState(curveState),
      },
    ];
  }

  async function undoLastStep() {
    const last = undoStack[undoStack.length - 1];
    if (!last) return;
    undoStack = undoStack.slice(0, -1);
    srcWidth = last.width;
    srcHeight = last.height;
    baseRgba = new Uint8ClampedArray(last.baseRgba);
    workingRgba = new Uint8ClampedArray(last.workingRgba);
    activeFilters = last.activeFilters.map((f) => ({ ...f }));
    lutInfo = last.lutInfo;
    lutStrength = last.lutStrength;
    curveState = cloneCurveState(last.curveState);
    await renderBufferToPreview(workingRgba, srcWidth, srcHeight);
    toast("Reverted last edit", "info");
  }

  async function renderBufferToUrl(rgba: Uint8ClampedArray, w: number, h: number): Promise<string> {
    const c = makeCanvas(w, h);
    try {
      const ctx = get2D(c, "images");
      ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
      const { blob } = await encodeCanvasBlob(c, "image/png");
      return URL.createObjectURL(blob);
    } finally {
      c.width = 0;
      c.height = 0;
    }
  }

  async function renderBufferToPreview(rgba: Uint8ClampedArray, w: number, h: number) {
    const gen = ++previewGen;
    const nextUrl = await renderBufferToUrl(rgba, w, h);
    if (gen !== previewGen) {
      revoke(nextUrl);
      return;
    }
    revoke(previewUrl);
    previewUrl = nextUrl;
  }

  async function loadSourceFile(files: FileList | File[] | null) {
    const file = files?.[0];
    if (!file) return;
    const myGen = ++imageGen;
    busy = true;
    try {
      const bmp = await decodeImageBitmap(file);
      if (myGen !== imageGen) {
        bmp.close();
        return;
      }
      const maxDim = 1400;
      const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height, 1));
      const w = Math.max(1, Math.round(bmp.width * scale));
      const h = Math.max(1, Math.round(bmp.height * scale));
      const c = makeCanvas(w, h);
      try {
        const ctx = get2D(c, "images");
        ctx.drawImage(bmp, 0, 0, w, h);
        const px = ctx.getImageData(0, 0, w, h).data;
        if (myGen !== imageGen) return;
        srcFile = file;
        srcWidth = w;
        srcHeight = h;
        baseRgba = new Uint8ClampedArray(px);
        workingRgba = new Uint8ClampedArray(px);
        undoStack = [];
        cropAspect = "free";
        cropX = 5;
        cropY = 5;
        cropW = 90;
        cropH = 90;
        activeFilters = [];
        curveState = {
          master: { shadows: 0, mid: 0.5, highlights: 1 },
          red: { shadows: 0, mid: 0.5, highlights: 1 },
          green: { shadows: 0, mid: 0.5, highlights: 1 },
          blue: { shadows: 0, mid: 0.5, highlights: 1 },
        };
        asciiOutput = "";
        stegoDecoded = "";
        const initialUrl = await renderBufferToUrl(workingRgba, w, h);
        if (myGen !== imageGen) {
          revoke(initialUrl);
          return;
        }
        const initialPreviewUrl = initialUrl ? await renderBufferToUrl(workingRgba, w, h) : null;
        if (myGen !== imageGen) {
          revoke(initialUrl);
          revoke(initialPreviewUrl);
          return;
        }
        ++previewGen;
        revoke(origUrl);
        revoke(previewUrl);
        origUrl = initialUrl;
        previewUrl = initialPreviewUrl;
      } finally {
        c.width = 0;
        c.height = 0;
        bmp.close();
      }
    } catch (err) {
      if (myGen === imageGen) {
        toast(err instanceof Error ? err.message : "Failed to load image", "error");
      }
    } finally {
      if (myGen === imageGen) {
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
    const source = workingRgba ?? baseRgba;
    if (!source || !srcWidth || !srcHeight) return;
    pushUndoSnapshot();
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
    srcWidth = cw;
    srcHeight = ch;
    baseRgba = new Uint8ClampedArray(cropped);
    workingRgba = new Uint8ClampedArray(cropped);
    // Displayed effects (filters, LUT, tone curve, Sauvola, dither, warp, mask, watermark, shader)
    // are now baked into the cropped pixels; reset the live effect stack so rerenders don't reapply them.
    activeFilters = [];
    lutInfo = null;
    curveState = {
      master: { shadows: 0, mid: 0.5, highlights: 1 },
      red: { shadows: 0, mid: 0.5, highlights: 1 },
      green: { shadows: 0, mid: 0.5, highlights: 1 },
      blue: { shadows: 0, mid: 0.5, highlights: 1 },
    };
    cropX = 0;
    cropY = 0;
    cropW = 100;
    cropH = 100;
    await renderBufferToPreview(workingRgba, srcWidth, srcHeight);
    toast(`Cropped image to ${cw}×${ch}`, "success");
  }

  async function runSauvolaCleanFilter() {
    const target = workingRgba ?? baseRgba;
    if (!target || !srcWidth || !srcHeight) return;
    pushUndoSnapshot();
    const myGen = imageGen;
    busy = true;
    try {
      const bin = await sauvolaBinarizeWasm(target, srcWidth, srcHeight, 12, 0.22);
      if (myGen !== imageGen) return;
      if (bin) {
        workingRgba = new Uint8ClampedArray(bin);
        await renderBufferToPreview(workingRgba, srcWidth, srcHeight);
        toast("Applied Rust Sauvola adaptive scan cleanup", "success");
      }
    } finally {
      if (myGen === imageGen) {
        busy = false;
      }
    }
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

  async function runFilterAndShaderRender() {
    if (!baseRgba || !srcWidth || !srcHeight) return;
    busy = true;
    shaderError = null;
    try {
      const master = channelCurvePoints(curveState.master);
      const red = channelCurvePoints(curveState.red);
      const green = channelCurvePoints(curveState.green);
      const blue = channelCurvePoints(curveState.blue);
      const hasCurves = Boolean(master || red || green || blue);
      const res = pipeline.processRgba(
        baseRgba,
        srcWidth,
        srcHeight,
        {
          filters: activeFilters,
          curves: hasCurves ? { master, red, green, blue } : undefined,
          cubeLut: lutInfo,
          lutStrength,
        },
        activeTab === "shader" ? { fragmentSource: shaderSource, intensity: shaderIntensity, time: 0.5 } : null,
      );
      if (res.shaderError) shaderError = res.shaderError;
      usedWebGL2 = res.usedWebGL2;
      workingRgba = res.rgba;
      await renderBufferToPreview(res.rgba, srcWidth, srcHeight);
    } finally {
      busy = false;
    }
  }

  function addFilter(kind: FilterStep["kind"]) {
    const meta = FILTER_CATALOG.find((m) => m.kind === kind);
    activeFilters = [
      ...activeFilters,
      { id: `${kind}-${Date.now()}`, kind, intensity: meta?.defaultIntensity ?? 0.5, enabled: true },
    ];
    void runFilterAndShaderRender();
  }

  function removeFilter(id: string) {
    activeFilters = activeFilters.filter((f) => f.id !== id);
    void runFilterAndShaderRender();
  }

  async function loadCubeFile(files: FileList | null) {
    const f = files?.[0];
    if (!f) return;
    try {
      lutInfo = parseCubeLut(await f.text());
      toast(`Loaded LUT: ${lutInfo.title} (${lutInfo.size}x${lutInfo.size}x${lutInfo.size})`, "success");
      await runFilterAndShaderRender();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Invalid .cube LUT", "error");
    }
  }

  async function applyDitherPass() {
    if (!baseRgba) return;
    pushUndoSnapshot();
    const out = await applyDitherRgbaAsync(baseRgba, srcWidth, srcHeight, {
      algorithm: ditherAlgo,
      levels: ditherLevels,
      grayscale: ditherGray,
    });
    workingRgba = out;
    await renderBufferToPreview(out, srcWidth, srcHeight);
  }

  function generateAscii() {
    const target = workingRgba ?? baseRgba;
    if (!target) return;
    asciiOutput = rgbaToAscii(target, srcWidth, srcHeight, { columns: asciiCols, charset: "dense" });
  }

  async function applyRotationFlip() {
    if (!baseRgba) return;
    pushUndoSnapshot();
    const res = rotateFlipRgba(baseRgba, srcWidth, srcHeight, rotateSteps, flipH, flipV);
    srcWidth = res.width;
    srcHeight = res.height;
    baseRgba = res.rgba;
    workingRgba = res.rgba;
    await renderBufferToPreview(res.rgba, res.width, res.height);
  }

  async function applyPerspectiveWarp() {
    if (!baseRgba) return;
    pushUndoSnapshot();
    const pts: [{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }, { x: number; y: number }] = [
      { x: (tlX / 100) * (srcWidth - 1), y: (tlY / 100) * (srcHeight - 1) },
      { x: (trX / 100) * (srcWidth - 1), y: (trY / 100) * (srcHeight - 1) },
      { x: (brX / 100) * (srcWidth - 1), y: (brY / 100) * (srcHeight - 1) },
      { x: (blX / 100) * (srcWidth - 1), y: (blY / 100) * (srcHeight - 1) },
    ];
    const warped = await warpPerspectiveRgbaAsync(baseRgba, srcWidth, srcHeight, pts, srcWidth, srcHeight);
    workingRgba = warped;
    await renderBufferToPreview(warped, srcWidth, srcHeight);
  }

  async function applyShapeMaskExport() {
    if (!workingRgba || (shapeMask as string) === "none") return;
    pushUndoSnapshot();
    const c = makeCanvas(srcWidth, srcHeight);
    try {
      const ctx = get2D(c, "images");
      const srcC = makeCanvas(srcWidth, srcHeight);
      try {
        get2D(srcC, "images").putImageData(new ImageData(new Uint8ClampedArray(workingRgba), srcWidth, srcHeight), 0, 0);
        const path = new Path2D(getShapeMaskPath(shapeMask, srcWidth, srcHeight));
        ctx.clearRect(0, 0, srcWidth, srcHeight);
        ctx.save();
        ctx.clip(path);
        ctx.drawImage(srcC, 0, 0);
        ctx.restore();
        const clipped = ctx.getImageData(0, 0, srcWidth, srcHeight).data;
        workingRgba = new Uint8ClampedArray(clipped);
        await renderBufferToPreview(workingRgba, srcWidth, srcHeight);
      } finally {
        srcC.width = 0;
        srcC.height = 0;
      }
    } finally {
      c.width = 0;
      c.height = 0;
    }
  }

  async function exportGridSplitZip() {
    const target = workingRgba ?? baseRgba;
    if (!target) return;
    const tiles = planImageGridSplit(srcWidth, srcHeight, splitRows, splitCols, "slice");
    const items: Array<{ name: string; blob: Blob }> = [];
    for (const tile of tiles) {
      const rgba = cropRgba(target, srcWidth, tile.x, tile.y, tile.width, tile.height);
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
    toast(`Exported ${items.length} tiles`, "success");
  }

  async function applyWatermarkOverlay() {
    const target = workingRgba ?? baseRgba;
    if (!target || !wmText.trim()) return;
    pushUndoSnapshot();
    const c = makeCanvas(srcWidth, srcHeight);
    try {
      const ctx = get2D(c, "images");
      ctx.putImageData(new ImageData(new Uint8ClampedArray(target), srcWidth, srcHeight), 0, 0);
      ctx.save();
      ctx.globalAlpha = wmOpacity;
      ctx.fillStyle = wmColor;
      const fontSize = Math.max(16, Math.round(Math.min(srcWidth, srcHeight) * 0.06));
      ctx.font = `600 ${fontSize}px system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      if (wmTiled) {
        const stepX = Math.max(140, fontSize * wmText.length * 0.9);
        const stepY = Math.max(100, fontSize * 3);
        for (let y = stepY / 2; y < srcHeight + stepY; y += stepY) {
          for (let x = stepX / 2; x < srcWidth + stepX; x += stepX) {
            ctx.save();
            ctx.translate(x, y);
            ctx.rotate(-0.45);
            ctx.fillText(wmText, 0, 0);
            ctx.restore();
          }
        }
      } else {
        ctx.fillText(wmText, srcWidth / 2, srcHeight / 2);
      }
      ctx.restore();
      const px = ctx.getImageData(0, 0, srcWidth, srcHeight).data;
      workingRgba = new Uint8ClampedArray(px);
      await renderBufferToPreview(workingRgba, srcWidth, srcHeight);
    } finally {
      c.width = 0;
      c.height = 0;
    }
  }

  async function encodeStego() {
    const target = workingRgba ?? baseRgba;
    if (!target || !stegoMessage.trim()) return;
    try {
      const encoded = embedLsbMessage(target, srcWidth, srcHeight, stegoMessage);
      pushUndoSnapshot();
      workingRgba = encoded;
      await renderBufferToPreview(encoded, srcWidth, srcHeight);
      toast("Hidden message embedded in PNG LSB channels", "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Stego encode failed", "error");
    }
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
    if (!baseRgba) return;
    activeFilters = [];
    lutInfo = null;
    curveState = {
      master: { shadows: 0, mid: 0.5, highlights: 1 },
      red: { shadows: 0, mid: 0.5, highlights: 1 },
      green: { shadows: 0, mid: 0.5, highlights: 1 },
      blue: { shadows: 0, mid: 0.5, highlights: 1 },
    };
    workingRgba = new Uint8ClampedArray(baseRgba);
    void renderBufferToPreview(workingRgba, srcWidth, srcHeight);
  }

  async function downloadExport() {
    const target = workingRgba ?? baseRgba;
    if (!target) return;
    const c = makeCanvas(srcWidth, srcHeight);
    try {
      get2D(c, "images").putImageData(new ImageData(new Uint8ClampedArray(target), srcWidth, srcHeight), 0, 0);
      const { blob } = await encodeCanvasBlob(c, exportFormat, exportQuality / 100);
      const actualType = blob.type || exportFormat;
      const extMap: Record<string, string> = {
        "image/png": "png",
        "image/webp": "webp",
        "image/jpeg": "jpg",
        "image/avif": "avif",
      };
      const ext = extMap[actualType] ?? "png";
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const stem = (srcFile?.name || "studio-output").replace(/\.[^.]+$/, "");
      a.download = `${stem}-studio.${ext}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast(`Exported ${ext.toUpperCase()} (${srcWidth}×${srcHeight})`, "success");
    } finally {
      c.width = 0;
      c.height = 0;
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
          icon="🖼️"
          title="Open Image in Studio Pro"
          subtitle="PNG, JPEG, WebP, JXL, QOI, TIFF, BMP, HEIC · Paste from clipboard"
          multiple={false}
          hasFiles={Boolean(srcFile)}
          compactLabel={srcFile ? `Loaded: ${srcFile.name} (${srcWidth}×${srcHeight}) · Change` : "Open another image"}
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
        <button type="button" class="cz-btn cz-btn-primary" disabled={!workingRgba || busy} onclick={downloadExport}>
          Export {exportFormat === "image/png" ? "PNG" : exportFormat.split("/")[1].toUpperCase()}
        </button>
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
    <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" disabled={!baseRgba} onclick={resetAll}>Reset</button>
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
              disabled={!baseRgba}
              onclick={() => addFilter(f.kind)}
              title="{f.category}: {f.label}"
            >
              + {f.label}
            </button>
          {/each}
        </div>
        <select aria-label="Full filter list" onchange={(e) => {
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
              onchange={(e) => {
                step.enabled = (e.target as HTMLInputElement).checked;
                void runFilterAndShaderRender();
              }}
            />
            <span>{meta?.label ?? step.kind}: <strong>{step.intensity}</strong></span>
          </label>
          <button type="button" class="cz-btn cz-btn-sm" onclick={() => removeFilter(step.id)}>Remove</button>
          <input
            type="range"
            class="cz-filter-slider"
            min={meta?.min ?? -1}
            max={meta?.max ?? 1}
            step={meta?.step ?? 0.05}
            value={step.intensity}
            oninput={(e) => {
              step.intensity = Number((e.target as HTMLInputElement).value);
            }}
            onchange={runFilterAndShaderRender}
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
          <input type="range" min="0" max="0.5" step="0.02" bind:value={curveState[curveChannel].shadows} onchange={runFilterAndShaderRender} />
        </label>
        <label class="cz-field">
          <span>Midtones ({curveState[curveChannel].mid.toFixed(2)})</span>
          <input type="range" min="0.1" max="0.9" step="0.02" bind:value={curveState[curveChannel].mid} onchange={runFilterAndShaderRender} />
        </label>
        <label class="cz-field">
          <span>Highlights ({curveState[curveChannel].highlights.toFixed(2)})</span>
          <input type="range" min="0.5" max="1" step="0.02" bind:value={curveState[curveChannel].highlights} onchange={runFilterAndShaderRender} />
        </label>
      </div>

      <div class="cz-field">
        <span>Import 3D .cube LUT {lutInfo ? `(${lutInfo.title})` : ""}</span>
        <input type="file" accept=".cube" onchange={(e) => loadCubeFile((e.target as HTMLInputElement).files)} />
        {#if lutInfo}
          <input type="range" min="0" max="1" step="0.05" bind:value={lutStrength} onchange={runFilterAndShaderRender} />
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
      <button type="button" class="cz-btn cz-btn-primary" disabled={!baseRgba} onclick={runFilterAndShaderRender}>Run GLSL Pass</button>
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
        <button type="button" class="cz-btn cz-btn-primary" disabled={!baseRgba} onclick={applyDitherPass}>Apply Dither</button>
        <button type="button" class="cz-btn" disabled={!baseRgba} onclick={generateAscii}>Render ASCII Art ({asciiCols} cols)</button>
      </div>
      {#if asciiOutput}
        <pre class="cz-ascii-out">{asciiOutput}</pre>
      {/if}
    {:else if activeTab === "transform"}
      <div class="cz-row-btns">
        <button type="button" class="cz-btn" disabled={!baseRgba} onclick={() => { rotateSteps = ((rotateSteps + 1) % 4) as 0 | 1 | 2 | 3; void applyRotationFlip(); }}>Rotate +90°</button>
        <button type="button" class="cz-btn" disabled={!baseRgba} onclick={() => { flipH = !flipH; void applyRotationFlip(); }}>Flip H</button>
        <button type="button" class="cz-btn" disabled={!baseRgba} onclick={() => { flipV = !flipV; void applyRotationFlip(); }}>Flip V</button>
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
      <button type="button" class="cz-btn" disabled={!workingRgba || (shapeMask as string) === "none"} onclick={applyShapeMaskExport}>Clip to Shape Mask</button>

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
        <button type="button" class="cz-btn" disabled={!baseRgba} onclick={applyPerspectiveWarp}>Warp Quad to Frame</button>
      </div>

      <div class="cz-row-btns">
        <label>Rows <input type="number" min="1" max="10" bind:value={splitRows} style="width:54px" /></label>
        <label>Cols <input type="number" min="1" max="10" bind:value={splitCols} style="width:54px" /></label>
        <button type="button" class="cz-btn cz-btn-primary" disabled={!workingRgba} onclick={exportGridSplitZip}>Split Grid ZIP</button>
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
      <button type="button" class="cz-btn cz-btn-primary" disabled={!workingRgba} onclick={applyWatermarkOverlay}>Stamp Watermark</button>
    {:else if activeTab === "stego"}
      <p class="cz-opt-label">Embeds encrypted-checksummed UTF-8 data into lossless PNG LSB channels (Capacity: {stegoCap} bytes).</p>
      <textarea rows="4" placeholder="Secret message to embed in PNG..." bind:value={stegoMessage}></textarea>
      <div class="cz-row-btns">
        <button type="button" class="cz-btn cz-btn-primary" disabled={!workingRgba || !stegoMessage.trim()} onclick={encodeStego}>Embed Secret in Pixels</button>
        <button type="button" class="cz-btn" disabled={!workingRgba} onclick={decodeStego}>Extract Secret from Image</button>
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
    <button type="button" class="cz-btn cz-btn-ghost cz-btn-sm" disabled={!baseRgba} onclick={resetAll}>Reset</button>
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
