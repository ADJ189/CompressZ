# CompressZ — AI Agent Operating Roadmap & Codebase Index

> **Fast-Lookup Contributor & AI Agent Playbook**  
> *Designed to orient coding agents in one read and minimize directory scans / token usage*  
> *Last Updated: December 2026 | Package Version: `1.16.0` | Tests: 73 suites (501 tests)*

---

## 1. Executive Summary & Non-Negotiables

**CompressZ** is a 100% client-side, zero-backend, privacy-first file utility workstation running in the browser via Svelte 5, pure TypeScript engines, self-hosted Rust/WASM modules (`crates/*` -> `public/wasm/*`), WebCodecs, WebGL2, WebGPU compute post-processing, `OffscreenCanvas`, Web Streams, OPFS (`cz-tmp`), and WebCrypto.

### Immutable Non-Negotiables
1. **Zero File Bytes Leave the Device**: No backend, no analytics, no tracking cookies. The only outbound network traffic is static CDN/Hugging Face asset delivery and opt-out scrubbed Sentry crash diagnostics (`src/lib/telemetry.ts`, key `cz-telemetry-opt-out`).
2. **Same-Origin CDN Proxy + Integrity Pinning**:
   - On Cloudflare Pages, `functions/cf-cdn/[[path]].ts` + `src/lib/cfCdn.ts` deliver allowlisted CDN assets via `/cf-cdn/<host>/<path>` on `'self'` to avoid cross-origin COEP/CORS/redirect issues, falling back transparently to direct CDN URLs on `localhost`/`127.0.0.1` or static previews.
   - Classic `<script>` UMD loaders and CDN WASM binaries use SRI / SHA-256 verification via `src/lib/cdnIntegrity.ts` (`applyScriptSri`, `fetchVerifiedCdnBytes`, `fetchVerifiedBlobUrl`).
   - Self-hosted `/wasm/*.wasm[.gz]` binaries are SHA-256 verified against `src/lib/wasm/wasmChecksums.ts` by `src/lib/wasm/verifiedWasm.ts`.
   - Hugging Face model weights are pinned to immutable 40-char commit SHAs in `src/lib/ai/modelManifest.ts` and SHA-256 verified on download and `cz-ai-models-v1` cache hits by `src/lib/ai/verifiedModelFetch.ts` (zero pickle `.bin` files).
3. **Minimal `package.json` Runtime Dependencies**:
   - Production deps: `@noble/ciphers`, `@noble/hashes`, `@sentry/svelte` (plus `svelte` in devDependencies).
   - **Forbidden packages**: `react`, `react-dom`, `@types/react`, `animejs`, `@huggingface/transformers`, `onnxruntime-web`. Heavy JS/WASM CDNs (FFmpeg.wasm, Mediabunny, PDF.js, pdf-lib, Tesseract.js, mammoth.js, html2canvas, heic2any, jSquash, QPDF, 7z-wasm, zxing-wasm) are lazy-loaded at point of use.
4. **Canonical `npm` Toolchain & Cloudflare Pages 25 MiB Cap**:
   - Node `>=26.0.0` (`.node-version`, `.nvmrc`). Zero `deno` references allowed inside `package.json` (`tests/hallmark.test.ts`).
   - Every asset in `dist/assets/` and `dist/wasm/` must be `< 24 MiB` (`scripts/strip-oversized-assets.mjs` fails the build on oversized required assets and prunes only disposable `ort-wasm*`).
5. **UI / Engine Layer Separation & Anti-Slop Floor**:
   - `src/lib/` is **pure TypeScript with zero Svelte imports** (testable headlessly via `npm test`).
   - `src/app/`, `src/components/`, `src/routes/` use **Svelte 5 runes** (`$state`, `$derived`, `$props`, `$effect`).
   - Motion uses native WAAPI (`src/lib/motion.ts`). Never use `transition: all` in CSS (`tests/hallmark.test.ts`).
   - Route state -> engine option mapping **must** go through `src/lib/options.ts`.

---

## 2. System Architecture Graph

