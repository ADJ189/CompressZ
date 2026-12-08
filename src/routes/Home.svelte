<script lang="ts">
  import { onMount } from "svelte";
  import { navigate } from "../router";
  import { mountWorkbench, matchesWorkbenchTool } from "../lib/workbench";
  import { getWorkflowInsights, type WorkflowInsight } from "../lib/aiOrganizer";
  import MacIcon from "../components/MacIcon.svelte";
  import UniversalUpload from "../components/UniversalUpload.svelte";

  let rootEl: HTMLElement;
  let activeCategory = $state<
    "all" | "compress" | "pdf" | "convert" | "archives" | "ai"
  >("all");
  let searchQuery = $state("");
  let catTabEls = $state<Array<HTMLButtonElement | undefined>>([]);

  const CATEGORIES = [
    { id: "all", label: "All Tools" },
    { id: "compress", label: "Compress" },
    { id: "pdf", label: "PDF Suite" },
    { id: "convert", label: "Convert" },
    { id: "archives", label: "Archives & Vault" },
    { id: "ai", label: "AI & Docs" },
  ] as const;

  function setCategory(next: typeof activeCategory) {
    activeCategory = next;
  }

  function handleCatTabKeydown(e: KeyboardEvent, idx: number) {
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % CATEGORIES.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + CATEGORIES.length) % CATEGORIES.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = CATEGORIES.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    setCategory(CATEGORIES[nextIdx].id);
    catTabEls[nextIdx]?.focus();
  }

  let insights = $state<WorkflowInsight>(getWorkflowInsights());

  onMount(() => {
    insights = getWorkflowInsights();
    if (rootEl) {
      return mountWorkbench(rootEl);
    }
  });

  function handleNav(route: string, e: MouseEvent) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(route);
  }

  function scrollToHowItWorks() {
    const el = document.getElementById("how-it-works");
    if (el) {
      el.scrollIntoView({ behavior: "smooth" });
    }
  }

  interface HomeToolCard {
    id: string;
    category: "compress" | "pdf" | "convert" | "archives" | "ai";
    route: string;
    icon: string;
    iconName: string;
    name: string;
    desc: string;
    tags: string[];
    keywords: string;
  }

  const TOOLS: HomeToolCard[] = [
    {
      id: "images",
      category: "compress",
      route: "compress/images",
      icon: "🖼️",
      iconName: "image",
      name: "Compress Images",
      desc: "WebGL2-assisted encoding via OffscreenCanvas. Binary search for target KB sizes with SSIM quality guard.",
      tags: ["WebP · AVIF · JPEG", "SSIM Guard"],
      keywords: "image photo jpg jpeg png webp avif heic compress quality reduce shrink ssim target size",
    },
    {
      id: "svg-opt",
      category: "compress",
      route: "compress/images?mode=svg",
      icon: "✨",
      iconName: "svg",
      name: "Optimize SVG",
      desc: "Clean and minify SVG vectors in pure TypeScript — strips scripts, editor metadata, and compacts paths.",
      tags: ["Vector Minify", "Script Strip"],
      keywords: "svg vector optimize minify path xml sanitize graphic compress",
    },
    {
      id: "pdf",
      category: "compress",
      route: "compress/pdf",
      icon: "📄",
      iconName: "pdf",
      name: "Compress PDF",
      desc: "Structural image resampling — text and vectors untouched. Compress to exact MB or KB target.",
      tags: ["Structural", "Target Size"],
      keywords: "pdf document shrink compress clean fonts downscale dpi structural pdf-lib target size",
    },
    {
      id: "video",
      category: "compress",
      route: "compress/video",
      icon: "🎬",
      iconName: "video",
      name: "Compress Video",
      desc: "WebCodecs + Mediabunny fast path and FFmpeg.wasm MT for H.264, H.265, VP9, and AV1.",
      tags: ["WebCodecs", "FFmpeg MT"],
      keywords: "video mp4 webm h264 h265 av1 aomedia vp9 webcodecs mediabunny ffmpeg target bitrate",
    },
    {
      id: "audio",
      category: "compress",
      route: "compress/audio",
      icon: "🎵",
      iconName: "audio",
      name: "Compress Audio",
      desc: "FFmpeg.wasm encodes MP3, AAC, OGG, Opus, FLAC, and WAV with sample-rate & bitrate controls.",
      tags: ["FFmpeg", "6 Formats"],
      keywords: "audio mp3 aac opus flac ogg wav normalize bitrate sample rate transcode ffmpeg",
    },
    {
      id: "gif",
      category: "compress",
      route: "compress/gif",
      icon: "🎞️",
      iconName: "gif",
      name: "Compress GIF",
      desc: "Two-pass palettegen + paletteuse Bayer dithering or high-efficiency GIF to WebM VP9 conversion.",
      tags: ["Two-Pass Bayer", "WebM Export"],
      keywords: "gif webm vp9 palettegen animation motion ffmpeg bayer",
    },
    {
      id: "pdf-suite",
      category: "pdf",
      route: "pdf",
      icon: "🛠️",
      iconName: "studio",
      name: "PDF Suite & Studio",
      desc: "Annotate, ink-draw, fill forms, sign documents, watermark, and crop PDF pages locally.",
      tags: ["Edit & Annotate", "Fill & Sign"],
      keywords: "pdf suite studio edit annotate watermark crop forms sign draw",
    },
    {
      id: "pdf-split",
      category: "pdf",
      route: "pdf/split",
      icon: "✂️",
      iconName: "split",
      name: "Split & Organize PDF",
      desc: "Extract page ranges, burst to ZIP, remove pages, reorder visuals, add page numbers, or N-Up print.",
      tags: ["Split & N-Up", "Organize"],
      keywords: "split remove pages organize rotate reorder nup multi-page bates page numbers",
    },
    {
      id: "merge",
      category: "pdf",
      route: "compress/merge-pdf",
      icon: "🧷",
      iconName: "merge",
      name: "Merge PDF",
      desc: "Combine multiple PDFs into one in any order — pages copied directly, nothing rasterised.",
      tags: ["Vector Native", "Reorderable"],
      keywords: "merge pdf combine join concatenate append reorder pages vector pdf-lib preview",
    },
    {
      id: "pdf-protect",
      category: "pdf",
      route: "pdf/protect",
      icon: "🛡️",
      iconName: "security",
      name: "Protect & Redact PDF",
      desc: "AES-256 QPDF encryption/decryption, permanent visual redaction, and metadata sanitization.",
      tags: ["AES-256 QPDF", "Redact"],
      keywords: "protect password encrypt decrypt redact metadata privacy qpdf security",
    },
    {
      id: "repair",
      category: "pdf",
      route: "pdf/repair",
      icon: "🩹",
      iconName: "repair",
      name: "Repair File (PDF & MP4)",
      desc: "Rebuild broken PDF xref tables via QPDF salvage and inspect damaged MP4 MOOV headers.",
      tags: ["XREF Salvage", "MP4 Atoms"],
      keywords: "repair corrupt broken pdf xref mp4 moov atom header fix salvage",
    },
    {
      id: "convert",
      category: "convert",
      route: "convert",
      icon: "🔁",
      iconName: "convert",
      name: "Universal Media Converter",
      desc: "Convert MP4/WebM/MKV/MOV video (H.264, H.265, VP9), audio formats, and WebP/AVIF/PNG/JPEG.",
      tags: ["WebCodecs · FFmpeg", "Video · Audio · Img"],
      keywords: "convert video audio images h264 h265 vp9 mp4 webm mkv mov transcode",
    },
    {
      id: "convert-pdf-office",
      category: "convert",
      route: "convert?type=pdf-word",
      icon: "📊",
      iconName: "word",
      name: "PDF to Word, Excel & PPT",
      desc: "Export PDF text and tables into editable DOCX, XLSX spreadsheets, PPTX slides, or page images.",
      tags: ["DOCX · XLSX", "PPTX · PNG"],
      keywords: "pdf word docx excel xlsx powerpoint pptx images export convert office",
    },
    {
      id: "convert-office-pdf",
      category: "convert",
      route: "convert?type=office-pdf",
      icon: "📈",
      iconName: "excel",
      name: "Office, Excel & HTML to PDF",
      desc: "Convert Word DOCX, PowerPoint PPTX, Excel XLSX (or clean CSV), and HTML pages to PDF.",
      tags: ["DOCX · HTML", "XLSX to CSV"],
      keywords: "office docx pptx xlsx csv html web pdf convert spreadsheet table",
    },
    {
      id: "images-to-pdf",
      category: "convert",
      route: "compress/images-to-pdf",
      icon: "🧩",
      iconName: "image",
      name: "Images to PDF",
      desc: "Compile photos or screenshots into one PDF with custom page size and optional local AI label sorting.",
      tags: ["Image Sequence", "AI Sort"],
      keywords: "images to pdf photo jpg png sequence pages sheet album pdf-lib reorderable ai",
    },
    {
      id: "pdf-markdown",
      category: "convert",
      route: "convert/pdf-markdown",
      icon: "📝",
      iconName: "markdown",
      name: "PDF to Markdown",
      desc: "Column-aware reading order parser exporting pure Markdown, GFM pipe tables, LaTeX math, or ZIP.",
      tags: ["Markdown", "Tables & Math"],
      keywords: "pdf markdown convert export extract tables text layout math zip bundle",
    },
    {
      id: "archives",
      category: "archives",
      route: "tools/archives",
      icon: "📦",
      iconName: "archive",
      name: "Archives & 7-Zip",
      desc: "Create & extract ZIP (Zip64), 7-Zip (.7z AES-256), TAR, TAR.GZ & GZ with optional SHA-256 manifests and PAR2 recovery.",
      tags: ["ZIP · 7z · PAR2", "SHA-256 & Recovery"],
      keywords: "archive zip zip64 7z 7zip tar tgz targz gz gzip par2 parity recovery checksum sha256",
    },
    {
      id: "vault",
      category: "archives",
      route: "tools/vault",
      icon: "🔒",
      iconName: "security",
      name: "Encrypted Vault (.cz26)",
      desc: "Zero-knowledge Argon2id + AES-256-GCM / XChaCha20-Poly1305 encryption with optional hidden filenames and Reed-Solomon FEC.",
      tags: ["Argon2id + 256-Bit", "Self-Healing FEC"],
      keywords: "vault encrypt decrypt aes256 xchacha20 argon2id password cz26 cz25 reed-solomon security privacy",
    },
    {
      id: "ocr",
      category: "ai",
      route: "compress/ocr",
      icon: "🔍",
      iconName: "ocr",
      name: "Searchable PDF OCR",
      desc: "Turn scanned PDFs and images into searchable PDFs with Tesseract.js LSTM neural engine in WASM.",
      tags: ["Tesseract 5", "Searchable PDF"],
      keywords: "ocr pdf searchable tesseract scanned text document extract wasm",
    },
    {
      id: "handwriting",
      category: "ai",
      route: "compress/ocr?profile=handwriting",
      icon: "✍️",
      iconName: "studio",
      name: "Handwriting Recognition",
      desc: "Dedicated English handwriting line segmentation & neural transcription running on-device.",
      tags: ["English Script", "Line Segments"],
      keywords: "handwriting cursive notes paper pen ink neural transcribe",
    },
    {
      id: "exif",
      category: "compress",
      route: "image/exif",
      icon: "🏷️",
      iconName: "metadata",
      name: "EXIF & Metadata Lab",
      desc: "Inspect EXIF/GPS/XMP tags, edit JPEG metadata, or strip privacy identifiers losslessly without re-encoding pixels.",
      tags: ["Lossless Strip", "GPS Check"],
      keywords: "exif gps metadata iptc xmp strip privacy jpeg png webp lossless tag editor",
    },
    {
      id: "compare",
      category: "compress",
      route: "tools/compare",
      icon: "⚖️",
      iconName: "compare",
      name: "Image Compare Pro",
      desc: "Compare two images via split slider, toggle tap, onion-skin, side-by-side, or pixel diff with SSIM, PSNR & MAE.",
      tags: ["SSIM · PSNR", "Pixel Diff"],
      keywords: "compare diff ssim psnr mae rmse side by side slider overlay quality",
    },
    {
      id: "barcodes",
      category: "archives",
      route: "tools/barcodes",
      icon: "📱",
      iconName: "qr",
      name: "QR & Barcode Studio",
      desc: "Generate vector SVG/PNG codes across 13 symbologies (QR, Aztec, DataMatrix, EAN, Code128) or scan dropped images offline.",
      tags: ["13 Formats", "SVG & PNG"],
      keywords: "qr barcode scanner generator wifi vcard ean13 code128 datamatrix aztec pdf417 svg",
    },
    {
      id: "utilities",
      category: "archives",
      route: "tools/utilities",
      icon: "🧰",
      iconName: "tools",
      name: "Batch Rename, Hash & Base64",
      desc: "Pattern-based batch file renamer, multi-algorithm checksum verifier (SHA-256, BLAKE3, MD5, CRC-32), and Base64 tool.",
      tags: ["Rename · Hash", "Base64 URI"],
      keywords: "rename pattern checksum hash sha256 blake3 md5 crc32 base64 data uri",
    },
    {
      id: "image-studio",
      category: "compress",
      route: "studio/image",
      icon: "🎛️",
      iconName: "studio",
      name: "Image Studio Pro",
      desc: "Non-destructive GPU filters, .cube 3D LUTs, Tone Curves, custom GLSL shaders, 14 dithers, ASCII art, masks & steganography.",
      tags: ["WebGL2 · LUT", "Filters & Stego"],
      keywords: "filter lut cube tone curve shader glsl dither ascii perspective crop watermark steganography",
    },
    {
      id: "layout-lab",
      category: "compress",
      route: "studio/batch",
      icon: "🧩",
      iconName: "tools",
      name: "Collage, Stitch & Layout Lab",
      desc: "Create multi-photo collages, horizontal/vertical/grid stitches, code snippet social cards, 61 social presets & duplicate scans.",
      tags: ["61 Presets", "Collage & Dupes"],
      keywords: "collage stitch social preset instagram youtube code card snippet dhash duplicate finder",
    },
    {
      id: "color-vector",
      category: "compress",
      route: "tools/color",
      icon: "🎨",
      iconName: "svg",
      name: "Color, Palettes & SVG Tracer",
      desc: "OKLCH/WCAG/APCA color converter, 42 palette exporters (.ase, .aco, .gpl, CSS, Swift, Kotlin), scopes, fractals & SVG tracer.",
      tags: ["42 Palettes", "Raster → SVG"],
      keywords: "color oklch contrast wcag apca palette ase aco gpl tailwind histogram fractal raster svg trace",
    },
    {
      id: "ai-vision",
      category: "ai",
      route: "ai/images",
      icon: "🤖",
      iconName: "ocr",
      name: "AI Vision, Doc Scan & Heal",
      desc: "Instant 0 MB document perspective flatten & spot-heal inpainting plus local WebGPU/WASM background removal, depth bokeh & 2x upscale.",
      tags: ["0 MB Scan/Heal", "WebGPU Vision"],
      keywords: "ai background remove rmbg depth bokeh upscale super resolution sam spot heal inpaint document scanner privacy redact",
    },
  ];

  const visibleTools = $derived(
    TOOLS.filter((tool) =>
      matchesWorkbenchTool(tool.category, activeCategory, tool.name, tool.keywords, searchQuery),
    ),
  );
  const visibleToolIds = $derived(new Set(visibleTools.map((tool) => tool.id)));
