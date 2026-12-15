<script lang="ts">
  // Static content page: no reactive state, but the empty script block keeps
  // Svelte's generated module declaration available to TypeScript.
</script>

<div class="page-enter cz-content-page">
  <div class="cz-content-header">
    <span class="cz-content-badge" aria-hidden="true">📖</span>
    <h1 class="cz-content-title">Documentation</h1>
  </div>
  <p class="cz-content-sub">
    Technical reference for compression engines, PDF to Markdown extraction, and browser compatibility.
  </p>

  <section class="cz-content-section">
    <h2 class="cz-content-heading">PDF to Markdown Pipeline</h2>
    <p>
      The PDF to Markdown converter extracts structured content from digital, scanned, or mixed PDFs:
    </p>
    <ul>
      <li><strong>Native text priority:</strong> Extracts digital PDF text using PDF.js before falling back to OCR.</li>
      <li><strong>Reading order:</strong> Column-aware reconstruction prevents interleaving multi-column pages.</li>
      <li><strong>Visual preservation:</strong> Equations, charts, diagrams, and tables are preserved as lossless page crops.</li>
      <li><strong>Portable ZIP bundle:</strong> Includes <code>document.md</code>, <code>manifest.json</code>, <code>extraction.json</code>, and the original PDF.</li>
    </ul>
  </section>

  <section class="cz-content-section">
    <h2 class="cz-content-heading">OCR Profiles</h2>
    <ul>
      <li><strong>Printed text:</strong> Tesseract.js 5 LSTM neural OCR running in WebAssembly. Supports 100+ languages.</li>
      <li><strong>Searchable PDF:</strong> PDFs and images are accepted. Each page is rasterised, recognised and embedded one at a time with an invisible, selectable text layer, and the route can also export plain text or both. The text layer uses an embedded Noto Sans subset, so Latin, Cyrillic, Greek and Vietnamese are searchable; characters outside that coverage are reported rather than written as tofu.</li>
      <li><strong>Handwriting (English):</strong> Dedicated line-oriented recognition powered by TrOCR (Xenova/trocr-small-handwritten) running inside our self-hosted Rust/WASM worker with commit-pinned SHA-256 weight verification.</li>
      <li><strong>Math & Technical formulas:</strong> Handwritten formulas and equations are visually preserved as crops to prevent synthetic LaTeX hallucinations.</li>
    </ul>
  </section>

  <section class="cz-content-section">
    <h2 class="cz-content-heading">Image Compression</h2>
    <ul>
      <li><strong>Formats:</strong> WebP (default), JPEG, PNG, and AVIF.</li>
      <li><strong>Quality Guard:</strong> Samples source and output on a 96×96 luma grid to compute structural similarity (SSIM). If quality falls below 0.90, it retries at a higher threshold.</li>
      <li><strong>Ceiling:</strong> Images are never upscaled past their native dimensions.</li>
    </ul>
  </section>

  <section class="cz-content-section">
    <h2 class="cz-content-heading">Video Compression</h2>
    <ul>
      <li><strong>Fast Path:</strong> Direct WebCodecs frame encoding muxed with Mediabunny into real MP4 or WebM containers.</li>
      <li><strong>Compatibility Path:</strong> Multithreaded FFmpeg.wasm for two-pass, 10-bit color, edit proxies, and complex audio tracks.</li>
    </ul>
  </section>

  <section class="cz-content-section">
    <h2 class="cz-content-heading">Studio &amp; Labs, Full-Screen Workspace &amp; Shortcuts</h2>
    <ul>
      <li><strong>Unified Studio &amp; Labs Hub:</strong> Every creative, inspection, and utility lab (Image Studio Pro, Collage &amp; Layout Lab, Color &amp; Vector Lab, AI Vision Lab, EXIF &amp; Metadata, Image &amp; PDF Compare Pro, QR &amp; Barcodes, and Data/Diff/Rename/Hash) shares a consistent cross-lab switcher; Image Studio Pro and AI Vision Lab provide a collapsible desktop inspector, and those two plus EXIF &amp; Metadata provide a thumb-friendly mobile action dock.</li>
      <li><strong>Full-Screen &amp; Zen Compact Mode:</strong> Press <code>Alt+Shift+F</code> (or click the Full-Screen header toggle) to expand any route — including Home, Compress, Convert, PDF Suite, and Studios — to full desktop width. Press <code>Ctrl/Cmd+\</code> to toggle Zen Compact Chrome with a floating reveal pill.</li>
      <li><strong>Tools Palette:</strong> Press <code>Ctrl/Cmd+K</code> anywhere to open the Spotlight Tools Palette or drop a file anywhere on the window for format auto-routing.</li>
    </ul>
  </section>

  <section class="cz-content-section">
    <h2 class="cz-content-heading">Browser Requirements</h2>
    <ul>
      <li><strong>Core features:</strong> Chrome 91+, Edge 91+, Firefox 113+, Safari 16.4+</li>
      <li><strong>ZIP Archive creation:</strong> Uses native <code>CompressionStream('deflate-raw')</code>.</li>
      <li><strong>Local AI Vision Execution:</strong> Vision Lab neural networks and image post-processing execute locally on CPU in memory-isolated Rust/WASM and Canvas/RGBA routines.</li>
    </ul>
  </section>

  <section class="cz-content-section">
    <h2 class="cz-content-heading">Browser & Engine Limitations</h2>
    <p>
      CompressZ executes 100% locally on your machine with zero server communication. Operating strictly inside the browser sandbox introduces specific platform constraints:
    </p>

    <div class="cz-table-wrap">
      <table class="cz-matrix-table">
        <thead>
          <tr>
            <th>Workload</th>
            <th>Browser Boundary</th>
            <th>Safe Operating Ceiling</th>
            <th>Processing Engine</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><strong>Video Transcoding</strong></td>
            <td>2 GiB WASM address space</td>
            <td>1.5 GiB per file (1080p / 4K)</td>
            <td>WebCodecs (HW/SW) / FFmpeg.wasm</td>
          </tr>
          <tr>
            <td><strong>Audio Processing</strong></td>
            <td>Uncompressed frame memory</td>
            <td>500 MB per batch</td>
            <td>FFmpeg.wasm pipeline</td>
          </tr>
          <tr>
            <td><strong>Image Compression</strong></td>
            <td>Canvas dimensions (16384px)</td>
            <td>100 MB / 150 images batch</td>
            <td>OffscreenCanvas + WASM SSIM</td>
          </tr>
          <tr>
            <td><strong>PDF Merging & Shrink</strong></td>
            <td>In-memory document objects</td>
            <td>200 MB / 500 pages per merge</td>
            <td>pdf-lib + PDF.js</td>
          </tr>
          <tr>
            <td><strong>PDF Suite & Studio</strong></td>
            <td>True redaction (300 DPI raster purge), PDF 2.0 AES-256 (R=6) + optional .par2</td>
            <td>150 MB / interactive AcroForms</td>
            <td>pdf-lib + QPDF WASM + Canvas Studio</td>
          </tr>
          <tr>
            <td><strong>Two-Way Office (Vector)</strong></td>
            <td>Structural OOXML &amp; Vector PDF rendering</td>
            <td>Fast startup, low RAM; offline once cached (PDF → Word loads PDF.js and Vector PDF loads pdf-lib from CDN on first use)</td>
            <td>Vector OOXML (pdf-lib + zip.ts)</td>
          </tr>
          <tr>
            <td><strong>Office → PDF (Typst WASM)</strong></td>
            <td>Self-hosted pure-Rust Typst layout engine</td>
            <td>~16.7 MB gzipped WASM, offline-capable</td>
            <td>compressz-office (office2pdf + Typst)</td>
          </tr>
          <tr>
            <td><strong>PDF to Markdown & OCR</strong></td>
            <td>Working RAM during figure crops</td>
            <td>100 pages per document</td>
            <td>Tesseract.js WASM + layout engine</td>
          </tr>
          <tr>
            <td><strong>Archives &amp; 7-Zip</strong></td>
            <td>32-bit WASM heap for .7z (AES-256 + encrypted headers); classic ZIP 4 GiB cap</td>
            <td>Zip64 + streamZip/Tar &gt;4 GiB; optional SHA-256 manifest &amp; PAR2 verify/repair</td>
            <td>zip.ts (Zip64), CompressionStream, lazy CDN 7z-wasm, par2.ts</td>
          </tr>
          <tr>
            <td><strong>Encrypted Vault</strong></td>
            <td>Heap limit if buffered whole</td>
            <td>Unlimited via 4 MiB chunked CZ26 stream (OPFS/save picker); optional Reed-Solomon FEC</td>
            <td>Argon2id + HKDF-SHA512 + AES-256-GCM / XChaCha20-Poly1305</td>
          </tr>
          <tr>
            <td><strong>Multi-threading</strong></td>
            <td>COOP/COEP isolation required</td>
            <td>4 to 8 Web Workers</td>
            <td>SharedArrayBuffer</td>
          </tr>
          <tr>
            <td><strong>Mobile & Battery</strong></td>
            <td>Background tab sleep by OS</td>
            <td>Keep tab in foreground</td>
            <td>Efficient Mode governor</td>
          </tr>
        </tbody>
      </table>
    </div>

    <ul>
      <li><strong>WASM 32-bit Memory Ceiling:</strong> WebAssembly engines operate within 32-bit address spaces (maximum 2 GiB safe allocation). Video files over 1.5 GiB may exceed browser buffer limits during intensive multi-pass transcoding.</li>
      <li><strong>Hardware Video Codecs:</strong> WebCodecs hardware encoding availability depends on your OS and GPU driver. Unsupported codecs (or platforms without WebCodecs) seamlessly fall back to multithreaded WASM software encoding.</li>
      <li><strong>Mobile Background Tab Suspension:</strong> iOS Safari and Android Chrome aggressively throttle or sleep background tabs to conserve battery. For long transcoding or batch jobs, keep the CompressZ tab visible in the foreground.</li>
      <li><strong>High-DPI PDF Memory Footprint:</strong> Rendering dense, multi-hundred-page PDFs at 300+ DPI requires significant working RAM. CompressZ enforces sequential rendering with proactive canvas garbage collection to prevent browser tab crashes.</li>
    </ul>
    <p>
      For a complete technical breakdown of architectural ceilings and engine trade-offs, consult the project <code>LIMITATIONS.md</code> guide.
    </p>
  </section>