```mermaid
graph TD
    subgraph Entry ["1. Boot, Security & Shell (Svelte 5)"]
        HTML["index.html (#app)"] --> Main["src/main.ts"]
        Main --> Init["src/init.ts (Trusted Types + Theme/Scheme + Watchdog)"]
        Main --> App["src/App.svelte -> src/app/AppShell.svelte"]
        AppShell["AppShell.svelte (Lazy Routes, Cmd/Ctrl+K, Alt+Shift+F Fullscreen, Cmd/Ctrl+\\ Zen, Global Drop)"] --> Header["Header.svelte"]
        AppShell --> Nav["Navigation.svelte + ToolsMegaMenu.svelte"]
        AppShell --> Dialogs["ToolsDialog.svelte / SettingsDialog.svelte / ActionPalette.svelte"]
        AppShell --> Routes["26 Lazy Routes (src/routes/*.svelte)"]
    end

    subgraph State ["2. Routing, Stores & Option Contract"]
        Router["src/router.ts (History API)"] <--> Store["src/store.ts (Svelte subscribe contract)"]
        Routes --> Options["src/lib/options.ts (Single UI -> Engine Contract)"]
        Routes --> FileRouter["src/lib/fileRouter.ts (Magic Bytes -> Actions)"]
    end

    subgraph Guard ["3. Execution Profile & Resource Guard"]
        Settings["src/lib/settings.ts (cz-settings-v2)"] --> Profile["resolveExecutionProfile()"]
        Platform["src/lib/platform.ts + browserProfile.ts"] --> Profile
        Profile --> ResGuard["src/lib/resourceManager.ts (runScheduled)"]
        Options --> ResGuard
    end

    subgraph Engines ["4. Pure TypeScript Engines (src/lib/)"]
        ResGuard --> Media["Images / Codecs / Filters / Studios / Video / Audio / GIF"]
        ResGuard --> Docs["PDF Compress / pdfTools/* (13) / OCR / PDF->MD / conversions/* (8)"]
        ResGuard --> Crypto["Archives (ZIP/TAR/7z/PAR2) / CZ26 Vault / OPFS Stream"]
        ResGuard --> AI["aiEngine.ts / aiVision.ts / ocrEngines.ts / ocrHandwriting.ts"]
    end

    subgraph WasmAndWorkers ["5. Self-Hosted Rust/WASM, Workers & CDN Proxy"]
        Media & Docs & Crypto --> RustCore["public/wasm/compressz_{imaging,core,crypto,codecs,office}[_simd].wasm*"]
        AI --> AiWorker["aiWorker.ts -> compressz_ai_{classify,ocr,vision}[_simd].wasm.gz"]
        AI --> WebGPU["ai/webgpuKernels.ts (Vision Lab WGSL Post-Processing)"]
        Media --> AvifJxl["avifWorker.ts / jxlWorker.ts / FFmpeg blob: worker / WebCodecs"]
        Docs & Crypto --> Workers["qpdfWorker.ts / sevenZipWorker.ts / recoveryWorker.ts / officeWorker.ts / argon2Worker.ts"]
        RustCore & AiWorker --> VerifiedWasm["wasm/verifiedWasm.ts (SHA-256 vs wasmChecksums.ts)"]
        AiWorker --> ModelFetch["ai/verifiedModelFetch.ts (SHA-256 + cz-ai-models-v1)"]
        ModelFetch & Media & Docs --> CfCdn["cfCdn.ts <-> functions/cf-cdn/[[path]].ts + cdnIntegrity.ts"]
    end
```

---

## 3. Complete File & Route Index (Token-Saving Lookup)

Use this index before searching directories. All paths are relative to repo root.

### 3.1 Root, Config, Functions, Public & Scripts

