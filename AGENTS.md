# AGENTS.md — CompressZ contributor & agent guide

This file is the fast path for anyone (human or AI) changing CompressZ. It
records the engine invariants, the settings model, privacy constraints, and
the exact verification commands. **Read this before editing engine code or
user-facing claims.** When this file and the code disagree, the code wins —
then fix this file in the same change.

## What CompressZ is

CompressZ is a client-side, no-backend file utility: it compresses images,
PDFs, video, audio and GIFs; converts between media/office/PDF formats; runs
OCR on scanned PDFs; and optionally classifies images locally to tag them and
sort by predicted label. Everything runs in the browser through Canvas,
WebAssembly, and Web platform APIs. There is no server that receives files,
no analytics, and no cookies. The only outbound runtime data is anonymous crash
diagnostics (Sentry, enabled by default, opt-out in Settings) and static
engine/model assets from CDNs — never file bytes. See `PRIVACY.md` §7.

It is a fork of [CompressF](https://github.com/ADJ189/CompressF). The deployed
site is <https://compressly26.pages.dev>; the repo lives at
<https://github.com/ADJ189/compressz>.

## Quick start (npm is canonical)

GitHub Actions and Cloudflare Pages use **Node/npm**. CompressZ requires Node
`>=26.0.0` (Node 26 LTS or better).

```bash
npm ci                       # install from package-lock.json
npm run dev                  # http://localhost:5173
npm run build                # dist/ + strip >25 MiB assets
npm run preview              # serve dist/
npm run typecheck            # tsc --noEmit + svelte-check (covers .svelte)
npm run lint                 # ESLint (0 errors expected; warnings tolerated)
npm run test:e2e             # Playwright, Chromium + WebKit + Firefox, desktop + mobile
npm run test:webcodecs       # opt-in real Mediabunny encode (needs esm.sh + WebCodecs)
npm run bench                # opt-in image benchmark → bench-results/ (not CI)
npm run lighthouse           # optional Lighthouse CI
```

One-time browser install for e2e:

```bash
npx --no-install playwright install chromium webkit firefox
```

There is no second CI toolchain to keep in sync: `package.json` and
`package-lock.json` remain the canonical manifest for CI, Cloudflare Pages,
Playwright and Lighthouse. **Bun** (`bun.lock`, `bunfig.toml`,
`scripts/bun-preload.ts`) is committed alongside **Node.js** for tasks where
Bun excels — native parallel TypeScript unit tests (`bun test --parallel`,
~6.8s, zero transpile cache), sub-second single-suite iteration, ahead-of-time
precompiled test runs (`bun test --aot`), type-checked test runs
(`bun test --check`), fast script execution (`bun run`), and offline lockfile
migration. Parity between `bun.lock`, `package.json`, and `package-lock.json`
is enforced automatically by `tests/hallmark.test.ts` (run on every CI `npm test`
job); resync after dependency changes by removing `bun.lock` first so Bun
re-imports `package-lock.json`:
`rm -f bun.lock && bun install --lockfile-only --save-text-lockfile --offline`
(on PowerShell: `Remove-Item bun.lock -ErrorAction SilentlyContinue; bun install --lockfile-only --save-text-lockfile --offline`). Because
`bun.lock` is committed, Cloudflare Pages **must** configure an explicit
`npm ci` install step (pinning Node 26 / `.node-version` alone does **not**
stop Pages from auto-detecting `bun.lock`). Local **Deno** (`deno.json`,
gitignored) remains temporarily supported and is slated for removal after a few
months. For the full GitHub re-review and Cloudflare Pages deployment
specification, see [STANDARDS.md](STANDARDS.md).

### Verification checklist (run all before calling work done)

1. `npm test` (and optionally `bun test --parallel` / `bun test --aot` / `bun test --check`, or legacy `deno test --allow-read --allow-env` locally) — runs all suites offline (83 test files, 595 tests including automated `bun.lock` parity — run `npm test` to see the exact current count).
2. `npm run typecheck` — must be clean. This runs `tsc --noEmit` **and**
   `svelte-check`; `tsc` alone never inspects `.svelte` files, so a clean
   `tsc` is not evidence that the UI type-checks.
3. `npm run lint` — must be **0 errors**. The repo currently has ~180
   pre-existing `@typescript-eslint/no-explicit-any` warnings; do not add new
   ones, but do not treat the existing count as failure.
4. `npm run build` — must succeed; `dist/assets` and `dist/wasm` must contain
   **no file ≥ 24 MiB** (Cloudflare Pages rejects any single file over 25 MiB).
5. `npm run test:e2e` — the `chromium-desktop`, `chromium-mobile`,
   `webkit-desktop`, `webkit-mobile` and `firefox-desktop` projects must pass.
   The config caps workers at 3 by default (overridable via `PW_WORKERS`)
   because 8 Chromium workers caused timeout flakes on constrained machines. It builds and serves `dist/`
   itself. Benchmarks are excluded unless `BENCH=1`; `npm run bench` also
   switches the server to `vite dev` so they can import engine modules.

Optional local extra: `npm run lighthouse`.

`npm run test:webcodecs` is the real-encode proof for the fast path: it records
a VP8/Opus clip with MediaRecorder, runs the shipped `videoViaWebCodecs()`, and
re-opens the result with Mediabunny to assert a readable MP4 with decodable
video **and** audio. It is opt-in (`WEBCODECS_E2E=1`, `vite dev`, network to
`esm.sh`) and excluded from normal runs and CI, because encoder availability
and CDN access vary by machine. Run it when changing `webcodecsVideo.ts`.

If a change affects only docs, 1–2 are still required; run e2e when routed UI,
settings, routing, or privacy copy changes.

### Benchmarks (opt-in, never CI)

`npm run bench` sets `BENCH=1`, switches the Playwright web server to
`vite dev` (so the spec can import the real `compressImage()` module) and runs
`e2e/bench.spec.ts` on Chromium desktop. Pass `-- --project=webkit-desktop` to
compare engines. Output JSON is written to `bench-results/` (gitignored) and a
table is printed. Timings are machine-dependent; the benchmark is a
repeatability harness, not a pass/fail gate. Normal `npm run test:e2e` ignores
the file entirely. Both opt-in suites refuse to reuse a running production
preview; `PW_REUSE_SERVER=1` is only for npm-less environments that started
`vite dev` manually.

## Repository map

```
index.html                 minimal HTML host with mount element (#app)
functions/cf-cdn/[[path]].ts  Cloudflare Pages same-origin CDN/WASM proxy (`/cf-cdn/<host>/<path>`)
src/main.ts                Svelte 5 bootstrap (mounts App to #app)
src/init.ts                Trusted Types policy (`default` + `compressz-html-inspect`), early theme/scheme, watchdog
src/App.svelte             root coordinator: AppShell + routed views
src/app/                   application shell components (Svelte 5)
  AppShell.svelte          two-pane desktop / drawer mobile layout
  Header.svelte           status, theme toggle, settings/tools triggers
  Navigation.svelte       vertical navigation with active route state
  ToolsDialog.svelte      compact modal selector for tools
  ShortcutsDialog.svelte  accessible keyboard shortcuts reference sheet
  SettingsDialog.svelte   sectioned preferences modal
src/routes/                route components (Svelte 5)
  Home.svelte             workbench: search, filter, pins, queue panel
  Images.svelte           image compression with format and quality controls
  Pdf.svelte              PDF compression (structural & raster)
  PdfSuite.svelte         comprehensive PDF workstation (split, organize, studio, watermark, crop, forms, protect, repair, redact)
  Video.svelte            video compression (WebCodecs & FFmpeg)
  Audio.svelte            audio compression & bitrate selection
  Gif.svelte              GIF optimization & WebM conversion
  Ocr.svelte              printed & handwriting OCR engine workbench + searchable PDF export
  MergePdf.svelte         PDF merger with reordering
  ImagesToPdf.svelte      images to PDF with optional local AI sort
  Convert.svelte          multi-format converter (video, audio, office, images)
  PdfMarkdown.svelte      PDF → Markdown extraction & ZIP export
  Archives.svelte         ZIP (Zip64), 7-Zip (lazy CDN), TAR, TAR.GZ & GZIP workbench
  Vault.svelte            AES-256-GCM & chunked CZ25S file encryption vault
  ExifEditor.svelte       Lossless EXIF/IPTC/XMP inspector, editor & privacy stripper
  Compare.svelte          Multi-mode Image Compare Pro with SSIM/PSNR/MAE/RMSE
  Barcodes.svelte         QR & 1D/2D barcode generator/scanner (BarcodeDetector + ZXing WASM)
  Utilities.svelte        Pattern batch rename, multi-algo checksums, and Base64 tool
  ImageStudio.svelte      WebGL2 filters, .cube 3D LUT, Tone Curves, GLSL shaders, Dither, Warp & Stego
  LayoutLab.svelte        Collages, Stitch, 61 Social Presets, Code Cards & dHash64 Duplicate Finder
  ColorVectorLab.svelte   Color converter, WCAG/APCA, 42 Palette Formats, Scopes, Fractals & SVG Tracer
  AiVisionLab.svelte      Zero-MB Document Scan & Spot-Heal + Rust/WASM ONNX & Candle Vision Lab
  About.svelte, Docs.svelte, Privacy.svelte, Settings.svelte
src/components/            reusable UI atoms (Svelte 5)
  FileDropzone.svelte     drag & drop file ingestion area
  FileCard.svelte         compact job item with status, size & action
  FileQueue.svelte        ordered list of jobs with batch actions
  ProgressStatus.svelte   real-time progress bar and status line
  HubHeader.svelte        unified wrapped hub tool strip with zero sideways scrolling
  StudioShell.svelte      unified Studio & Labs window bar, collapsible inspector & mobile dock
  CompressHubHeader.svelte compression hub quick switcher (Images/SVG/PDF/Video/Audio/GIF/Images→PDF)
  MacIcon.svelte          macOS-style vector icon glyphs & squircles
  ToolCard.svelte         rectangular interactive tool card with squircle icon
  ToolGrid.svelte         responsive CSS grid container for tool discovery
  ToolsMegaMenu.svelte    accessible desktop navigation mega menu
  ToolLoadingView.svelte  adaptive skeleton loader for lazy tool routes
  ActionPalette.svelte    CloudConvert-style universal upload modal with device acceleration & batch validation
  WarningBanner.svelte    accessible deduplicated EngineWarning banner with expandable details
src/router.ts              History API router, dispatches to store
src/store.ts               pure TypeScript reactive store (Svelte 5 contract)
src/toast.ts               toast notifications
src/style.css              app stylesheet: tokens + floor rules
src/styles/workbench.css   scoped utility styles (`.cz-*`)
src/lib/                   pure framework-independent TypeScript engines
  pdfTools/                modular PDF suite utilities (split, organize, crop, watermark, forms, redact, security, repair)
  conversions/             multi-format conversions (pdfToWord, pdfToExcel, pdfToPpt, excelToPdf, odf, rtf, epub, officeWasm, officeWorker, vectorOfficePdf, common)
  archives.ts              multi-file archive packing & unpacking (.tar.gz, .tgz, .tar, .zip, .7z, CHECKSUMS.sha256)
  sevenZip.ts / sevenZipWorker.ts  lazy CDN 7z-wasm bridge & worker execution
  reedSolomon.ts / par2.ts / recoveryWorker.ts  GF(2^8)/GF(2^16) Reed-Solomon FEC & PAR2 create/verify/repair
  opfsStream.ts / wakeLock.ts      OPFS/picker disk streaming & Screen Wake Lock guard
  tar.ts                   bounded streaming UStar TAR writer & reader with traversal guards
  fileRouter.ts            binary magic signature detection & routing
  fileEncryption.ts        CZ26 (Argon2id + HKDF-SHA512 + AES-256-GCM / XChaCha20-Poly1305 + RS FEC) & legacy CZ25/CZ25S decrypt
  passphraseStrength.ts    client-side passphrase entropy & strength evaluator
  qpdfWasm.ts / qpdfWorker.ts      isolated QPDF WebAssembly execution bridge & worker
  cfCdn.ts                 same-origin Cloudflare Pages `/cf-cdn/` proxy helper with direct CDN fallback
  cdnIntegrity.ts          SRI / SHA-256 asset pins (`CDN_ASSET_PINS`, `applyScriptSri`, `fetchVerifiedCdnBytes`)
  engineError.ts           typed EngineError diagnostic reports & bounded logging
  engineWarmup.ts          concurrent per-engine CDN/WASM warmup progress tracker
  clipboard.ts             DOM-free async clipboard helper with unavailable/failed discrimination
  toolRegistry.ts          single catalog for Home cards, ToolsDialog, ToolsMegaMenu & loading skeletons
  routePrefetch.ts         canonical lazy route loader table + intent/idle prefetcher
  warnings.ts              EngineWarning deduplication & merge helpers
  pdfToMarkdown.ts         column-aware PDF to Markdown + ZIP bundle
  markdownPreview.ts       safe Markdown & math preview renderer with XSS sanitization
  ocrEngines.ts            unified OCR engines (Tesseract.js 5 + PaddleOCR)
  searchablePdf.ts         invisible OCR text layer + page raster → searchable PDF
  ocrHandwriting.ts        English handwriting recognition (TrOCR candidate)
  motion.ts                native Web Animations API (zero dependencies)
  zip.ts                   secure ZIP read/write with path sanitization
  settings.ts              cz-settings-v2 + resolveExecutionProfile()
  browserProfile.ts        Chromium/WebKit/Gecko (Desktop & Mobile) optimization profiles
  resourceManager.ts       Adaptive Resource Guard (admission, queue, snapshot)
  recommendations.ts       deterministic contextual suggestions + dismissals
  recents.ts               cz-recent-tools / cz-favourite-tools helpers
  stagedQueue.ts / studioHub.ts  staged file intake & canonical Studio/AI/Archive hub tool lists
  workbench.ts             home search, pins, live queue panel
  theme.ts                 light / dark / system preference
  platform.ts              device detection + performance-tier recommendation
  gpu.ts / webgl.ts        shared canvas helpers + one shared WebGL2 context
  gpu/computeKernels.ts    shared WebGPU WGSL compute pipeline (alpha matte, resample, blur, Sobel, 3D LUT+hist, bokeh, OCR preproc, VideoFrame importExternalTexture)
  hardwareProbe.ts         zero-network WebGPU/WebGL2/WebCodecs HW-SW/Audio/ImageDecoder/WASM capability probe
  aiEngine.ts / aiVision.ts  self-hosted Rust/WASM (Candle + RTen) classifier & Vision Lab
  ai/                      modelManifest.ts, verifiedModelFetch.ts, aiWorker.ts, aiWorkerClient.ts, webgpuKernels.ts
  filters/                 50+ filter presets, .cube 3D LUTs, Tone Curves, WebGL2 ping-pong shaders, 14 dithers + ASCII
  imageEdit/               4-corner homography warp, 26 vector shape masks, grid split, watermark & CZSG LSB stego
  layout/collageStitch.ts  Collage/Stitch planners, 61 social presets, zero-dep code tokenizer & SVG cards
  color/colorStudio.ts     Color space conversions, WCAG/APCA, 42 palette exporters, scopes & fractals
  vector/tracer.ts         Cleanroom color-quantized Raster → SVG contour tracer
  duplicateFinder.ts       64-bit perceptual dHash & SHA-256 duplicate clustering
  wasm/                    Self-hosted Rust/WASM (`public/wasm/*[_simd].wasm*`) bridges (`verifiedWasm`, `wasmChecksums`, `imagingWasm`, `coreWasm`, `cryptoWasm`, `codecsWasm`, `av1Wasm`) + TS fallbacks
crates/                    Rust/WASM workspace: compressz-ffi, compressz-imaging, compressz-core, compressz-crypto, compressz-codecs, compressz-av1, compressz-office, compressz-ai-{common,classify,ocr,vision}
  imageDecode.ts           native decode + lazy heic2any fallback
  batch.ts                 concurrency-limited batch runner
  thumb.ts                 cached preview thumbnails
  ffmpeg.ts                FFmpeg.wasm singleton + single progress handler
  pdfLibs.ts               cached pdf.js (same-origin blob: worker) / pdf-lib loaders
  avifEncode.ts / avifWorker.ts  single-threaded @jsquash/avif in 'self' module worker
  codecs/                  BMP/ICO/QOI, separable resample kernels, JXL/OxiPNG/MozJPEG/TIFF/UPNG
  exif.ts / imageCompare.ts  lossless container EXIF editor/stripper & pixel diff metrics
  barcodes.ts / batchRename.ts / hashTools.ts / base64Tools.ts  QR, rename, hashes & Base64
  compressImage.ts / compressPdf.ts / compressVideo.ts / compressAudio.ts
  webcodecsVideo.ts        capability-gated WebCodecs + Mediabunny route (HW/SW probed, AV1 MP4/WebM)
  webcodecsAudio.ts        capability-gated WebCodecs + Mediabunny / Web Audio PCM16 WAV fast path
  av1VideoWorker.ts        isolated worker running streaming pure-Rust `rav1e` AV1 OBU encoding
  videoMeta.ts             shared video metadata + no-upscale size planner
  qualityGuard.ts          SSIM / scale guard for lossy image output
  compressGif.ts / optimizeSvg.ts / convertMedia.ts / convertOffice.ts
  convertPdf.ts / imagesToPdf.ts / mergePdf.ts / types.ts
  options.ts               UI state → engine option builders (the single
                           mapping layer for every route; see below)
tests/                     test suite (verified 100% passing)
  assert.ts                zero-dependency test assertions
  hallmark.test.ts         anti-slop and CSS floor compliance tests
  ocr.test.ts              OCR engine & handwriting disclosure tests
  options.test.ts          route → engine option contract tests
  odf.test.ts              ODT/ODS/ODP/RTF/EPUB ZIP mimetype storage, parsing, cross-conversion & XSS/formula tests
  pdfToMarkdown.test.ts    PDF → Markdown reading order, tables & SHA-256 tests
  qualityGuard.test.ts     image scaling ceiling tests
  recommendations.test.ts  natural ordering and format recommendation tests
  resourceManager.test.ts  workload estimation and allocation failure tests
  settings.test.ts         default settings and profile resolution tests
  zip.test.ts              ZIP path traversal and round-trip tests
  archives.test.ts         TAR/GZIP round-trip, malformed-header and bomb limits
  securityAndRepair.test.ts PDF 2.0 AES-256 args, CZ26/CZ25 vault, xref salvage, MP4 honesty
  recovery.test.ts         GF(2^8)/GF(2^16) Reed-Solomon FEC & PAR2 create/verify/repair tests
  passphraseStrength.test.ts client-side passphrase strength & entropy scoring tests
  searchablePdf.test.ts    raster-to-point coordinate math and coverage
  engineError.test.ts      engine error classification, logs, and diagnostics
  privacy-parity.test.ts   storage-key / CDN-host parity with PRIVACY.md
  cfCdn.test.ts            Cloudflare Pages `/cf-cdn/` proxy & cache-header parity tests
  toolLanding.test.ts      tool-first landing grids & CSS floor compliance
  safariProxy.test.ts      Safari E2E proxy, PDF inspection, sanitize & WebDriver retry tests
  phase2Studio.test.ts     filters, .cube LUT, curves, dithers, homography, masks & steganography tests
  phase3Labs.test.ts       collage, stitch, code cards, 42 palette formats, scopes, SVG tracer & dHash tests
  aiVision.test.ts         document quad detector, spot-heal inpaint, depth bokeh & mocked ONNX pipeline tests
  chaosResilience.test.ts  Chaos Monkey storage/capability/corrupt-header fault injection & batch validation tests
```

## UI → engine options

Routes keep human-facing state (quality as 0–100, a page-size id, bitrate in
kbps); engines in `src/lib/` take `quality` 0–1, `maxWidth`/`maxHeight`,
`{ w, h }` page points and `audioFormat`/`audioBitrate`. **Never map those by
hand in a route.** Import the builder from `src/lib/options.ts`:

| Route state | Builder | Engine call |
| --- | --- | --- |
| `ImageState` | `imageOptions()` | `compressImage()` |
| `PdfState` | `pdfOptions()` | `compressPdf()` |
| `VideoState` | `videoOptions()` | `compressVideo()` |
| `AudioState` | `audioOptions()` | `compressAudio()` |
| `GifState` | `gifOptions()` | `compressGif()` |
| `ImagesToPdfState` | `imagesToPdfOptions()` | `imagesToPdf()` |

`tests/options.test.ts` pins these contracts. Download names come from the
produced blob (`outputFilename()` in `types.ts`), never from the requested
format, because encoders fall back (AVIF → WebP) and convert (GIF → WebM,
multi-page PDF → ZIP).

Heavy runtime engines (FFmpeg.wasm, PDF.js, pdf-lib, Tesseract.js,
mammoth.js, html2canvas, heic2any) are **not** npm dependencies. They are
dynamically loaded from versioned CDN URLs at first use inside the relevant
`lib/*.ts` file so the initial bundle stays small. SRI / SHA-256 verification
in `src/lib/cdnIntegrity.ts` applies **only** to assets with configured pins
(`mammoth.js`, `html2canvas`, `Tesseract.js` runtime/worker/core scripts,
`7z-wasm`, `qpdf-wasm`, `pdf.worker.mjs`, and `zxing-wasm`); ESM imports such as
the FFmpeg modules (`@ffmpeg/ffmpeg`, `@ffmpeg/core`), `heic2any`, and
`pdfjs-dist`/`pdf-lib`/`fontkit` ESM wrappers, as well as Tesseract language
`.traineddata` files, are version-pinned without SHA-256 checks in
`cdnIntegrity.ts`. Real npm dependencies are intentionally minimal:
`@noble/hashes`, `@noble/ciphers`, `@sentry/svelte`, `svelte`, plus build/test
tooling. `@huggingface/transformers`, `onnxruntime-web`, React, `@types/react`,
and `animejs` have been completely removed.

## Engine truths (do not overstate these)

These are the claims the UI, README, Settings diagnostics, and changelog must
match. Several were previously wrong; don't regress them.

### Images
- Canvas 2D; `OffscreenCanvas` when available; optional WebGL2 texture-draw
  resize (`resizeViaWebGL`) with silent Canvas2D fallback.
- GPU acceleration for images means **WebGL2 resize + `desynchronized` 2D
  hint**, plus opt-in/auto **WebGPU WGSL compute** (`src/lib/gpu/computeKernels.ts`)
  for resampling (`nearest`, `bilinear`, `lanczos2`, `lanczos3`, `mitchell`,
  `catmull-rom`), Gaussian blur, Sobel edge blend, `.cube` LUT + histogram,
  alpha masking, depth bokeh, and OCR preprocessing. In `webGpuCompute: "auto"`,
  WebGPU runs only on non-fallback desktop adapters; explicit `"on"` permits
  software fallback adapters. Images and OCR additionally check their saved
  `settings.gpu.images` / `settings.gpu.ocr` toggles, while Image Studio and AI
  Vision post-processing (`applyAlphaMaskRgbaAsync`, `applyDepthBokehRgbaAsync`)
  gate solely on `webGpuComputeEnabled`.
- HEIC/HEIF: native decode first; `heic2any` (lazy CDN) only when native
  decode fails.
- Default output is WebP at quality **82** (`settings.ts`), not 92.
- EXIF/GPS is stripped as a side effect of canvas re-encoding; say so.
- `planOutputSize()` in `qualityGuard.ts` is the only scale planner: a max
  dimension is a ceiling and images are **never upscaled**.
- After a lossy encode, `measureEncoded()` decodes the output at the ≤96px
  sample size (not full resolution), samples source and output to a ≤96×96 luma
  grid and computes global SSIM. Below `SSIM_FLOOR` (0.90) the
  guard retries **once at a higher quality** — never lower — unless a byte
  target is active (then it warns) or the user explicitly requested quality
  <0.70 (an intentional soft look). It never rescales to chase a score, and a
  remaining warning is shown on the file card via the result `format` note and
  unified `EngineWarning` / `WarningBanner` UI.
- AVIF fallback (`avifEncode.ts` + `avifWorker.ts`) runs inside a same-origin
  `'self'` module worker: it prefers self-hosted pure-Rust `rav1e` +
  `avif-serialize` (`compressz_av1[_simd].wasm.gz`), falling back to
  single-threaded `@jsquash/avif` (`codec/enc/avif_enc.js`) in the same worker
  (never cross-origin `avif_enc_mt` pthreads under COOP/COEP).
- A browser that can draw to a canvas but cannot read it back (`toBlob` →
  `null`, `OffscreenCanvas.convertToBlob` → `EncodingError`, `getImageData` →
  `InvalidStateError`) throws a typed `canvasEncodeFailure` `EngineError` naming
  the cause, never a raw DOMException. The Safari e2e harness preflights the
  same capability (`getImageData`/`toDataURL`/`toBlob` on a plain 16×16 canvas)
  before running any canvas suite, and fails in seconds with the matrix (or,
  when `--allow-vm-canvas-skip` / `SAFARI_ALLOW_VM_CANVAS_SKIP=1` is passed on
  hosted desktop CI VMs, warns, skips 2D-canvas-readback checks, and continues
  all non-canvas desktop suites and simulator runs).
- `pdfLibs.ts` fetches `pdf.worker.mjs` into a same-origin `blob:` URL so
  Safari/WebKit does not silently degrade to main-thread PDF parsing.
- Any codec/engine fallback (AVIF → WebP/JPEG, WebP → JPEG, WebCodecs → FFmpeg
  → MediaRecorder, structural PDF → canvas raster, QPDF → JS salvage, `paddle`
  OCR → Tesseract, WebGPU AI → WASM) surfaces an `EngineWarning` via
  `WarningBanner.svelte` / `FileCard.svelte` and uses `"warn"` toasts instead
  of plain `"success"` toasts.
- Consolidated policies, implemented plan contracts, and audit notes live in
  [docs/TECHNICAL_REFERENCE.md](docs/TECHNICAL_REFERENCE.md).

### PDF & PDF → Markdown
- Structural strategy (Low/Recommended): walk XObjects, downscale embedded
  images, re-encode JPEG in place; text/vectors untouched.
- Canvas strategy (Extreme, encrypted-PDF fallback): render pages with PDF.js
  (`colorSpace: 'srgb'`, `intent: 'print'`), assemble with pdf-lib.
- Presets: Low 220 DPI/0.85, Recommended 150/0.72, Extreme 96/0.45.
- Target-size mode binary-searches JPEG quality over **10 iterations**.
- Merge PDF uses `copyPages()` — no rasterisation, text stays selectable.
- **PDF → Markdown** (`src/lib/pdfToMarkdown.ts`, route `/convert/pdf-markdown`):
  - SHA-256 digest of original PDF input computed via `crypto.subtle.digest`.
  - Column-aware reading order reconstruction: clusters text items into lines,
    detects multi-column splits, classifies headings by relative font scale,
    identifies bullet/numbered lists and formats Markdown pipe tables (`formatGfmTable`).
  - **Standalone Markdown (.md) is the primary default download**: exports pure,
    clean Markdown containing all words, GFM tables, and LaTeX math formulas (`$$ ... $$`),
    with zero ZIP overhead and zero external image requirements.
  - Optional complete ZIP bundle containing: `document.md`, `manifest.json`,
    `extraction.json`, `source/original.pdf`, and lossless `assets/pages/*.png`.
  - Advanced engine options: `exportMode`, `formulaFormat` (LaTeX / Plain / HTML),
    `tableFormat` (GFM / HTML / Text), `stripHeadersFooters`, `pageDelimiters`, and `includeFrontmatter`.

### Video / Audio / GIF
- Video: **WebCodecs + Mediabunny fast path → FFmpeg.wasm → Rust `rav1e` AV1
  WASM fallback (AV1-encoder-unavailable only, video-only MP4/WebM) →
  MediaRecorder**. Only simple request shapes take the WebCodecs fast path:
  H.264/HEVC/AV1 in MP4, VP8/VP9/AV1 in WebM, AAC (MP4) or Opus (WebM), the
  default `fast` video preset, and **no** MKV container preference, 10-bit,
  edit proxy, two-pass, audio passthrough, multi-audio or subtitle passthrough.
  Mediabunny has no encoder-speed preset, so an explicit ultrafast/medium/slow
  choice routes to FFmpeg.
- The fast path is capability-gated per run: `canEncodeVideo` and
  `canEncodeAudio` must accept the exact output configuration, the input and
  its tracks must decode, and any discarded video/audio track aborts back to
  FFmpeg. Audio is never silently dropped on the WebCodecs path; the Rust
  `rav1e` AV1 fallback is video-only and emits a warning.
- Mediabunny always writes a real container (`Mp4OutputFormat` /
  `WebMOutputFormat` + `BufferTarget`). Never concatenate raw NAL units.
  It is a lazy `esm.sh` import, not an npm dependency.
- WebCodecs `isConfigSupported({ hardwareAcceleration: "prefer-hardware" })` is
  an ignorable browser hint, not proof of hardware acceleration. The Settings
  Video GPU toggle only affects the MediaRecorder/GIF frame canvas hint;
  `engines.video.hardwareAcceleration` controls WebCodecs preference.
- Audio: **Web Audio PCM16 WAV** (no WASM) and **WebCodecs + Mediabunny** for
  AAC (`.m4a`) / Opus (`audio/webm`, `.webm`) when supported, falling back to
  **FFmpeg.wasm**. MP3, OGG, and standalone FLAC always route through
  FFmpeg.wasm.
- GIF: `gifToVideo` attempts a streaming **ImageDecoder** (or Rust GIF decoder)
  + **WebCodecs + Mediabunny** fast path (64 MiB decoded-pixel budget, skips
  FPS conversion and MKV requests) before falling back to **FFmpeg.wasm**.
  Regular GIF optimization is FFmpeg.wasm-only. Audio/GIF Settings GPU toggles
  remain no-ops for FFmpeg paths.
- VP8/VP9 mux to `.webm`; H.264/H.265 to `.mp4`; AV1 defaults to `.mp4` and
  honors `videoContainer: "webm"`; `videoContainer: "mkv"`, multi-track audio,
  or subtitle passthrough forces `.mkv`. Keep filename, MIME type, and
  container in sync in `types.ts` (`audio/webm` maps to `.webm`).
- Multi-track/subtitle handling uses ffmpeg stream wildcards; subtitle burn-in
  is not implemented (no libass guarantee in the CDN core).
- Video/Audio/GIF queues are intentionally sequential. Canvas-only
  Images/PDF batches use `runBatch()`, and every batch item still passes
  through `runScheduled()` for global admission.

### OCR (Printed Text & Handwriting Recognition)
- **Printed Text OCR:**
  - **Tesseract.js 5 is the stable default.** `auto` resolves to Tesseract.
  - **PaddleOCR PP-OCRv5** runs inside `compressz_ai_ocr.wasm` (`rten` ONNX DBNet
    + SVTR + pure-Rust box unclip & CTC decode using commit-pinned Hugging Face
    `PaddlePaddle/*PP-OCRv5_mobile*_onnx` + `monkt/paddleocr-onnx` dictionaries), automatically
    falling back to Tesseract (`paddle-fallback-tesseract` `EngineWarning`) when
    unavailable or in unsupported configurations. Never label it as a VLM.
  - Math/Greek symbol mode appends `+equ` when Tesseract runs (`<language>+equ`, defaulting to `eng+equ`). PP-OCRv5 English and Chinese dictionaries already include Greek letters and most math symbols natively (except rare glyphs such as `∈`/`∉` in EN), so `symbolMode` runs directly on PP-OCRv5 when `paddle` is selected for a supported language.
  - OCR page seeds engine/language from Settings → Compression → OCR defaults
    and keeps its default render DPI (200) independent of resource mode.
  - OCR renders and embeds one page at a time (`openPdfDocument()` + a
    per-page canvas, then `addPage()`), releasing each page blob and canvas
    after recognition. Don't go back to rendering every page up front.
  - **Output** is `searchablePdf.ts`: each page raster plus an invisible
    (`opacity: 0`) text layer placed from the engine's word boxes, with
    px→pt/page-height conversion. Words below 30 confidence are not placed, and
    a word containing a glyph the embedded Noto Sans subset lacks is skipped and
    reported (`describeTextLayerGap`), never drawn as tofu. Coverage is
    Latin/Cyrillic/Greek/Vietnamese only; CJK/Arabic/Indic stay image-only.
  - The route accepts PDFs **and** images, and offers searchable PDF, plain
    text, or both. Handwriting mode is plain text only.
  - Batch OCR is sequential and awaits each file; a bare `forEach()` here was a
    real crash bug.
- **English Handwriting Recognition:**
  - Dedicated mode in `src/lib/ocrHandwriting.ts`, distinct from printed OCR.
  - Candidate model: `Xenova/trocr-small-handwritten` (quantized encoder/decoder
    + tokenizer, ~65 MB commit-pinned download, SHA-256 verified and cached under `cz-ai-models-v1`).
  - Explicitly scoped to English handwriting only; surfaces a clear disclaimer
    and size disclosure before download.
  - Operates on cropped, line-segmented text crops (`detectTextLines`) via
    horizontal projection profiling; never attempts full-page arbitrary scans
    in a single unsegmented pass.
  - Honest runtime reporting: neural inference runs in isolated Rust/WASM
    (`getHandwritingBackend()` returns `"wasm"`).
  - **Zero LaTeX Hallucination:** Never attempts to hallucinate handwritten math
    or formulas into fake LaTeX code. Handwritten equations and diagrams are
    preserved as visual crops.

### Local AI / Smart Analyze
- Self-hosted Rust/WASM engine (`compressz_ai_classify.wasm` / `compressz_ai_vision.wasm`)
  inside isolated worker `aiWorker.ts`:
  `onnx-community/mobilenet_v2_1.0_224` (`efficient`, RTen ONNX q8, ~4 MB) or
  `google/vit-base-patch16-224` (`powerful`, Candle Safetensors, ~330 MB).
- All Hugging Face weights are pinned to immutable 40-char commit SHAs, verified
  by SHA-256 before execution and on cache reads (`cz-ai-models-v1`), and never
  load `.bin` pickle weights.
- Backend selection is honest: neural inference executes in Rust/WASM
  (`backend: "wasm"`), and Vision Lab post-processing (mask compositing,
  inpainting, bokeh) currently runs on CPU via Rust/WASM and Canvas/RGBA
  routines. Never call a WASM neural pass GPU-accelerated.
- Settings → AI Engine → **Inference backend** (`ai.backend`) offers `auto`,
  `webgpu` and `wasm`. Changing it calls `unloadModels()` so the next Smart action
  releases worker/GPU memory cleanly.
- `sortByPredictedLabel()` orders by the classifier's predicted label. Smart
  Analyze does **not** compute embeddings or visual-similarity groups. The
  separate `guessContentType()` heuristic (edge density + palette size) only
  guesses photo vs graphic/document.
- Models are downloaded on first use and cached by the browser; no image is
  uploaded.

### Other tools
- SVG optimiser is pure TypeScript, zero dependencies; it strips `<script>`,
  inline event handlers, and `javascript:` URLs.
- DOCX→PDF is an image-based PDF (use TXT for selectable text);
  PPTX→PDF/TXT is text reconstruction, not layout-accurate. Legacy
  `.doc`/`.ppt` are unsupported.
- ZIP read/write is zero-dependency, built on `CompressionStream` /
  `DecompressionStream('deflate-raw')`.
- TAR/GZIP (`tar.ts`, `archives.ts`) are untrusted-input parsers: the size field
  is validated before the offset math (a negative size used to hang the tab),
  entry names go through `sanitizeTarPath()` on read **and** write, entry count
  and total bytes are capped, and decompression is cancelled at
  `MAX_DECOMPRESSED_BYTES` (256 MB). Do not remove those guards to "simplify".
- PDF repair (`pdfTools/repairPdf.ts`) rebuilds the xref around the recovered
  `/Type /Catalog` object and shifts offsets for any prepended header. MP4 repair
  restores a missing `ftyp`, validates `stco`/`co64` chunk offsets iteratively
  (shifting by `+24` when `ftyp` was omitted or preserving offsets when a 24-byte
  `ftyp` was stripped), enforces a nesting depth limit, and refuses fragmented
  (`moof`), ambiguous, or out-of-bounds files; a recording with no MOOV index is
  reported as unrecoverable, never handed back as "repaired".
- qpdf-wasm 0.3.0 binds `console.*` when its factory runs and ignores
  `print`/`printErr`, so `qpdfWasm.ts` bridges console across `initQpdf()` and
  captures output during `callMain()`. Keep that bridge or diagnostics vanish.

## Settings and the execution profile

- Persisted key: `cz-settings-v2`. Legacy `cz-settings-v1` is read once to
  migrate GPU/engine choices (including the old `performanceMode` tier, which
  is mapped onto `resourceMode`). `theme` is separate.
- `resolveExecutionProfile()` in `src/lib/settings.ts` is the **single source
  of truth** for this session's resource profile: tier, AI model tier,
  backend preference, concurrency, image-dimension cap, FFmpeg threading,
  video preset, GPU recommendation.
- Before it existed, each resolver independently called
  `recommend(detectPlatform())`, so a manual resource mode changed the label
  but not the AI model/concurrency/threading. Do not reintroduce that.
- `resourceMode` (`auto` / `memory-saver` / `balanced` / `maximum`) is the
  supported control. It replaced the old `performanceMode`
  (`efficient`/`balanced`/`powerful`), which is migration-only and must not be
  rendered as a second overlapping control. It is a **resource** mode, not a
  quality goal: it must not silently lower output quality or resolution.
  Explicit per-engine overrides win: `ai.modelTier`, `ai.backend`,
  `resourceLimits.concurrency`, `resourceLimits.maxImageDim`, and the video
  preset.
- Tier defaults: concurrency 1/2/3; image cap 6000/10000/0 (0 = uncapped);
  AI tier efficient/efficient/powerful; video preset
  ultrafast/fast/medium. `resourceLimits.*: 'auto'` defers to the tier.
- GPU toggles are seeded from device detection on first run only; after that
  they are explicit user choices. `GPU_CAPABLE` is images/pdf/ocr/video.
- Settings is a sectioned dialog (`src/app/SettingsDialog.svelte`): General,
  Appearance, Performance, AI engine, Suggestions, Compression, Privacy &
  data, Diagnostics, Support. Tests must click `#settings-nav` before asserting
  section content. Its Appearance section includes `workspaceWidth`
  (`standard` / `wide` / `fullscreen`, `Alt+Shift+F`) and `zenCompactChrome`
  (`Ctrl/Cmd+\`) which expand all routed views via `--cz-workspace-max-w`,
  `--cz-workbench-max-w`, and `--cz-prose-max-w` without changing the modal
  Settings dialog layout.
- Theme preference is three-way (`light`/`dark`/`system`) in `lib/theme.ts`
  under the existing `theme` key. `data-theme` always receives the *resolved*
  value (`light`/`dark`), so `[data-theme="dark"]` rules stay valid.
- Color scheme preference is four-way (`polished`/`origin`/`lime`/`soft-rose`) in
  `lib/theme.ts` under key `cz-color-scheme` (legacy `blood-moon` migrates
  automatically to `soft-rose`). It controls `data-color-scheme` on
  `document.documentElement` (`polished` = emerald/mint, `origin` = classic
  indigo-blue, `lime` = OKLCH lime, `soft-rose` = warm rose-coral).
  High-contrast toast notifications enforce APCA/WCAG contrast across all modes.
- Universal Upload Hub (`ActionPalette.svelte` & `fileRouter.ts`):
  Selecting or dropping any file in universal upload opens a CloudConvert-style
  dialog displaying file metadata, resolved execution profile hints
  (WebCodecs / WebGL2 Resize / WASM SIMD, worker count), categorized target format
  matrices (`PDF → DOCX/XLSX/PPTX/MD`, `Video → MP4/WebM/MKV/GIF/Audio`, etc.),
  and direct 1-click action cards. All conversions and staging remain 100% offline.

## Adaptive Resource Guard

- `src/lib/resourceManager.ts` is the only admittance path for heavyweight
  work. `runScheduled(job, fn)` takes a job descriptor
  (`kind`, `label`, optional `bytes`/`pages`/`pixels`) and resolves with the
  function's result. Heavy pools: ffmpeg, OCR, PDF rasterisation, AI.
  Light pool: Canvas image/PDF encode.
- `getResourceSnapshot()` returns `estimateOnly: true` plus honest mode
  labels, active/queued counts, `concurrencyLabel`, `engineHint` and a
  pressure notice. It must never claim to read free RAM — browsers don't
  expose it.
- Video/audio/GIF/OCR loops stay sequential end to end (shared FFmpeg
  singleton / one OCR worker). The guard adds global admission control; it
  does not parallelise those engines.
- `resourceStatusLine()` feeds the Settings/queue UI. Do not add a second
  scheduler or bypass `runScheduled()` in a new engine.

## Contextual recommendations

- `src/lib/recommendations.ts` is deterministic and model-free. Rules read
  metadata already on the page (names, byte sizes, MIME types, current
  options) and never mutate anything: the caller applies an action.
- Rules currently shipped: natural filename order (images, images → PDF,
  merge PDF), photo input → WebP instead of PNG, quality ≥ 96 → 82, fixed
  page size → Auto, PDF Extreme/Low-large-file → Recommended, CJK → PaddleOCR
  and Latin/RTL/Indic → Tesseract. Do not add an AI-dependent suggestion
  without gating it on `settings.recommendations.allowAi`.
- Dismissals persist in `cz-recommendations-v1` as `scope:rule:action` keys.
- UI: recommendation banners in the Svelte routes (`Images.svelte`, `ImagesToPdf.svelte`)
  render one primary suggestion at a time; never a modal or repeated toast.
- Applying a suggestion is reversible: each page snapshots the previous
  state and passes an Undo action to `toast()`. Destructive Settings actions
  (`Reset all settings`, `Clear local data`) use a two-step confirm button,
  and closing Settings returns focus to its trigger.

### GPU / platform semantics
- `gpuAvailable()` means **WebGL2 only**. OffscreenCanvas is not proof of GPU
  acceleration and must not be reported as such.
- `canvasPathAvailable()` means WebGL2 **or** OffscreenCanvas (the
  `desynchronized` 2D hint works without WebGL2).
- WebGPU is reported separately from WebGL2; don't conflate them.
- Settings → "This Device" is read-only and computed locally.

## Privacy invariants

- No backend, no uploads, no analytics, no tracking cookies. Never add a
  feature that sends file bytes to a server.
- Anonymous crash diagnostics are the one exception to "nothing leaves the
  device": `src/lib/telemetry.ts` sends scrubbed exception events to
  `sentry.io` (Sentry). It is enabled by default, opt-out via Settings →
  Privacy & data, and `sanitizeSentryEvent()` strips user IDs, IPs, headers,
  URLs, filenames and paths. Do not add a second error-reporting path or send
  anything richer than a scrubbed stack/message.
- CDN hosts currently used at runtime: `cdn.jsdelivr.net` (PDF.js, pdf-lib,
  Tesseract.js runtime/worker/WASM cores, QPDF WASM, mammoth.js, html2canvas,
  7z-wasm, zxing-wasm — pinned via SRI/SHA-256 where supported), `esm.sh`
  (FFmpeg.wasm, Mediabunny, heic2any, jSquash), `tessdata.projectnaptha.com`
  (Tesseract language data), `fonts.googleapis.com` / `fonts.gstatic.com`
  (typography), `sentry.io` (opt-out crash diagnostics), and `huggingface.co` +
  HF LFS CDNs (commit-pinned, SHA-256-verified AI/OCR model weights). When
  running on Cloudflare Pages, `functions/cf-cdn/[[path]].ts` + `src/lib/cfCdn.ts`
  proxy allowlisted CDN/HF fetches same-origin via `/cf-cdn/<host>/<path>`.
- Only static assets/model weights and scrubbed crash events leave the device;
  never file content.
- localStorage keys: `theme` (`light`/`dark`/`system`), `cz-color-scheme`,
  `cz-settings-v2`, `cz-recommendations-v1`, `cz-recent-tools`,
  `cz-favourite-tools`, `cz-convert-profile`, `cz-pdfsuite-profile`,
  `cz-tool-prefs-v1`, `cz-workflow-memory-v1`, `cz-telemetry-opt-out`, and
  legacy `cz-settings-v1`.
  Recent/pinned lists and the per-tool profiles store route names and option
  values only — never file names or contents.
- If you add a CDN host, storage key, or data flow, update **both**
  `PRIVACY.md` and the in-app page at `src/routes/Privacy.svelte` in the same
  change. `tests/privacy-parity.test.ts` fails the suite when a key, host or
  lazily loaded CDN package is missing from `PRIVACY.md`.
- `CREDITS.md` must credit any new third-party code with its license
  (Apache-2.0-compatible only; no GPL/AGPL).

## Code conventions

- TypeScript, no new `any` where avoidable; shared types in `src/lib/types.ts`.
- **UI Architecture:** Svelte 5 with runes (`$state`, `$derived`, `$props`) for
  all UI layers (`src/App.svelte`, `src/app/`, `src/routes/`, `src/components/`).
- **Processing Architecture:** Pure, framework-independent TypeScript in
  `src/lib/`. Zero Svelte imports in `src/lib/`. Any engine module can be
  exercised headlessly in unit test runners (Node.js, Bun, Deno) without DOM or component
  lifecycles.
- **Removed Libraries:** React and `animejs` have been completely removed.
  Motion uses native Web Animations API (`Element.prototype.animate`) in
  `src/lib/motion.ts` with zero external dependencies and instant reduction on
  `prefers-reduced-motion`.
- **Anti-Slop & Four-Skill UI Design Rules:**
  - `design-taste-frontend`: Dense, compact, tool-first layouts. Verb + noun
    action buttons ("Extract Markdown", "Process Document", "Download ZIP").
    No lavender/violet in technical utilities.
  - `frontend-design`: Zero AI tells (no single-word colored accents, no
    all-caps tracked labels, no em-dash fragments, no glued arrows `→`).
  - `hallmark`: The Floor compliance (tokens for colors/radii, instant
    `:focus-visible`, `overflow-x: clip`, reduced-motion compliance, zero
    `transition: all`).
  - `impeccable`: Scannable tabular density, clear state transitions, resilient
    empty/error views.
- CSS lives in `src/style.css` (tokens + floor rules) and `src/styles/workbench.css`
  (scoped `.cz-*` components). Reuse existing custom properties (`--accent`,
  `--text-3`, `--r`, `--t`, …) rather than hardcoding colours/radii/timings.
- Canvas-based engines use `makeCanvas`/`get2D` from `gpu.ts`; don't add local
  copies.
- Loaders (`ffmpeg.ts`, `pdfLibs.ts`, Tesseract/Paddle, imageDecode) must
  clear their cached promise/lock on failure so a transient CDN error doesn't
  poison the rest of the session. Use the single `setProgressHandler()` in
  `ffmpeg.ts`; never stack `ff.on('progress')` listeners.
- File-card error text must be escaped (`esc()`), never interpolated raw into
  `innerHTML`.
- Keep docs truthful. If a claim mentions a backend, tier, format, limit, or
  model name, verify it against the code before shipping.

## Deployment

- Cloudflare Pages serves the static `dist/`. The 25 MiB per-file limit is the
  reason `scripts/strip-oversized-assets.mjs` exists; it uses
  `fileURLToPath()` so it also works on Windows (`new URL(...).pathname`
  produced an invalid `/C:/…` path and silently skipped everything).
- `npm run build` remains the Cloudflare-compatible command. CI uses npm only.
  Because `bun.lock` is committed, Cloudflare Pages **must** configure an
  explicit `npm ci` install step (pinning Node 26 alone does not prevent Pages
  from auto-detecting `bun.lock`).
- COOP/COEP (`Cross-Origin-Embedder-Policy: credentialless`) headers in `vite.config.ts`
  (dev) and `public/_headers` (production) enable `SharedArrayBuffer` for
  multithreaded FFmpeg on Chromium and Firefox desktop; Safari ignores
  `credentialless` and cleanly falls back to single-threaded FFmpeg.wasm.

## Known limitations / deferred work

Do not claim these ship until they do:

- Real-device Safari/iOS parity. Playwright's WebKit projects are not Safari;
  physical hardware verification remains a separate manual release step.
- AST-aware SVG optimisation (current optimiser is regex/token based).
- Embedding-based visual-similarity grouping for Smart Analyze.
- Full offline mode / pre-bundled offline model packs (models are commit-pinned
  and SHA-256-verified on first download and cached under `cz-ai-models-v1`,
  but heavyweight CDN engines/weights still require initial network access).
- PaddleOCR PP-OCRv5 benchmark.

## Changelog & docs

- Add user-visible changes under `## [Unreleased]` in `CHANGELOG.md`.
- Versioning is `1.MM.P`, with `-a1`/`-b1` prerelease suffixes.
- Keep `README.md`, `PRIVACY.md`, `CREDITS.md`, `CONTRIBUTING.md`, and the
  Svelte views in `src/routes/` consistent with this file.