</div>

<style>
  .cz-content-page {
    width: 100%;
    max-width: var(--cz-prose-max-w, 840px);
    margin: 0 auto;
    padding: 2.5rem 1.5rem 4rem;
    display: flex;
    flex-direction: column;
    gap: 1.75rem;
  }
  .cz-content-header {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }
  .cz-content-badge {
    font-size: 1.6rem;
  }
  .cz-content-title {
    font-family: var(--display);
    font-size: 1.95rem;
    font-weight: 800;
    color: var(--text);
  }
  .cz-content-sub {
    font-size: 0.95rem;
    color: var(--text-3);
  }
  .cz-content-section {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    font-size: 0.94rem;
    line-height: 1.6;
    color: var(--text-2);
  }
  .cz-content-heading {
    font-family: var(--display);
    font-size: 1.25rem;
    font-weight: 700;
    color: var(--text);
    margin-top: 0.5rem;
  }
  .cz-content-section ul {
    padding-left: 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
  }
  .cz-table-wrap {
    overflow-x: auto;
    border: 1px solid var(--border);
    border-radius: var(--r);
    background: var(--surface);
    margin: 0.5rem 0;
  }
  .cz-matrix-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.84rem;
    text-align: left;
  }
  .cz-matrix-table th {
    background: var(--surface2);
    color: var(--text-2);
    font-weight: 600;
    padding: 0.65rem 0.85rem;
    border-bottom: 1px solid var(--border);
    white-space: nowrap;
  }
  .cz-matrix-table td {
    padding: 0.6rem 0.85rem;
    border-bottom: 1px solid var(--border);
    color: var(--text-2);
  }
  .cz-matrix-table tr:last-child td {
    border-bottom: none;
  }
  .cz-matrix-table td strong {
    color: var(--text);
  }
</style>