| Area | Files & Responsibility |
| :--- | :--- |
| **Root Config** | `package.json` (`1.16.0`, npm scripts & security overrides), `package-lock.json`, `vite.config.ts` (CSP/COOP/COEP dev & preview, no prod sourcemaps), `tsconfig.json` (covers `src`, `e2e`, `tests`, `functions`), `svelte.config.js`, `eslint.config.js`, `playwright.config.ts`, `lighthouserc.json`, `wrangler.jsonc`, `.node-version` / `.nvmrc` (`26`), `.cargo/audit.toml`, `index.html`. |
| **Pages Functions** | `functions/cf-cdn/[[path]].ts`: Cloudflare Pages edge proxy `/cf-cdn/<host>/<path>` for allowlisted hosts (`cdn.jsdelivr.net`, `esm.sh`, `tessdata.projectnaptha.com`, `huggingface.co`, `cdn-lfs*.huggingface.co`, `*.cdn.hf.co`, `cas-bridge.xethub.hf.co`), blocks document-capable MIME/extensions (`415`), validates redirect hops, rewrites unpinned `esm.sh` JS imports while preserving digest-pinned scripts byte-for-byte. |
| **Public Assets** | `public/_headers` (enforcing CSP + `require-trusted-types-for 'script'` + COOP/COEP + `/wasm/*.wasm` & `/wasm/*.wasm.gz` cache rules), `public/_redirects`, `public/earlyTheme.js` (pre-paint theme/color-scheme script), `public/favicon.{svg,png}`, `public/robots.txt`, `public/sitemap.xml`, `public/wasm/*` (15 compiled Rust/WASM artifacts: baseline + `_simd` + `.wasm.gz`). |
| **Scripts** | `scripts/test.mjs` + `scripts/ts-loader.mjs` (Node 26 native `node:test` runner for `tests/*.test.ts`; local dev uses `bun test --parallel`), `scripts/build-wasm.mjs` (builds `crates/*` -> `public/wasm/*` and generates `src/lib/wasm/wasmChecksums.ts`; `--test` runs `cargo test` + `cargo clippy`), `scripts/strip-oversized-assets.mjs` (24 MiB Cloudflare Pages guard), `scripts/verify-ai-manifest.mjs` (verifies `modelManifest.ts` SHAs/sizes against HF API), `scripts/bench.mjs`, `scripts/webcodecs-e2e.mjs`, `scripts/audit-mobile.mjs`, `scripts/safari-e2e.mjs`, `scripts/ci-safari.sh`, `scripts/safari/{pdf-inspect.mjs,pdf-inspect.d.mts,suites.mjs}`. |
| **GitHub CI** | `.github/workflows/ci.yml` (`lint-and-typecheck`, `rust-wasm`, `dependency-audit` with `npm audit` + `cargo audit`), `.github/workflows/codeql.yml` (CodeQL `javascript-typescript` + `rust`), `.github/workflows/e2e.yml` (`build` + 3-browser Playwright matrix), `.github/workflows/lighthouse.yml`, `.github/workflows/safari.yml`, `.github/dependabot.yml`. |

### 3.2 Entry, App Shell, Components & Styles (`src/`)

| Layer | Files |
| :--- | :--- |
| **Bootstrap & Core** | `src/main.ts` (Svelte 5 mount + Sentry telemetry init), `src/init.ts` (Trusted Types `default` + `compressz-html-inspect` policies, early theme/scheme, 10s splash watchdog), `src/App.svelte`, `src/router.ts` (History API router + workflow habit tracking), `src/store.ts` (persistent reactive tool queues/options), `src/toast.ts`, `src/style.css` (design tokens, 4 color schemes, CSS floor), `src/styles/workbench.css` (`.cz-*` components), `src/utils/{cn.ts,interaction.ts}`. |
| **App Shell (`src/app/`)** | `AppShell.svelte` (lazy route loader, `Cmd/Ctrl+K` Tools shortcut, global drag-drop -> `ActionPalette`), `Header.svelte`, `Navigation.svelte` (hub tabs + mega-menu trigger), `ToolsDialog.svelte` (Spotlight tool/file palette + `Cmd/Ctrl+U` upload), `SettingsDialog.svelte` (9 sections: `general`, `appearance`, `performance`, `ai`, `suggestions`, `compression`, `privacy`, `diagnostics`, `support`). |
| **UI Components (`src/components/`)** | `ActionPalette.svelte` (CloudConvert-style universal upload modal), `BrowserCapabilityNotice.svelte`, `CompressHubHeader.svelte`, `FileCard.svelte`, `FileDropzone.svelte`, `FileQueue.svelte`, `HubHeader.svelte`, `ImageCompareModal.svelte` (before/after split slider), `MacIcon.svelte`, `PageGrid.svelte`, `PassphraseMeter.svelte`, `PdfCanvasEditor.svelte`, `PdfCropEditor.svelte`, `PdfDocumentReviewer.svelte`, `ProgressStatus.svelte`, `QualityControl.svelte`, `SignaturePad.svelte`, `SmartOrganizerBar.svelte`, `StudioShell.svelte` (unified Zen/LiMusic/Metrolist/Apple studio shell with collapsible inspector, fullscreen toggle & mobile bottom dock), `ToolCard.svelte`, `ToolGrid.svelte`, `ToolsMegaMenu.svelte`, `UniversalUpload.svelte`, `WarningBanner.svelte` (deduplicated `EngineWarning` status banner). |