</script>

<div class="home-wrap page-enter cz-workbench" bind:this={rootEl}>
  <div id="wb-queue" style="display: none;">Idle — nothing is being processed</div>

  <div class="home-hero">
    <div class="home-eyebrow">
      <span class="ey-pill">New</span>
      Client-side · Zero uploads · WASM & WebCodecs accelerated
    </div>

    <h1 class="home-title">
      <span class="ht-plain">Compress anything.</span>
      <span class="ht-grad">Stay private.</span>
    </h1>

    <p class="home-sub">
      Compress images, PDFs, video, audio, and GIFs — and extract structured documents to Markdown — entirely in your browser. Nothing leaves your device, ever.
    </p>

    <div class="home-actions">
      <a
        href="/compress/images"
        class="btn-primary"
        onclick={(e) => handleNav("compress/images", e)}
      >
        <span>Start compressing</span>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M5 12h14M12 5l7 7-7 7"/>
        </svg>
      </a>
      <UniversalUpload label="Drop or Pick Any File" />
      <button
        type="button"
        class="btn-ghost"
        onclick={scrollToHowItWorks}
      >
        How it works
      </button>
    </div>

    <div class="trust-row">
      <div class="trust-chip">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12"/>
        </svg>
        No uploads
      </div>
      <div class="trust-chip">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12"/>
        </svg>
        No accounts
      </div>
      <div class="trust-chip">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12"/>
        </svg>
        No tracking
      </div>
      <div class="trust-chip">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12"/>
        </svg>
        Open source
      </div>
    </div>
  </div>

  <div id="wb-pinned" class="cz-wb-pinned" style="display: flex; gap: 0.5rem; flex-wrap: wrap;"></div>

  {#if insights.frequentTools.length > 0 || insights.nextToolSuggestions.length > 0}
    <div class="cz-ai-habits-bar" role="region" aria-label="Frequent and recommended workflows">
      {#if insights.frequentTools.length > 0}
        <div class="cz-ai-habits-group">
          <span class="cz-ai-habits-label">Frequent:</span>
          {#each insights.frequentTools.slice(0, 4) as item}
            <button
              type="button"
              class="cz-habit-chip"
              onclick={() => navigate(item.route.replace(/^\//, ""))}
            >
              <span>{item.route.replace(/^\//, "")}</span>
              <span class="cz-habit-count">×{item.count}</span>
            </button>
          {/each}
        </div>
      {/if}
      {#if insights.nextToolSuggestions.length > 0}
        <div class="cz-ai-habits-group">
          <span class="cz-ai-habits-label">Next step:</span>
          {#each insights.nextToolSuggestions.slice(0, 3) as next}
            <button
              type="button"
              class="cz-habit-chip is-next"
              title={next.reason}
              onclick={() => navigate(next.route.replace(/^\//, ""))}
            >
              → {next.route.replace(/^\//, "")}
            </button>
          {/each}
        </div>
      {/if}
    </div>
  {/if}

  <div class="home-tools-bar">
    <div class="home-tools-head">
      <div class="home-tools-title">Tools</div>
      <div class="cz-home-cat-pills" role="tablist" aria-label="Filter tools by category">
        {#each CATEGORIES as cat, idx (cat.id)}
          <button
            bind:this={catTabEls[idx]}
            id="wb-cat-tab-{cat.id}"
            type="button"
            role="tab"
            aria-selected={activeCategory === cat.id}
            aria-controls="wb-all"
            tabindex={activeCategory === cat.id ? 0 : -1}
            class="cz-home-cat-pill {activeCategory === cat.id ? 'is-active' : ''}"
            onclick={() => setCategory(cat.id)}
            onkeydown={(e) => handleCatTabKeydown(e, idx)}
          >
            {cat.label}
          </button>
        {/each}
      </div>
    </div>
    <div class="cz-wb-search">
      <input
        id="wb-search"
        type="search"
        bind:value={searchQuery}
        oninput={(e) => {
          const val = (e.currentTarget as HTMLInputElement).value;
          if (val.trim().length > 0) setCategory("all");
        }}
        onkeydown={(e) => {
          if (e.key !== "Enter") return;
          const first = visibleTools[0];
          if (!first) return;
          e.preventDefault();
          navigate(first.route);
        }}
        placeholder="Filter tools (e.g. 7z, SVG, PDF, WebP)..."
        aria-label="Filter tools"
      />
    </div>
  </div>

  <div
    id="wb-all"
    role="tabpanel"
    aria-labelledby="wb-cat-tab-{activeCategory}"
    data-active-category={activeCategory}
    class="home-tools-grid cz-wb-quick"
  >
    {#each TOOLS as tool}
      <div
        class="htc cz-wb-quick__card cz-wb-all__card"
        hidden={!visibleToolIds.has(tool.id)}
        data-t={tool.id}
        data-category={tool.category}
        data-nav={tool.route}
        data-label={tool.name}
        data-icon={tool.icon}
        data-keywords={tool.keywords}
        data-wb-tool
        data-wb-quick
      >
        <div class="htc-head">
          <div class="htc-icon">
            <MacIcon name={tool.iconName} variant="squircle" squircleSize={40} />
          </div>
          <button
            type="button"
            class="cz-wb-all__fav"
            data-wb-fav
            aria-label="Pin {tool.name}"
            onclick={(e) => { e.stopPropagation(); }}
          >☆</button>
          <svg class="htc-arrow" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <path d="M7 17L17 7M7 7h10v10"/>
          </svg>
        </div>
        <a
          href="/{tool.route}"
          class="htc-name cz-wb-quick__name htc-link"
          data-nav={tool.route}
          onclick={(e) => handleNav(tool.route, e)}
        >{tool.name}</a>
        <div class="htc-desc cz-wb-quick__desc">{tool.desc}</div>
        <div class="htc-tags">
          {#each tool.tags as tag}
            <span class="htc-tag">{tag}</span>
          {/each}
        </div>
      </div>
    {/each}
  </div>

  <div id="how-it-works" class="how-row">
    <div class="how-card">
      <div class="how-num">01</div>
      <div class="how-title">Drop your file</div>
      <div class="how-desc">Drag & drop or click to browse. All file processing starts immediately in your browser memory.</div>
    </div>
    <div class="how-card">
      <div class="how-num">02</div>
      <div class="how-title">Set options</div>
      <div class="how-desc">Choose quality, format, target size, codec, or use the intelligent device-aware defaults.</div>
    </div>
    <div class="how-card">
      <div class="how-num">03</div>
      <div class="how-title">Compress</div>
      <div class="how-desc">WebAssembly, Canvas API, and WebCodecs handle everything locally at native speed.</div>
    </div>
    <div class="how-card">
      <div class="how-num">04</div>
      <div class="how-title">Download</div>
      <div class="how-desc">Save your file. Nothing was uploaded. Nothing was logged. Your data is yours alone.</div>
    </div>
  </div>

  <div class="priv-highlight">
    <div class="ph-title">🔒 Your files never leave your device</div>
    <p class="ph-sub">
      CompressZ has no backend servers. All compression, transcoding, and OCR processing takes place 100% locally using WebAssembly, WebCodecs, and HTML5 Web APIs. Files never leave your device, with zero ad tracking. When anonymous error diagnostics are enabled, crash reports are sent to Sentry (which receives the user's public IP address with HTTP requests) without any file contents.
    </p>
    <div class="ph-actions">
      <a
        href="/privacy"
        class="btn-white"
        onclick={(e) => handleNav("privacy", e)}
      >
        Read Privacy Policy
      </a>
      <a
        class="btn-white-ghost"
        href="https://github.com/ADJ189/compressz"
        target="_blank"
        rel="noopener"
      >
        View Source Code ↗
      </a>
    </div>
  </div>

  <!-- Progressive-enhancement settings quick link -->
  <div class="cz-wb-panel__head cz-wb-quick-settings">
    <button type="button" data-nav="settings" onclick={(e) => handleNav("settings", e)}>Settings</button>
  </div>
</div>

<style>
  .home-tools-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.75rem 1rem;
  }
  .cz-home-cat-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
  }
  .cz-home-cat-pill {
    padding: 0.3rem 0.7rem;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-2);
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
    transition: background var(--t-fast), border-color var(--t-fast), color var(--t-fast);
  }
  .cz-home-cat-pill:hover {
    border-color: var(--accent);
    color: var(--text);
  }
  .cz-home-cat-pill.is-active {
    background: var(--highlight-bg);
    border-color: var(--highlight-border);
    color: var(--highlight-fg);
  }
  .cz-ai-habits-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 0.65rem 1.1rem;
    align-items: center;
    padding: 0.55rem 0.85rem;
    border-radius: var(--r);
    background: var(--surface);
    border: 1px solid var(--border);
  }
  .cz-ai-habits-group {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
  }
  .cz-ai-habits-label {
    font-size: 0.72rem;
    font-weight: 700;
    color: var(--text-3);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .cz-habit-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.28rem 0.6rem;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--surface2);
    color: var(--text);
    font-size: 0.74rem;
    font-weight: 600;
    cursor: pointer;
  }
  .cz-habit-chip:hover {
    border-color: var(--highlight-border);
    background: var(--highlight-bg);
    color: var(--highlight-fg);
  }
  .cz-habit-chip.is-next {
    border-color: var(--highlight-border);
    background: var(--accent-soft);
    color: var(--accent-fg);
  }
  .cz-habit-count {
    font-size: 0.66rem;
    color: var(--text-3);
  }
  .cz-wb-quick-settings {
    display: flex;
    justify-content: flex-end;
    margin: -1.5rem 0 0;
  }
  .cz-wb-quick-settings button {
    background: transparent;
    border: none;
    padding: 0.25rem 0.5rem;
    font-size: 0.78rem;
    color: var(--text-3);
    text-decoration: underline;
    text-underline-offset: 2px;
    cursor: pointer;
  }
  .cz-wb-quick-settings button:hover,
  .cz-wb-quick-settings button:focus-visible {
    color: var(--accent);
  }
</style>
