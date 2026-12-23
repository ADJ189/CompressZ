<script lang="ts">
  import MacIcon from "../components/MacIcon.svelte";
</script>

<div class="page-enter cz-content-page">
  <div class="cz-content-header">
    <MacIcon name="shield" variant="squircle" squircleSize={38} />
    <h1 class="cz-content-title">Privacy Policy</h1>
  </div>
  <p class="cz-content-sub">Last updated: December 2026</p>

  <div class="cz-privacy-callout-box">
    <p>
      <strong>Summary:</strong> CompressZ operates as an offline-capable, client-side web application.
      All file processing occurs 100% locally in your browser. We have no backend servers that touch
      your documents. We run no advertising, no tracking scripts, and store no cookies. Anonymous error
      diagnostics are enabled by default solely to catch software bugs and crashes, which you can opt out of
      anytime in Settings.
    </p>
  </div>

  <section class="cz-content-section">
    <h2 class="cz-content-heading">1. No Document or Personal Data Collection</h2>
    <ul>
      <li>We do not collect, view, or retain your files, text, images, or document metadata.</li>
      <li>We do not collect names, email addresses, user accounts, or persistent identifiers.</li>
      <li>We do not run tracking scripts, third-party analytics, user profiling, or ad pixels.</li>
      <li>All compression, conversion, and OCR execute locally on your device in temporary browser memory (and, for large streaming jobs, temporary Origin Private File System scratch files).</li>
      <li>Anonymous crash diagnostics (Sentry) are enabled by default to catch software bugs and crashes; event payloads are rebuilt via an allowlist that strips filenames, file paths, query strings, and user IDs. As with any HTTPS request, Sentry and CDN hosts receive standard transport metadata (your public IP address and user agent). You can turn diagnostics off anytime in Settings.</li>
    </ul>
  </section>

  <section class="cz-content-section">
    <h2 class="cz-content-heading">2. Local-First Processing Architecture &amp; OPFS Scratch Storage</h2>
    <p>
      File compression, format conversions, PDF 2.0 AES-256 protection, Encrypted Vault (Argon2id +
      AES-256-GCM / XChaCha20-Poly1305), PAR2 / Reed-Solomon data recovery, OCR, and PDF to Markdown
      generation run via WebAssembly, WebCrypto,
      and browser platform APIs (WebCodecs, OffscreenCanvas, WebGPU). For large streaming operations
      (such as chunked Vault jobs and streaming archive downloads when <code>showSaveFilePicker</code>
      is unavailable), CompressZ stores temporary output bytes as scratch data in the browser's Origin
      Private File System (OPFS under <code>cz-tmp</code>) instead of holding duplicate multi-GB buffers
      in RAM. Staged scratch files are removed when cleared, replaced, or unmounted, and fallback Blob
      downloads schedule cleanup after 60 seconds; closing the tab early may prevent that timed cleanup,
      leaving the scratch file until unlocked entries older than 10 minutes are swept on a subsequent
      OPFS run or until you clear site data / storage for this site in your browser settings. At no
      point are your file bytes transmitted over any network connection. You can verify this by
      checking your browser's developer Network tab.
    </p>
  </section>

  <section class="cz-content-section">
    <h2 class="cz-content-heading">3. Runtime Asset Disclosures</h2>
    <p>
      Public runtimes and model weights are downloaded on first use from public CDNs
      (<code>jsdelivr.net</code>, <code>huggingface.co</code> / Hugging Face LFS CDNs,
      <code>esm.sh</code>, <code>tessdata.projectnaptha.com</code>). Self-hosted Rust/WASM engines
      (including <code>compressz_av1[_simd].wasm.gz</code> for AV1/AVIF,
      <code>compressz_codecs[_simd].wasm</code>, <code>compressz_imaging[_simd].wasm</code>,
      <code>compressz_core[_simd].wasm</code>, <code>compressz_crypto[_simd].wasm</code>,
      <code>compressz_office.wasm.gz</code>, and
      <code>compressz_ai_{`{classify,ocr,vision}`}[_simd].wasm.gz</code>)
      are served directly from this origin under <code>/wasm/</code> and verified by SHA-256 before
      execution. SHA-256 verification applies
      to commit-pinned AI model weights (cached in <code>cz-ai-models-v1</code>) and the CDN
      assets with configured pins in <code>cdnIntegrity.ts</code> (mammoth.js, html2canvas,
      Tesseract.js runtime/worker/core scripts, PDF.js worker, 7-Zip WASM, QPDF WASM, and ZXing
      WASM, cached in <code>compressz-engines-v1</code>). Versioned ESM modules and data files
      without configured pins (such as FFmpeg WASM modules, <code>heic2any</code>, fallback image
      codecs, and Tesseract language data) are loaded by versioned CDN URL without SHA-256 checks.
      You can remove cached engine binaries and model weights anytime from AI Vision Lab or by
      clearing site data / storage in your browser settings. Your document content is never
      included in these download requests. Typography assets are also loaded from
      <code>fonts.googleapis.com</code> (stylesheet) and <code>fonts.gstatic.com</code> (font files)
      on startup, which may log standard request metadata (IP address and user agent) per Google’s
      privacy policy.
    </p>
  </section>

  <section class="cz-content-section">
    <h2 class="cz-content-heading">4. Local Storage</h2>
    <p>
      CompressZ stores user preferences (theme choice, appearance density, resource profile,
      engine defaults, per-tool quality memory under <code>cz-tool-prefs-v1</code>, local
      workflow shortcut counters under <code>cz-workflow-memory-v1</code>, dismissed suggestions,
      pinned tools and per-tool profiles) locally in <code>localStorage</code> under keys
      prefixed <code>cz-</code> plus <code>theme</code>.
      No document bytes or filenames are ever persisted in localStorage.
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
  .cz-privacy-callout-box {
    padding: 1.15rem 1.35rem;
    border-radius: var(--r);
    background: var(--surface2);
    border: 1px solid var(--border);
    font-size: 0.92rem;
    line-height: 1.5;
    color: var(--text);
  }
  .cz-content-section {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    font-size: 0.94rem;
    line-height: 1.6;
    color: var(--text-2);
  }
  .cz-content-section code {
    overflow-wrap: anywhere;
    word-break: break-word;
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
</style>