### 3.3 All 26 Routed Views (`src/routes/`)

| Route Path | Component | Primary Engines / Stores |
| :--- | :--- | :--- |
| `""` (Home) | `Home.svelte` | `workbench.ts`, `recents.ts`, `resourceManager.ts`, `ToolGrid.svelte` |
| `compress/images` | `Images.svelte` | `imageStore`, `options.imageOptions()`, `compressImage.ts`, `aiEngine.ts`, `recommendations.ts` |
| `compress/pdf` | `Pdf.svelte` | `pdfStore`, `options.pdfOptions()`, `compressPdf.ts` |
| `compress/video` | `Video.svelte` | `videoStore`, `options.videoOptions()`, `compressVideo.ts`, `webcodecsVideo.ts` |
| `compress/audio` | `Audio.svelte` | `audioStore`, `options.audioOptions()`, `compressAudio.ts` |
| `compress/gif` | `Gif.svelte` | `gifStore`, `options.gifOptions()`, `compressGif.ts` |
| `compress/ocr` | `Ocr.svelte` | `ocrStore`, `ocrEngines.ts`, `ocrHandwriting.ts`, `searchablePdf.ts` |
| `compress/merge-pdf` | `MergePdf.svelte` | `mergePdfStore`, `mergePdf.ts` |
| `compress/images-to-pdf` | `ImagesToPdf.svelte` | `imagesToPdfStore`, `options.imagesToPdfOptions()`, `imagesToPdf.ts`, `aiEngine.ts` |
| `pdf`, `pdf/*`, `pdf-suite`, `pdf-suite/*` | `PdfSuite.svelte` | `pdfTools/*` (13 tools), `qpdfWasm.ts`, `PdfCanvasEditor`, `PdfCropEditor`, `SignaturePad`, `par2.ts` |
| `convert` | `Convert.svelte` | `convertStore`, `convertMedia.ts`, `convertOffice.ts`, `convertPdf.ts`, `conversions/*` |
| `convert/pdf-markdown` | `PdfMarkdown.svelte` | `pdfMarkdownStore`, `pdfToMarkdown.ts`, `markdownPreview.ts` |
| `tools/archives`, `archives` | `Archives.svelte` | `archives.ts`, `zip.ts`, `tar.ts`, `sevenZip.ts`, `par2.ts`, `opfsStream.ts` |
| `tools/vault`, `vault` | `Vault.svelte` | `fileEncryption.ts` (`CZ26` / `CZ25` / `CZ25S`), `passphraseStrength.ts`, `opfsStream.ts` |
| `image/exif` | `ExifEditor.svelte` | `exif.ts` |
| `tools/compare` | `Compare.svelte` | `imageCompare.ts`, `compressGif.ts` |
| `tools/barcodes` | `Barcodes.svelte` | `barcodes.ts` (`BarcodeDetector` + `zxing-wasm`) |
| `tools/utilities` | `Utilities.svelte` | `batchRename.ts`, `hashTools.ts`, `base64Tools.ts`, `structuredData.ts` |
| `studio/image` | `ImageStudio.svelte` | `filters/*`, `imageEdit/*`, `gpu.ts`, `webgl.ts` |
| `studio/batch` | `LayoutLab.svelte` | `layout/collageStitch.ts`, `duplicateFinder.ts` |
| `tools/color`, `tools/vector` | `ColorVectorLab.svelte` | `color/colorStudio.ts`, `vector/tracer.ts` |
| `ai/images` | `AiVisionLab.svelte` | `aiVision.ts`, `ai/webgpuKernels.ts`, `ai/verifiedModelFetch.ts` |
| `about` / `docs` / `privacy` / `settings` | `About.svelte`, `Docs.svelte`, `Privacy.svelte`, `Settings.svelte` | Static info pages + inline settings mount |

