<div align="center">

<img src="public/favicon.svg" width="64" alt="CompressZ logo" />

# CompressZ

**Private, browser-native file compression and OCR.**  
Your files never leave your device.

[![Cloudflare Pages](https://img.shields.io/badge/Cloudflare_Pages-deployed-F38020?logo=cloudflare&logoColor=white)](https://compressly26.pages.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Vite](https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=white)](https://vitejs.dev/)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-22c55e.svg)](LICENSE)

</div>

---

## Overview

CompressZ compresses images, PDFs, video, audio, and GIFs; converts between video, audio, image, PDF, DOCX, and PPTX formats; and runs OCR on scanned PDFs — entirely inside your browser using WebAssembly, the Canvas API, and Web platform APIs. No backend. No uploads. No ads or tracking. Anonymous crash diagnostics are on by default and can be turned off in Settings.

CompressZ is forked from [CompressF](https://github.com/ADJ189/CompressF).
CompressF is still maintained as its own project.

---

## Tools

| Tool             | Formats                                                                                             | Engine                                                                   |
| ---------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| **Images**       | JPEG · PNG · WebP · AVIF · HEIC · BMP · ICO · QOI · TIFF · JXL                                      | Canvas/OffscreenCanvas · WebGL2 resize · Rust/WASM (`compressz_codecs`, `compressz_imaging`) · lazy jSquash/UTIF |
| **Image Studio & Labs** | Filters · .cube 3D LUT · Tone Curves · GLSL Shaders · 14 Dithers · Warp · Stego · Collages · Color/SVG Tracer · EXIF · Compare · Barcodes · Utilities | WebGL2 `sampler3D`/ping-pong shaders · `compressz_imaging.wasm` · `zxing-wasm` |
| **AI Vision Lab** | 0-MB Doc Auto-Perspective Scan & Spot-Heal · RMBG-1.4 · Depth Bokeh · Swin2SR 2× · MobileSAM · DETR Privacy Redact | `compressz_ai_vision.wasm` (`Candle` + `RTen`) · WGSL WebGPU post-processing |
| **PDF Compress** | PDF                                                                                                 | PDF.js + pdf-lib (structural image resampling)                           |
| **PDF Suite & Studio** | Merge · Split · Organize & Rotate · Crop · Watermark · Studio · Sign · Forms · Redact · Protect · Repair | pdf-lib + QPDF WASM + Canvas Studio                                      |
| **Two-Way Office** | PDF ⇄ Word (.docx) · PDF ⇄ Excel (.xlsx) · PDF ⇄ PowerPoint (.pptx) · Excel → PDF · HTML → PDF      | Self-hosted Rust/Typst WASM (`compressz-office`) + Vector OOXML (`pdf-lib` + `zip.ts`) |
| **Video**        | MP4 · WebM · MOV · AVI · MKV                                                                        | WebCodecs + Mediabunny → FFmpeg.wasm → MediaRecorder                    |
| **Audio**        | MP3 · AAC · OGG · Opus · FLAC · WAV                                                                 | FFmpeg.wasm                                                              |
| **GIF**          | GIF → GIF or WebM VP9                                                                               | FFmpeg.wasm (two-pass palettegen)                                        |
| **SVG**          | SVG                                                                                                 | Pure TypeScript + `compressz_core.wasm`, zero external deps              |
| **PDF OCR**      | Scanned PDF / Image → Searchable PDF + TXT / Handwriting TXT                                       | Tesseract.js 5 + PaddleOCR PP-OCRv5 & TrOCR (`compressz_ai_ocr.wasm`)    |
| **PDF → Markdown** | PDF → Standalone Markdown (`.md`, default) or complete figures/manifest ZIP | Column-aware parser, LaTeX formula reconstruction, GFM tables, PDF.js |
| **Multi-File Archives** | `.zip` (Zip64 stream) · `.7z` (LZMA2 + AES-256) · `.tar.gz` · `.tgz` · `.gz` · `.tar` · `.par2` | Native Web Streams (`CompressionStream`), POSIX UStar tar.ts, zip.ts, lazy CDN `7z-wasm`, cleanroom `par2.ts` |
| **Vault Encryption** | Client-side zero-download authenticated file encryption (`CZ26` / legacy `CZ25` & `CZ25S`) | Argon2id (`compressz_crypto.wasm` / `@noble/hashes`) + HKDF-SHA512 + WebCrypto AES-256-GCM / XChaCha20-Poly1305 + optional Reed-Solomon FEC + OPFS stream |
| **Convert**      | Video (H.264/AV1/H.265/VP9) · Audio · Image · PDF ⇄ Images · DOCX → PDF/TXT/HTML · PPTX → PDF/TXT · XLSX → PDF/CSV · HTML → PDF | FFmpeg.wasm MT (single-threaded core fallback, `WORKERFS`), Mediabunny, pdf-lib, `compressz-office`, mammoth.js, html2canvas, zero-dep ZIP |
| **Images → PDF** | Images → single PDF, one page each                                                                  | pdf-lib, with an optional local AI sort-by-label pass                    |

---

## Device-Aware Performance, Workbench &amp; Local AI

Settings is a dialog split into nine sections: **General**, **Appearance**, **Performance**, **AI engine**,
**Suggestions**, **Compression**, **Privacy &amp; data**, **Diagnostics**, and **Support**.

- **Appearance & Workspace Layout** — `Light`, `Dark`, or `System` (follow the operating system) theme mode, alongside four distinct Color Schemes: `Polished` (emerald/mint, default), `Origin` (classic indigo-blue), `Lime` (OKLCH lime), and `Soft Rose` (warm rose-coral; legacy `blood-moon` migrates automatically) with calibrated high-contrast status messages and WCAG-compliant readability. Includes **Workspace Width** (`Standard`, `Wide`, `Full Screen` via header toggle or `Alt+Shift+F`) and **Zen Compact Chrome** (`Ctrl/Cmd+\`) to maximize canvas/grid real estate on desktop across all routes, plus responsive `BrowserProfile` & coarse-touch bottom-dock ergonomics on mobile. The header button remains a quick
  light/dark flip; picking a side there opts out of `System`. The resolved value is always written to
  `data-theme` and `data-color-scheme`, so the whole stylesheet keeps working seamlessly without flicker.
- **Universal Upload Hub** — Clicking or dropping any file in the universal upload opens a CloudConvert-style conversion modal showing file metadata, detected device capability hints (WebCodecs, WebGL2 resize, WASM SIMD, worker count), target format matrices, and direct 1-click tools.
- **This Device / Diagnostics** — a read-only snapshot of what your browser exposes locally (OS, CPU cores,
  memory, GPU/WebGL2/WebGPU, cross-origin isolation, network type) plus the execution profile CompressZ derived
  from it. Nothing here is sent anywhere; it is computed by `src/lib/platform.ts`. **Copy diagnostics** writes a
  JSON report containing capability and preference data only — never file names or contents.
- **Resource mode** — `Auto` (follows the device tier), `Memory Saver`, `Balanced`, or `Maximum`. It is a
  *resource* mode, not a quality goal: it controls how many heavyweight jobs the **Adaptive Resource Guard**
  admits at once, the automatic image-dimension cap, FFmpeg threading and which AI model tier `Auto` uses.
  Explicit per-engine overrides (including `resourceLimits.concurrency`, `resourceLimits.maxImageDim` and the
  video preset) still win, and output quality/resolution is never silently lowered.
- **Adaptive Resource Guard** — every heavy engine asks the guard for a slot before it starts. Heavy jobs
  (FFmpeg, OCR, PDF rasterisation, AI inference) and light jobs (Canvas image work) use separate pools, and job
  weight is estimated from file size, pixel count and page count. Browsers do not expose free RAM, so this is a
  scheduling boundary — **not a memory meter**; Settings and the home queue panel say so explicitly. Video,
  audio, GIF and OCR still run one file at a time end to end because they share a single FFmpeg/OCR engine.
- **AI engine — local** — an on/off switch for **Smart Analyze** and **sort by predicted label** on the Images
  and Images → PDF pages, plus **AI Vision Lab** (`/ai/images`). When enabled, image classification
  (`onnx-community/mobilenet_v2_1.0_224` on `Efficient`, ~4 MB via `RTen`, or `google/vit-base-patch16-224` on
  `Powerful`, ~330 MB via Hugging Face `Candle`) runs inside our isolated self-hosted Rust/WASM worker
  (`compressz_ai_classify.wasm.gz`, `backend: "wasm"`). In **AI Vision Lab**, bounded WebGPU WGSL compute
  shaders (`webgpuKernels.ts`) accelerate image post-processing stages (alpha matting and depth bokeh) when
  supported, falling back cleanly to CPU Rust/WASM (`compressz_imaging.wasm`). **Inference backend** lets you
  choose `Auto`, `WebGPU first`, or `CPU (WASM)` (explicit `WebGPU first` warns if no adapter is available and
  falls back to WASM). The classifier produces an ImageNet-style label, so the sort orders by that predicted
  label — it does **not** compute embeddings or visual-similarity groups. A second, model-free heuristic looks
  at edge density and palette size to guess "photo" vs. "graphic/document" and can optionally auto-apply a
  matching format/quality. No image or file ever leaves your device; commit-pinned weights are SHA-256-verified
  and cached in `cz-ai-models-v1`. **Clear model cache** releases the worker session and deletes matching
  Cache Storage entries where the browser allows it.
- **Suggestions** — compact, dismissible, one-primary-at-a-time hints inside a workflow (natural filename order,
  photo→WebP output, Recommended instead of Extreme PDF, PaddleOCR for CJK). Rules are deterministic and read
  only metadata already on the page; they never reorder files, change quality or start a job on their own.
  Dismissals live in `cz-recommendations-v1` and can be forgotten here.

### Home workbench

The home page is a searchable workbench rather than a static hero: filter tools by name or keyword, pin
favourites, and see recently opened tools (`cz-favourite-tools`, `cz-recent-tools` — route names only). A
**Processing queue** panel shows the live Resource Guard state, so a long batch is visible from the home page.

---

## OCR Engines

The OCR route (`/compress/ocr`) accepts scanned PDFs and images. For printed
text it can output a **searchable PDF** (page raster + invisible, selectable
text layer), plain `.txt`, or both; handwriting mode is plain text only. The
text layer is built from freshly rasterised pages with an embedded Noto Sans
subset, so search/selection covers Latin, Cyrillic, Greek and Vietnamese.
Words whose glyphs fall outside that subset (CJK, Arabic, Indic) are skipped and
reported instead of being written incorrectly, and pages are processed one at a
time so memory stays near a single page.

### Tesseract.js 5 — Default Engine ⭐

| Attribute   | Detail                                                                                                                        |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Technology  | LSTM neural model compiled to SIMD-accelerated WebAssembly                                                                    |
| Model size  | ~10 MB per language (cached after first use)                                                                                  |
| Best for    | Clean typeset documents, batch processing, rare languages                                                                     |
| Strengths   | 100+ languages (Arabic, Hebrew, Thai, Vietnamese and more), fast on clean high-DPI scans, predictable accuracy, fully offline |
| Limitations | Poor on handwriting, struggles with complex layouts, needs high DPI                                                           |
| Rating      | Handwriting ●●○○○ · Tables ●●●○○ · Print ●●●●● · Low quality ●●○○○ · Speed ●●●●●                                              |

### PaddleOCR PP-OCRv5 — Optional Experimental Engine

| Attribute   | Detail                                                                                          |
| ----------- | ----------------------------------------------------------------------------------------------- |
| Technology  | PP-OCRv5 mobile detection + recognition + CTC decode via self-hosted Rust/WASM (`compressz_ai_ocr.wasm`, `RTen` ONNX) |
| Model size  | ~12–21 MB commit-pinned & SHA-256-verified (cached in `cz-ai-models-v1`)                        |
| Best for    | Printed Latin/CJK text where the PP-OCRv5 recognizer fits; a second opinion for CJK scans       |
| Strengths   | Printed English and Chinese recognition (`PaddlePaddle/*PP-OCRv5_mobile*_onnx` + `monkt/paddleocr-onnx` dicts), runs locally |
| Limitations | Not a vision-language model; no table/form understanding; falls back to Tesseract if unavailable |
| Rating      | Handwriting ●●○○○ · Tables ●●○○○ · Print ●●●●○ · Low quality ●●●○○ · Speed ●●●○○                |

> **Naming note:** this is the lightweight PP-OCRv5 mobile pipeline, not
> **PaddleOCR-VL 1.5** (a ~0.9B vision-language document model). The app no
> longer uses that name because it never loaded those weights.

An optional **Math & Greek symbols** toggle adds Tesseract's `equ` (equation
layout) traineddata alongside the selected language (`<language>+equ`) —
reliable for inline Greek letters (θ, π, Σ, …), best-effort for full
equations. **PaddleOCR PP-OCRv5** English and Chinese models already include
Greek letters, currency signs, and most math operators natively (excluding a
few glyphs like `∈`/`∉` in the English dictionary), so symbol mode runs on
PP-OCRv5 directly without forcing a fallback to Tesseract.

### TrOCR Small Handwritten — English Handwriting Candidate

| Attribute   | Detail                                                                                          |
| ----------- | ----------------------------------------------------------------------------------------------- |
| Technology  | Line-oriented TrOCR encoder-decoder (`Xenova/trocr-small-handwritten`) in Rust/WASM (`compressz_ai_ocr.wasm`, `RTen` + `tokenizers`) |
| Model size  | ~65 MB commit-pinned & SHA-256-verified download (cached in `cz-ai-models-v1` after first use)  |
| Best for    | English handwritten cursive, personal notes, handwritten forms                                  |
| Strengths   | Cursive English recognition, horizontal-projection line segmentation, zero main-thread blocking |
| Limitations | English-only; not trained on mathematical notation; requires clean line segmentation; CPU WASM runtime |
| Guarantee   | **Zero LaTeX Hallucination**: equations are preserved as visual image crops, never fake LaTeX   |

### Auto Mode

`auto` currently resolves to Tesseract.js, the stable default. Language/script
is auto-detected from the first page render using Tesseract's OSD
(Orientation & Script Detection, PSM=0), mapping detected scripts to the
correct language model. Settings → OCR defaults seed the live engine and
language on a fresh OCR page; Eco mode starts at a lower render DPI.

### When to use which

| Document type              | Recommended engine                    |
| -------------------------- | ------------------------------------- |
| Handwritten notes (English)| TrOCR Small Handwritten               |
| Printed books, reports     | Tesseract.js                          |
| Tables, invoices, forms    | Tesseract.js (or PDF → Markdown tool) |
| CJK documents              | Try both; PaddleOCR PP-OCRv5 optional |
| Arabic / Hebrew / RTL      | Tesseract.js (dedicated models)       |
| Rare languages             | Tesseract.js (100+ lang coverage)     |
| Low-quality / noisy scans  | Tesseract.js with a higher render DPI |
| Batch processing (speed)   | Tesseract.js                          |

---

## Convert

A dedicated format-conversion tool, separate from the compressors above —
these change the _format_, not primarily the size:

| Direction                    | Formats                                         | Notes                                  |
| ---------------------------- | ----------------------------------------------- | -------------------------------------- |
| Video → Video                | MP4 · WebM · MOV · MKV · AVI · GIF              | FFmpeg.wasm, near-lossless (CRF 18)    |
| Audio → Audio                | MP3 · AAC · OGG · Opus · FLAC · WAV             | FFmpeg.wasm                            |
| Image → Image                | JPEG · PNG · WebP · AVIF                        | Canvas, quality 0.95                   |
| PDF → Images                 | PNG · JPEG (one per page, zipped if multi-page) | pdf.js                                 |
| Images → PDF                 | Any number of images → one PDF                  | pdf-lib, reorderable before combining  |
| Word (.docx) → PDF/TXT/HTML  | —                                               | `compressz-office` / Vector OOXML (`pdf-lib`), `mammoth.js` |
| Excel (.xlsx) → PDF/CSV      | —                                               | `compressz-office` / `excelToPdf.ts`   |
| PowerPoint (.pptx) → PDF/TXT | —                                               | `compressz-office` / Vector OOXML / slide XML text extraction |
| PDF → DOCX / XLSX / PPTX     | —                                               | `pdfToWord.ts` / `pdfToExcel.ts` / `pdfToPpt.ts` + `zip.ts` |
| HTML → PDF                   | —                                               | `html2canvas` + `pdf-lib`              |

**Honesty about limits, on purpose:** DOCX→PDF is an image-based PDF (text
isn't selectable — use the TXT output if you need that), and PPTX
conversion is a text reconstruction, not a visual/layout-accurate one —
there's no realistic client-side engine for full OOXML slide rendering.
Legacy `.doc`/`.ppt` aren't supported; save as `.docx`/`.pptx` first.
Multi-page PDF→Images bundling needs `CompressionStream` (Chrome/Edge 80+,
Firefox 113+, Safari 16.4+) — single-page PDFs work everywhere regardless.

---

## PDF Compression

Two strategies, selected automatically:

**Strategy A — Structural** (Low and Recommended presets)  
Walks the PDF XObject resource dictionary, finds embedded images, downscales to target DPI via OffscreenCanvas, re-encodes as JPEG in-place. Text and vectors untouched.

**Strategy B — Canvas render** (Extreme preset + fallback for encrypted PDFs)  
PDF.js renders each page to OffscreenCanvas with `colorSpace: 'srgb'` and `intent: 'print'`, embedded via pdf-lib.

| Preset      | DPI | JPEG quality | Strategy   |
| ----------- | --- | ------------ | ---------- |
| Low         | 220 | 0.85         | Structural |
| Recommended | 150 | 0.72         | Structural |
| Extreme     | 96  | 0.45         | Canvas     |

**Quality guard** — after a lossy image encode, CompressZ samples a ≤96×96 luma grid and computes SSIM. If the result is below 0.90 it retries **once at a higher quality** (never lower), and otherwise reports the limitation on the file card. A max-dimension setting is always a ceiling: images are never upscaled, and target-size mode never silently lowers the quality you asked for.

**Target size mode** — enter a specific MB or KB value; CompressZ binary-searches JPEG quality over 10 iterations to hit it.

---

## Architecture

```
compressz/
├── .github/
│   ├── workflows/        # ci.yml (typecheck/lint/test/build, rust-wasm, dependency-audit), e2e.yml, lighthouse.yml, safari.yml
│   └── dependabot.yml    # Weekly grouped updates, major versions pinned
├── crates/               # 10 self-hosted Rust/WASM crates (imaging, core, crypto, codecs, office, ai-*, ffi)
├── functions/
│   └── cf-cdn/[[path]].ts # Cloudflare Pages same-origin CDN/WASM proxy (`/cf-cdn/<host>/<path>`)
├── e2e/                  # 16 Playwright + pure Node specs (smoke, rules, engines, pdf-suite, studios, bench, webcodecs, …)
├── tests/                # Offline unit, security, chaos & compliance suite (83 suites, 581 tests)
├── public/
│   ├── _headers          # CSP + Trusted Types + COOP/COEP + WASM cache headers
│   ├── _redirects
│   ├── earlyTheme.js
│   ├── favicon.svg / .png
│   ├── robots.txt
│   ├── sitemap.xml
│   └── wasm/             # Self-hosted Rust/WASM binaries (baseline, _simd, .wasm.gz)
├── scripts/              # test.mjs, build-wasm.mjs, strip-oversized-assets.mjs, verify-ai-manifest.mjs, bench.mjs, safari/*
├── src/
│   ├── App.svelte        # Svelte 5 root coordinator (AppShell + lazy views)
│   ├── init.ts           # Trusted Types policy + early theme/scheme + splash watchdog
│   ├── main.ts           # Svelte 5 mount bootstrap + Sentry telemetry
│   ├── router.ts         # History API page router
│   ├── store.ts          # Pure TypeScript reactive store
│   ├── toast.ts          # Toasts
│   ├── style.css         # Design tokens + 4 color schemes + CSS floor rules
│   ├── styles/workbench.css # `.cz-*` scoped utility classes
├── ACCESSIBILITY.md      # WCAG 2.2 AA standards, dark/high-contrast & focus trap guarantees
│   ├── routes/           # 26 Svelte 5 Page Routes (Compression, PDF Suite, Convert, OCR, Studios, Labs, Vault, Archives, Info)
│   ├── components/       # 23 Reusable Svelte 5 UI components (FileDropzone, FileCard, ActionPalette, WarningBanner, …)
│   └── lib/              # Pure framework-independent TypeScript engines (zero Svelte imports)
│       ├── ai/           # modelManifest.ts, verifiedModelFetch.ts, aiWorker.ts, aiWorkerClient.ts, webgpuKernels.ts
│       ├── codecs/       # BMP/ICO/QOI, JXL, MozJPEG, OxiPNG, resample, TIFF/APNG, workerBridge
│       ├── color/        # OKLCH/WCAG/APCA, 42 palette exporters, scopes, fractals
│       ├── conversions/  # officeWasm, officeWorker, vectorOfficePdf, pdfToWord/Excel/Ppt, excelToPdf
│       ├── filters/      # 50+ filters, .cube LUTs, Tone Curves, WebGL2 shaders, 14 dithers + ASCII
│       ├── imageEdit/    # Homography warp, 26 shape masks, grid split, CZSG steganography
│       ├── layout/       # Collages, Stitch, 61 presets, SVG Code Cards
│       ├── pdfTools/     # 13 modular PDF Suite engines (split, organize, crop, watermark, forms, redact, security, repair, …)
│       ├── vector/       # Cleanroom raster → SVG contour tracer
│       ├── wasm/         # verifiedWasm.ts, wasmChecksums.ts, imagingWasm, coreWasm, cryptoWasm, codecsWasm
│       └── …             # cfCdn.ts, cdnIntegrity.ts, compress*, fileEncryption.ts, archives.ts, par2.ts, ocr*, telemetry.ts, …
├── index.html                # Minimal host with #app mount point
├── vite.config.ts            # Vite 8 + Svelte plugin, esnext, COOP/COEP
├── playwright.config.ts
├── bun.lock                  # Bun text lockfile (parity enforced by tests/hallmark.test.ts)
├── bunfig.toml               # Bun config & test preload (scripts/bun-preload.ts)
├── deno.json                 # Legacy local Deno config (gitignored; slated for removal)
├── lighthouserc.json         # Lighthouse CI config
├── tsconfig.json
├── package.json              # Canonical npm scripts (CI + Cloudflare Pages)
├── AGENT_ROADMAP.md          # Fast-lookup codebase index & architecture graph for agents
├── AGENTS.md                 # Engine invariants + agent/contributor checklist
├── CHANGELOG.md
├── CONTRIBUTING.md           # Dev setup, conventions, PR checklist
├── CREDITS.md                # Open-source attributions & licenses
├── PRIVACY.md                # Standalone copy of the in-app privacy page
└── SECURITY.md               # Vulnerability reporting policy
```

---

## Local Development & Testing

Requires **Node.js `>=26.0.0` (Node 26 LTS or better)** for canonical CI/builds, with **Bun** (`bun.lock`, `bunfig.toml`) and **Deno** supported alongside it for fast local tests and scripts.

```bash
npm ci             # reproducible install from package-lock.json
npm run dev        # http://localhost:5173
npm run build      # → dist/ (also strips oversize assets)
npm run preview    # serve dist/ locally
npm run typecheck  # tsc --noEmit + svelte-check
npm run lint       # ESLint

# Run unit & anti-slop compliance checks (canonical Node/npm runner):
npm test

# Fast native Bun test runner (parallel, precompiled AOT, or type-checked):
bun test --parallel
bun test --aot     # experimental AOT precompilation
bun test --check   # type-check + run tests

# Legacy local Deno runner (slated for removal after a few months):
deno test --allow-read --allow-env

npx --no-install playwright install chromium webkit firefox   # once
npm run test:e2e   # five projects: Chromium/WebKit desktop + mobile, Firefox
npm run test:webcodecs # opt-in real MP4 encode (esm.sh + WebCodecs)
npm run bench      # opt-in image benchmark → bench-results/ (gitignored)
npm run lighthouse # Lighthouse CI
```

The Playwright matrix is `chromium-desktop`, `chromium-mobile`,
`webkit-desktop`, `webkit-mobile`, and `firefox-desktop`. WebKit is a real
engine but **not** real Safari or iOS — verify physical Safari/iOS behavior
against [LIMITATIONS.md](LIMITATIONS.md) before claiming Safari/iOS parity.

Node/npm is the canonical runner for GitHub Actions, Cloudflare Pages,
Playwright and Lighthouse (Cloudflare Pages **must** explicitly run `npm ci`,
since pinning Node 26 alone does not prevent auto-detection of `bun.lock`).
**Bun** (`bun.lock`, `bunfig.toml`) is committed alongside Node.js for tasks
where Bun excels — `bun test --parallel`, `bun test --aot`, `bun test --check`,
and fast `bun run` scripts — with lockfile parity automatically enforced by
`tests/hallmark.test.ts`. Local **Deno** remains temporarily supported and is
slated for removal after a few months.

See [AGENTS.md](AGENTS.md) for the engine invariants and verification checklist.

## Browser Compatibility

| Feature                       | Chrome | Firefox | Safari | Edge |
| ----------------------------- | ------ | ------- | ------ | ---- |
| Image (JPEG/WebP)             | 80+    | 80+     | 14+    | 80+  |
| Image (AVIF)                  | 85+    | 93+     | 16.1+  | 85+  |
| PDF compress                  | 80+    | 80+     | 14+    | 80+  |
| FFmpeg.wasm                   | 91+    | 91+     | 15.2+  | 91+  |
| FFmpeg MT (SharedArrayBuffer) | 91+    | 91+     | 15.4+  | 91+  |
| WebCodecs (video fast path)   | 94+    | 130+    | 16.4+  | 94+  |
| WebGL2 resize                 | 56+    | 51+     | 15+    | 79+  |
| WebGPU Vision Lab (post-processing) | Feature-tested | Feature-tested | Feature-tested | Feature-tested |
| PaddleOCR PP-OCRv5 (Rust/WASM) | 91+   | 91+     | 15.2+  | 91+  |
| Tesseract.js (WASM)           | 91+    | 91+     | 15.2+  | 91+  |

WebGPU is used opportunistically for bounded WGSL post-processing kernels in AI Vision Lab (`webgpuKernels.ts`) and falls back cleanly to CPU Rust/WASM (`compressz_imaging.wasm`); neural classification, OCR, and Vision inference run inside isolated Rust/WASM workers (`compressz_ai_*.wasm.gz`). WebCodecs is only used when the exact output codec configuration (`canEncodeVideo` / `canEncodeAudio`) is supported; otherwise video falls back to FFmpeg.wasm and then MediaRecorder. WebKit automation is not real Safari — verify Safari/iOS behavior on real hardware (see [LIMITATIONS.md](LIMITATIONS.md)) before release.

---

## Architectural & Browser Limitations

CompressZ runs 100% client-side. See [LIMITATIONS.md](LIMITATIONS.md) for detailed documentation on WASM 32-bit linear memory boundaries (2 GiB ceiling), mobile background tab suspension, and GPU WebCodecs constraints.

---

## Privacy

CompressZ has no backend. Files never leave your browser. See [PRIVACY.md](PRIVACY.md) (also live at [/privacy](https://compressly26.pages.dev/privacy)) for full details.

### Architecture & Policy Documentation
- [AGENT_ROADMAP.md](AGENT_ROADMAP.md) — Fast-lookup codebase index, architecture graph, and route/crate map for contributors and AI agents.
- [docs/TECHNICAL_REFERENCE.md](docs/TECHNICAL_REFERENCE.md) — Consolidated policies, invariants, and security audit summary.
- [docs/ENGINE_POLICY.md](docs/ENGINE_POLICY.md) — Media, PDF, Office, and Archive engine specifications.
- [docs/AI_ENGINE_POLICY.md](docs/AI_ENGINE_POLICY.md) — On-device AI/ML runtime, Rust/WASM workers, and weight verification policy.
- [docs/TELEMETRY_POLICY.md](docs/TELEMETRY_POLICY.md) — Error reporting, payload scrubbing pipeline, and opt-out controls.
- [LIMITATIONS.md](LIMITATIONS.md) — Operational thresholds, WebAssembly memory ceilings, and 4 GiB ZIP boundaries.
- [SECURITY.md](SECURITY.md) — Security model, local-first isolation, and vulnerability disclosure policy.

---

## Contributing & Standards

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) for the
dev setup, project conventions, and PR checklist. Before uploading to GitHub
or deploying to Cloudflare Pages, verify the pre-upload checklist in
[STANDARDS.md](STANDARDS.md).

---

## Credits & Acknowledgments

CompressZ is built on PDF.js, pdf-lib, QPDF WASM, FFmpeg.wasm, Mediabunny,
Tesseract.js, PaddleOCR, Hugging Face `Candle`, `RTen`, `office2pdf`/Typst,
`@noble/hashes`, `@noble/ciphers`, `7z-wasm`, `zxing-wasm`, `mammoth.js`,
`html2canvas`, native Web Animations API (WAAPI), Svelte 5, Vite, and TypeScript
— see [CREDITS.md](CREDITS.md) for the full list with licenses and links. None
of those projects are affiliated with or endorse CompressZ.

CompressZ is a fork of [CompressF](https://github.com/ADJ189/CompressF) —
also maintained, and worth a look if you want a leaner, format-focused
sister tool instead of CompressZ's broader engine set.

---

See [CHANGELOG.md](CHANGELOG.md) for release history.

Made with ❤️ by ADJ and team · Apache License 2.0
