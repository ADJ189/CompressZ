<script lang="ts">
  import FileDropzone from "../components/FileDropzone.svelte";
  import HubHeader, { type HubToolItem } from "../components/HubHeader.svelte";
  import ConcurrencyControl from "../components/ConcurrencyControl.svelte";
  import ImageCompareModal from "../components/ImageCompareModal.svelte";
  import { navigate } from "../router";
  import { convertVideo, extractAudioFromVideo, VIDEO_CODECS_BY_CONTAINER, type VideoContainer } from "../lib/convertMedia";
  import {
    probeHardwareCapabilities,
    findVideoCodecProbe,
    formatCodecAccelBadge,
    type HardwareCapabilityReport,
  } from "../lib/hardwareProbe";
  import {
    convertWithOfficeWasmDetailed,
    isOfficeWasmAvailable,
  } from "../lib/conversions/officeWasm";
  import {
    consumeStagedUniversalFile,
    stagedUniversalFile,
    currentRoute,
    convertStore,
    saveConvertProfile as saveStoreProfile,
    type ConvertCategory,
    type ConvertState,
  } from "../store";
  import { audioOptions, imageOptions } from "../lib/options";
  import { runBatch } from "../lib/batch";
  import { runScheduled } from "../lib/resourceManager";
  import { getSettings, resolvedConcurrency } from "../lib/settings";
  import { downloadBatch } from "../lib/batchDownload";
  import { entryError } from "../lib/engineError";
  import { naturalOrder } from "../lib/recommendations";
  import {
    detectFileType,
    formatBytes,
    isAbortError,
    outputFilename,
    throwIfAborted,
    type FileEntry,
  } from "../lib/types";
  import MacIcon from "../components/MacIcon.svelte";
  import ToolGrid, { type ToolItem } from "../components/ToolGrid.svelte";
  import WarningBanner from "../components/WarningBanner.svelte";
  import type {
    AudioFormat,
    EngineWarning,
    ImageEncoderEngine,
    ImageFormat,
    ResampleKernel,
    VideoCodec,
  } from "../lib/types";
  import { toast } from "../toast";
  import { getPlatformInfo } from "../lib/platform";
  import { onMount, tick } from "svelte";

  type Category = ConvertCategory;

  const CATS: Record<
    Category,
    {
      label: string;
      icon: string;
      accept: string;
      targets: { value: string; label: string }[];
    }
  > = {
    video: {
      label: "Video",
      icon: "video",
      accept: "video/*",
      targets: [
        { value: "mp4", label: "MP4 (H.264/AAC)" },
        { value: "webm", label: "WebM (VP9/Opus)" },
        { value: "mov", label: "MOV" },
        { value: "mkv", label: "MKV" },
        { value: "gif", label: "GIF" },
        { value: "mp3", label: "Extract Audio → MP3" },
        { value: "aac", label: "Extract Audio → AAC (.m4a)" },
        { value: "opus", label: "Extract Audio → Opus" },
        { value: "flac", label: "Extract Audio → FLAC (Lossless)" },
        { value: "wav", label: "Extract Audio → WAV" },
      ],
    },
    audio: {
      label: "Audio",
      icon: "audio",
      accept: "audio/*",
      targets: [
        { value: "mp3", label: "MP3" },
        { value: "aac", label: "AAC (.m4a)" },
        { value: "ogg", label: "OGG Vorbis" },
        { value: "opus", label: "Opus" },
        { value: "flac", label: "FLAC" },
        { value: "wav", label: "WAV" },
      ],
    },
    image: {
      label: "Image",
      icon: "image",
      accept: "image/*,.heic,.heif,.jxl,.qoi,.tif,.tiff,.bmp,.ico,.svg,image/svg+xml",
      targets: [
        { value: "webp", label: "WebP" },
        { value: "jpeg", label: "JPEG" },
        { value: "png", label: "PNG" },
        { value: "avif", label: "AVIF" },
        { value: "jxl", label: "JPEG XL (.jxl)" },
        { value: "qoi", label: "QOI (.qoi)" },
        { value: "tiff", label: "TIFF (.tiff)" },
        { value: "bmp", label: "BMP (.bmp)" },
        { value: "ico", label: "Multi-size ICO (.ico)" },
        { value: "svg", label: "SVG (Optimize / Trace)" },
      ],
    },
    pdf2office: {
      label: "PDF to Office & Text",
      icon: "word",
      accept: "application/pdf,.pdf",
      targets: [
        { value: "docx", label: "Word (.docx)" },
        { value: "xlsx", label: "Excel (.xlsx)" },
        { value: "pptx", label: "PowerPoint (.pptx)" },
        { value: "odt", label: "LibreOffice Writer (.odt)" },
        { value: "ods", label: "LibreOffice Calc (.ods)" },
        { value: "odp", label: "LibreOffice Impress (.odp)" },
        { value: "rtf", label: "Rich Text (.rtf)" },
        { value: "epub", label: "EPUB E-Book (.epub)" },
        { value: "md", label: "Markdown (.md)" },
      ],
    },
    pdf2img: {
      label: "PDF to Images",
      icon: "image",
      accept: "application/pdf,.pdf",
      targets: [
        { value: "png", label: "PNG images" },
        { value: "jpeg", label: "JPEG images" },
        { value: "webp", label: "WebP images" },
      ],
    },
    img2pdf: {
      label: "Images to PDF",
      icon: "images-to-pdf",
      accept: "image/*",
      targets: [{ value: "pdf", label: "PDF document" }],
    },
    office: {
      label: "Office (All Formats)",
      icon: "office",
      accept:
        ".docx,.xlsx,.pptx,.odt,.ods,.odp,.rtf,.epub,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.openxmlformats-officedocument.presentationml.presentation,application/vnd.oasis.opendocument.text,application/vnd.oasis.opendocument.spreadsheet,application/vnd.oasis.opendocument.presentation,application/rtf,text/rtf,application/epub+zip",
      targets: [{ value: "pdf", label: "PDF Document" }],
    },
    docx: {
      label: "DOCX",
      icon: "word",
      accept: ".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      targets: [
        { value: "pdf", label: "PDF Document" },
        { value: "odt", label: "OpenDocument (.odt)" },
        { value: "rtf", label: "Rich Text (.rtf)" },
        { value: "epub", label: "EPUB E-Book (.epub)" },
        { value: "txt", label: "Plain Text" },
        { value: "html", label: "HTML" },
      ],
    },
    xlsx: {
      label: "Excel",
      icon: "excel",
      accept: ".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      targets: [
        { value: "pdf", label: "PDF Document" },
        { value: "ods", label: "OpenDocument Sheet (.ods)" },
        { value: "csv", label: "CSV (.csv)" },
      ],
    },
    pptx: {
      label: "PPTX",
      icon: "ppt",
      accept: ".pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation",
      targets: [
        { value: "pdf", label: "PDF Document" },
        { value: "odp", label: "OpenDocument Slides (.odp)" },
        { value: "txt", label: "Plain Text" },
      ],
    },
    odt: {
      label: "ODT (Writer)",
      icon: "word",
      accept: ".odt,application/vnd.oasis.opendocument.text",
      targets: [
        { value: "pdf", label: "PDF Document" },
        { value: "docx", label: "Word (.docx)" },
        { value: "rtf", label: "Rich Text (.rtf)" },
        { value: "epub", label: "EPUB E-Book (.epub)" },
        { value: "md", label: "Markdown (.md)" },
        { value: "html", label: "HTML" },
        { value: "txt", label: "Plain Text" },
      ],
    },
    ods: {
      label: "ODS (Calc)",
      icon: "excel",
      accept: ".ods,application/vnd.oasis.opendocument.spreadsheet",
      targets: [
        { value: "pdf", label: "PDF Document" },
        { value: "xlsx", label: "Excel (.xlsx)" },
        { value: "csv", label: "CSV (.csv)" },
      ],
    },
    odp: {
      label: "ODP (Impress)",
      icon: "ppt",
      accept: ".odp,application/vnd.oasis.opendocument.presentation",
      targets: [
        { value: "pdf", label: "PDF Document" },
        { value: "pptx", label: "PowerPoint (.pptx)" },
        { value: "txt", label: "Plain Text" },
      ],
    },
    rtf: {
      label: "RTF",
      icon: "docs",
      accept: ".rtf,application/rtf,text/rtf",
      targets: [
        { value: "pdf", label: "PDF Document" },
        { value: "docx", label: "Word (.docx)" },
        { value: "odt", label: "OpenDocument (.odt)" },
        { value: "html", label: "HTML" },
        { value: "txt", label: "Plain Text" },
      ],
    },
    epub: {
      label: "EPUB",
      icon: "docs",
      accept: ".epub,application/epub+zip",
      targets: [
        { value: "pdf", label: "PDF Document" },
        { value: "md", label: "Markdown (.md)" },
        { value: "txt", label: "Plain Text" },
      ],
    },
    html: {
      label: "HTML to PDF",
      icon: "docs",
      accept: ".html,.htm,text/html",
      targets: [
        { value: "pdf", label: "PDF Document" },
      ],
    },
  };

  // The hub tool row is generated from CATS and augmented with quick navigation tools
  const CONVERT_TOOLS: HubToolItem[] = [
    ...Object.entries(CATS).map(
      ([id, meta]) => ({ id, name: meta.label, icon: meta.icon }),
    ),
    { id: "pdf2md", name: "PDF to Markdown", icon: "markdown" },
    { id: "merge", name: "Merge PDF", icon: "merge" },
  ];

  const DOC_CONVERT_TOOLS: ToolItem[] = [
    {
      id: "pdf2office",
      name: "PDF to Office Documents",
      description: "Extract PDF documents into editable Word (.docx), Excel (.xlsx), PowerPoint (.pptx), LibreOffice ODT/ODS/ODP, RTF, EPUB, or Markdown.",
      icon: "word",
      badge: "Fast OOXML",
    },
    {
      id: "pdf2img",
      name: "PDF to Images",
      description: "Render PDF pages into sharp PNG, JPEG, or WebP images with custom scale DPI.",
      icon: "image",
    },
    {
      id: "pdf2md",
      name: "PDF to Structured Markdown",
      description: "Convert PDF documents into clean Markdown with preserved tables, formulas, and figures.",
      icon: "markdown",
      badge: "New",
      route: "convert/pdf-markdown",
    },
    {
      id: "img2pdf",
      name: "Images to Single PDF",
      description: "Combine multiple photos, scans, or screenshots into one unified PDF document.",
      icon: "images-to-pdf",
      route: "compress/images-to-pdf",
    },
  ];

  const OFFICE_CONVERT_TOOLS: ToolItem[] = [
    {
      id: "docx",
      name: "Word (.docx) Converter",
      description: "Convert Word documents into PDF, LibreOffice ODT, RTF, EPUB, HTML, or plain text.",
      icon: "word",
    },
    {
      id: "xlsx",
      name: "Excel (.xlsx) Converter",
      description: "Convert spreadsheet workbooks into printable PDFs, LibreOffice ODS, or safe CSV files.",
      icon: "excel",
    },
    {
      id: "pptx",
      name: "PowerPoint (.pptx) Converter",
      description: "Convert presentation slide decks into PDF documents, LibreOffice ODP, or outline text.",
      icon: "ppt",
    },
    {
      id: "odt",
      name: "LibreOffice Writer (.odt)",
      description: "Convert ODT documents to PDF via Typst WASM or cross-convert to DOCX, RTF, EPUB, and MD.",
      icon: "word",
      badge: "OpenDocument",
    },
    {
      id: "ods",
      name: "LibreOffice Calc (.ods)",
      description: "Convert ODS spreadsheets to PDF, Excel (.xlsx), or safe CSV without cell stripping.",
      icon: "excel",
      badge: "OpenDocument",
    },
    {
      id: "odp",
      name: "LibreOffice Impress (.odp)",
      description: "Convert ODP slide decks to vector PDF, PowerPoint (.pptx), or plain text outlines.",
      icon: "ppt",
      badge: "OpenDocument",
    },
    {
      id: "rtf",
      name: "Rich Text (.rtf) Converter",
      description: "Parse RTF text cleanly into PDF, Word (.docx), OpenDocument (.odt), HTML, or text.",
      icon: "docs",
    },
    {
      id: "epub",
      name: "EPUB E-Book Converter",
      description: "Convert EPUB e-book chapters into paginated vector PDF, Markdown, or plain text.",
      icon: "docs",
    },
    {
      id: "html",
      name: "HTML Web Pages to PDF",
      description: "Render HTML documents and code markup directly into standardized PDF pages.",
      icon: "html",
    },
  ];

  const MEDIA_CONVERT_TOOLS: ToolItem[] = [
    {
      id: "video",
      name: "Convert Video Formats",
      description: "Transcode video between MP4, WebM, MOV, MKV, or convert to animated GIF.",
      icon: "video",
      badge: "WebCodecs Fast Path",
    },
    {
      id: "audio",
      name: "Convert Audio Formats",
      description: "Transcode audio between MP3, AAC (.m4a), OGG Vorbis, Opus, FLAC, and WAV.",
      icon: "audio",
    },
    {
      id: "image",
      name: "Convert Image Formats",
      description: "Re-encode images between modern WebP, JPEG, PNG, and high-efficiency AVIF.",
      icon: "image",
    },
  ];

  const fileIds = new WeakMap<File, string>();
  let nextFileId = 0;
  function getFileId(file: File): string {
    let id = fileIds.get(file);
    if (!id) {
      id = `file-${++nextFileId}-${file.name}`;
      fileIds.set(file, id);
    }
    return id;
  }

  type ConvertResultRow = {
    fileId: string;
    name: string;
    blob: Blob;
    format?: string;
    warnings?: EngineWarning[];
  };

  type RowRunState = {
    status: "idle" | "queued" | "converting" | "done" | "error";
    progress: number;
    error?: string;
    errorLog?: string[];
  };

  let activeCat = $state<Category>("video");
  let selectedFiles = $state<File[]>([]);
  let targetFormat = $state<string>("mp4");
  let isConverting = $state(false);
  let convertedResults = $state<ConvertResultRow[]>([]);
  let rowStates = $state<Record<string, RowRunState>>({});
  const activeControllers = new Map<string, AbortController>();
  let compareEntry = $state<FileEntry | null>(null);
  let compareTrigger = $state<HTMLElement | null>(null);
  const batchWarnings = $derived(convertedResults.flatMap((r) => r.warnings ?? []));
  let selectedEngine = $state<"vector-native" | "office-wasm">(
    isOfficeWasmAvailable() ? "office-wasm" : "vector-native",
  );

  // macOS Inspector Advanced State
  let videoCodec = $state<VideoCodec>("h264");
  let hwReport = $state<HardwareCapabilityReport | null>(null);
  const activeVideoCodecBadge = $derived(
    hwReport ? formatCodecAccelBadge(findVideoCodecProbe(hwReport, videoCodec)) : "",
  );
  const VIDEO_CODEC_LABELS: Record<VideoCodec, string> = {
    h264: "H.264 (Universal)",
    av1: "AV1 (Next-Gen)",
    h265: "H.265 / HEVC",
    vp9: "VP9 (WebM)",
    vp8: "VP8 (WebM)",
  };
  const availableVideoCodecs = $derived(
    activeCat === "video"
      ? (VIDEO_CODECS_BY_CONTAINER[targetFormat as VideoContainer] ?? [])
      : [],
  );

  $effect(() => {
    if (
      activeCat === "video" &&
      availableVideoCodecs.length > 0 &&
      !availableVideoCodecs.includes(videoCodec)
    ) {
      videoCodec = availableVideoCodecs[0];
    }
  });
  let videoCrf = $state<number>(18);
  let videoResolution = $state<"original" | "1080p" | "720p" | "480p">("original");
  let videoFps = $state<number>(0);
  let audioBitrate = $state<string>("192k");
  let muteAudio = $state<boolean>(false);
  let fastStart = $state<boolean>(true);
  let stripMetadata = $state<boolean>(false);
  let trimStartSec = $state<number | undefined>(undefined);
  let trimEndSec = $state<number | undefined>(undefined);

  const VIDEO_AUDIO_ONLY_TARGETS = new Set<string>(["mp3", "aac", "opus", "flac", "wav"]);

  const platform = $derived(getPlatformInfo());

  let lastSearch = "";
  function applyQueryParams() {
    if (typeof window === "undefined") return;
    if (window.location.search === lastSearch) return;
    lastSearch = window.location.search;

    const params = new URLSearchParams(window.location.search);
    const qFrom = params.get("from");
    const qTo = params.get("to");
    const qType = params.get("type");
    const qCat = params.get("cat");

    if (qCat && Object.hasOwn(CATS, qCat)) {
      activeCat = qCat as Category;
      targetFormat = CATS[activeCat].targets[0].value;
      if (qTo && CATS[activeCat].targets.some((t) => t.value === qTo)) {
        targetFormat = qTo;
      }
    } else if (qType === "pdf-word") {
      activeCat = "pdf2office";
      targetFormat = "docx";
    } else if (qType === "pdf-excel") {
      activeCat = "pdf2office";
      targetFormat = "xlsx";
    } else if (qType === "pdf-ppt") {
      activeCat = "pdf2office";
      targetFormat = "pptx";
    } else if (qFrom === "pdf" && qTo === "images") {
      activeCat = "pdf2img";
      targetFormat = "png";
    } else if (qFrom === "pdf" && qTo && CATS.pdf2office.targets.some((t) => t.value === qTo)) {
      activeCat = "pdf2office";
      targetFormat = qTo;
    } else if (qType === "office-pdf") {
      activeCat = "office";
      targetFormat = "pdf";
    } else if (qFrom && Object.hasOwn(CATS, qFrom)) {
      const catKey = qFrom as Category;
      activeCat = catKey;
      targetFormat =
        qTo && CATS[catKey].targets.some((t) => t.value === qTo)
          ? qTo
          : CATS[catKey].targets[0].value;
    } else if (qFrom === "html" || qTo === "html") {
      activeCat = "html";
      targetFormat = "pdf";
    }

    if (CATS[activeCat] && !CATS[activeCat].targets.some((t) => t.value === targetFormat)) {
      targetFormat = CATS[activeCat].targets[0].value;
    }
    saveConvertProfile();
  }

  // Rectangular Advanced Options Drawer & Image Compression State
  let convertDrawerOpen = $state(false);
  let convertQuality = $state(82);
  let convertScaleDpi = $state(150);
  let convertImageMode = $state<"quality" | "targetSize">("quality");
  let convertTargetSizeKB = $state(200);
  let convertMaxDim = $state(0);
  let convertImageEncoder = $state<ImageEncoderEngine>("auto");
  let convertResampleKernel = $state<ResampleKernel>("auto");
  let convertLinearScaling = $state(false);
  let convertRasterizeSvg = $state(false);

  function loadConvertProfile() {
    const s = convertStore.get();
    if (typeof s.convertQuality === "number" && Number.isFinite(s.convertQuality)) {
      convertQuality = Math.max(1, Math.min(100, Math.round(s.convertQuality)));
    }
    if (typeof s.convertScaleDpi === "number" && Number.isFinite(s.convertScaleDpi)) {
      convertScaleDpi = Math.max(72, Math.min(600, Math.round(s.convertScaleDpi)));
    }
    convertImageMode = s.convertImageMode === "targetSize" ? "targetSize" : "quality";
    if (typeof s.convertTargetSizeKB === "number" && Number.isFinite(s.convertTargetSizeKB)) {
      convertTargetSizeKB = Math.max(10, Math.min(100_000, Math.round(s.convertTargetSizeKB)));
    }
    if (typeof s.convertMaxDim === "number" && Number.isFinite(s.convertMaxDim)) {
      convertMaxDim = Math.max(0, Math.min(16_384, Math.round(s.convertMaxDim)));
    }
    convertImageEncoder = s.convertImageEncoder ?? "auto";
    convertResampleKernel = s.convertResampleKernel ?? "auto";
    convertLinearScaling = Boolean(s.convertLinearScaling);
    convertRasterizeSvg = Boolean(s.convertRasterizeSvg);
    if (s.activeCat && CATS[s.activeCat]) {
      activeCat = s.activeCat;
      if (s.targetFormat && CATS[activeCat].targets.some((t) => t.value === s.targetFormat)) {
        targetFormat = s.targetFormat;
      } else {
        targetFormat = CATS[activeCat].targets[0].value;
      }
    }
  }

  function saveConvertProfile() {
    const profile: ConvertState = {
      activeCat,
      targetFormat,
      convertQuality,
      convertScaleDpi,
      convertImageMode,
      convertTargetSizeKB,
      convertMaxDim,
      convertImageEncoder,
      convertResampleKernel,
      convertLinearScaling,
      convertRasterizeSvg,
    };
    convertStore.set(profile);
    saveStoreProfile(profile);
  }

  function invalidateResults() {
    if (isConverting) return;
    if (convertedResults.length > 0 || Object.keys(rowStates).length > 0) {
      convertedResults = [];
      rowStates = {};
    }
  }

  const IMAGE_EXT_RE = /\.(png|jpe?g|webp|avif|bmp|tiff?|gif|svg|heic|heif|jxl|qoi|ico)$/i;

  function fileMatchesCurrentCat(file: File, cat: Category): boolean {
    const name = file.name.toLowerCase();
    const type = file.type.toLowerCase();
    switch (cat) {
      case "video":
        return type.startsWith("video/") || /\.(mp4|webm|mov|mkv|avi)$/i.test(name);
      case "audio":
        return type.startsWith("audio/") || /\.(mp3|wav|ogg|aac|flac|m4a|opus)$/i.test(name);
      case "image":
      case "img2pdf":
        return type.startsWith("image/") || IMAGE_EXT_RE.test(name);
      case "pdf2office":
      case "pdf2img":
        return name.endsWith(".pdf") || type === "application/pdf";
      case "office":
        return (
          fileMatchesCurrentCat(file, "docx") ||
          fileMatchesCurrentCat(file, "xlsx") ||
          fileMatchesCurrentCat(file, "pptx") ||
          fileMatchesCurrentCat(file, "odt") ||
          fileMatchesCurrentCat(file, "ods") ||
          fileMatchesCurrentCat(file, "odp") ||
          fileMatchesCurrentCat(file, "rtf") ||
          fileMatchesCurrentCat(file, "epub") ||
          fileMatchesCurrentCat(file, "html")
        );
      case "docx":
        return name.endsWith(".docx") || type.includes("wordprocessingml");
      case "xlsx":
        return name.endsWith(".xlsx") || type.includes("spreadsheetml");
      case "pptx":
        return name.endsWith(".pptx") || type.includes("presentationml");
      case "odt":
        return name.endsWith(".odt") || type.includes("opendocument.text");
      case "ods":
        return name.endsWith(".ods") || type.includes("opendocument.spreadsheet");
      case "odp":
        return name.endsWith(".odp") || type.includes("opendocument.presentation");
      case "rtf":
        return name.endsWith(".rtf") || type === "application/rtf" || type === "text/rtf";
      case "epub":
        return name.endsWith(".epub") || type === "application/epub+zip";
      case "html":
        return name.endsWith(".html") || name.endsWith(".htm") || type === "text/html";
    }
  }

  function detectCategoryForFile(file: File): { cat: Category; target: string } | null {
    const name = file.name.toLowerCase();
    const type = file.type.toLowerCase();
    if (type.startsWith("image/") || IMAGE_EXT_RE.test(name)) {
      return { cat: "image", target: "webp" };
    }
    if (type.startsWith("video/") || /\.(mp4|webm|mov|mkv|avi)$/i.test(name)) {
      return { cat: "video", target: "mp4" };
    }
    if (type.startsWith("audio/") || /\.(mp3|wav|ogg|aac|flac|m4a|opus)$/i.test(name)) {
      return { cat: "audio", target: "mp3" };
    }
    if (name.endsWith(".docx") || type.includes("wordprocessingml")) {
      return { cat: "docx", target: "pdf" };
    }
    if (name.endsWith(".xlsx") || type.includes("spreadsheetml")) {
      return { cat: "xlsx", target: "pdf" };
    }
    if (name.endsWith(".pptx") || type.includes("presentationml")) {
      return { cat: "pptx", target: "pdf" };
    }
    if (name.endsWith(".odt") || type.includes("opendocument.text")) {
      return { cat: "odt", target: "pdf" };
    }
    if (name.endsWith(".ods") || type.includes("opendocument.spreadsheet")) {
      return { cat: "ods", target: "pdf" };
    }
    if (name.endsWith(".odp") || type.includes("opendocument.presentation")) {
      return { cat: "odp", target: "pdf" };
    }
    if (name.endsWith(".rtf") || type === "application/rtf" || type === "text/rtf") {
      return { cat: "rtf", target: "pdf" };
    }
    if (name.endsWith(".epub") || type === "application/epub+zip") {
      return { cat: "epub", target: "pdf" };
    }
    if (name.endsWith(".html") || name.endsWith(".htm") || type === "text/html") {
      return { cat: "html", target: "pdf" };
    }
    if (name.endsWith(".pdf") || type === "application/pdf") {
      // C5: Dropped PDF defaults to pdf2img (PNG)
      return { cat: "pdf2img", target: "png" };
    }
    return null;
  }

  function applyStagedFile() {
    const staged = consumeStagedUniversalFile("convert");
    if (!staged?.file) return;
    if (typeof window !== "undefined") {
      lastSearch = window.location.search;
    }

    // Invalidate and cancel prior run so a new conversion can start for the staged file
    conversionGeneration++;
    for (const c of activeControllers.values()) c.abort();
    activeControllers.clear();
    isConverting = false;

    // C4: Staging a new file clears stale convertedResults
    convertedResults = [];
    rowStates = {};

    let matchedCat: Category | null = null;
    let matchedTarget: string | null = null;

    if (staged.targetRoute && staged.targetRoute.includes("?")) {
      const qs = staged.targetRoute.split("?")[1];
      const params = new URLSearchParams(qs);
      const qFrom = params.get("from");
      const qTo = params.get("to");
      const qCat = params.get("cat");
      if (qCat && Object.hasOwn(CATS, qCat)) {
        matchedCat = qCat as Category;
        let reqTarget = qTo || CATS[matchedCat].targets[0].value;
        if (reqTarget === "jpg" && CATS[matchedCat].targets.some((t) => t.value === "jpeg")) {
          reqTarget = "jpeg";
        }
        matchedTarget = reqTarget;
      } else if (qFrom === "pdf" && qTo === "images") {
        matchedCat = "pdf2img";
        const qFmt = params.get("fmt");
        matchedTarget =
          qFmt && CATS.pdf2img.targets.some((t) => t.value === qFmt)
            ? qFmt
            : qFmt === "jpg"
              ? "jpeg"
              : "png";
      } else if (qFrom === "pdf" && qTo && CATS.pdf2office.targets.some((t) => t.value === qTo)) {
        matchedCat = "pdf2office";
        matchedTarget = qTo;
      } else if (qFrom && Object.hasOwn(CATS, qFrom)) {
        matchedCat = qFrom as Category;
        matchedTarget =
          qTo && CATS[matchedCat].targets.some((t) => t.value === qTo)
            ? qTo
            : CATS[matchedCat].targets[0].value;
      } else if (qFrom === "html" || qTo === "html") {
        matchedCat = "html";
        matchedTarget = "pdf";
      }
    }

    if (!matchedCat) {
      if (staged.actionId === "pdf-to-word") {
        matchedCat = "pdf2office";
        matchedTarget = "docx";
      } else if (staged.actionId === "pdf-to-excel") {
        matchedCat = "pdf2office";
        matchedTarget = "xlsx";
      } else if (staged.actionId === "pdf-to-ppt") {
        matchedCat = "pdf2office";
        matchedTarget = "pptx";
      } else if (staged.actionId === "pdf-to-images" || staged.actionId === "pdf-to-images-png") {
        matchedCat = "pdf2img";
        matchedTarget = "png";
      } else if (staged.actionId === "pdf-to-images-jpeg") {
        matchedCat = "pdf2img";
        matchedTarget = "jpeg";
      } else if (staged.actionId === "image-to-jpeg") {
        matchedCat = "image";
        matchedTarget = "jpeg";
      } else if (staged.actionId === "docx-to-pdf") {
        matchedCat = "docx";
        matchedTarget = "pdf";
      } else if (staged.actionId === "docx-to-txt") {
        matchedCat = "docx";
        matchedTarget = "txt";
      } else if (staged.actionId === "xlsx-to-pdf") {
        matchedCat = "xlsx";
        matchedTarget = "pdf";
      } else if (staged.actionId === "xlsx-to-csv") {
        matchedCat = "xlsx";
        matchedTarget = "csv";
      } else if (staged.actionId === "pptx-to-pdf") {
        matchedCat = "pptx";
        matchedTarget = "pdf";
      } else if (staged.actionId === "pptx-to-txt") {
        matchedCat = "pptx";
        matchedTarget = "txt";
      } else if (staged.actionId === "convert-image") {
        matchedCat = "image";
        matchedTarget = "webp";
      } else {
        const detected = detectCategoryForFile(staged.file);
        if (detected) {
          matchedCat = detected.cat;
          matchedTarget = detected.target;
        }
      }
    }

    if (matchedCat) {
      activeCat = matchedCat;
      targetFormat = matchedTarget ?? CATS[matchedCat].targets[0].value;
      if (!CATS[activeCat].targets.some((t) => t.value === targetFormat)) {
        targetFormat = CATS[activeCat].targets[0].value;
      }
      const stagedList = staged.files?.length ? staged.files : [staged.file];
      const compatible = stagedList.filter((f) => fileMatchesCurrentCat(f, activeCat));
      const skipped = stagedList.length - compatible.length;
      if (skipped > 0) {
        toast(
          `Skipped ${skipped} incompatible ${skipped === 1 ? "file" : "files"} for ${CATS[activeCat].label}.`,
          compatible.length > 0 ? "warn" : "error",
        );
      }
      selectedFiles = compatible;
      saveConvertProfile();
    } else {
      // C2: Unsupported file format: clear selectedFiles and toast error
      selectedFiles = [];
      toast(`Unsupported conversion file format for ${staged.file.name}`, "error");
    }
  }

  onMount(() => {
    loadConvertProfile();
    applyQueryParams();
    applyStagedFile();
    void probeHardwareCapabilities().then((report) => {
      hwReport = report;
    });
  });

  $effect(() => {
    // Keep mounted Convert page reactive to route navigation & staged files
    const unsubRoute = currentRoute.subscribe((r) => {
      if (r === "convert" || r?.startsWith("convert/")) {
        if (typeof window !== "undefined" && window.location.search !== lastSearch) {
          applyQueryParams();
        }
        applyStagedFile();
      }
    });
    const unsubStaged = stagedUniversalFile.subscribe((item) => {
      if (item) {
        applyStagedFile();
      }
    });
    return () => {
      unsubRoute();
      unsubStaged();
    };
  });

  let conversionGeneration = 0;

  function handleCatChange(cat: Category) {
    if (isConverting) return;
    conversionGeneration++;
    for (const c of activeControllers.values()) c.abort();
    activeControllers.clear();
    activeCat = cat;
    selectedFiles = [];
    convertedResults = [];
    rowStates = {};
    targetFormat = CATS[cat].targets[0].value;
    saveConvertProfile();
  }

  async function selectCategoryAndScroll(cat: Category) {
    handleCatChange(cat);
    await tick();
    if (typeof document !== "undefined") {
      const el = document.getElementById("convert-workspace-target");
      if (el) {
        const reduceMotion =
          typeof window !== "undefined" &&
          Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
        el.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "nearest" });
      }
    }
  }

  function handleFilesAdded(files: File[]) {
    const validFiles: File[] = [];
    for (const file of files) {
      if (fileMatchesCurrentCat(file, activeCat)) {
        validFiles.push(file);
      } else if (selectedFiles.length === 0 && validFiles.length === 0) {
        const detected = detectCategoryForFile(file);
        if (detected) {
          activeCat = detected.cat;
          targetFormat = detected.target;
          saveConvertProfile();
          validFiles.push(file);
        } else {
          toast(`Unsupported conversion file format for ${file.name}`, "error");
        }
      } else {
        const detected = detectCategoryForFile(file);
        if (detected) {
          toast(
            `${file.name} does not match the active ${CATS[activeCat].label} category`,
            "error",
          );
        } else {
          toast(`Unsupported conversion file format for ${file.name}`, "error");
        }
      }
    }

    if (validFiles.length > 0) {
      selectedFiles = [...selectedFiles, ...validFiles];
      if (activeCat === "img2pdf") {
        convertedResults = [];
        rowStates = {};
      }
    }
  }

  function handleReorder() {
    if (selectedFiles.length < 2) return;
    const names = selectedFiles.map((f) => f.name);
    const indices = naturalOrder(names);
    const prev = [...selectedFiles];
    selectedFiles = indices.map((i) => prev[i]);
    toast("Reordered files numerically", "success");
  }

  function patchRowState(fileId: string, patch: Partial<RowRunState>) {
    const curr = rowStates[fileId] ?? { status: "idle", progress: 0 };
    rowStates = { ...rowStates, [fileId]: { ...curr, ...patch } };
  }

  function formatDelta(orig: number, next: number): string {
    if (!orig) return "";
    const pct = Math.round(((orig - next) / orig) * 100);
    if (pct > 0) return `-${pct}%`;
    if (pct < 0) return `+${Math.abs(pct)}%`;
    return "0%";
  }

  function openCompareForFile(file: File, res: ConvertResultRow, trigger: HTMLElement | null) {
    compareTrigger = trigger;
    compareEntry = {
      id: res.fileId,
      file,
      name: file.name,
      originalSize: file.size,
      type: "image",
      status: "done",
      compressedBlob: res.blob,
      compressedSize: res.blob.size,
      result: {
        blob: res.blob,
        originalSize: file.size,
        compressedSize: res.blob.size,
        compressionRatio: file.size / Math.max(1, res.blob.size),
        format: res.format ?? res.blob.type,
        warnings: res.warnings,
      },
      warnings: res.warnings,
    };
  }

  async function convertSingleFile(
    file: File,
    cat: Category,
    target: string,
    currentGen: number,
    videoSettingsSnapshot: {
      codec: VideoCodec;
      crf: number;
      resolution: "original" | "1080p" | "720p" | "480p";
      fps: number;
      muteAudio: boolean;
      fastStart: boolean;
      stripMetadata: boolean;
      audioBitrate: string;
      trimStartSec: number | undefined;
      trimEndSec: number | undefined;
    },
    imageSettingsSnapshot: {
      quality: number;
      mode: "quality" | "targetSize";
      targetSizeKB: number;
      maxDim: number;
      imageEncoder: ImageEncoderEngine;
      resampleKernel: ResampleKernel;
      linearScaling: boolean;
    },
    signal: AbortSignal,
  ): Promise<{ ok: boolean; aborted?: boolean }> {
    const fileId = getFileId(file);
    patchRowState(fileId, { status: "converting", progress: 5, error: undefined, errorLog: undefined });

    try {
      throwIfAborted(signal);
      let blob: Blob | null = null;
      let suffix = "";
      let formatNote: string | undefined;
      let itemWarnings: EngineWarning[] | undefined;

      if (cat === "video") {
        if (VIDEO_AUDIO_ONLY_TARGETS.has(target)) {
          const kbps = Number(videoSettingsSnapshot.audioBitrate.replace(/k$/i, ""));
          const res = await runScheduled(
            { kind: "audio", label: `Extract audio: ${file.name}`, bytes: file.size },
            (runSignal) =>
              extractAudioFromVideo(
                file,
                target as AudioFormat,
                {
                  bitrateKbps: Number.isFinite(kbps) ? kbps : 192,
                  stripMetadata: videoSettingsSnapshot.stripMetadata,
                  trimStartSec: videoSettingsSnapshot.trimStartSec,
                  trimEndSec: videoSettingsSnapshot.trimEndSec,
                  signal: runSignal,
                },
                (p) => patchRowState(fileId, { progress: p }),
              ),
            { signal },
          );
          blob = res.blob;
          suffix = "-audio";
          formatNote = res.format;
        } else {
          const res = await runScheduled(
            { kind: "video", label: file.name, bytes: file.size },
            (runSignal) =>
              convertVideo(
                file,
                target as VideoContainer,
                { ...videoSettingsSnapshot, signal: runSignal ?? signal },
                (p) => patchRowState(fileId, { progress: p }),
              ),
            { signal },
          );
          blob = res.blob;
          formatNote = res.format;
          itemWarnings = res.warnings;
        }
      } else if (cat === "audio") {
        const { compressAudio } = await import("../lib/compressAudio");
        const kbps = Number(videoSettingsSnapshot.audioBitrate.replace(/k$/i, ""));
        const res = await runScheduled(
          { kind: "audio", label: file.name, bytes: file.size },
          () =>
            compressAudio(
              file,
              audioOptions({
                fmt: target as AudioFormat,
                bitrate: Number.isFinite(kbps) ? kbps : 192,
              }),
              (p) => patchRowState(fileId, { progress: p }),
            ),
          { signal },
        );
        blob = res.blob;
        formatNote = res.format;
        itemWarnings = res.warnings;
      } else if (cat === "image") {
        if (target === "svg") {
          if (detectFileType(file) === "svg") {
            const { optimizeSvg } = await import("../lib/optimizeSvg");
            const res = await runScheduled(
              { kind: "image", label: file.name, bytes: file.size },
              () => optimizeSvg(file, (p) => patchRowState(fileId, { progress: p })),
              { signal },
            );
            blob = res.blob;
            formatNote = res.format;
            itemWarnings = res.warnings;
          } else {
            const { decodeImageBitmap } = await import("../lib/imageDecode");
            const { makeCanvas, get2D } = await import("../lib/gpu");
            const { traceRgbaToSvgAsync } = await import("../lib/vector/tracer");
            const { optimizeSvg } = await import("../lib/optimizeSvg");
            blob = await runScheduled(
              { kind: "image", label: `Trace SVG: ${file.name}`, bytes: file.size },
              async () => {
                const bmp = await decodeImageBitmap(file, (w) => {
                  itemWarnings = [...(itemWarnings ?? []), w];
                });
                try {
                  throwIfAborted(signal);
                  const maxSide = 384;
                  const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height, 1));
                  const w = Math.max(1, Math.round(bmp.width * scale));
                  const h = Math.max(1, Math.round(bmp.height * scale));
                  const c = makeCanvas(w, h);
                  try {
                    const ctx = get2D(c, "images");
                    ctx.drawImage(bmp, 0, 0, w, h);
                    const rgba = new Uint8ClampedArray(ctx.getImageData(0, 0, w, h).data);
                    patchRowState(fileId, { progress: 45 });
                    const traced = await traceRgbaToSvgAsync(rgba, w, h, {
                      colors: 8,
                      smoothPasses: 1,
                      simplifyEpsilon: 1.5,
                      alphaThreshold: 16,
                    });
                    const rawFile = new File([traced.svg], "traced.svg", {
                      type: "image/svg+xml",
                    });
                    const opt = await optimizeSvg(rawFile);
                    patchRowState(fileId, { progress: 100 });
                    return opt.blob;
                  } finally {
                    c.width = 0;
                    c.height = 0;
                  }
                } finally {
                  bmp.close();
                }
              },
              { signal },
            );
            formatNote = "SVG · Vector Traced";
          }
        } else {
          const { compressImage } = await import("../lib/compressImage");
          const targetMimeMap: Record<string, ImageFormat> = {
            jpeg: "image/jpeg",
            png: "image/png",
            avif: "image/avif",
            jxl: "image/jxl",
            qoi: "image/qoi",
            tiff: "image/tiff",
            bmp: "image/bmp",
            ico: "image/x-icon",
            webp: "image/webp",
          };
          const mime: ImageFormat = targetMimeMap[target] ?? "image/webp";
          const builtOptions = {
            ...imageOptions(
              {
                quality: imageSettingsSnapshot.quality,
                format: mime,
                mode: imageSettingsSnapshot.mode,
                targetSizeKB: imageSettingsSnapshot.targetSizeKB,
                maxDim: imageSettingsSnapshot.maxDim,
                imageEncoder: imageSettingsSnapshot.imageEncoder,
                resampleKernel: imageSettingsSnapshot.resampleKernel,
                linearScaling: imageSettingsSnapshot.linearScaling,
              },
              getSettings().engines.images,
            ),
            signal,
          };
          const res = await runScheduled(
            { kind: "image", label: file.name, bytes: file.size },
            () =>
              compressImage(file, builtOptions, (p) => patchRowState(fileId, { progress: p })),
            { signal },
          );
          blob = res.blob;
          formatNote = res.format;
          itemWarnings = res.warnings;
        }
      } else if (cat === "pdf2office") {
        if (target === "docx") {
          const { convertPdfToWord } = await import("../lib/conversions/pdfToWord");
          blob = await runScheduled(
            { kind: "pdf", label: file.name, bytes: file.size },
            () => convertPdfToWord(file),
            { signal },
          );
        } else if (target === "xlsx") {
          const { convertPdfToExcel } = await import("../lib/conversions/pdfToExcel");
          blob = await runScheduled(
            { kind: "pdf", label: file.name, bytes: file.size },
            () => convertPdfToExcel(file),
            { signal },
          );
        } else if (target === "pptx") {
          const { convertPdfToPpt } = await import("../lib/conversions/pdfToPpt");
          blob = await runScheduled(
            { kind: "pdf", label: file.name, bytes: file.size },
            () => convertPdfToPpt(file),
            { signal },
          );
        } else if (target === "odt") {
          const { pdfToOdt } = await import("../lib/conversions/odf");
          blob = await runScheduled(
            { kind: "pdf", label: file.name, bytes: file.size },
            () => pdfToOdt(file),
            { signal },
          );
        } else if (target === "ods") {
          const { pdfToOds } = await import("../lib/conversions/odf");
          blob = await runScheduled(
            { kind: "pdf", label: file.name, bytes: file.size },
            () => pdfToOds(file),
            { signal },
          );
        } else if (target === "odp") {
          const { pdfToOdp } = await import("../lib/conversions/odf");
          blob = await runScheduled(
            { kind: "pdf", label: file.name, bytes: file.size },
            () => pdfToOdp(file),
            { signal },
          );
        } else if (target === "rtf") {
          const { pdfToRtf } = await import("../lib/conversions/rtf");
          blob = await runScheduled(
            { kind: "pdf", label: file.name, bytes: file.size },
            () => pdfToRtf(file),
            { signal },
          );
        } else if (target === "epub") {
          const { pdfToEpub } = await import("../lib/conversions/epub");
          blob = await runScheduled(
            { kind: "pdf", label: file.name, bytes: file.size },
            () => pdfToEpub(file, file.name.replace(/\.pdf$/i, "")),
            { signal },
          );
        } else if (target === "md") {
          const { convertPdfToMarkdown } = await import("../lib/pdfToMarkdown");
          const bytes = new Uint8Array(await file.arrayBuffer());
          const mdRes = await runScheduled(
            { kind: "pdf", label: file.name, bytes: file.size },
            () => convertPdfToMarkdown(bytes, file.name, { signal }),
            { signal },
          );
          blob = new Blob([mdRes.markdown], { type: "text/markdown;charset=utf-8" });
        }
      } else if (cat === "pdf2img") {
        const { pdfToImages } = await import("../lib/convertPdf");
        const res = await runScheduled(
          { kind: "pdf", label: file.name, bytes: file.size },
          () =>
            pdfToImages(
              file,
              target as "png" | "jpeg" | "webp",
              convertScaleDpi,
              (p) => patchRowState(fileId, { progress: p }),
            ),
          { signal },
        );
        blob = res.blob;
        suffix = "-images";
        itemWarnings = res.warnings;
      } else if (
        cat === "office" ||
        cat === "docx" ||
        cat === "xlsx" ||
        cat === "pptx" ||
        cat === "odt" ||
        cat === "ods" ||
        cat === "odp" ||
        cat === "rtf" ||
        cat === "epub"
      ) {
        const detectedCat = cat === "office" ? (detectCategoryForFile(file)?.cat ?? "docx") : cat;
        if (detectedCat === "html") {
          const { htmlToPdf } = await import("../lib/convertOffice");
          const htmlText = await file.text();
          blob = await runScheduled(
            { kind: "document", label: file.name, bytes: file.size },
            () => htmlToPdf(htmlText),
            { signal },
          );
        } else {
          const effectiveCat =
            detectedCat === "docx" ||
            detectedCat === "xlsx" ||
            detectedCat === "pptx" ||
            detectedCat === "odt" ||
            detectedCat === "ods" ||
            detectedCat === "odp" ||
            detectedCat === "rtf" ||
            detectedCat === "epub"
              ? detectedCat
              : "docx";
          const convertOfficeViaSelectedEngine = async (
            ext: "docx" | "xlsx" | "pptx" | "odt" | "ods" | "odp" | "rtf" | "epub",
            vectorFallback: (onWarning: (w: EngineWarning) => void) => Promise<Blob>,
          ): Promise<Blob> => {
            const pushWarning = (w: EngineWarning) => {
              itemWarnings = [...(itemWarnings ?? []), w];
            };
            if (selectedEngine === "office-wasm" && isOfficeWasmAvailable()) {
              try {
                const res = await runScheduled(
                  { kind: "document", label: file.name, bytes: file.size },
                  () => convertWithOfficeWasmDetailed(file, ext, "pdf"),
                  { signal },
                );
                if (res.warnings.length > 0) {
                  itemWarnings = [...(itemWarnings ?? []), ...res.warnings];
                }
                formatNote = "Typst WASM";
                return new Blob([new Uint8Array(res.pdf)], { type: "application/pdf" });
              } catch (wasmErr) {
                if (isAbortError(wasmErr) || signal.aborted) throw wasmErr;
                const detail = wasmErr instanceof Error ? wasmErr.message : String(wasmErr);
                pushWarning({
                  code: "office-wasm-fallback",
                  engine: "office-wasm",
                  severity: "warn",
                  message:
                    "Rust/Typst Office WASM fell back to the Fast Vector Native engine for this file.",
                  detail,
                });
              }
            }
            formatNote = "Vector Native";
            return await runScheduled(
              { kind: "document", label: file.name, bytes: file.size },
              () => vectorFallback(pushWarning),
              { signal },
            );
          };

          if (effectiveCat === "docx") {
            if (target === "pdf") {
              const { docxToPdf } = await import("../lib/convertOffice");
              blob = await convertOfficeViaSelectedEngine("docx", (onWarning) =>
                docxToPdf(file, { onWarning }),
              );
            } else if (target === "odt") {
              const { docxToOdt } = await import("../lib/conversions/odf");
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => docxToOdt(file), { signal });
            } else if (target === "rtf") {
              const { docxToRtf } = await import("../lib/conversions/rtf");
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => docxToRtf(file), { signal });
            } else if (target === "epub") {
              const { docxToEpub } = await import("../lib/conversions/epub");
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => docxToEpub(file, file.name.replace(/\.docx$/i, "")), { signal });
            } else if (target === "html") {
              const { docxToHtml } = await import("../lib/convertOffice");
              const html = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => docxToHtml(file), { signal });
              blob = new Blob([html], { type: "text/html" });
            } else {
              const { docxToText } = await import("../lib/convertOffice");
              const txt = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => docxToText(file), { signal });
              blob = new Blob([txt], { type: "text/plain" });
            }
          } else if (effectiveCat === "xlsx") {
            if (target === "csv") {
              const { convertExcelToCsv } = await import("../lib/conversions/excelToPdf");
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => convertExcelToCsv(file), { signal });
            } else if (target === "ods") {
              const { xlsxToOds } = await import("../lib/conversions/odf");
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => xlsxToOds(file), { signal });
            } else {
              const { convertExcelToPdf } = await import("../lib/conversions/excelToPdf");
              blob = await convertOfficeViaSelectedEngine("xlsx", (onWarning) =>
                convertExcelToPdf(file, { onWarning }),
              );
            }
          } else if (effectiveCat === "pptx") {
            if (target === "pdf") {
              const { pptxToPdf } = await import("../lib/convertOffice");
              blob = await convertOfficeViaSelectedEngine("pptx", (onWarning) =>
                pptxToPdf(file, { onWarning }),
              );
            } else if (target === "odp") {
              const { pptxToOdp } = await import("../lib/conversions/odf");
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => pptxToOdp(file), { signal });
            } else {
              const { pptxToText } = await import("../lib/convertOffice");
              const txt = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => pptxToText(file), { signal });
              blob = new Blob([txt], { type: "text/plain" });
            }
          } else if (effectiveCat === "odt") {
            const odfMod = await import("../lib/conversions/odf");
            if (target === "pdf") {
              blob = await convertOfficeViaSelectedEngine("odt", (onWarning) => odfMod.odtToPdf(file, { onWarning }));
            } else if (target === "docx") {
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => odfMod.odtToDocx(file), { signal });
            } else if (target === "rtf") {
              const { odtToRtf } = await import("../lib/conversions/rtf");
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => odtToRtf(file), { signal });
            } else if (target === "epub") {
              const { odtToEpub } = await import("../lib/conversions/epub");
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => odtToEpub(file), { signal });
            } else if (target === "md") {
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => odfMod.odtToMarkdown(file), { signal });
            } else if (target === "html") {
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => odfMod.odtToHtml(file), { signal });
            } else {
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => odfMod.odtToText(file), { signal });
            }
          } else if (effectiveCat === "ods") {
            const odfMod = await import("../lib/conversions/odf");
            if (target === "pdf") {
              blob = await convertOfficeViaSelectedEngine("ods", (onWarning) => odfMod.odsToPdf(file, { onWarning }));
            } else if (target === "xlsx") {
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => odfMod.odsToXlsx(file), { signal });
            } else {
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => odfMod.odsToCsv(file), { signal });
            }
          } else if (effectiveCat === "odp") {
            const odfMod = await import("../lib/conversions/odf");
            if (target === "pdf") {
              blob = await convertOfficeViaSelectedEngine("odp", (onWarning) => odfMod.odpToPdf(file, { onWarning }));
            } else if (target === "pptx") {
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => odfMod.odpToPptx(file), { signal });
            } else {
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => odfMod.odpToText(file), { signal });
            }
          } else if (effectiveCat === "rtf") {
            const rtfMod = await import("../lib/conversions/rtf");
            if (target === "pdf") {
              blob = await convertOfficeViaSelectedEngine("rtf", (onWarning) => rtfMod.rtfToPdf(file, { onWarning }));
            } else if (target === "docx") {
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => rtfMod.rtfToDocx(file), { signal });
            } else if (target === "odt") {
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => rtfMod.rtfToOdt(file), { signal });
            } else if (target === "html") {
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => rtfMod.rtfToHtml(file), { signal });
            } else {
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => rtfMod.rtfToText(file), { signal });
            }
          } else {
            const epubMod = await import("../lib/conversions/epub");
            if (target === "pdf") {
              blob = await convertOfficeViaSelectedEngine("epub", (onWarning) => epubMod.epubToPdf(file, { onWarning }));
            } else if (target === "md") {
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => epubMod.epubToMarkdown(file), { signal });
            } else {
              blob = await runScheduled({ kind: "document", label: file.name, bytes: file.size }, () => epubMod.epubToText(file), { signal });
            }
          }
        }
      } else if (cat === "html") {
        const { htmlToPdf } = await import("../lib/convertOffice");
        const htmlText = await file.text();
        blob = await runScheduled(
          { kind: "document", label: file.name, bytes: file.size },
          () => htmlToPdf(htmlText),
          { signal },
        );
      }

      if (currentGen !== conversionGeneration || signal.aborted) {
        if (currentGen === conversionGeneration) {
          patchRowState(fileId, { status: "idle", progress: 0, error: undefined, errorLog: undefined });
        }
        return { ok: false, aborted: true };
      }
      if (blob) {
        const row: ConvertResultRow = {
          fileId,
          name: outputFilename(file.name, blob, {
            suffix,
            fallbackExt: target === "jpeg" ? "jpg" : target,
          }),
          blob,
          ...(formatNote ? { format: formatNote } : {}),
          ...(itemWarnings && itemWarnings.length > 0 ? { warnings: itemWarnings } : {}),
        };
        convertedResults = [
          ...convertedResults.filter((r) => r.fileId !== fileId),
          row,
        ];
        patchRowState(fileId, { status: "done", progress: 100 });
        return { ok: true };
      }
      patchRowState(fileId, { status: "error", progress: 0, error: "No output generated" });
      return { ok: false };
    } catch (err) {
      if (isAbortError(err) || signal.aborted || currentGen !== conversionGeneration) {
        if (currentGen === conversionGeneration) {
          patchRowState(fileId, { status: "idle", progress: 0, error: undefined, errorLog: undefined });
        }
        return { ok: false, aborted: true };
      }
      console.error("[convert] error:", err);
      const failure = entryError(err, "conversion failed");
      patchRowState(fileId, {
        status: "error",
        progress: 0,
        error: failure.error,
        errorLog: failure.errorLog,
      });
      toast(`Failed to convert ${file.name}: ${failure.error}`, "error", undefined, {
        log: failure.errorLog,
      });
      return { ok: false };
    }
  }

  async function handleConvertAll() {
    if (!selectedFiles.length || isConverting) return;
    const currentGen = ++conversionGeneration;
    const cat = activeCat;
    const target = targetFormat;
    const doneIds = new Set(convertedResults.map((r) => r.fileId));
    const pendingFiles = selectedFiles.filter((f) => !doneIds.has(getFileId(f)));
    const filesToConvert =
      cat === "img2pdf" || pendingFiles.length === 0 ? [...selectedFiles] : pendingFiles;
    if (filesToConvert.length === selectedFiles.length) {
      convertedResults = [];
    }

    const startParsed =
      typeof trimStartSec === "number" && Number.isFinite(trimStartSec)
        ? Math.max(0, trimStartSec)
        : undefined;
    const endParsed =
      typeof trimEndSec === "number" && Number.isFinite(trimEndSec)
        ? Math.max(0, trimEndSec)
        : undefined;
    const videoSettingsSnapshot = {
      codec: videoCodec,
      crf: videoCrf,
      resolution: videoResolution,
      fps: videoFps,
      muteAudio,
      fastStart,
      stripMetadata,
      audioBitrate,
      trimStartSec: Number.isFinite(startParsed) ? startParsed : undefined,
      trimEndSec: Number.isFinite(endParsed) ? endParsed : undefined,
    };
    const imageSettingsSnapshot = {
      quality: convertQuality,
      mode: convertImageMode,
      targetSizeKB: convertTargetSizeKB,
      maxDim: convertMaxDim,
      imageEncoder: convertImageEncoder,
      resampleKernel: convertResampleKernel,
      linearScaling: convertLinearScaling,
    };

    isConverting = true;
    for (const f of filesToConvert) {
      patchRowState(getFileId(f), { status: "queued", progress: 0, error: undefined, errorLog: undefined });
    }

    try {
      // Images → PDF produces one ordered document, not one output per file.
      if (cat === "img2pdf") {
        const files = [...filesToConvert];
        try {
          const { imagesToPdf } = await import("../lib/imagesToPdf");
          const bytes = files.reduce((sum, f) => sum + f.size, 0);
          const blob = await runScheduled(
            {
              kind: "pdf",
              label: `Images to PDF (${files.length} images)`,
              bytes,
            },
            () => imagesToPdf(files, { quality: 0.9 }),
          );
          if (currentGen !== conversionGeneration) return;
          convertedResults = [
            {
              fileId: "combined",
              name: outputFilename(files[0].name, blob, {
                suffix: `-combined-${files.length}`,
                fallbackExt: "pdf",
              }),
              blob,
            },
          ];
          for (const f of files) patchRowState(getFileId(f), { status: "done", progress: 100 });
        } catch (err) {
          if (currentGen !== conversionGeneration) return;
          console.error("[convert] img2pdf error:", err);
          const failure = entryError(err, "conversion failed");
          for (const f of files) {
            patchRowState(getFileId(f), { status: "error", progress: 0, error: failure.error, errorLog: failure.errorLog });
          }
          toast(`Failed to combine images: ${failure.error}`, "error", undefined, {
            log: failure.errorLog,
          });
        }
        if (currentGen === conversionGeneration && convertedResults.length > 0) {
          toast("Conversion completed", "success");
        }
        return;
      }

      let okCount = 0;
      let failCount = 0;
      const runIds = new Set(filesToConvert.map((f) => getFileId(f)));

      await runBatch(
        filesToConvert,
        async (file) => {
          if (currentGen !== conversionGeneration) return;
          const fileId = getFileId(file);
          const controller = new AbortController();
          activeControllers.set(fileId, controller);
          try {
            const outcome = await convertSingleFile(
              file,
              cat,
              target,
              currentGen,
              videoSettingsSnapshot,
              imageSettingsSnapshot,
              controller.signal,
            );
            if (outcome.ok) okCount++;
            else if (!outcome.aborted) failCount++;
          } finally {
            activeControllers.delete(fileId);
          }
        },
        resolvedConcurrency(),
        { schedule: false },
      );

      if (currentGen === conversionGeneration && okCount > 0) {
        const hasFallbackWarnings = convertedResults.some(
          (r) => runIds.has(r.fileId) && r.warnings && r.warnings.length > 0,
        );
        if (failCount > 0) {
          toast(`Converted ${okCount} file(s) (${failCount} failed)`, "warn");
        } else if (hasFallbackWarnings) {
          toast("Completed with codec/engine fallbacks — check warnings", "warn");
        } else {
          toast("Conversion completed", "success");
        }
      }
    } finally {
      if (currentGen === conversionGeneration) {
        isConverting = false;
      }
    }
  }

  function handleCancelSingle(file: File) {
    const fileId = getFileId(file);
    activeControllers.get(fileId)?.abort();
  }

  function downloadItem(item: { name: string; blob: Blob }) {
    const url = URL.createObjectURL(item.blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = item.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function handleClear() {
    if (isConverting) return;
    conversionGeneration++;
    for (const c of activeControllers.values()) c.abort();
    activeControllers.clear();
    selectedFiles = [];
    convertedResults = [];
    rowStates = {};
  }
</script>

<div class="tool-wrap cz-apple-workbench">
  <HubHeader
    title="Multi-Format Converter"
    description="High-speed client-side conversion for video, audio, office files, and raster images. Zero server uploads."
    icon="convert"
    tools={CONVERT_TOOLS}
    activeToolId={activeCat}
    onSelectTool={(id) => {
      if (isConverting) return;
      if (id === "pdf2md") {
        navigate("convert/pdf-markdown");
      } else if (id === "merge") {
        navigate("compress/merge-pdf");
      } else {
        handleCatChange(id as Category);
      }
    }}
  />

  <!-- Left Main Column: Converter Workspace -->
  <main class="cz-card-main">
    <div class="cz-main-header">
      <div>
        <h2 class="cz-main-title">Format Transcoding</h2>
        <p class="cz-main-sub">Client-side transcode presets optimized for web delivery and quality</p>
      </div>

      <!-- Quick Fast Organize Reorder Action -->
      {#if selectedFiles.length > 1}
        <button
          type="button"
          class="cz-segmented-item"
          onclick={handleReorder}
        >
          <MacIcon name="shuffle" size={14} />
          <span>Reorder Files</span>
        </button>
      {/if}
    </div>

    {#if selectedFiles.length === 0}
      <!-- Tool-First Interactive Landing -->
      <div class="cz-convert-landing">
        <div class="cz-convert-landing-header">
          <div class="cz-suite-badge-pill">
            <MacIcon name="convert" size={13} />
            <span>Universal Browser-Native Converter</span>
          </div>
          <h2 class="cz-convert-landing-title">Select Any Conversion Tool</h2>
          <p class="cz-convert-landing-sub">
            Choose a converter below to set target format and drop files. All conversions execute 100% locally in your browser memory.
          </p>
        </div>

        <!-- Category Selector (Apple Segmented Bar) -->
        <div class="cz-segmented-track cz-cat-segmented" role="tablist" aria-label="Format category">
          {#each Object.entries(CATS) as [catKey, meta]}
            <button
              type="button"
              class="cz-segmented-item {activeCat === catKey ? 'is-active' : ''}"
              role="tab"
              aria-selected={activeCat === catKey}
              tabindex={activeCat === catKey ? 0 : -1}
              disabled={isConverting}
              onclick={() => selectCategoryAndScroll(catKey as Category)}
            >
              <MacIcon name={meta.icon} size={15} />
              <span>{meta.label}</span>
            </button>
          {/each}
        </div>

        <div class="cz-convert-sections">
          <!-- Document & PDF Conversions -->
          <ToolGrid
            title="Document & PDF Conversions"
            subtitle="Extract, transcode, and package PDF documents into editable office files or images"
            tools={DOC_CONVERT_TOOLS}
            activeToolId={activeCat}
            onSelectTool={(id, tool) => {
              if (isConverting) return;
              if (tool.route) {
                navigate(tool.route);
              } else {
                selectCategoryAndScroll(id as Category);
              }
            }}
          />

          <!-- Office Document Transcoding -->
          <ToolGrid
            title="Office Document Transcoding"
            subtitle="Convert Microsoft Office files, spreadsheets, and HTML markup into standardized PDF pages"
            tools={OFFICE_CONVERT_TOOLS}
            activeToolId={activeCat}
            onSelectTool={(id, tool) => {
              if (isConverting) return;
              if (tool.route) {
                navigate(tool.route);
              } else {
                selectCategoryAndScroll(id as Category);
              }
            }}
          />

          <!-- Media & Audio Transcoding -->
          <ToolGrid
            title="Media & Audio Transcoding"
            subtitle="Fast browser encoding and FFmpeg transcode for video, audio, and image containers"
            tools={MEDIA_CONVERT_TOOLS}
            activeToolId={activeCat}
            onSelectTool={(id, tool) => {
              if (isConverting) return;
              if (tool.route) {
                navigate(tool.route);
              } else {
                selectCategoryAndScroll(id as Category);
              }
            }}
          />
        </div>

        <!-- Scoped Workspace Box for Selected Converter -->
        <div id="convert-workspace-target" class="cz-convert-active-box">
          <div class="cz-convert-active-header">
            <div class="cz-suite-target-info">
              <MacIcon name={CATS[activeCat].icon} variant="squircle" squircleSize={38} strokeWidth={2.2} />
              <div class="cz-suite-target-text">
                <span class="cz-suite-target-label">Selected: <strong>{CATS[activeCat].label}</strong></span>
                <span class="cz-suite-target-desc">Target: {targetFormat.toUpperCase()} · Drop or browse files below</span>
              </div>
            </div>

            <!-- Target Format Buttons in Banner -->
            <div class="cz-options-pill-bar">
              <div class="cz-opt-group">
                <span class="cz-opt-label">Target Format</span>
                <div class="cz-segmented-track" role="group" aria-label="Target format">
                  {#each CATS[activeCat].targets as t}
                    <button
                      type="button"
                      class="cz-segmented-item {targetFormat === t.value ? 'is-active' : ''}"
                      aria-pressed={targetFormat === t.value}
                      onclick={() => {
                        targetFormat = t.value;
                        invalidateResults();
                        saveConvertProfile();
                      }}
                    >
                      {t.label}
                    </button>
                  {/each}
                </div>
              </div>
            </div>
          </div>

          <!-- Rectangular Collapsible Advanced Options Drawer -->
          <div class="cz-advanced-drawer {convertDrawerOpen ? 'is-open' : ''}">
            <button
              type="button"
              class="cz-advanced-drawer-toggle"
              onclick={() => (convertDrawerOpen = !convertDrawerOpen)}
              aria-expanded={convertDrawerOpen}
            >
              <span class="cz-drawer-title">
                <MacIcon name="settings" size={14} />
                <span>Conversion Profile & Engine Tuning</span>
              </span>
              <span class="cz-drawer-summary">
                {#if activeCat === "image" && convertImageMode === "targetSize"}
                  Target: {convertTargetSizeKB} KB · Dim: {convertMaxDim ? `${convertMaxDim}px` : "Uncapped"} · {convertImageEncoder}
                {:else if activeCat === "image"}
                  Quality: {convertQuality}% · Dim: {convertMaxDim ? `${convertMaxDim}px` : "Uncapped"} · {convertImageEncoder}
                {:else}
                  Quality: {convertQuality}% · Scale: {convertScaleDpi} DPI · Category: {CATS[activeCat].label}
                {/if}
              </span>
              <span class="cz-drawer-chevron" class:is-rotated={convertDrawerOpen}>
                <MacIcon name="chevron-down" size={12} />
              </span>
            </button>

            {#if convertDrawerOpen}
              <div class="cz-advanced-drawer-body">
                <div class="cz-drawer-grid">
                  {#if activeCat === "image"}
                    <div class="cz-drawer-field">
                      <span class="cz-opt-label">Compression Mode</span>
                      <div class="cz-segmented-track" role="group" aria-label="Image compression mode">
                        <button
                          type="button"
                          class="cz-segmented-item {convertImageMode === 'quality' ? 'is-active' : ''}"
                          aria-pressed={convertImageMode === 'quality'}
                          onclick={() => {
                            convertImageMode = "quality";
                            invalidateResults();
                            saveConvertProfile();
                          }}
                        >
                          Quality
                        </button>
                        <button
                          type="button"
                          class="cz-segmented-item {convertImageMode === 'targetSize' ? 'is-active' : ''}"
                          aria-pressed={convertImageMode === 'targetSize'}
                          onclick={() => {
                            convertImageMode = "targetSize";
                            invalidateResults();
                            saveConvertProfile();
                          }}
                        >
                          Target KB
                        </button>
                      </div>
                    </div>

                    {#if convertImageMode === "targetSize"}
                      <div class="cz-drawer-field">
                        <label for="conv-target-kb">Target File Size (KB)</label>
                        <input
                          id="conv-target-kb"
                          type="number"
                          min="10"
                          step="10"
                          class="cz-select cz-select-sm"
                          bind:value={convertTargetSizeKB}
                          onchange={() => {
                            convertTargetSizeKB = Math.max(10, Math.round(Number(convertTargetSizeKB) || 200));
                            invalidateResults();
                            saveConvertProfile();
                          }}
                        />
                      </div>
                    {:else}
                      <div class="cz-drawer-field">
                        <label for="conv-quality">Encoding Quality: {convertQuality}%</label>
                        <input
                          id="conv-quality"
                          type="range"
                          min="20"
                          max="100"
                          step="1"
                          class="cz-range"
                          bind:value={convertQuality}
                          onchange={() => {
                            invalidateResults();
                            saveConvertProfile();
                          }}
                        />
                      </div>
                    {/if}

                    <div class="cz-drawer-field">
                      <label for="conv-img-dim">Max Dimension Ceiling</label>
                      <select
                        id="conv-img-dim"
                        class="cz-select cz-select-sm"
                        bind:value={convertMaxDim}
                        onchange={() => {
                          invalidateResults();
                          saveConvertProfile();
                        }}
                      >
                        <option value={0}>Uncapped</option>
                        <option value={3840}>Cap 4K (3840px)</option>
                        <option value={1920}>Cap Full HD (1920px)</option>
                        <option value={1280}>Cap HD (1280px)</option>
                      </select>
                    </div>

                    <div class="cz-drawer-field">
                      <label for="conv-img-enc">Image Encoder</label>
                      <select
                        id="conv-img-enc"
                        class="cz-select cz-select-sm"
                        bind:value={convertImageEncoder}
                        onchange={() => {
                          invalidateResults();
                          saveConvertProfile();
                        }}
                      >
                        <option value="auto">Auto (Platform / Default)</option>
                        <option value="mozjpeg">MozJPEG (Progressive JPEG)</option>
                        <option value="oxipng">OxiPNG (Lossless PNG)</option>
                        <option value="imagequant">Palette PNG (UPNG Quantized)</option>
                      </select>
                    </div>
                  {:else}
                    <div class="cz-drawer-field">
                      <label for="conv-quality">Encoding Quality: {convertQuality}%</label>
                      <input
                        id="conv-quality"
                        type="range"
                        min="20"
                        max="100"
                        step="1"
                        class="cz-range"
                        bind:value={convertQuality}
                        onchange={() => {
                          invalidateResults();
                          saveConvertProfile();
                        }}
                      />
                    </div>

                    <div class="cz-drawer-field">
                      <label for="conv-dpi">PDF / Document Raster DPI</label>
                      <select
                        id="conv-dpi"
                        class="cz-select cz-select-sm"
                        bind:value={convertScaleDpi}
                        onchange={() => {
                          invalidateResults();
                          saveConvertProfile();
                        }}
                      >
                        <option value={96}>96 DPI (Web / Fast)</option>
                        <option value={150}>150 DPI (Balanced)</option>
                        <option value={300}>300 DPI (High-Res Print)</option>
                      </select>
                    </div>
                  {/if}
                </div>
                <div class="cz-drawer-footer">
                  <small>Conversion preferences automatically saved to local profile.</small>
                </div>
              </div>
            {/if}
          </div>

          <!-- Ingestion Dropzone -->
          <FileDropzone
            accept={CATS[activeCat].accept}
            icon={CATS[activeCat].icon}
            title="Drop {CATS[activeCat].label} files here"
            subtitle="or click to browse · Converts directly in browser memory"
            hasFiles={false}
            onFiles={handleFilesAdded}
          />
        </div>
      </div>
    {:else}
      <!-- Active Files Conversion Queue & Controls -->
      <div class="cz-active-convert-flow">
        <div class="cz-active-flow-bar">
          <div class="cz-active-cat-pill">
            <MacIcon name={CATS[activeCat].icon} size={15} />
            <span class="cz-active-cat-name">{CATS[activeCat].label}</span>
            <span class="cz-active-target-badge">Target: {targetFormat.toUpperCase()}</span>
          </div>

          <button
            type="button"
            class="cz-btn cz-btn-ghost cz-btn-sm"
            disabled={isConverting}
            onclick={handleClear}
          >
            <MacIcon name="arrow-left" size={13} />
            Change Converter
          </button>
        </div>

        <!-- Category Selector (Apple Segmented Bar) -->
        <div class="cz-segmented-track cz-cat-segmented" role="tablist" aria-label="Format category">
          {#each Object.entries(CATS) as [catKey, meta]}
            <button
              type="button"
              class="cz-segmented-item {activeCat === catKey ? 'is-active' : ''}"
              role="tab"
              aria-selected={activeCat === catKey}
              tabindex={activeCat === catKey ? 0 : -1}
              disabled={isConverting}
              onclick={() => selectCategoryAndScroll(catKey as Category)}
            >
              <MacIcon name={meta.icon} size={15} />
              <span>{meta.label}</span>
            </button>
          {/each}
        </div>

        <!-- Compact Options Bar -->
        <div class="cz-options-pill-bar">
          <div class="cz-opt-group">
            <span class="cz-opt-label">Target Format</span>
            <div class="cz-segmented-track" role="group" aria-label="Target format">
              {#each CATS[activeCat].targets as t}
                <button
                  type="button"
                  class="cz-segmented-item {targetFormat === t.value ? 'is-active' : ''}"
                  aria-pressed={targetFormat === t.value}
                  disabled={isConverting}
                  onclick={() => {
                    targetFormat = t.value;
                    invalidateResults();
                    saveConvertProfile();
                  }}
                >
                  {t.label}
                </button>
              {/each}
            </div>
          </div>
        </div>

        <!-- Rectangular Collapsible Advanced Options Drawer -->
        <div class="cz-advanced-drawer {convertDrawerOpen ? 'is-open' : ''}">
          <button
            type="button"
            class="cz-advanced-drawer-toggle"
            onclick={() => (convertDrawerOpen = !convertDrawerOpen)}
            aria-expanded={convertDrawerOpen}
          >
            <span class="cz-drawer-title">
              <MacIcon name="settings" size={14} />
              <span>Conversion Profile & Engine Tuning</span>
            </span>
            <span class="cz-drawer-summary">
              {#if activeCat === "image" && convertImageMode === "targetSize"}
                Target: {convertTargetSizeKB} KB · Dim: {convertMaxDim ? `${convertMaxDim}px` : "Uncapped"} · {convertImageEncoder}
              {:else if activeCat === "image"}
                Quality: {convertQuality}% · Dim: {convertMaxDim ? `${convertMaxDim}px` : "Uncapped"} · {convertImageEncoder}
              {:else}
                Quality: {convertQuality}% · Scale: {convertScaleDpi} DPI · Category: {CATS[activeCat].label}
              {/if}
            </span>
            <span class="cz-drawer-chevron" class:is-rotated={convertDrawerOpen}>
              <MacIcon name="chevron-down" size={12} />
            </span>
          </button>

          {#if convertDrawerOpen}
            <div class="cz-advanced-drawer-body">
              <div class="cz-drawer-grid">
                {#if activeCat === "image"}
                  <div class="cz-drawer-field">
                    <span class="cz-opt-label">Compression Mode</span>
                    <div class="cz-segmented-track" role="group" aria-label="Image compression mode">
                      <button
                        type="button"
                        class="cz-segmented-item {convertImageMode === 'quality' ? 'is-active' : ''}"
                        aria-pressed={convertImageMode === 'quality'}
                        onclick={() => {
                          convertImageMode = "quality";
                          invalidateResults();
                          saveConvertProfile();
                        }}
                      >
                        Quality
                      </button>
                      <button
                        type="button"
                        class="cz-segmented-item {convertImageMode === 'targetSize' ? 'is-active' : ''}"
                        aria-pressed={convertImageMode === 'targetSize'}
                        onclick={() => {
                          convertImageMode = "targetSize";
                          invalidateResults();
                          saveConvertProfile();
                        }}
                      >
                        Target KB
                      </button>
                    </div>
                  </div>

                  {#if convertImageMode === "targetSize"}
                    <div class="cz-drawer-field">
                      <label for="conv-target-kb">Target File Size (KB)</label>
                      <input
                        id="conv-target-kb"
                        type="number"
                        min="10"
                        step="10"
                        class="cz-select cz-select-sm"
                        bind:value={convertTargetSizeKB}
                        onchange={() => {
                          convertTargetSizeKB = Math.max(10, Math.round(Number(convertTargetSizeKB) || 200));
                          invalidateResults();
                          saveConvertProfile();
                        }}
                      />
                    </div>
                  {:else}
                    <div class="cz-drawer-field">
                      <label for="conv-quality">Encoding Quality: {convertQuality}%</label>
                      <input
                        id="conv-quality"
                        type="range"
                        min="20"
                        max="100"
                        step="1"
                        class="cz-range"
                        bind:value={convertQuality}
                        onchange={() => {
                          invalidateResults();
                          saveConvertProfile();
                        }}
                      />
                    </div>
                  {/if}

                  <div class="cz-drawer-field">
                    <label for="conv-img-dim">Max Dimension Ceiling</label>
                    <select
                      id="conv-img-dim"
                      class="cz-select cz-select-sm"
                      bind:value={convertMaxDim}
                      onchange={() => {
                        invalidateResults();
                        saveConvertProfile();
                      }}
                    >
                      <option value={0}>Uncapped</option>
                      <option value={3840}>Cap 4K (3840px)</option>
                      <option value={1920}>Cap Full HD (1920px)</option>
                      <option value={1280}>Cap HD (1280px)</option>
                    </select>
                  </div>

                  <div class="cz-drawer-field">
                    <label for="conv-img-enc">Image Encoder</label>
                    <select
                      id="conv-img-enc"
                      class="cz-select cz-select-sm"
                      bind:value={convertImageEncoder}
                      onchange={() => {
                        invalidateResults();
                        saveConvertProfile();
                      }}
                    >
                      <option value="auto">Auto (Platform / Default)</option>
                      <option value="mozjpeg">MozJPEG (Progressive JPEG)</option>
                      <option value="oxipng">OxiPNG (Lossless PNG)</option>
                      <option value="imagequant">Palette PNG (UPNG Quantized)</option>
                    </select>
                  </div>
                {:else}
                  <div class="cz-drawer-field">
                    <label for="conv-quality">Encoding Quality: {convertQuality}%</label>
                    <input
                      id="conv-quality"
                      type="range"
                      min="20"
                      max="100"
                      step="1"
                      class="cz-range"
                      bind:value={convertQuality}
                      onchange={() => {
                        invalidateResults();
                        saveConvertProfile();
                      }}
                    />
                  </div>

                  <div class="cz-drawer-field">
                    <label for="conv-dpi">PDF / Document Raster DPI</label>
                    <select
                      id="conv-dpi"
                      class="cz-select cz-select-sm"
                      bind:value={convertScaleDpi}
                      onchange={() => {
                        invalidateResults();
                        saveConvertProfile();
                      }}
                    >
                      <option value={96}>96 DPI (Web / Fast)</option>
                      <option value={150}>150 DPI (Balanced)</option>
                      <option value={300}>300 DPI (High-Res Print)</option>
                    </select>
                  </div>
                {/if}
              </div>
              <div class="cz-drawer-footer">
                <small>Conversion preferences automatically saved to local profile.</small>
              </div>
            </div>
          {/if}
        </div>

        <!-- Ingestion Dropzone -->
        <FileDropzone
          accept={CATS[activeCat].accept}
          icon={CATS[activeCat].icon}
          title="Add more {CATS[activeCat].label} files"
          subtitle="Click or drag additional files to the queue"
          hasFiles={selectedFiles.length > 0}
          onFiles={handleFilesAdded}
        />

    <!-- Conversion Queue -->
    {#if selectedFiles.length > 0}
      <div class="cz-queue">
        <div class="cz-queue-toolbar">
          <span class="cz-queue-count">{selectedFiles.length} {selectedFiles.length === 1 ? "file" : "files"} selected</span>
          <div class="cz-queue-actions">
            <ConcurrencyControl compact />
            <button
              type="button"
              class="cz-btn cz-btn-primary cz-btn-sm cz-btn-pill"
              disabled={isConverting}
              onclick={handleConvertAll}
            >
              <MacIcon name={isConverting ? "refresh" : "play"} size={12} />
              {isConverting ? "Converting…" : "Convert All"}
            </button>
            {#if convertedResults.length > 0 && !isConverting}
              <button
                type="button"
                class="cz-btn-download-all cz-btn-sm"
                onclick={() =>
                  downloadBatch(
                    convertedResults.map((r) => ({ name: r.name, blob: r.blob })),
                    "converted-files.zip",
                  )
                }
              >
                <MacIcon name="download" size={14} strokeWidth={2.3} />
                <span>{convertedResults.length >= 2 ? "Download All (.zip)" : "Download"}</span>
              </button>
            {/if}
            <button
              type="button"
              class="cz-btn cz-btn-ghost cz-btn-sm"
              disabled={isConverting}
              onclick={handleClear}
            >
              <MacIcon name="trash" size={12} />
              Clear
            </button>
          </div>
        </div>

        <WarningBanner warnings={batchWarnings} title="Conversion notices & fallbacks" />

        <div id="file-list" class="cz-inset-table">
          {#each selectedFiles as file, idx}
            {@const fileId = getFileId(file)}
            {@const row = rowStates[fileId]}
            {@const res = activeCat === "img2pdf" ? convertedResults[0] : convertedResults.find((r) => r.fileId === fileId)}
            <div class="cz-inset-row">
              <div class="cz-inset-row-left">
                <div class="cz-file-badge">{activeCat.toUpperCase().slice(0, 4)}</div>
                <div class="cz-card-meta">
                  <span class="cz-inset-row-name" title={file.name}>{file.name}</span>
                  <span class="cz-inset-row-meta">{formatBytes(file.size)}</span>
                  {#if res?.format}
                    <span class="cz-card-format-note">{res.format}</span>
                  {/if}
                  {#if row?.status === "error" && row.error}
                    <span class="cz-card-error-msg" role="alert">{row.error}</span>
                  {/if}
                  {#if res?.warnings && res.warnings.length > 0}
                    <div class="cz-card-warn-box" role="status">
                      {#each res.warnings as w, wi (`${w.code}:${wi}`)}
                        <div>
                          <span>{w.message}</span>
                          {#if w.detail}
                            <details class="cz-card-warn-details">
                              <summary>Details</summary>
                              <pre>{w.detail}</pre>
                            </details>
                          {/if}
                        </div>
                      {/each}
                    </div>
                  {/if}
                </div>
              </div>

              <div class="cz-inset-row-right">
                {#if row?.status === "converting"}
                  <div class="cz-status-pill is-busy">Converting {row.progress}%</div>
                  <button
                    type="button"
                    class="cz-btn cz-btn-ghost cz-btn-sm"
                    title="Cancel this file"
                    onclick={() => handleCancelSingle(file)}
                  >
                    <MacIcon name="close" size={12} />
                    Cancel
                  </button>
                {:else if res}
                  {@const delta = formatDelta(file.size, res.blob.size)}
                  <div class="cz-status-pill {res.warnings && res.warnings.length > 0 ? 'is-warn' : 'is-done'}">
                    {#if res.warnings && res.warnings.length > 0}
                      <MacIcon name="warning" size={12} strokeWidth={2.4} />
                    {:else}
                      <MacIcon name="check" size={12} strokeWidth={3} />
                    {/if}
                    <span>{formatBytes(res.blob.size)}</span>
                    {#if delta && activeCat === "image"}
                      <span class="cz-delta-tag">({delta})</span>
                    {/if}
                  </div>
                  {#if activeCat === "image" && targetFormat !== "svg"}
                    <button
                      type="button"
                      class="cz-btn cz-btn-ghost cz-btn-sm"
                      title="Compare original and converted image"
                      onclick={(e) => openCompareForFile(file, res, e.currentTarget as HTMLElement)}
                    >
                      <MacIcon name="compare" size={12} />
                      Compare
                    </button>
                  {/if}
                  <button
                    type="button"
                    class="cz-icon-btn-download"
                    title="Download converted file"
                    aria-label="Download converted file"
                    onclick={() => downloadItem(res)}
                  >
                    <MacIcon name="download" size={15} />
                  </button>
                {:else if row?.status === "error"}
                  <div class="cz-status-pill is-error">{row.error === "Cancelled" ? "Cancelled" : "Failed"}</div>
                {/if}
              </div>
            </div>
          {/each}
        </div>

        {#if convertedResults.length > 0}
          <div class="cz-summary-bar">
            <span>{convertedResults.length} of {selectedFiles.length} converted</span>
            <button
              type="button"
              class="cz-btn-download-all"
              onclick={() =>
                downloadBatch(
                  convertedResults.map((r) => ({ name: r.name, blob: r.blob })),
                  "converted-files.zip",
                )
              }
            >
              <MacIcon name="download" size={15} strokeWidth={2.3} />
              <span>{convertedResults.length >= 2 ? "Download All (.zip)" : "Download"}</span>
            </button>
          </div>
        {/if}
      </div>
    {/if}
      </div>
    {/if}
  </main>

  <!-- Right Sidebar: Options & Tools -->
  <aside class="cz-card-side">
    <!-- Advanced Conversion Options -->
    <div class="cz-sidebar-card cz-mac-inspector">
      <div class="cz-sidebar-header">
        <div class="cz-mac-header-title">
          <span class="cz-mac-apple-icon"><MacIcon name="settings" size={15} /></span>
          <span class="cz-sidebar-title">Advanced Options</span>
        </div>
      </div>

      {#if activeCat === "video"}
        <div class="cz-mac-inspector-group">
          <div class="cz-mac-prop-row">
            <span class="cz-mac-prop-label">
              <span class="cz-sf-icon"><MacIcon name="video" size={13} /></span> Codec
              {#if activeVideoCodecBadge}
                <span class="cz-hint" aria-live="polite">{activeVideoCodecBadge}</span>
              {/if}
            </span>
            <select
              class="cz-select-pill"
              bind:value={videoCodec}
              aria-label="Video codec"
              disabled={availableVideoCodecs.length === 0}
            >
              {#if availableVideoCodecs.length === 0}
                <option value={videoCodec}>Not applicable ({targetFormat.toUpperCase()})</option>
              {:else}
                {#each availableVideoCodecs as codec (codec)}
                  <option value={codec}>{VIDEO_CODEC_LABELS[codec]}</option>
                {/each}
              {/if}
            </select>
          </div>

          <div class="cz-mac-prop-row">
            <span class="cz-mac-prop-label">
              <span class="cz-sf-icon"><MacIcon name="sliders" size={13} /></span> Quality (CRF)
            </span>
            <div class="cz-segmented-track cz-segmented-mini" role="group" aria-label="Video CRF quality">
              <button
                type="button"
                class="cz-segmented-item {videoCrf === 18 ? 'is-active' : ''}"
                aria-pressed={videoCrf === 18}
                onclick={() => (videoCrf = 18)}
              >
                HQ (18)
              </button>
              <button
                type="button"
                class="cz-segmented-item {videoCrf === 23 ? 'is-active' : ''}"
                aria-pressed={videoCrf === 23}
                onclick={() => (videoCrf = 23)}
              >
                Balanced
              </button>
              <button
                type="button"
                class="cz-segmented-item {videoCrf === 28 ? 'is-active' : ''}"
                aria-pressed={videoCrf === 28}
                onclick={() => (videoCrf = 28)}
              >
                Small
              </button>
            </div>
          </div>

          <div class="cz-mac-prop-row">
            <span class="cz-mac-prop-label">
              <span class="cz-sf-icon"><MacIcon name="monitor" size={13} /></span> Resolution
            </span>
            <select class="cz-select-pill" bind:value={videoResolution} aria-label="Video resolution">
              <option value="original">Native (Source)</option>
              <option value="1080p">1080p FHD</option>
              <option value="720p">720p HD</option>
              <option value="480p">480p SD</option>
            </select>
          </div>

          <div class="cz-mac-prop-row">
            <span class="cz-mac-prop-label">
              <span class="cz-sf-icon"><MacIcon name="clock" size={13} /></span> Frame Cap
            </span>
            <div class="cz-segmented-track cz-segmented-mini" role="group" aria-label="Video frame cap">
              <button
                type="button"
                class="cz-segmented-item {videoFps === 0 ? 'is-active' : ''}"
                aria-pressed={videoFps === 0}
                onclick={() => (videoFps = 0)}
              >
                Native
              </button>
              <button
                type="button"
                class="cz-segmented-item {videoFps === 60 ? 'is-active' : ''}"
                aria-pressed={videoFps === 60}
                onclick={() => (videoFps = 60)}
              >
                60 fps
              </button>
              <button
                type="button"
                class="cz-segmented-item {videoFps === 30 ? 'is-active' : ''}"
                aria-pressed={videoFps === 30}
                onclick={() => (videoFps = 30)}
              >
                30 fps
              </button>
            </div>
          </div>

          <div class="cz-mac-prop-row">
            <span class="cz-mac-prop-label">
              <span class="cz-sf-icon"><MacIcon name="headphones" size={13} /></span> Audio Bitrate
            </span>
            <select class="cz-select-pill" bind:value={audioBitrate} aria-label="Audio bitrate">
              <option value="320k">320 kbps (HQ)</option>
              <option value="192k">192 kbps (Standard)</option>
              <option value="128k">128 kbps (Voice)</option>
              <option value="96k">96 kbps (Compact)</option>
            </select>
          </div>

          <div class="cz-mac-toggle-row">
            <label class="cz-mac-toggle-label" for="toggle-mute">
              <span class="cz-sf-icon"><MacIcon name="volume-x" size={13} /></span>
              <span>Mute Audio Track</span>
            </label>
            <input
              id="toggle-mute"
              type="checkbox"
              class="cz-mac-switch"
              bind:checked={muteAudio}
            />
          </div>

          <div class="cz-mac-toggle-row">
            <label class="cz-mac-toggle-label" for="toggle-faststart">
              <span class="cz-sf-icon"><MacIcon name="zap" size={13} /></span>
              <span>FastStart Web Stream</span>
            </label>
            <input
              id="toggle-faststart"
              type="checkbox"
              class="cz-mac-switch"
              bind:checked={fastStart}
            />
          </div>

          <div class="cz-mac-prop-row">
            <span class="cz-mac-prop-label">
              <span class="cz-sf-icon"><MacIcon name="scissors" size={13} /></span> Trim Clip (sec)
            </span>
            <div style="display:flex;gap:0.35rem;align-items:center;">
              <input
                type="number"
                min="0"
                step="0.5"
                placeholder="Start"
                class="cz-select-pill"
                style="width:74px;"
                aria-label="Trim start seconds"
                bind:value={trimStartSec}
              />
              <span>–</span>
              <input
                type="number"
                min="0"
                step="0.5"
                placeholder="End"
                class="cz-select-pill"
                style="width:74px;"
                aria-label="Trim end seconds"
                bind:value={trimEndSec}
              />
            </div>
          </div>

          <div class="cz-mac-toggle-row">
            <label class="cz-mac-toggle-label" for="toggle-meta">
              <span class="cz-sf-icon"><MacIcon name="shield" size={13} /></span>
              <span>Strip Metadata / Privacy</span>
            </label>
            <input
              id="toggle-meta"
              type="checkbox"
              class="cz-mac-switch"
              bind:checked={stripMetadata}
            />
          </div>
        </div>
      {:else if activeCat === "audio"}
        <div class="cz-mac-inspector-group">
          <div class="cz-mac-prop-row">
            <span class="cz-mac-prop-label">
              <span class="cz-sf-icon"><MacIcon name="headphones" size={13} /></span> Audio Bitrate
            </span>
            <select class="cz-select-pill" bind:value={audioBitrate} aria-label="Audio bitrate">
              <option value="320k">320 kbps (HQ)</option>
              <option value="192k">192 kbps (Standard)</option>
              <option value="128k">128 kbps (Voice)</option>
              <option value="96k">96 kbps (Compact)</option>
            </select>
          </div>
        </div>
      {:else if (activeCat === "office" || activeCat === "docx" || activeCat === "xlsx" || activeCat === "pptx" || activeCat === "odt" || activeCat === "ods" || activeCat === "odp" || activeCat === "rtf" || activeCat === "epub") && targetFormat === "pdf"}
        <div class="cz-mac-inspector-group">
          <div class="cz-mac-prop-row">
            <span class="cz-mac-prop-label">
              <span class="cz-sf-icon"><MacIcon name="settings" size={13} /></span> Document Engine
            </span>
          </div>
          <div class="cz-dual-engine-box" role="group" aria-label="Document engine selection">
            <button
              type="button"
              class="cz-engine-toggle {selectedEngine === 'office-wasm' ? 'is-selected' : ''}"
              aria-pressed={selectedEngine === 'office-wasm'}
              onclick={() => {
                if (!isOfficeWasmAvailable()) {
                  toast("WebAssembly is unavailable in this runtime. Using Fast Vector Native.", "info");
                  return;
                }
                selectedEngine = 'office-wasm';
                invalidateResults();
              }}
            >
              <div class="cz-engine-head">
                <span class="cz-engine-icon"><MacIcon name="docs" size={14} /></span>
                <span class="cz-engine-name">Typst Office WASM</span>
                <span class="cz-engine-chip">{isOfficeWasmAvailable() ? "~16.7MB" : "Unavailable"}</span>
              </div>
              <div class="cz-engine-desc">Pure-Rust Typst &bull; High Fidelity &bull; Worker WASM</div>
            </button>

            <button
              type="button"
              class="cz-engine-toggle {selectedEngine === 'vector-native' ? 'is-selected' : ''}"
              aria-pressed={selectedEngine === 'vector-native'}
              onclick={() => {
                selectedEngine = 'vector-native';
                invalidateResults();
              }}
            >
              <div class="cz-engine-head">
                <span class="cz-engine-icon"><MacIcon name="zap" size={14} /></span>
                <span class="cz-engine-name">Fast Vector Native</span>
                <span class="cz-engine-chip">Zero-WASM</span>
              </div>
              <div class="cz-engine-desc">Instant startup &bull; Selectable PDF &bull; Low RAM</div>
            </button>
          </div>

          {#if selectedEngine === 'office-wasm' && isOfficeWasmAvailable()}
            <div class="cz-engine-warning">
              Self-hosted Rust/Typst WASM (~16.7 MB gzipped, cached locally) running in a Web Worker when available, with main-thread fallback if workers are unavailable. 100% offline-capable.
            </div>
          {/if}
        </div>
      {:else if activeCat === "image"}
        <div class="cz-mac-inspector-group">
          <div class="cz-mac-prop-row">
            <span class="cz-mac-prop-label">
              <span class="cz-sf-icon"><MacIcon name="sliders" size={13} /></span> Mode
            </span>
            <div class="cz-segmented-track cz-segmented-mini" role="group" aria-label="Sidebar image compression mode">
              <button
                type="button"
                class="cz-segmented-item {convertImageMode === 'quality' ? 'is-active' : ''}"
                aria-pressed={convertImageMode === 'quality'}
                onclick={() => {
                  convertImageMode = "quality";
                  invalidateResults();
                  saveConvertProfile();
                }}
              >
                Quality
              </button>
              <button
                type="button"
                class="cz-segmented-item {convertImageMode === 'targetSize' ? 'is-active' : ''}"
                aria-pressed={convertImageMode === 'targetSize'}
                onclick={() => {
                  convertImageMode = "targetSize";
                  invalidateResults();
                  saveConvertProfile();
                }}
              >
                Target KB
              </button>
            </div>
          </div>

          {#if convertImageMode === "targetSize"}
            <div class="cz-mac-prop-row">
              <label class="cz-mac-prop-label" for="side-conv-target-kb">
                <span class="cz-sf-icon"><MacIcon name="hard-drive" size={13} /></span> Max KB
              </label>
              <input
                id="side-conv-target-kb"
                type="number"
                min="10"
                step="10"
                class="cz-select-pill"
                style="width:92px;"
                bind:value={convertTargetSizeKB}
                onchange={() => {
                  convertTargetSizeKB = Math.max(10, Math.round(Number(convertTargetSizeKB) || 200));
                  invalidateResults();
                  saveConvertProfile();
                }}
              />
            </div>
          {:else}
            <div class="cz-mac-prop-row">
              <label class="cz-mac-prop-label" for="side-conv-quality">
                <span class="cz-sf-icon"><MacIcon name="sparkles" size={13} /></span> Quality ({convertQuality}%)
              </label>
              <input
                id="side-conv-quality"
                type="range"
                min="20"
                max="100"
                step="1"
                class="cz-range"
                style="max-width:128px;"
                bind:value={convertQuality}
                onchange={() => {
                  invalidateResults();
                  saveConvertProfile();
                }}
              />
            </div>
          {/if}

          <div class="cz-mac-prop-row">
            <label class="cz-mac-prop-label" for="side-conv-dim">
              <span class="cz-sf-icon"><MacIcon name="monitor" size={13} /></span> Max Dim
            </label>
            <select
              id="side-conv-dim"
              class="cz-select-pill"
              bind:value={convertMaxDim}
              onchange={() => {
                invalidateResults();
                saveConvertProfile();
              }}
            >
              <option value={0}>Uncapped</option>
              <option value={3840}>Cap 4K (3840px)</option>
              <option value={1920}>Cap Full HD (1920px)</option>
              <option value={1280}>Cap HD (1280px)</option>
            </select>
          </div>

          <div class="cz-mac-prop-row">
            <label class="cz-mac-prop-label" for="side-conv-enc">
              <span class="cz-sf-icon"><MacIcon name="cpu" size={13} /></span> Encoder
            </label>
            <select
              id="side-conv-enc"
              class="cz-select-pill"
              bind:value={convertImageEncoder}
              onchange={() => {
                invalidateResults();
                saveConvertProfile();
              }}
            >
              <option value="auto">Auto</option>
              <option value="mozjpeg">MozJPEG</option>
              <option value="oxipng">OxiPNG</option>
              <option value="imagequant">Palette PNG</option>
            </select>
          </div>

          <div class="cz-mac-prop-row">
            <label class="cz-mac-prop-label" for="side-conv-kernel">
              <span class="cz-sf-icon"><MacIcon name="image" size={13} /></span> Resample
            </label>
            <select
              id="side-conv-kernel"
              class="cz-select-pill"
              bind:value={convertResampleKernel}
              onchange={() => {
                invalidateResults();
                saveConvertProfile();
              }}
            >
              <option value="auto">Auto (WebGL2/2D)</option>
              <option value="lanczos3">Lanczos 3</option>
              <option value="lanczos2">Lanczos 2</option>
              <option value="mitchell">Mitchell</option>
              <option value="catmull-rom">Catmull-Rom</option>
              <option value="bilinear">Bilinear</option>
              <option value="nearest">Nearest</option>
            </select>
          </div>

          <div class="cz-mac-toggle-row">
            <label class="cz-mac-toggle-label" for="side-conv-linear">
              <span class="cz-sf-icon"><MacIcon name="sun" size={13} /></span>
              <span>Linear-light scaling</span>
            </label>
            <input
              id="side-conv-linear"
              type="checkbox"
              class="cz-mac-switch"
              bind:checked={convertLinearScaling}
              onchange={() => {
                invalidateResults();
                saveConvertProfile();
              }}
            />
          </div>

          {#if targetFormat !== "svg"}
            <div class="cz-mac-toggle-row">
              <label class="cz-mac-toggle-label" for="side-conv-svg">
                <span class="cz-sf-icon"><MacIcon name="image" size={13} /></span>
                <span>Rasterize SVG to {targetFormat.toUpperCase()}</span>
              </label>
              <input
                id="side-conv-svg"
                type="checkbox"
                class="cz-mac-switch"
                bind:checked={convertRasterizeSvg}
                onchange={() => {
                  invalidateResults();
                  saveConvertProfile();
                }}
              />
            </div>
          {/if}

          <div class="cz-mac-prop-info">
            Re-encoding strips EXIF/GPS metadata. Output respects max dimension ceiling (never upscaled).
          </div>
        </div>
      {:else}
        <div class="cz-mac-prop-info">
          Optimal preset automatically tuned for {CATS[activeCat].label} output.
        </div>
      {/if}
    </div>

    <!-- Quick PDF to Markdown shortcut -->
    <div class="cz-sidebar-card">
      <div class="cz-sidebar-header">
        <div class="cz-mac-header-title">
          <span class="cz-mac-apple-icon"><MacIcon name="markdown" size={15} /></span>
          <span class="cz-sidebar-title">PDF to Markdown</span>
        </div>
      </div>
      <p class="cz-sidebar-meta">
        Extract column-aware text, tables, formulas, and visual figures into a clean Markdown ZIP bundle.
      </p>
      <button
        type="button"
        class="cz-btn cz-btn-secondary cz-btn-sm cz-btn-pill"
        onclick={() => navigate("convert/pdf-markdown")}
      >
        <MacIcon name="markdown" size={13} />
        Open PDF to Markdown
      </button>
    </div>

    <!-- Engine Diagnostics -->
    <div class="cz-sidebar-card">
      <div class="cz-sidebar-header">
        <div class="cz-mac-header-title">
          <span class="cz-mac-apple-icon"><MacIcon name="cpu" size={15} /></span>
          <span class="cz-sidebar-title">Active Engines</span>
        </div>
        <span class="cz-tier-tag">{platform?.tier ?? "balanced"}</span>
      </div>
      <div class="cz-sidebar-meta">
        <div>Video: {platform?.webCodecs ? "WebCodecs + Mediabunny" : "FFmpeg.wasm"}</div>
        <div>Images: {platform?.webgl2 ? "WebGL2 + Canvas2D" : "Canvas2D"}</div>
      </div>
      <div style="margin-top:0.5rem;">
        <ConcurrencyControl compact />
      </div>
    </div>
  </aside>

  <ImageCompareModal
    entry={compareEntry}
    returnFocusTo={compareTrigger}
    onClose={() => {
      compareEntry = null;
      compareTrigger = null;
    }}
    onDownload={(entry) => {
      const match = convertedResults.find((r) => r.fileId === entry.id);
      if (match) {
        downloadItem(match);
      } else if (entry.compressedBlob) {
        downloadItem({ name: entry.name, blob: entry.compressedBlob });
      }
    }}
  />
</div>

<style>
  .cz-apple-workbench {
    width: 100%;
    max-width: var(--cz-workspace-max-w, 1200px);
    margin: 0 auto;
    padding: 2rem 1.5rem 4rem;
    display: grid;
    grid-template-columns: minmax(0, 1fr) 320px;
    gap: 1.5rem;
    align-items: start;
  }
  .cz-apple-workbench > :global(.cz-hub-banner) {
    grid-column: 1 / -1;
    min-width: 0;
    max-width: 100%;
  }
  .cz-card-main {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
    min-width: 0;
  }

  /* Tool-First Landing Layout */
  .cz-convert-landing {
    display: flex;
    flex-direction: column;
    gap: 2rem;
    width: 100%;
  }

  .cz-convert-landing-header {
    text-align: center;
    max-width: 680px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.6rem;
  }

  .cz-convert-landing-title {
    margin: 0;
    font-family: var(--display, var(--sans));
    font-size: 1.75rem;
    font-weight: 800;
    color: var(--text);
    letter-spacing: -0.025em;
    line-height: 1.2;
  }

  .cz-convert-landing-sub {
    margin: 0;
    font-size: 0.92rem;
    color: var(--text-3);
    line-height: 1.5;
  }

  .cz-convert-sections {
    display: flex;
    flex-direction: column;
    gap: 1.75rem;
    width: 100%;
  }

  .cz-convert-active-box {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--r-xl, 24px);
    padding: 1.25rem;
    box-shadow: var(--shadow-sm);
    margin-top: 0.5rem;
  }

  .cz-convert-active-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 1rem;
    padding: 0.85rem 1rem;
    background: var(--surface2);
    border: 1px solid var(--border);
    border-radius: var(--r, 16px);
  }

  .cz-suite-badge-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.25rem 0.75rem;
    border-radius: 100px;
    background: var(--surface2);
    border: 1px solid var(--border);
    font-size: 0.78rem;
    font-weight: 600;
    color: var(--text-2);
  }

  .cz-suite-target-info {
    display: flex;
    align-items: center;
    gap: 0.85rem;
    min-width: 0;
  }

  .cz-suite-target-text {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    min-width: 0;
  }

  .cz-suite-target-label {
    font-size: 0.88rem;
    color: var(--text);
  }

  .cz-suite-target-label strong {
    color: var(--accent);
    font-weight: 700;
  }

  .cz-suite-target-desc {
    font-size: 0.78rem;
    color: var(--text-3);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .cz-active-convert-flow {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
    width: 100%;
  }

  .cz-active-flow-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.65rem 1rem;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--r, 16px);
    box-shadow: var(--shadow-sm);
  }

  .cz-active-cat-pill {
    display: flex;
    align-items: center;
    gap: 0.6rem;
  }

  .cz-active-cat-name {
    font-size: 0.92rem;
    font-weight: 700;
    color: var(--text);
  }

  .cz-active-target-badge {
    padding: 0.16rem 0.52rem;
    font-size: 0.7rem;
    font-weight: 600;
    border-radius: 6px;
    background: var(--accent-soft, rgba(16, 185, 129, 0.1));
    color: var(--accent-ink, var(--accent));
    border: 1px solid color-mix(in oklab, var(--accent) 24%, transparent);
  }
  .cz-card-side {
    display: flex;
    flex-direction: column;
    gap: 1.15rem;
    min-width: 0;
  }
  .cz-main-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.75rem;
  }
  .cz-main-title {
    font-family: var(--display);
    font-size: 1.45rem;
    font-weight: 700;
    color: var(--text);
  }
  .cz-main-sub {
    font-size: 0.82rem;
    color: var(--text-3);
  }
  .cz-segmented-track {
    display: inline-flex;
    align-items: center;
    background: var(--bg2);
    padding: 3px;
    border-radius: 100px;
    border: 1px solid var(--border);
    gap: 2px;
    flex-wrap: wrap;
    max-width: 100%;
  }
  .cz-segmented-item {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.35rem 0.75rem;
    border-radius: 100px;
    font-size: 0.8rem;
    font-weight: 500;
    color: var(--text-2);
    border: none;
    background: transparent;
    cursor: pointer;
    transition: background var(--t), color var(--t);
    white-space: nowrap;
  }
  .cz-segmented-item:hover {
    color: var(--text);
  }
  .cz-segmented-item.is-active {
    background: var(--surface);
    color: var(--accent);
    font-weight: 600;
    box-shadow: var(--shadow-xs);
  }
  .cz-segmented-mini .cz-segmented-item {
    padding: 0.22rem 0.55rem;
    font-size: 0.74rem;
  }
  .cz-cat-segmented {
    flex-wrap: wrap;
    align-self: flex-start;
    max-width: 100%;
  }
  .cz-options-pill-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.75rem;
    padding: 0.65rem 1rem;
    border: 1px solid var(--border);
    border-radius: var(--r);
    background: var(--surface);
  }
  .cz-opt-group {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.8rem;
    flex-wrap: wrap;
  }
  .cz-opt-label {
    font-weight: 600;
    color: var(--text-2);
  }
  .cz-queue {
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
  }
  .cz-queue-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 0.85rem;
    padding-bottom: 0.4rem;
    border-bottom: 1px solid var(--border);
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .cz-queue-count {
    font-weight: 600;
    color: var(--text);
  }
  .cz-queue-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .cz-inset-table {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .cz-inset-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.65rem 0.9rem;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--r);
    gap: 0.75rem;
    flex-wrap: wrap;
  }
  .cz-inset-row-left {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-width: 0;
    flex: 1 1 200px;
  }
  .cz-file-badge {
    padding: 0.2rem 0.45rem;
    border-radius: var(--r-xs);
    background: var(--surface2);
    border: 1px solid var(--border);
    font-size: 0.7rem;
    font-family: var(--mono);
    font-weight: 700;
    color: var(--text-2);
  }
  .cz-card-meta {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .cz-inset-row-name {
    font-size: 0.86rem;
    font-weight: 600;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .cz-inset-row-meta {
    font-size: 0.76rem;
    font-family: var(--mono);
    color: var(--text-3);
  }
  .cz-inset-row-right {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.6rem;
  }
  .cz-status-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.25rem 0.6rem;
    border-radius: 100px;
    font-size: 0.75rem;
    font-weight: 600;
  }
  .cz-status-pill.is-busy {
    background: var(--accent-soft);
    color: var(--accent);
    border: 1px solid var(--accent-glow);
  }
  .cz-status-pill.is-done {
    background: var(--green-soft);
    color: var(--green);
    border: 1px solid var(--green-border);
  }
  .cz-summary-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.85rem 1rem;
    border-radius: var(--r);
    background: var(--surface);
    border: 1px solid var(--border);
    font-size: 0.85rem;
    color: var(--text-2);
  }
  .cz-btn-download-all {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    background: var(--accent-solid, var(--accent));
    color: var(--accent-solid-fg, var(--accent-fg, #ffffff));
    padding: 0.4rem 0.9rem;
    border-radius: 100px;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
    border: none;
    transition: background var(--t);
  }
  .cz-btn-download-all:hover {
    background: var(--accent-2);
  }
  .cz-btn-pill {
    border-radius: 9999px;
  }
  .cz-icon-btn-download {
    border: 1px solid var(--border);
    background: var(--surface2);
    color: var(--accent);
    cursor: pointer;
    width: 28px;
    height: 28px;
    border-radius: 9999px;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: background var(--t), border-color var(--t), transform var(--t);
  }
  .cz-icon-btn-download:hover {
    background: var(--accent-solid, var(--accent));
    color: var(--accent-solid-fg, var(--accent-fg, #ffffff));
    border-color: var(--accent-solid, var(--accent));
    transform: scale(1.05);
  }
  .cz-sidebar-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    padding: 1.15rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .cz-mac-inspector {
    border: 1px solid var(--border-mid);
    box-shadow: var(--shadow-sm);
  }
  .cz-mac-header-title {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }
  .cz-mac-apple-icon {
    font-size: 1rem;
  }
  .cz-sidebar-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .cz-sidebar-title {
    font-size: 0.85rem;
    font-weight: 700;
    color: var(--text);
  }
  .cz-tier-tag {
    font-size: 0.68rem;
    text-transform: uppercase;
    font-weight: 700;
    font-family: var(--mono);
    padding: 0.15rem 0.45rem;
    border-radius: 9999px;
    background: var(--accent-soft);
    color: var(--accent);
    border: 1px solid var(--accent-glow);
  }
  .cz-mac-inspector-group {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .cz-mac-prop-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    min-width: 0;
  }
  .cz-mac-prop-label {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.8rem;
    font-weight: 500;
    color: var(--text-2);
    min-width: 0;
  }
  .cz-sf-icon {
    font-size: 0.85rem;
  }
  .cz-select-pill {
    border: 1px solid var(--border);
    background: var(--surface2);
    color: var(--text);
    border-radius: 100px;
    padding: 0.25rem 0.65rem;
    font-size: 0.76rem;
    outline: none;
    max-width: 100%;
    min-width: 0;
  }
  .cz-select-pill:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .cz-mac-toggle-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.25rem 0;
  }
  .cz-mac-toggle-label {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.8rem;
    font-weight: 500;
    color: var(--text-2);
    cursor: pointer;
  }
  .cz-mac-switch {
    appearance: none;
    -webkit-appearance: none;
    width: 36px;
    height: 20px;
    background: var(--bg3);
    border-radius: 20px;
    position: relative;
    cursor: pointer;
    outline: none;
    border: 1px solid var(--border);
    transition: background 0.2s var(--ease), border-color 0.2s var(--ease);
  }
  .cz-mac-switch::before {
    content: "";
    position: absolute;
    top: 2px;
    left: 2px;
    width: 14px;
    height: 14px;
    background: #fff;
    border-radius: 50%;
    transition: transform 0.2s var(--spring);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
  }
  .cz-mac-switch:checked {
    background: var(--accent);
    border-color: var(--accent);
  }
  .cz-mac-switch:checked::before {
    transform: translateX(16px);
  }
  .cz-mac-prop-info {
    font-size: 0.8rem;
    color: var(--text-3);
    line-height: 1.4;
  }
  .cz-sidebar-meta {
    font-size: 0.78rem;
    color: var(--text-3);
    line-height: 1.5;
  }
  .cz-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 0.82rem;
    font-weight: 600;
    padding: 0.45rem 0.95rem;
    border-radius: var(--r-md, 8px);
    cursor: pointer;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05);
    outline: none;
    user-select: none;
    -webkit-user-select: none;
    transition:
      background-color 0.16s ease,
      border-color 0.16s ease,
      box-shadow 0.16s ease,
      color 0.16s ease,
      transform 0.16s ease;
  }
  .cz-btn-primary {
    background: var(--accent-solid, var(--accent));
    color: var(--accent-solid-fg, var(--accent-fg, #ffffff));
    border: 1px solid var(--accent-solid, var(--accent));
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.15);
  }
  .cz-btn-primary:hover:not(:disabled) {
    box-shadow: 0 0 10px var(--accent-glow), 0 3px 8px rgba(0, 0, 0, 0.15);
    transform: translateY(-1px);
  }
  .cz-btn:active:not(:disabled) {
    transform: scale(0.97);
  }

  /* Rectangular Collapsible Advanced Options Drawer */
  .cz-advanced-drawer {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--r-md, 8px);
    overflow: hidden;
    margin-bottom: 1.25rem;
    box-shadow: var(--shadow-sm);
    transition: border-color var(--t), box-shadow var(--t);
  }
  .cz-advanced-drawer.is-open {
    border-color: var(--brand);
    box-shadow: 0 0 0 1px var(--brand-glow), var(--shadow-sm);
  }
  .cz-advanced-drawer-toggle {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.65rem 1rem;
    background: var(--surface2);
    border: none;
    cursor: pointer;
    color: var(--text);
    font-size: 0.82rem;
    text-align: left;
    transition: background-color var(--t);
  }
  .cz-advanced-drawer-toggle:hover {
    background: var(--surface3, var(--surface2));
  }
  .cz-drawer-title {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-weight: 600;
    color: var(--text);
  }
  .cz-drawer-summary {
    font-size: 0.75rem;
    color: var(--text-3);
    font-weight: 500;
  }
  .cz-drawer-chevron {
    display: flex;
    align-items: center;
    transition: transform var(--t);
    color: var(--text-3);
  }
  .cz-drawer-chevron.is-rotated {
    transform: rotate(180deg);
  }
  .cz-advanced-drawer-body {
    padding: 1rem 1.25rem;
    border-top: 1px solid var(--border);
    background: var(--surface);
  }
  .cz-drawer-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr));
    gap: 1.25rem;
    align-items: center;
  }
  .cz-drawer-field {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }
  .cz-drawer-field label {
    font-size: 0.78rem;
    font-weight: 600;
    color: var(--text-2);
  }
  .cz-range {
    width: 100%;
    accent-color: var(--brand);
    cursor: pointer;
  }
  .cz-select-sm {
    padding: 0.45rem 0.65rem;
    font-size: 0.8rem;
    border-radius: var(--r-sm);
    background: var(--surface2);
    border: 1px solid var(--border);
    color: var(--text);
    outline: none;
  }
  .cz-drawer-footer {
    margin-top: 0.75rem;
    padding-top: 0.5rem;
    border-top: 1px solid var(--border);
    color: var(--text-3);
    font-size: 0.72rem;
  }
  .cz-btn-secondary {
    background: var(--surface2);
    color: var(--text);
    border: 1px solid var(--border);
  }
  .cz-btn-secondary:hover {
    background: var(--bg2);
  }
  .cz-btn-ghost {
    background: transparent;
    color: var(--text-3);
    border: 1px solid var(--border);
  }
  .cz-btn-ghost:hover:not(:disabled) {
    color: var(--text);
    background: var(--surface2);
  }

  .cz-dual-engine-box {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    margin-top: 0.25rem;
  }
  .cz-engine-toggle {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    padding: 0.6rem 0.75rem;
    background: var(--surface2);
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    cursor: pointer;
    text-align: left;
    transition: border-color var(--t), background var(--t), box-shadow var(--t);
  }
  .cz-engine-toggle:hover {
    border-color: var(--accent);
    background: var(--bg2);
  }
  .cz-engine-toggle.is-selected {
    border-color: var(--accent);
    background: var(--accent-soft);
    box-shadow: 0 0 0 1px var(--accent);
  }
  .cz-engine-head {
    display: flex;
    align-items: center;
    gap: 0.45rem;
  }
  .cz-engine-icon {
    font-size: 0.95rem;
  }
  .cz-engine-name {
    font-size: 0.8rem;
    font-weight: 600;
    color: var(--text);
  }
  .cz-engine-chip {
    font-size: 0.65rem;
    font-weight: 700;
    padding: 0.1rem 0.35rem;
    border-radius: 4px;
    background: var(--highlight-bg, var(--accent-soft));
    color: var(--highlight-fg, var(--accent-ink));
    border: 1px solid var(--highlight-border, var(--accent));
    margin-left: auto;
  }
  .cz-engine-desc {
    font-size: 0.7rem;
    color: var(--text-3);
    line-height: 1.3;
  }
  .cz-engine-warning {
    font-size: 0.72rem;
    color: #eab308;
    background: rgba(234, 179, 8, 0.1);
    border: 1px solid rgba(234, 179, 8, 0.25);
    padding: 0.5rem 0.65rem;
    border-radius: var(--r-sm);
    line-height: 1.4;
  }

  @media (max-width: 960px) {
    .cz-apple-workbench {
      grid-template-columns: minmax(0, 1fr);
      padding: 1rem 0.85rem 2.5rem;
    }
  }

  @media (max-width: 768px) {
    .cz-convert-landing {
      gap: 1.25rem;
    }
    .cz-convert-landing-title {
      font-size: 1.4rem;
    }
    .cz-cat-segmented {
      display: flex;
      flex-wrap: wrap;
      overflow-x: visible;
      width: 100%;
      max-width: 100%;
      border-radius: var(--r-sm);
    }
    .cz-cat-segmented .cz-segmented-item {
      flex: 1 1 95px;
      min-height: 40px;
      justify-content: center;
      white-space: normal;
      text-align: center;
    }
    .cz-convert-active-box {
      padding: 0.85rem;
      border-radius: var(--r-lg, 18px);
    }
    .cz-convert-active-header {
      flex-direction: column;
      align-items: stretch;
      gap: 0.75rem;
      padding: 0.75rem;
    }
    .cz-suite-target-desc {
      white-space: normal;
      line-height: 1.35;
    }
    .cz-options-pill-bar {
      width: 100%;
      box-sizing: border-box;
      padding: 0.55rem 0.7rem;
    }
    .cz-opt-group {
      width: 100%;
      flex-direction: column;
      align-items: stretch;
    }
    .cz-options-pill-bar .cz-segmented-track {
      width: 100%;
      display: flex;
      flex-wrap: wrap;
      border-radius: var(--r-sm);
    }
    .cz-options-pill-bar .cz-segmented-item {
      flex: 1 1 110px;
      min-height: 36px;
      justify-content: center;
      text-align: center;
      white-space: normal;
      line-height: 1.2;
    }
    .cz-select-pill {
      font-size: 16px;
      min-height: 38px;
    }
    .cz-mac-switch {
      width: 42px;
      height: 24px;
    }
    .cz-mac-switch::before {
      width: 18px;
      height: 18px;
    }
    .cz-mac-switch:checked::before {
      transform: translateX(18px);
    }
    .cz-advanced-drawer-toggle {
      flex-wrap: wrap;
      gap: 0.35rem;
      padding: 0.7rem 0.85rem;
    }
    .cz-drawer-summary {
      order: 3;
      flex-basis: 100%;
      font-size: 0.72rem;
    }
  }

  .cz-status-pill.is-error {
    background: color-mix(in srgb, #ef4444 14%, transparent);
    color: #dc2626;
    border-color: color-mix(in srgb, #ef4444 30%, transparent);
  }

  .cz-delta-tag {
    font-weight: 700;
    opacity: 0.9;
  }

  .cz-card-error-msg {
    display: block;
    font-size: 0.74rem;
    color: #dc2626;
    margin-top: 0.15rem;
    word-break: break-word;
  }

  .cz-hint {
    font-size: 0.74rem;
    color: var(--text-3);
    min-width: 0;
    max-width: 100%;
    overflow-wrap: anywhere;
  }
</style>