### 3.4 Pure TypeScript Engines (`src/lib/`)

| Domain | Modules |
| :--- | :--- |
| **Contracts, Settings & Guard** | `types.ts` (shared types, `EngineWarning`, `outputFilename()`), `options.ts` (`imageOptions`, `pdfOptions`, `videoOptions`, `audioOptions`, `gifOptions`, `imagesToPdfOptions`), `settings.ts` (`cz-settings-v2`, `resolveExecutionProfile()`, `workspaceWidth` & `zenCompactChrome`), `studioHub.ts` (`STUDIO_LABS_HUB_TOOLS`, `AI_OCR_HUB_TOOLS`, `ARCHIVE_HUB_TOOLS`), `platform.ts`, `browserProfile.ts` (6 profiles + iOS 16 MP clamp), `browserCapabilities.ts`, `resourceManager.ts` (`runScheduled`, `getResourceSnapshot`), `recommendations.ts`, `recents.ts`, `toolPreferences.ts`, `workbench.ts`, `stagedQueue.ts`, `responsiveLayout.ts` (`data-viewport-tier`, `data-pointer-kind`, `--cz-thumb-cols`), `theme.ts` (`polished`, `origin`, `lime`, `soft-rose`), `motion.ts`. |
| **Delivery, Routing & Diagnostics** | `cfCdn.ts` (`/cf-cdn/` proxy + fallback), `cdnIntegrity.ts` (SRI + SHA-256 `CDN_ASSET_PINS`, `compressz-engines-v1`), `telemetry.ts` (Sentry + `sanitizeSentryEvent`, `cz-telemetry-opt-out`), `engineError.ts`, `warnings.ts`, `fileRouter.ts` (magic byte sniffing + universal actions), `structuredData.ts` (JSON/CSV/YAML/XML + CSV formula guard). |
| **Images, Codecs & Studios** | `compressImage.ts`, `imageDecode.ts` (native + lazy `heic2any`), `qualityGuard.ts` (`planOutputSize`, `measureEncoded` SSIM floor `0.90`), `canvasEncode.ts` (Canvas -> PNG deflate / WASM fallback), `avifEncode.ts` + `avifWorker.ts`, `gpu.ts` (`makeCanvas`, `get2D`, `needsWillReadFrequently2D`), `webgl.ts` (`resizeViaWebGL`), `thumb.ts`, `optimizeSvg.ts` (pure TS + `coreWasm` sync fast path), `exif.ts`, `imageCompare.ts`, `barcodes.ts`, `batch.ts`, `batchDownload.ts`, `batchRename.ts`, `hashTools.ts`, `base64Tools.ts`, `duplicateFinder.ts` (`dHash64` + SHA-256).<br>`codecs/`: `bmpIcoQoi.ts`, `jxlCodec.ts`, `jxlWorker.ts`, `mozjpegCodec.ts`, `oxipngCodec.ts`, `resample.ts`, `tiffApngCodec.ts`, `workerBridge.ts`.<br>`filters/`: `filterCatalog.ts`, `shaderPipeline.ts` (WebGL2 `sampler3D` LUT + curves), `ditherAscii.ts` (14 dithers + ASCII).<br>`imageEdit/`: `geometry.ts` (homography warp, 26 masks, grid split), `watermarkStego.ts` (`CZSG` LSB stego).<br>`layout/`: `collageStitch.ts` (collages, stitch, 61 presets, SVG code cards).<br>`color/`: `colorStudio.ts` (OKLCH/WCAG/APCA, 42 palette formats, scopes, fractals).<br>`vector/`: `tracer.ts` (raster -> SVG contour tracer). |
| **Video, Audio & GIF** | `compressVideo.ts` (WebCodecs -> FFmpeg -> MediaRecorder), `webcodecsVideo.ts` (capability-gated Mediabunny fast path), `videoMeta.ts`, `compressAudio.ts`, `compressGif.ts`, `convertMedia.ts`, `ffmpeg.ts` (inlined `blob:` worker singleton, `setProgressHandler`, `/cf-cdn/`-aware fetch). |
| **PDF & Office** | `compressPdf.ts` (structural XObject + canvas raster + 10-step target size), `compress.ts`, `pdfLibs.ts` (PDF.js `blob:` worker + `pdf-lib` + `fontkit` + Noto Sans), `qpdfWasm.ts` + `qpdfWorker.ts` (`console.*` bridge), `imagesToPdf.ts`, `mergePdf.ts`, `pdfToMarkdown.ts`, `markdownPreview.ts`, `ocrEngines.ts` (Tesseract 5 + PaddleOCR PP-OCRv4), `ocrHandwriting.ts` (TrOCR English line OCR), `searchablePdf.ts`.<br>`pdfTools/` (13): `comparePdf.ts`, `cropPdf.ts`, `formPdf.ts`, `metadataPdf.ts`, `nupPdf.ts`, `organizePdf.ts`, `pageNumbersPdf.ts`, `redactPdf.ts` (300 DPI purge), `removePagesPdf.ts`, `repairPdf.ts`, `securityPdf.ts` (PDF 2.0 AES-256 R=6 only), `splitPdf.ts`, `watermarkPdf.ts`.<br>`conversions/` (8): `common.ts`, `officeWasm.ts`, `officeWorker.ts` (`compressz_office.wasm.gz`), `vectorOfficePdf.ts` (cleanroom headless XML -> `pdf-lib`), `pdfToWord.ts`, `pdfToExcel.ts`, `pdfToPpt.ts`, `excelToPdf.ts`, `libreOfficeWasm.ts` (legacy fail-closed stub), `convertOffice.ts`, `convertPdf.ts`. |
| **Archives, Vault & Streaming** | `archives.ts` (ZIP, `.7z`, `.tar`, `.tar.gz`, `.tgz`, `.gz`, `CHECKSUMS.sha256`), `tar.ts` (bounded UStar + traversal guard), `zip.ts` (Zip64 + `CompressionStream` + 4 GiB preflight), `sevenZip.ts` + `sevenZipWorker.ts`, `fileEncryption.ts` (`CZ26` Argon2id + HKDF-SHA512 + AES-256-GCM/XChaCha20-Poly1305 + RS FEC + legacy `CZ25`/`CZ25S`), `argon2Worker.ts`, `passphraseStrength.ts`, `reedSolomon.ts` (`GF(2^8)` / `GF(2^16)`), `par2.ts` + `recoveryWorker.ts`, `opfsStream.ts` (`cz-tmp` + `showSaveFilePicker`), `wakeLock.ts`, `bytes.ts`, `wasmMath.ts`. |
| **Local AI & WASM Bridges** | `aiEngine.ts` (MobileNetV2 q8 / ViT-Base classification + `guessContentType`), `aiOrganizer.ts`, `aiVision.ts` (0 MB Doc Scan / Spot-Heal + RMBG-1.4 / Depth / Swin2SR / MobileSAM / DETR).<br>`ai/`: `modelManifest.ts` (40-char commit SHAs + SHA-256s), `verifiedModelFetch.ts` (`cz-ai-models-v1`), `aiWorker.ts`, `aiWorkerClient.ts`, `webgpuKernels.ts` (WGSL alpha-matte & bokeh shaders).<br>`wasm/`: `verifiedWasm.ts`, `wasmChecksums.ts`, `imagingWasm.ts`, `coreWasm.ts`, `cryptoWasm.ts`, `codecsWasm.ts`. |

