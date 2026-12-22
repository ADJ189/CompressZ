<script lang="ts">
  import { onMount } from "svelte";
  import FileDropzone from "../components/FileDropzone.svelte";
  import FileQueue from "../components/FileQueue.svelte";
  import HubHeader from "../components/HubHeader.svelte";
  import { AI_OCR_HUB_TOOLS } from "../lib/studioHub";
  import { navigate } from "../router";
  import { ocrStore, type OcrState, consumeStagedUniversalFile, currentRoute, currentRouteUrl, stagedUniversalFile } from "../store";
  import {
    runPrintedOcr,
    preprocessOcrCanvasIfEnabled,
    PADDLE_LANGUAGES,
    TESSERACT_LANGUAGES,
    type OcrLanguage,
    type OcrEngine,
    type OcrProfile,
    type OcrWordBox,
  } from "../lib/ocrEngines";
  import { runHandwritingOcr } from "../lib/ocrHandwriting";
  import { decodeImageBitmap } from "../lib/imageDecode";
  import { openPdfDocument, getPdfWorkerFallbackWarning } from "../lib/pdfLibs";
  import { getSettings, resolveExecutionProfile, resolvedConcurrency } from "../lib/settings";
  import { clampCanvasDimensions } from "../lib/browserProfile";
  import { runBatch } from "../lib/batch";
  import ConcurrencyControl from "../components/ConcurrencyControl.svelte";
  import {
    createSearchablePdfBuilder,
    describeTextLayerGap,
  } from "../lib/searchablePdf";
  import { runScheduled } from "../lib/resourceManager";
  import { acquireWakeLock } from "../lib/wakeLock";
  import { entryError } from "../lib/engineError";
  import { uid, type EngineWarning, type FileEntry } from "../lib/types";
  import { downloadBatch } from "../lib/batchDownload";
  import { toast } from "../toast";
  import WarningBanner from "../components/WarningBanner.svelte";
  import BrowserCapabilityNotice from "../components/BrowserCapabilityNotice.svelte";
  import ProgressStatus from "../components/ProgressStatus.svelte";
  import EngineLogPanel from "../components/EngineLogPanel.svelte";
  import { appendEngineLog } from "../lib/engineLog";
  import { orderOcrBatchQueue } from "../lib/ocrPipeline";
  import { getToolPreference, saveToolPreference } from "../lib/toolPreferences";
  import { sauvolaBinarizeWasm } from "../lib/wasm/imagingWasm";

  let ocrState = $state<OcrState>(ocrStore.get());
  let sauvolaPreclean = $state(false);
  let showOcrLog = $state(false);
  let activeOcrMsg = $state("");
  let activeOcrPct = $state(0);
  let isBusy = $state(false);
  let ocrAbort: AbortController | null = null;
  const ocrMaxPool = $derived(resolveExecutionProfile().browserProfile.formFactor === "mobile" ? 1 : 3);
  const queueWarnings = $derived(ocrState.files.flatMap((f) => f.warnings ?? []));

  $effect(() => {
    const unsub = ocrStore.subscribe((val) => {
      ocrState = val;
    });
    return unsub;
  });

  function updateStore(patch: Partial<OcrState>) {
    ocrStore.update((curr) => {
      const next = { ...curr, ...patch };
      if ((patch.renderDpi !== undefined || patch.engine !== undefined) && getSettings().engines.rememberPerToolQuality) {
        saveToolPreference("ocr", { ocrDpi: next.renderDpi, ocrEngine: next.engine });
      }
      return next;
    });
  }

  function patchEntry(id: string, patch: Partial<FileEntry>) {
    ocrStore.update((curr) => ({
      ...curr,
      files: curr.files.map((f) => (f.id === id ? { ...f, ...patch } : f)),
    }));
  }

  function isImageFile(file: File): boolean {
    return (
      file.type.startsWith("image/") ||
      /\.(png|jpe?g|webp|avif|heic|heif|bmp|gif|tiff?)$/i.test(file.name)
    );
  }

  function isPdfFile(file: File): boolean {
    return file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  }

  function handleFilesAdded(files: File[]) {
    const supported = files.filter((file) => isImageFile(file) || isPdfFile(file));
    const skipped = files.length - supported.length;
    if (skipped > 0) {
      toast(
        `Skipped ${skipped} unsupported file(s). OCR supports PDFs and images only.`,
        supported.length > 0 ? "warn" : "error",
      );
    }
    if (supported.length === 0) return;
    const newEntries: FileEntry[] = supported.map((file) => ({
      id: uid(),
      file,
      name: file.name,
      originalSize: file.size,
      status: "idle",
      type: isImageFile(file) ? "image" : "pdf",
    }));
    updateStore({ files: [...ocrState.files, ...newEntries] });
  }

  function applyStagedFile() {
    const staged = consumeStagedUniversalFile("compress/ocr");
    const stagedList = staged?.files?.length ? staged.files : staged?.file ? [staged.file] : [];
    if (stagedList.length > 0) {
      handleFilesAdded(stagedList);
    }
  }

  let lastSearch: string | null = null;
  function applyQueryParams(force = false) {
    if (typeof window === "undefined") return;
    if (!force && window.location.search === lastSearch) return;
    lastSearch = window.location.search;

    const params = new URLSearchParams(window.location.search);
    const prof = params.get("profile") || params.get("engine");
    const current = ocrStore.get();
    if (prof === "handwriting" || prof === "trocr") {
      if (current.profile !== "handwriting") {
        updateStore({ profile: "handwriting" });
      }
    } else if (prof === "printed" || prof === "tesseract") {
      if (current.profile !== "printed") {
        updateStore({ profile: "printed" });
      }
    } else {
      // Bare compress/ocr route (e.g. from Searchable PDF OCR shortcut):
      // select printed profile. If previous profile was handwriting, restore PDF output.
      if (current.profile !== "printed") {
        updateStore({
          profile: "printed",
          outputKind: "pdf",
        });
      }
    }
  }

  const OCR_LANGUAGE_OPTIONS: ReadonlyArray<{ code: OcrLanguage; label: string }> = [
    { code: "auto", label: "Auto / English" },
    { code: "eng", label: "English" },
    { code: "fra", label: "French" },
    { code: "deu", label: "German" },
    { code: "spa", label: "Spanish" },
    { code: "ita", label: "Italian" },
    { code: "por", label: "Portuguese" },
    { code: "rus", label: "Russian" },
    { code: "nld", label: "Dutch" },
    { code: "pol", label: "Polish" },
    { code: "swe", label: "Swedish" },
    { code: "nor", label: "Norwegian" },
    { code: "dan", label: "Danish" },
    { code: "fin", label: "Finnish" },
    { code: "tur", label: "Turkish" },
    { code: "chi_sim", label: "Chinese (Simplified)" },
    { code: "chi_tra", label: "Chinese (Traditional)" },
    { code: "jpn", label: "Japanese" },
    { code: "kor", label: "Korean" },
    { code: "ara", label: "Arabic" },
    { code: "hin", label: "Hindi" },
    { code: "ben", label: "Bengali" },
  ];

  function seedDefaultsFromSettings() {
    const settings = getSettings();
    const current = ocrStore.get();
    if (current.files.length === 0) {
      const configuredLang = settings.engines.ocr.lang as OcrLanguage;
      const pref = settings.engines.rememberPerToolQuality ? getToolPreference("ocr") : null;
      updateStore({
        engine: (pref?.ocrEngine as OcrEngine | undefined) ?? settings.engines.ocr.engine,
        language: TESSERACT_LANGUAGES.has(configuredLang) ? configuredLang : "eng",
        renderDpi: pref?.ocrDpi ?? settings.engines.ocr.defaultDpi,
      });
    }
  }

  onMount(() => {
    seedDefaultsFromSettings();
    applyQueryParams();
    applyStagedFile();

    const unsubRoute = currentRouteUrl.subscribe((r) => {
      if (r === "compress/ocr" || r.startsWith("compress/ocr?")) {
        applyQueryParams(true);
        applyStagedFile();
      }
    });
    const unsubStaged = stagedUniversalFile.subscribe((item) => {
      if (item && currentRoute.get() === "compress/ocr") {
        applyStagedFile();
      }
    });
    return () => {
      unsubRoute();
      unsubStaged();
    };
  });

  function toBlob(
    canvas: HTMLCanvasElement,
    type: string,
    quality?: number,
  ): Promise<Blob> {
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) =>
          blob ? resolve(blob) : reject(new Error("Canvas encoding failed")),
        type,
        quality,
      );
    });
  }

  /** Draw an image file clamped to the active browser's safe canvas bounds (never upscaled). */
  async function rasteriseImage(file: File): Promise<HTMLCanvasElement> {
    const bitmap = await decodeImageBitmap(file, (w) => toast(w.message, "warn"));
    const safe = clampCanvasDimensions(
      bitmap.width,
      bitmap.height,
      resolveExecutionProfile().browserProfile,
    );
    const canvas = document.createElement("canvas");
    canvas.width = safe.width;
    canvas.height = safe.height;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) {
      bitmap.close();
      throw new Error("Could not create a 2D canvas for the image");
    }
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, safe.width, safe.height);
    bitmap.close();
    return canvas;
  }

  function handleCancelOcr() {
    if (ocrAbort) {
      ocrAbort.abort();
      toast("Cancelling OCR after the current step...", "info");
    }
  }

  async function processOcrSingle(
    entry: FileEntry,
    notify = true,
    gapNotes?: string[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (entry.status === "compressing") return false;
    const ownController = signal ? null : new AbortController();
    const activeSignal = signal ?? ownController!.signal;
    if (!signal) {
      ocrAbort = ownController;
      isBusy = true;
      activeOcrMsg = "";
      activeOcrPct = 0;
    }

    patchEntry(entry.id, {
      status: "compressing",
      progress: 0,
      error: undefined,
      warnings: undefined,
    });

    const releaseWake = await acquireWakeLock();
    try {
      const handwriting = ocrState.profile === "handwriting";
      const wantsPdf = ocrState.outputKind !== "txt" && !handwriting;
      if (notify && handwriting && ocrState.outputKind !== "txt") {
        toast(
          "Handwriting recognition produces plain text only — the searchable PDF text layer needs printed-text OCR.",
          "info",
        );
      }

      const result = await runScheduled(
        { kind: "ocr", label: entry.name, bytes: entry.file.size },
        async () => {
          const builder = wantsPdf
            ? await createSearchablePdfBuilder({ title: entry.name })
            : null;
          let skipped = 0;
          const unsupported = new Set<number>();
          const textPages: string[] = [];
          const entryWarnings: EngineWarning[] = [];

          let pdfDoc: any = null;
          try {
            const image = isImageFile(entry.file);

            const runRecognition = async (
              canvas: HTMLCanvasElement,
              pageNumber: number,
              pageCount: number,
            ): Promise<{ text: string; words: OcrWordBox[] }> => {
              let targetCanvas = canvas;
              let tempCleanCanvas: HTMLCanvasElement | null = null;
              if (sauvolaPreclean) {
                try {
                  const ctx = canvas.getContext("2d", { willReadFrequently: true });
                  if (ctx) {
                    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
                    const bin = await sauvolaBinarizeWasm(imgData.data, canvas.width, canvas.height, 12, 0.2);
                    if (bin) {
                      tempCleanCanvas = document.createElement("canvas");
                      tempCleanCanvas.width = canvas.width;
                      tempCleanCanvas.height = canvas.height;
                      const cleanCtx = tempCleanCanvas.getContext("2d");
                      if (cleanCtx) {
                        cleanCtx.putImageData(
                          new ImageData(new Uint8ClampedArray(bin), canvas.width, canvas.height),
                          0,
                          0,
                        );
                        targetCanvas = tempCleanCanvas;
                      }
                    }
                  }
                } catch {
                  /* fall back to original raster */
                }
              }
              try {
                if (handwriting) {
                  const res = await runHandwritingOcr(targetCanvas);
                  return { text: res.text, words: [] };
                }
                const requestedEngine = ocrState.engine;
                const requestedLanguage = ocrState.language;
                const requestedSymbolMode = ocrState.symbolMode;
                let lastLoggedStatus = "";
                const res = await (async () => {
                  // Never mutate the original page canvas in place: searchable PDF
                  // embedding reads `canvas` via `toBlob()`, so OCR preprocessing
                  // must operate on a separate OCR-only copy.
                  if (targetCanvas === canvas) {
                    const copy = document.createElement("canvas");
                    copy.width = canvas.width;
                    copy.height = canvas.height;
                    const copyCtx = copy.getContext("2d", { willReadFrequently: true });
                    if (copyCtx) {
                      copyCtx.drawImage(canvas, 0, 0);
                      const didPreproc = await preprocessOcrCanvasIfEnabled(copy);
                      if (didPreproc) {
                        tempCleanCanvas = copy;
                        targetCanvas = copy;
                      } else {
                        copy.width = 0;
                        copy.height = 0;
                      }
                    } else {
                      copy.width = 0;
                      copy.height = 0;
                    }
                  } else {
                    await preprocessOcrCanvasIfEnabled(targetCanvas);
                  }
                  return runPrintedOcr(targetCanvas, {
                  language: requestedLanguage,
                  symbolMode: requestedSymbolMode,
                  preferredEngine: requestedEngine,
                  onProgress: (pct, status) => {
                    const pct01 = Math.max(0, Math.min(1, pct));
                    const mapped = Math.min(
                      90,
                      Math.round(((pageNumber - 1) / pageCount) * 90 + pct01 * (90 / pageCount)),
                    );
                    const msg = status
                      ? `Page ${pageNumber}/${pageCount}: ${status}`
                      : `Page ${pageNumber}/${pageCount}: Recognising text…`;
                    activeOcrPct = mapped;
                    activeOcrMsg = msg;
                    patchEntry(entry.id, {
                      progress: mapped,
                      statusMessage: msg,
                      pageCurrent: pageNumber,
                      pageTotal: pageCount,
                    });
                    if (status && status !== lastLoggedStatus) {
                      lastLoggedStatus = status;
                      const logEngine =
                        /tesseract/i.test(status) ||
                        (requestedEngine === "paddle" && !PADDLE_LANGUAGES.has(requestedLanguage))
                          ? "tesseract"
                          : requestedEngine;
                      appendEngineLog({
                        scope: "ocr",
                        engine: logEngine,
                        level: "info",
                        fileId: entry.id,
                        message: msg,
                      });
                    }
                  },
                });
                })();
                if (res.engineWarnings) {
                  entryWarnings.push(...res.engineWarnings);
                  for (const w of res.engineWarnings) {
                    appendEngineLog({
                      scope: "ocr",
                      engine: w.engine,
                      level: w.severity === "info" ? "info" : "warn",
                      fileId: entry.id,
                      message: w.message,
                    });
                  }
                }
                const words: OcrWordBox[] = [];
                for (const line of res.lines) words.push(...line.words);
                return { text: res.text, words };
              } finally {
                if (tempCleanCanvas) {
                  tempCleanCanvas.width = 0;
                  tempCleanCanvas.height = 0;
                }
              }
            };

            const throwIfAborted = () => {
              if (activeSignal.aborted) {
                throw new DOMException("OCR cancelled by user", "AbortError");
              }
            };

            if (image) {
              const canvas = await rasteriseImage(entry.file);
              try {
                const { text, words } = await runRecognition(canvas, 1, 1);
                throwIfAborted();
                textPages.push(`--- Page 1 ---\n${text}`);
                if (builder) {
                  // PNG keeps a screenshot/photograph crisp; it is already on disk,
                  // so recompressing to JPEG would only add artefacts.
                  const widthPx = canvas.width;
                  const heightPx = canvas.height;
                  const blob = await toBlob(canvas, "image/png");
                  const imageBytes = new Uint8Array(await blob.arrayBuffer());
                  const stats = await builder.addPage({
                    imageBytes,
                    imageType: "image/png",
                    widthPx,
                    heightPx,
                    dpi: 96,
                    words,
                  });
                  skipped += stats.skippedWords;
                  for (const cp of stats.unsupportedCodePoints) unsupported.add(cp);
                  patchEntry(entry.id, { progress: 99 });
                }
              } finally {
                canvas.width = 0;
                canvas.height = 0;
              }
            } else {
              const pdfBytes = new Uint8Array(await entry.file.arrayBuffer());
              pdfDoc = await openPdfDocument(pdfBytes);
              const numPages: number = pdfDoc.numPages;

              const browserProfile = resolveExecutionProfile().browserProfile;
              const requestedDpi = Math.min(
                ocrState.renderDpi,
                browserProfile.wasm.ocrMaxRenderDpi,
              );
              for (let pageNum = 1; pageNum <= numPages; pageNum++) {
                throwIfAborted();
                const page = await pdfDoc.getPage(pageNum);
                const rawViewport = page.getViewport({
                  scale: requestedDpi / 72,
                });
                const safeDims = clampCanvasDimensions(
                  rawViewport.width,
                  rawViewport.height,
                  browserProfile,
                );
                const clampScale = safeDims.clamped
                  ? Math.min(
                      safeDims.width / Math.max(1, rawViewport.width),
                      safeDims.height / Math.max(1, rawViewport.height),
                    )
                  : 1;
                const effectiveDpi = requestedDpi * clampScale;
                const viewport = safeDims.clamped
                  ? page.getViewport({ scale: effectiveDpi / 72 })
                  : rawViewport;
                const canvas = document.createElement("canvas");
                canvas.width = Math.max(1, Math.round(viewport.width));
                canvas.height = Math.max(1, Math.round(viewport.height));
                try {
                  const ctx = canvas.getContext("2d", { alpha: false });
                  if (ctx) {
                    ctx.fillStyle = "#fff";
                    ctx.fillRect(0, 0, canvas.width, canvas.height);
                    await page.render({ canvasContext: ctx, viewport }).promise;
                  }

                  const { text, words } = await runRecognition(
                    canvas,
                    pageNum,
                    numPages,
                  );
                  throwIfAborted();
                  textPages.push(`--- Page ${pageNum} ---\n${text}`);

                  if (builder) {
                    const widthPx = canvas.width;
                    const heightPx = canvas.height;
                    const blob = await toBlob(canvas, "image/jpeg", 0.92);
                    const imageBytes = new Uint8Array(await blob.arrayBuffer());
                    const stats = await builder.addPage({
                      imageBytes,
                      imageType: "image/jpeg",
                      widthPx,
                      heightPx,
                      dpi: effectiveDpi,
                      words,
                    });
                    skipped += stats.skippedWords;
                    for (const cp of stats.unsupportedCodePoints) unsupported.add(cp);
                    patchEntry(entry.id, {
                      progress: 90 + Math.round((pageNum / numPages) * 9),
                    });
                  }
                } finally {
                  canvas.width = 0;
                  canvas.height = 0;
                  page.cleanup?.();
                }
              }
            }

            const workerWarn = !image ? getPdfWorkerFallbackWarning() : null;
            if (workerWarn) entryWarnings.push(workerWarn);
            throwIfAborted();

            const text = textPages.join("\n\n").trim();
            const base = entry.name.replace(/\.[^/.]+$/, "");

            if (builder) {
              const bytes = await builder.finish();
              const pdfBlob = new Blob([new Uint8Array(bytes)], {
                type: "application/pdf",
              });
              const txtBlob =
                ocrState.outputKind === "both"
                  ? new Blob([text], { type: "text/plain;charset=utf-8" })
                  : undefined;
              const gapNote = describeTextLayerGap([...unsupported]) ?? undefined;
              if (gapNote) {
                entryWarnings.push({
                  code: "ocr-text-layer-gap",
                  engine: "ocr",
                  severity: "info",
                  message: gapNote,
                });
              }
              return {
                blob: pdfBlob,
                name: `${base}-searchable.pdf`,
                extraBlob: txtBlob,
                extraName: txtBlob ? `${base}-ocr.txt` : undefined,
                note: gapNote,
                skipped,
                warnings: entryWarnings,
              };
            }

            return {
              blob: new Blob([text], { type: "text/plain;charset=utf-8" }),
              name: `${base}-ocr.txt`,
              extraBlob: undefined,
              extraName: undefined,
              note: undefined,
              skipped: 0,
              warnings: entryWarnings,
            };
          } finally {
            // A thrown page must not leak the pdf.js document.
            if (pdfDoc) await pdfDoc.destroy().catch(() => {});
          }
        },
        { signal: activeSignal },
      );

      if (activeSignal.aborted) {
        throw new DOMException("OCR cancelled by user", "AbortError");
      }

      patchEntry(entry.id, {
        status: "done",
        progress: 100,
        compressedBlob: result.blob,
        compressedSize: result.blob.size,
        extraBlob: result.extraBlob,
        extraName: result.extraName,
        error: undefined,
        warnings: result.warnings.length > 0 ? result.warnings : undefined,
      });

      const hasWarn = result.warnings.some((w) => w.severity !== "info");
      if (notify) {
        if (result.note) toast(result.note, "info");
        toast(
          hasWarn
            ? `OCR completed for ${entry.name} with fallback/confidence notices`
            : `OCR completed for ${entry.name}`,
          hasWarn ? "warn" : "success",
        );
      } else if (result.note && gapNotes) {
        gapNotes.push(result.note);
      }
      return true;
    } catch (err) {
      if ((err as Error)?.name === "AbortError") {
        patchEntry(entry.id, { status: "idle", progress: 0, error: undefined });
        if (notify) toast(`Cancelled OCR for ${entry.name}`, "info");
        return false;
      }
      console.error("[ocrProcess] error:", err);
      const failure = entryError(err, "OCR recognition failed");
      patchEntry(entry.id, {
        status: "error",
        progress: 0,
        error: failure.error,
        errorLog: failure.errorLog,
      });
      if (notify) {
        toast(`${entry.name}: ${failure.error}`, "error", undefined, {
          log: failure.errorLog,
        });
      }
      return false;
    } finally {
      await releaseWake();
      if (!signal) {
        ocrAbort = null;
        isBusy = false;
      }
    }
  }

  async function handleProcessAll() {
    isBusy = true;
    activeOcrMsg = "";
    activeOcrPct = 0;
    ocrAbort = new AbortController();
    let ok = 0;
    let fail = 0;
    const gapNotes: string[] = [];
    const processedIds = new Set<string>();
    const releaseWake = await acquireWakeLock();
    try {
      const idleEntries = orderOcrBatchQueue(
        ocrStore
          .get()
          .files.filter((f) => f.status === "idle" || f.status === "error"),
        ocrState.language,
      );
      const signal = ocrAbort.signal;
      const ocrWorkers = Math.max(1, Math.min(resolvedConcurrency(), ocrMaxPool));
      await runBatch(
        idleEntries,
        async (entry) => {
          if (signal.aborted) return;
          if (await processOcrSingle(entry, false, gapNotes, signal)) {
            ok++;
            processedIds.add(entry.id);
          } else if (!signal.aborted) {
            fail++;
          }
        },
        ocrWorkers,
        { schedule: false },
      );
      const uniqueGaps = [...new Set(gapNotes)];
      const gapSuffix = uniqueGaps.length > 0 ? ` — ${uniqueGaps.join(" ")}` : "";
      const hasWarnings = ocrStore
        .get()
        .files.some(
          (f) =>
            processedIds.has(f.id) &&
            f.status === "done" &&
            f.warnings &&
            f.warnings.some((w) => w.severity !== "info"),
        );
      if (ok > 0 && fail === 0) {
        toast(
          `OCR completed for ${ok} ${ok === 1 ? "file" : "files"}${gapSuffix}`,
          hasWarnings ? "warn" : uniqueGaps.length > 0 ? "info" : "success",
        );
      } else if (ok > 0 && fail > 0) {
        toast(`OCR completed for ${ok} ${ok === 1 ? "file" : "files"} (${fail} failed)${gapSuffix}`, "warn");
      } else if (fail > 0) {
        toast(`OCR failed for ${fail} ${fail === 1 ? "file" : "files"}`, "error");
      }
    } finally {
      ocrAbort = null;
      isBusy = false;
      await releaseWake();
    }
  }

  function startDownload(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function handleDownloadSingle(entry: FileEntry) {
    if (!entry.compressedBlob) return;
    const base = entry.name.replace(/\.[^/.]+$/, "");
    const isPdf = entry.compressedBlob.type === "application/pdf";
    startDownload(
      entry.compressedBlob,
      isPdf ? `${base}-searchable.pdf` : `${base}-ocr.txt`,
    );
  }

  function handleDownloadExtra(entry: FileEntry) {
    if (!entry.extraBlob) return;
    const base = entry.name.replace(/\.[^/.]+$/, "");
    startDownload(entry.extraBlob, entry.extraName ?? `${base}-ocr.txt`);
  }

  async function handleDownloadAll() {
    const doneEntries = ocrState.files.filter((f) => f.status === "done");
    const items: { name: string; blob: Blob }[] = [];
    for (const entry of doneEntries) {
      const base = entry.name.replace(/\.[^/.]+$/, "");
      if (entry.compressedBlob) {
        const isPdf = entry.compressedBlob.type === "application/pdf";
        items.push({
          name: isPdf ? `${base}-searchable.pdf` : `${base}-ocr.txt`,
          blob: entry.compressedBlob,
        });
      }
      if (entry.extraBlob) {
        items.push({
          name: entry.extraName ?? `${base}-ocr.txt`,
          blob: entry.extraBlob,
        });
      }
    }
    await downloadBatch(items, "ocr-results.zip");
  }

  function handleRemove(id: string) {
    updateStore({ files: ocrState.files.filter((f) => f.id !== id) });
  }

  function handleClear() {
    updateStore({ files: [] });
  }

  /** Entries whose run produced at least one downloadable artefact. */
  const doneEntries = $derived(ocrState.files.filter((f) => f.status === "done"));

  function primaryLabel(entry: FileEntry): string {
    return entry.compressedBlob?.type === "application/pdf"
      ? "Download PDF"
      : "Download .txt";
  }
</script>

<div class="tool-wrap cz-tool-view">
  <HubHeader
    title="PDF OCR &amp; Handwriting"
    description="Turn scanned PDFs and images into searchable PDFs (Tesseract 5 / PaddleOCR) or transcribe English handwriting with TrOCR. Everything runs on-device."
    icon="ocr"
    tools={[...AI_OCR_HUB_TOOLS]}
    activeToolId={ocrState.profile === "handwriting" ? "compress/ocr?profile=handwriting" : "compress/ocr"}
    onSelectTool={(id) => navigate(id)}
  />

  <div class="cz-tool-settings-bar">
    <div class="cz-setting-item">
      <label class="cz-setting-label" for="ocr-prof">Profile</label>
      <select
        id="ocr-prof"
        class="cz-select"
        value={ocrState.profile}
        onchange={(e) => updateStore({ profile: (e.target as HTMLSelectElement).value as OcrProfile })}
      >
        <option value="printed">Printed Text (Tesseract.js)</option>
        <option value="handwriting">Handwriting (English, TrOCR)</option>
      </select>
    </div>

    {#if ocrState.profile === "printed"}
      <div class="cz-setting-item">
        <label class="cz-setting-label" for="ocr-engine">Engine</label>
        <select
          id="ocr-engine"
          class="cz-select"
          value={ocrState.engine}
          onchange={(e) => updateStore({ engine: (e.target as HTMLSelectElement).value as OcrEngine })}
        >
          <option value="tesseract">Tesseract.js 5 (21+ langs)</option>
          <option value="paddle">PaddleOCR PP-OCRv5 (Rust/WASM AI)</option>
        </select>
      </div>

      <div class="cz-setting-item">
        <label class="cz-setting-label" for="ocr-output">Output</label>
        <select
          id="ocr-output"
          class="cz-select"
          value={ocrState.outputKind}
          onchange={(e) =>
            updateStore({
              outputKind: (e.target as HTMLSelectElement).value as OcrState["outputKind"],
            })}
        >
          <option value="pdf">Searchable PDF</option>
          <option value="txt">Plain text (.txt)</option>
          <option value="both">Searchable PDF + .txt</option>
        </select>
      </div>
    {/if}

    {#if ocrState.profile === "printed"}
      <div class="cz-setting-item">
        <label class="cz-setting-label" for="ocr-lang">Language</label>
        <select
          id="ocr-lang"
          class="cz-select"
          value={ocrState.language}
          onchange={(e) => updateStore({ language: (e.target as HTMLSelectElement).value as OcrLanguage })}
        >
          {#each OCR_LANGUAGE_OPTIONS as opt (opt.code)}
            <option value={opt.code}>{opt.label}</option>
          {/each}
        </select>
      </div>

      <label
        class="cz-checkbox-label"
        title="PP-OCRv5 English & Chinese dictionaries include Greek and math symbols natively (except rare glyphs like ∈/∉); Tesseract loads +equ."
      >
        <input
          type="checkbox"
          checked={ocrState.symbolMode}
          onchange={(e) => updateStore({ symbolMode: (e.target as HTMLInputElement).checked })}
        />
        <span>Math & Greek symbols (θ, π, Σ)</span>
      </label>

      <div class="cz-setting-item">
        <label class="cz-setting-label" for="ocr-dpi">Render DPI</label>
        <select
          id="ocr-dpi"
          class="cz-select"
          value={String(ocrState.renderDpi)}
          onchange={(e) => updateStore({ renderDpi: Number((e.target as HTMLSelectElement).value) })}
        >
          <option value="150">150 DPI (Fast)</option>
          <option value="200">200 DPI (Balanced)</option>
          <option value="300">300 DPI (Sharp text)</option>
        </select>
      </div>
    {:else}
      <span class="cz-profile-note">
        English line recognition. Formulas and diagrams preserved visually. Handwriting output is
        plain text only, because a searchable text layer needs printed-text OCR.
      </span>
    {/if}

    <label class="cz-checkbox-label" title="Rust WASM adaptive Sauvola binarization removes uneven shadows and paper tint before OCR">
      <input
        type="checkbox"
        bind:checked={sauvolaPreclean}
      />
      <span>Pre-clean shadows (Rust Sauvola)</span>
    </label>

    <div class="cz-setting-item">
      <ConcurrencyControl compact maxEffective={ocrMaxPool} />
    </div>
  </div>

  <BrowserCapabilityNotice tool="ocr" />

  {#if ocrState.profile === "printed" && ocrState.engine === "paddle" && !PADDLE_LANGUAGES.has(ocrState.language)}
    <p class="cz-ocr-notice" role="status">
      <strong>Language fallback.</strong> PaddleOCR PP-OCRv5 ships recognition models for
      English and Chinese only; "{ocrState.language}" will run on Tesseract OCR instead.
    </p>
  {/if}

  <p class="cz-ocr-notice">
    <strong>Text-layer coverage.</strong> The invisible layer is written with a
    Latin / Cyrillic / Greek / Vietnamese font. Arabic, Indic and CJK characters are skipped
    rather than written incorrectly, so those pages keep the scanned image and lose searchability
    for that script; choose Plain text to read them. Pages not rendered by the PDF are never
    added to the output.
  </p>

  <FileDropzone
    accept="application/pdf,.pdf,image/*"
    icon="ocr"
    title="Drop PDFs or images for OCR"
    subtitle="Scanned documents, screenshots and photographs · PDF, PNG, JPEG, WebP"
    hasFiles={ocrState.files.length > 0}
    onFiles={handleFilesAdded}
  />

  <WarningBanner warnings={queueWarnings} />

  {#if isBusy}
    <ProgressStatus
      progress={activeOcrPct / 100}
      statusMessage={activeOcrMsg || "Initialising OCR engine…"}
      onCancel={handleCancelOcr}
      showLog={showOcrLog}
      onToggleLog={() => (showOcrLog = !showOcrLog)}
    />
  {/if}

  <EngineLogPanel scope="ocr" title="OCR Activity Log" bind:open={showOcrLog} />

  {#if ocrState.files.length > 0}
    <FileQueue
      files={ocrState.files}
      {isBusy}
      onCompressAll={handleProcessAll}
      onDownloadAll={handleDownloadAll}
      onClear={handleClear}
      onCompressSingle={processOcrSingle}
      onDownloadSingle={handleDownloadSingle}
      onRemoveSingle={handleRemove}
      actionLabel="Recognise"
      busyLabel="Recognising..."
      doneLabel="OCR ready"
    />
  {/if}

  {#if doneEntries.length > 0}
    <section class="cz-ocr-outputs" aria-label="OCR outputs">
      <h2 class="cz-ocr-outputs-title">Recognised files</h2>
      <ul class="cz-ocr-outputs-list">
        {#each doneEntries as entry (entry.id)}
          <li class="cz-ocr-output-row">
            <span class="cz-ocr-output-name" title={entry.name}>{entry.name}</span>
            <span class="cz-ocr-output-kind">
              {entry.compressedBlob?.type === "application/pdf" ? "searchable PDF" : "text"}
            </span>
            <span class="cz-ocr-output-actions">
              <button
                type="button"
                class="cz-btn cz-btn-secondary cz-btn-sm"
                onclick={() => handleDownloadSingle(entry)}
              >
                {primaryLabel(entry)}
              </button>
              {#if entry.extraBlob}
                <button
                  type="button"
                  class="cz-btn cz-btn-ghost cz-btn-sm"
                  onclick={() => handleDownloadExtra(entry)}
                >
                  Download .txt
                </button>
              {/if}
            </span>
          </li>
        {/each}
      </ul>
    </section>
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
  .cz-tool-view :global(.cz-hub-banner) {
    margin-bottom: 0;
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
  .cz-profile-note {
    font-size: 0.82rem;
    color: var(--text-3);
  }
  .cz-ocr-notice {
    margin: 0;
    padding: 0.7rem 0.9rem;
    border: 1px solid var(--border);
    border-left: 3px solid var(--accent);
    border-radius: var(--r);
    background: var(--surface);
    font-size: 0.82rem;
    line-height: 1.5;
    color: var(--text-2);
  }
  .cz-checkbox-label {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    min-height: 40px;
    font-size: 0.84rem;
    cursor: pointer;
  }
  .cz-checkbox-label input[type="checkbox"] {
    width: 18px;
    height: 18px;
    accent-color: var(--accent);
    flex-shrink: 0;
  }
  @media (max-width: 640px) {
    .cz-tool-settings-bar {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.55rem 0.65rem;
    }
    .cz-tool-settings-bar .cz-checkbox-label,
    .cz-tool-settings-bar .cz-profile-note {
      grid-column: 1 / -1;
    }
  }
  .cz-ocr-outputs {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .cz-ocr-outputs-title {
    font-size: 0.92rem;
    font-weight: 700;
    color: var(--text);
  }
  .cz-ocr-outputs-list {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .cz-ocr-output-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--r);
    background: var(--surface);
  }
  .cz-ocr-output-name {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.85rem;
    color: var(--text);
  }
  .cz-ocr-output-kind {
    flex: 0 0 auto;
    font-family: var(--mono);
    font-size: 0.72rem;
    color: var(--text-3);
  }
  .cz-ocr-output-actions {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    flex: 0 0 auto;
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
    .cz-setting-item .cz-select {
      width: 100%;
      max-width: 100%;
      min-width: 0;
      min-height: 40px;
      font-size: 16px;
    }
    .cz-ocr-output-row {
      flex-wrap: wrap;
    }
    .cz-ocr-output-name {
      flex-basis: 100%;
    }
  }
</style>
