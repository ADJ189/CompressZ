<script lang="ts">
  import { tick } from "svelte";
  import { navigate } from "../router";
  import { prefetchRoute } from "../lib/routePrefetch";
  import MacIcon from "./MacIcon.svelte";

  interface Props {
    open: boolean;
    onClose: () => void;
  }

  let { open, onClose }: Props = $props();

  let searchQuery = $state("");
  let trayEl: HTMLElement | undefined = $state();
  let searchInputEl: HTMLInputElement | undefined = $state();
  let previousFocusEl: HTMLElement | null = null;

  $effect(() => {
    if (open) {
      previousFocusEl =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      void tick().then(() => {
        // Avoid popping the virtual keyboard on touch phones/tablets when opening.
        if (window.matchMedia?.("(pointer: fine)")?.matches) {
          searchInputEl?.focus();
        } else {
          trayEl?.focus?.();
        }
      });
    } else if (previousFocusEl) {
      const target = previousFocusEl;
      previousFocusEl = null;
      if (target.isConnected) {
        void tick().then(() => target.focus?.());
      }
    }
  });

  interface ToolItem {
    id: string;
    route: string;
    name: string;
    desc: string;
    icon: string;
    badge?: string;
  }

  interface ToolCategory {
    title: string;
    icon: string;
    items: ToolItem[];
  }

  const CATEGORIES: ToolCategory[] = [
    {
      title: "PDF Suite & Studio",
      icon: "pdf",
      items: [
        { id: "pdf-split", route: "pdf/split", name: "Split PDF", desc: "Extract ranges, chunk into N parts, or burst to ZIP", icon: "split", badge: "Studio" },
        { id: "pdf-remove", route: "pdf/remove-pages", name: "Remove Pages", desc: "Delete unwanted pages or page ranges from PDF", icon: "remove-pages", badge: "Fast" },
        { id: "pdf-numbers", route: "pdf/page-numbers", name: "Page Numbers & Bates", desc: "Add page numbers, header/footer, or Bates stamping", icon: "page-numbers", badge: "Bates" },
        { id: "pdf-nup", route: "pdf/nup", name: "Multi-Page (N-Up)", desc: "Combine 2, 4, or 9 pages per sheet for printing", icon: "nup", badge: "Layout" },
        { id: "pdf-metadata", route: "pdf/metadata", name: "Edit & Strip Metadata", desc: "Inspect, update, or strip PDF metadata for privacy", icon: "metadata", badge: "Privacy" },
        { id: "pdf-organize", route: "pdf/organize", name: "Organize Pages", desc: "Reorder, rotate, duplicate, and delete pages visually", icon: "organize", badge: "Studio" },
        { id: "pdf-merge", route: "compress/merge-pdf", name: "Merge PDFs", desc: "Combine multiple PDFs without rasterisation", icon: "merge" },
        { id: "pdf-studio", route: "pdf/edit", name: "Edit & Annotate", desc: "FreeText annotations, ink drawing, and stamps", icon: "annotate", badge: "New" },
        { id: "pdf-sign", route: "pdf/sign", name: "Fill & Sign", desc: "Vector signature pad, cursive typography, and stamps", icon: "sign", badge: "New" },
        { id: "pdf-watermark", route: "pdf/watermark", name: "Add Watermark", desc: "Custom dynamic text, angle, opacity, or image stamp", icon: "watermark" },
        { id: "pdf-crop", route: "pdf/crop", name: "Crop Pages", desc: "Trim document margins and adjust cropbox bounds", icon: "crop" },
        { id: "pdf-forms", route: "pdf/forms", name: "Fill Forms", desc: "Fill AcroForm fields and flatten to vectors", icon: "forms" },
        { id: "pdf-redact", route: "pdf/redact", name: "Redact Content", desc: "Purge text streams and burn-in permanent redaction", icon: "redact", badge: "Security" },
        { id: "pdf-security", route: "pdf/protect", name: "Password Protect", desc: "PDF 2.0 AES-256 encryption with user permissions", icon: "security" },
        { id: "pdf-repair", route: "pdf/repair", name: "Repair File", desc: "Rebuild corrupted PDF xref tables and inspect/salvage MP4 headers", icon: "repair" },
        { id: "pdf-compare", route: "tools/compare?kind=pdf", name: "Compare PDFs", desc: "Visual page-by-page diff heatmap and text line diff", icon: "compare", badge: "Diff" },
        { id: "pdf-markdown", route: "convert/pdf-markdown", name: "Extract to Markdown", desc: "Extract structured text, tables, and math equations", icon: "markdown", badge: "Advanced" },
      ],
    },
    {
      title: "Media Compression",
      icon: "compress",
      items: [
        { id: "cmp-images", route: "compress/images", name: "Compress Images", desc: "WebP, JPEG, PNG, AVIF with SSIM quality guard", icon: "image" },
        { id: "cmp-svg", route: "compress/images?mode=svg", name: "Optimize SVG", desc: "Strip scripts, comments, editor metadata & compact paths", icon: "svg", badge: "Vector" },
        { id: "cmp-pdf", route: "compress/pdf", name: "Compress PDF", desc: "Downsample embedded images to target size", icon: "pdf" },
        { id: "cmp-video", route: "compress/video", name: "Compress Video", desc: "WebCodecs + Mediabunny fast path, AV1 & FFmpeg transcode", icon: "video" },
        { id: "cmp-audio", route: "compress/audio", name: "Compress Audio", desc: "Optimize MP3, AAC, OGG, Opus, FLAC, and WAV", icon: "audio" },
        { id: "cmp-gif", route: "compress/gif", name: "Compress GIF", desc: "Two-pass palettegen Bayer dithering & WebM export", icon: "gif" },
      ],
    },
    {
      title: "Format Conversions",
      icon: "convert",
      items: [
        { id: "conv-hub", route: "convert", name: "Universal Converter", desc: "Video (H.264, H.265, VP9), audio, images, office, and PDF cross-format", icon: "convert" },
        { id: "conv-md", route: "convert/pdf-markdown", name: "PDF to Markdown", desc: "Extract structured markdown with equations & tables", icon: "markdown", badge: "New" },
        { id: "conv-merge", route: "compress/merge-pdf", name: "Merge PDF", desc: "Combine multiple PDF documents into one sequence", icon: "merge" },
        { id: "conv-word", route: "convert?type=pdf-word", name: "PDF to Word (DOCX)", desc: "Export formatted Word document from PDF layout", icon: "word", badge: "Office" },
        { id: "conv-excel", route: "convert?type=pdf-excel", name: "PDF to Excel (XLSX)", desc: "Extract tabular coordinates into editable spreadsheet", icon: "excel", badge: "Office" },
        { id: "conv-ppt", route: "convert?type=pdf-ppt", name: "PDF to PowerPoint (PPTX)", desc: "Vector slides and layout deck generation", icon: "ppt", badge: "Office" },
        { id: "conv-office-pdf", route: "convert?type=office-pdf", name: "Office & ODF to PDF", desc: "Convert DOCX, XLSX, PPTX, ODT, ODS, ODP, RTF, and EPUB locally", icon: "office", badge: "Rust WASM" },
        { id: "conv-html-pdf", route: "convert?cat=html", name: "HTML to PDF", desc: "Render HTML documents cleanly to paginated PDF", icon: "html" },
        { id: "conv-img-pdf", route: "compress/images-to-pdf", name: "Images to PDF", desc: "Compile image sequence into clean multi-page PDF", icon: "images-to-pdf" },
      ],
    },
    {
      title: "Archives & Vault",
      icon: "archive",
      items: [
        { id: "arch-pack", route: "tools/archives", name: "Archives & 7-Zip", desc: "Pack, extract & PAR2 recover ZIP, .7z (AES-256), TAR & GZIP locally", icon: "archive", badge: "New" },
        { id: "arch-par2", route: "tools/archives?mode=recover", name: "PAR2 Verify & Repair", desc: "Verify parity slices and reconstruct damaged files locally", icon: "repair", badge: "PAR2" },
        { id: "arch-vault", route: "tools/vault", name: "Encrypted Vault", desc: "Argon2id + AES-256-GCM / XChaCha20 CZ26 vault & legacy CZ25 decrypt", icon: "vault", badge: "256-bit" },
      ],
    },
    {
      title: "AI & Neural OCR",
      icon: "ocr",
      items: [
        { id: "ocr-printed", route: "compress/ocr", name: "Searchable PDF OCR", desc: "Add a selectable text layer to scanned PDFs and images (Tesseract.js)", icon: "ocr", badge: "AI" },
        { id: "ocr-handwriting", route: "compress/ocr?profile=handwriting", name: "Handwriting Recognition", desc: "TrOCR English line recognition for handwriting", icon: "handwriting", badge: "TrOCR" },
        { id: "ai-vision-lab", route: "ai/images", name: "AI Vision, Doc Scan & Heal", desc: "Background removal, depth bokeh, 2x upscale, MobileSAM & spot heal", icon: "ai-vision", badge: "WebGPU" },
      ],
    },
    {
      title: "Studio & Labs",
      icon: "studio",
      items: [
        { id: "util-studio", route: "studio/image", name: "Image Studio Pro", desc: "50 GPU filters, .cube LUTs, RGB Tone Curves, GLSL shaders, Dither & Stego", icon: "studio", badge: "WebGL2" },
        { id: "util-layout", route: "studio/batch", name: "Collage, Stitch & Layout Lab", desc: "Collages, stitch grids, 61 social presets, code cards & duplicates", icon: "collage", badge: "61 Presets" },
        { id: "util-color", route: "tools/color", name: "Color, Palettes & SVG Tracer", desc: "OKLCH converter, 42 palette exports, RGB scopes, fractals & vector tracer", icon: "palette", badge: "42 Formats" },
        { id: "util-vector", route: "tools/vector", name: "Raster to SVG Tracer", desc: "Quantize and trace raster images directly into clean vector SVG", icon: "vector-trace", badge: "Vector" },
        { id: "util-exif", route: "image/exif", name: "EXIF & Metadata Lab", desc: "Losslessly inspect, edit JPEG EXIF, or strip GPS/camera metadata", icon: "metadata", badge: "New" },
        { id: "util-compare", route: "tools/compare", name: "Image Compare Pro", desc: "Split, toggle, onion-skin, side-by-side & pixel diff with SSIM/PSNR", icon: "compare", badge: "Metrics" },
        { id: "util-barcodes", route: "tools/barcodes", name: "QR & Barcode Studio", desc: "Scan offline images or generate 13 barcode formats in SVG & PNG", icon: "qr", badge: "13 Codes" },
        { id: "util-batch", route: "tools/utilities", name: "Data, Diff, Rename & Hash", desc: "JSON/CSV/YAML/XML formatter, line diff, pattern rename, BLAKE3/SHA-256 & Base64", icon: "utilities", badge: "Suite" },
      ],
    },
  ];

  const filtered = $derived.by(() => {
    const q = searchQuery.toLowerCase().trim();
    if (!q) return CATEGORIES;
    return CATEGORIES.map((cat) => ({
      ...cat,
      items: cat.items.filter(
        (it) =>
          it.name.toLowerCase().includes(q) ||
          it.desc.toLowerCase().includes(q) ||
          it.route.toLowerCase().includes(q) ||
          cat.title.toLowerCase().includes(q),
      ),
    })).filter((cat) => cat.items.length > 0);
  });

  function selectTool(route: string) {
    onClose();
    navigate(route);
  }

  function handleKeydown(e: KeyboardEvent) {
    if (!open) return;
    if (e.key === "Escape") {
      onClose();
      return;
    }
    if (e.key === "Tab" && trayEl) {
      const focusables = Array.from(
        trayEl.querySelectorAll<HTMLElement>(
          "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
        ),
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      } else if (!trayEl.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open}
  <div
    class="cz-mega-backdrop"
    onclick={onClose}
    role="presentation"
  ></div>

  <div
    bind:this={trayEl}
    class="cz-mega-tray"
    role="dialog"
    aria-modal="true"
    aria-label="All Tools & Features"
    tabindex="-1"
  >
    <!-- Tray Header with Search & Counter -->
    <div class="cz-mega-header">
      <div class="cz-mega-search-wrap">
        <MacIcon name="search" size={16} color="var(--text-3)" />
        <input
          bind:this={searchInputEl}
          type="search"
          class="cz-mega-search"
          placeholder="Search features (e.g. Split, Word, WebP, Markdown)..."
          bind:value={searchQuery}
          aria-label="Search tools and features"
        />
        {#if searchQuery}
          <button
            type="button"
            class="cz-mega-clear-btn"
            onclick={() => (searchQuery = "")}
            aria-label="Clear search"
          >
            <MacIcon name="close" size={12} color="var(--text-3)" />
          </button>
        {/if}
      </div>

      <button
        type="button"
        class="cz-mega-close"
        onclick={onClose}
        aria-label="Close menu"
      >
        <MacIcon name="close" size={16} color="var(--text-2)" />
      </button>
    </div>

    <!-- Mega Categories Grid -->
    <div class="cz-mega-scroll">
      {#each filtered as cat}
        <div class="cz-mega-section">
          <div class="cz-mega-sec-title">
            <MacIcon name={cat.icon} size={15} color="var(--accent)" />
            <span>{cat.title}</span>
            <span class="cz-mega-count">{cat.items.length}</span>
          </div>

          <div class="cz-mega-cards-grid">
            {#each cat.items as item}
              <button
                type="button"
                class="cz-tool-box"
                onpointerenter={() => prefetchRoute(item.route)}
                onfocusin={() => prefetchRoute(item.route)}
                onclick={() => selectTool(item.route)}
              >
                <div class="cz-tool-box-icon">
                  <MacIcon name={item.icon} variant="squircle" squircleSize={38} />
                </div>
                <div class="cz-tool-box-info">
                  <div class="cz-tool-box-row">
                    <span class="cz-tool-box-name">{item.name}</span>
                    {#if item.badge}
                      <span class="cz-tool-box-badge">{item.badge}</span>
                    {/if}
                  </div>
                  <p class="cz-tool-box-desc">{item.desc}</p>
                </div>
              </button>
            {/each}
          </div>
        </div>
      {/each}

      {#if filtered.length === 0}
        <div class="cz-mega-empty">
          <p>No features found matching "{searchQuery}"</p>
        </div>
      {/if}
    </div>
  </div>
{/if}

<style>
  .cz-mega-backdrop {
    position: fixed;
    inset: 0;
    z-index: 180;
    background: rgba(0, 0, 0, 0.42);
    backdrop-filter: blur(6px);
    -webkit-backdrop-filter: blur(6px);
    transition: opacity 0.2s cubic-bezier(0.16, 1, 0.3, 1);
  }

  .cz-mega-tray {
    position: fixed;
    top: calc(var(--header-h) + var(--tabbar-h) + 6px);
    left: 50%;
    transform: translateX(-50%);
    width: min(1080px, calc(100vw - 24px));
    max-height: calc(100vh - var(--header-h) - var(--tabbar-h) - 28px);
    z-index: 190;
    background: var(--material-elevated, var(--surface));
    backdrop-filter: blur(24px) saturate(180%);
    -webkit-backdrop-filter: blur(24px) saturate(180%);
    border: 1px solid var(--border-mid);
    border-radius: 20px;
    box-shadow: var(--hairline, inset 0 1px 0 rgba(255, 255, 255, 0.15)), 0 24px 64px rgba(0, 0, 0, 0.24), 0 4px 16px rgba(0, 0, 0, 0.1);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    animation: czTraySlide 0.24s cubic-bezier(0.22, 1, 0.36, 1) forwards;
  }

  @keyframes czTraySlide {
    from {
      opacity: 0;
      transform: translate(-50%, -10px) scale(0.98);
    }
    to {
      opacity: 1;
      transform: translate(-50%, 0) scale(1);
    }
  }

  .cz-mega-header {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.85rem 1.25rem;
    border-bottom: 1px solid var(--border);
    background: var(--surface2);
  }

  .cz-mega-search-wrap {
    flex: 1;
    display: flex;
    align-items: center;
    gap: 0.6rem;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 0.45rem 0.85rem;
    transition: border-color 0.16s ease, box-shadow 0.16s ease;
  }

  .cz-mega-search-wrap:focus-within {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px var(--accent-glow);
  }

  .cz-mega-search {
    flex: 1;
    background: transparent;
    border: none;
    outline: none;
    color: var(--text);
    font-size: 0.9rem;
  }

  .cz-mega-clear-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: var(--bg2);
    color: var(--text-3);
    transition: background 0.16s ease, color 0.16s ease;
  }
  .cz-mega-clear-btn:hover {
    background: var(--border-strong);
    color: var(--text);
  }

  .cz-mega-close {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border-radius: 10px;
    background: var(--bg2);
    color: var(--text-2);
    transition: background 0.16s ease, color 0.16s ease, transform 0.16s ease;
  }
  .cz-mega-close:hover {
    background: var(--border-mid);
    color: var(--text);
    transform: scale(1.05);
  }

  .cz-mega-scroll {
    overflow-y: auto;
    padding: 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
  }

  .cz-mega-sec-title {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.85rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-3);
    margin-bottom: 0.75rem;
    padding-left: 0.25rem;
  }

  .cz-mega-count {
    font-size: 0.75rem;
    background: var(--bg2);
    color: var(--text-3);
    padding: 0.1rem 0.45rem;
    border-radius: 100px;
    font-weight: 600;
  }

  .cz-mega-cards-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
    gap: 0.75rem;
  }

  /* Animated macOS Squircle Feature Cards */
  .cz-tool-box {
    display: flex;
    align-items: flex-start;
    gap: 0.85rem;
    padding: 0.75rem 0.9rem;
    background: var(--surface2);
    border: 1px solid var(--border);
    border-radius: 14px;
    text-align: left;
    transition: transform 0.18s cubic-bezier(0.16, 1, 0.3, 1), box-shadow 0.18s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.18s cubic-bezier(0.16, 1, 0.3, 1), background 0.18s cubic-bezier(0.16, 1, 0.3, 1);
    cursor: pointer;
  }

  @media (hover: hover) and (pointer: fine) {
    .cz-tool-box:hover {
      transform: translateY(-2px);
      background: var(--surface);
      border-color: var(--border-strong, var(--accent));
      box-shadow: var(--hairline, inset 0 1px 0 rgba(255, 255, 255, 0.4)), 0 8px 24px rgba(0, 0, 0, 0.08), 0 2px 6px rgba(0, 0, 0, 0.04);
    }
    .cz-tool-box:hover .cz-tool-box-icon :global(.cz-squircle) {
      transform: translateY(-1px) scale(1.03);
    }
  }

  .cz-tool-box:active {
    transform: translateY(0) scale(0.985);
  }

  .cz-tool-box-icon {
    flex-shrink: 0;
    margin-top: 1px;
  }

  .cz-tool-box-info {
    flex: 1;
    min-width: 0;
  }

  .cz-tool-box-row {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    margin-bottom: 0.2rem;
  }

  .cz-tool-box-name {
    font-size: 0.88rem;
    font-weight: 600;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .cz-tool-box-badge {
    font-size: 0.67rem;
    font-weight: 600;
    padding: 0.1rem 0.42rem;
    border-radius: 6px;
    background: var(--accent-soft);
    color: var(--accent-ink, var(--accent));
    border: 1px solid color-mix(in oklab, var(--accent) 22%, transparent);
    flex-shrink: 0;
  }

  .cz-tool-box-desc {
    font-size: 0.76rem;
    color: var(--text-3);
    line-height: 1.35;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  .cz-mega-empty {
    text-align: center;
    padding: 3rem 1rem;
    color: var(--text-3);
    font-size: 0.95rem;
  }

  @media (max-width: 680px) {
    .cz-mega-backdrop {
      z-index: 1049;
    }
    .cz-mega-tray {
      top: 0;
      left: 0;
      right: 0;
      bottom: 0;
      transform: none;
      width: 100%;
      max-width: 100%;
      height: 100vh;
      height: 100dvh;
      max-height: 100dvh;
      border-radius: 0;
      border: none;
      z-index: 1050;
      animation: czTraySlideMobile 0.2s cubic-bezier(0.16, 1, 0.3, 1) forwards;
    }
    .cz-mega-header {
      padding: 0.75rem 0.9rem;
      gap: 0.5rem;
    }
    .cz-mega-search-wrap {
      padding: 0.45rem 0.75rem;
      min-width: 0;
    }
    .cz-mega-search {
      font-size: 16px;
      min-width: 0;
    }
    .cz-mega-close {
      width: 40px;
      height: 40px;
      flex-shrink: 0;
    }
    .cz-mega-scroll {
      padding: 0.9rem 0.9rem calc(1.5rem + env(safe-area-inset-bottom, 0px));
      gap: 1.15rem;
    }
    .cz-mega-cards-grid {
      grid-template-columns: 1fr;
      gap: 0.55rem;
    }
    .cz-tool-box {
      min-height: 48px;
      padding: 0.75rem 0.85rem;
    }
  }

  @keyframes czTraySlideMobile {
    from {
      opacity: 0;
      transform: translateY(12px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .cz-mega-tray,
    .cz-tool-box,
    .cz-mega-close,
    .cz-mega-clear-btn {
      animation: none;
      transition: none;
    }
    .cz-tool-box:hover,
    .cz-tool-box:active,
    .cz-tool-box:hover .cz-tool-box-icon :global(.cz-squircle),
    .cz-mega-close:hover {
      transform: none;
    }
  }
</style>