### 3.5 Self-Hosted Rust/WASM Workspace (`crates/` -> `public/wasm/`)

| Crate | Binary (`public/wasm/`) | Purpose |
| :--- | :--- | :--- |
| `compressz-ffi` | *(shared crate)* | `cz_alloc` / `cz_free` linear-memory FFI helpers |
| `compressz-imaging` | `compressz_imaging[_simd].wasm` | Lanczos-3 resample, Poisson Spot-Heal, dither, LUT/blur/emboss, dHash64, histograms, perspective warp, SVG tracer, doc quad |
| `compressz-core` | `compressz_core[_simd].wasm` | `GF(2^8)` / `GF(2^16)` RS & PAR2 recovery, Slice-by-8 CRC-32, MD5, SVG sanitizer, text diff, PDF inspect/XRef salvage |
| `compressz-crypto` | `compressz_crypto[_simd].wasm` | RFC 9106 Argon2id accelerator for `CZ26` Vault |
| `compressz-codecs` | `compressz_codecs[_simd].wasm` | Pure-Rust PNG optimizer, quantized PNG/APNG, and TIFF (`image-tiff` pinned rev) codecs |
| `compressz-office` | `compressz_office.wasm.gz` | Pure-Rust `office2pdf` + Typst DOCX/XLSX/PPTX -> vector PDF (~16.7 MiB gzipped) |
| `compressz-ai-common` | *(shared crate)* | Safetensors bounds checks, tensor prep, OCR/Vision post-processing |
| `compressz-ai-classify` | `compressz_ai_classify[_simd].wasm.gz` | RTen MobileNetV2-q8 + Candle ViT-Base image classifier |
| `compressz-ai-ocr` | `compressz_ai_ocr[_simd].wasm.gz` | RTen PP-OCRv4 (det + rec + CTC) & TrOCR handwriting + `tokenizers` |
| `compressz-ai-vision` | `compressz_ai_vision[_simd].wasm.gz` | Candle Depth-Anything-V2 & MobileSAM + RTen RMBG-1.4, Swin2SR, DETR |

---

## 4. Task Decision Matrix (Fast Lookup)

| Task | Primary Files | Contract / Guard | Verification |
| :--- | :--- | :--- | :--- |
| **Image Compression / Codecs** | `src/lib/compressImage.ts`, `src/lib/codecs/*`, `src/lib/wasm/codecsWasm.ts` | `options.imageOptions()`, `qualityGuard.ts` | `npm test` (`codecs`, `qualityGuard`, `canvasEncode`, `batchAvif`) |
| **Studios (Filters/Layout/Color/SVG)** | `src/lib/filters/*`, `imageEdit/*`, `layout/*`, `color/*`, `vector/*`, `crates/compressz-imaging` | Single WebGL2 context (`webgl.ts`), WASM parity | `npm test` (`phase2Studio`, `phase3Labs`, `wasmImaging`) |
| **PDF Compress / PDF Suite (13 tools)** | `src/lib/compressPdf.ts`, `src/lib/pdfTools/*`, `src/lib/qpdfWasm.ts`, `src/routes/PdfSuite.svelte` | `options.pdfOptions()`, PDF 2.0 AES-256 R=6 only | `npm test` (`compressPdf`, `securityAndRepair`, `cropPdf`, `splitPdf`, etc.) |
| **Video / Audio / GIF** | `src/lib/compressVideo.ts`, `webcodecsVideo.ts`, `compressAudio.ts`, `compressGif.ts`, `ffmpeg.ts` | `options.videoOptions/audioOptions/gifOptions()`, `videoMeta.ts` | `npm test` (`videoMeta`) & optional `npm run test:webcodecs` |
| **Office Conversions** | `src/lib/conversions/{officeWasm,officeWorker,vectorOfficePdf,pdfTo*}.ts`, `convertOffice.ts` | `verifiedWasm.ts`, `escapeXml()`, `applyScriptSri()` | `npm test` (`conversions`, `vectorOfficePdf`, `cdnIntegrity`) |
| **OCR & Local AI / Vision** | `src/lib/ocrEngines.ts`, `ocrHandwriting.ts`, `aiEngine.ts`, `aiVision.ts`, `src/lib/ai/*` | `modelManifest.ts` (40-char SHA), `verifiedModelFetch.ts`, `verifiedWasm.ts` | `npm test` (`ocr`, `searchablePdf`, `aiSecurity`, `aiVision`, `warnings`) |
| **Archives, PAR2 & CZ26 Vault** | `src/lib/archives.ts`, `tar.ts`, `zip.ts`, `sevenZip.ts`, `par2.ts`, `fileEncryption.ts`, `opfsStream.ts` | `MAX_DECOMPRESSED_BYTES` (256 MiB), 4 GiB Zip32/Zip64, traversal guards | `npm test` (`archives`, `zip`, `sevenZip`, `recovery`, `opfsAndStreaming`) |
| **CDN Proxy, SRI, CSP & Privacy** | `functions/cf-cdn/[[path]].ts`, `src/lib/cfCdn.ts`, `cdnIntegrity.ts`, `src/init.ts`, `public/_headers`, `PRIVACY.md` | CSP parity (`vite.config.ts` == `public/_headers`), `privacy-parity.test.ts` | `npm test` (`cfCdn`, `cdnIntegrity`, `securityCsp`, `privacy-parity`) |
| **UI, Themes & Accessibility** | `src/style.css`, `src/styles/workbench.css`, `src/lib/theme.ts`, `src/lib/studioHub.ts`, `src/components/StudioShell.svelte`, `src/app/*`, `src/routes/*` | No `transition: all`, Svelte 5 runes only, WAAPI (`motion.ts`), CSS floor + responsive/browser profile DOM attrs | `npm test` (`hallmark`, `toolLanding`, `studioAndVisibility`, `theme`) + `npm run typecheck` |

---

## 5. Verification Checklist

Run these before reporting any task complete:

```powershell
npm test            # 73 unit/security/parity/hallmark suites (501 tests)
npm run typecheck   # tsc --noEmit + svelte-check (covers .svelte & functions/)
npm run lint        # ESLint (0 errors required; ~180 pre-existing warnings)
npm run build       # Vite production build + <24 MiB asset check
npm run test:rust   # When crates/* changed: cargo test + clippy -D warnings
```

For UI, routing, settings, or privacy copy changes, also run `npm run test:e2e` (Chromium/WebKit/Firefox).

---

## 6. Project Roadmap & Status

### Shipped in `1.16.0` & Current Tree
- **Self-Hosted Rust/WASM Core (`crates/*`)**: 10 workspace crates delivering SIMD + baseline WASM for imaging, Reed-Solomon/PAR2/PDF salvage, Argon2id, PNG/APNG/TIFF codecs, Typst Office->PDF (`compressz-office`), and isolated AI/OCR workers (`Candle` + `RTen`).
- **Cloudflare Pages Same-Origin CDN Proxy (`/cf-cdn/`)**: Edge Function (`functions/cf-cdn/[[path]].ts`) + `src/lib/cfCdn.ts` with host allowlist, MIME/extension blocking, redirect validation, Trusted Types policy (`src/init.ts`), and `cdnIntegrity.ts` SRI/SHA-256 verification.
- **ImageToolbox Studios (Phases 1–4)**: QOI/BMP/ICO/JXL/OxiPNG/MozJPEG/TIFF/UPNG codecs, EXIF Lab, Image Compare Pro, 13-symbology Barcodes, Utilities, WebGL2 `sampler3D` `.cube` LUT + Shader Studio, 14 dithers, perspective warp, `CZSG` stego, Collages/Stitch/Code Cards/dHash64, 42-format Color & Vector Tracer Lab, and 0-MB Doc Scan / Spot-Heal + AI Vision Lab.
- **Security & Recovery Hardening**: PDF 2.0 AES-256 (`R=6`) enforcement, `CZ26` Argon2id + HKDF-SHA512 + AES-GCM/XChaCha20-Poly1305 + striped RS FEC, cleanroom `PAR2` verify/repair, and OPFS (`cz-tmp`) + `showSaveFilePicker` streaming.

### Active Future Work (Deferred / Not Yet Shipped)
- **Full Offline PWA Bundle**: Service worker + native file handler (`launch_queue`) caching static shells and optional offline packs (heavyweight CDN engines/weights still require initial network fetch).
- **AST-Aware SVG Optimizer**: Upgrade `src/lib/optimizeSvg.ts` beyond token/regex sanitization & `coreWasm`.
- **Embedding-Based Visual Similarity**: Semantic clustering beyond `dHash64` duplicates and ImageNet-label sorting.
- **Real-Device Safari/iOS Parity & PaddleOCR PP-OCRv5 Benchmark**: Physical Apple hardware validation beyond Playwright WebKit, and PP-OCRv5 evaluation.
