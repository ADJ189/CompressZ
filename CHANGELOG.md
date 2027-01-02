# Changelog

All notable changes to CompressZ are documented in this file.

**Versioning:** `1.MM.P` (major.minor.patch). Unreleased/in-progress builds
carry an `-a`/`-b` prerelease suffix (`-a` = early/alpha, `-b` = beta,
close to ready) with a trailing counter, e.g. `1.12.0-b1`, `1.12.0-b2`.
The suffix is dropped on the release that ships it (`1.12.0`).





## [Unreleased]

### Security Audit Fixes, Vault/Archive Hardening, EXIF Orientation & Linter Migration

- **PDF Redaction (`src/lib/pdfTools/redactPdf.ts`)**:
  - Purged redacted page dictionaries before copying untouched/linked pages so cross-page `/Dest` or `/GoTo` links cannot drag unredacted streams, resources, annotations, thumbnails, or metadata into the saved PDF.
  - Cleared shared and intermediate ancestor form field values/appearances (`/V`, `/DV`, `/RV`, `/AP`, `/AS`, `/I`) and sibling widgets reachable from untouched pages, and detached redacted-page widgets from ancestor `/Kids` arrays.
- **Linter Migration (`oxlint`, `.oxlintrc.json`, `package.json`, `package-lock.json`, `bun.lock`)**:
  - Replaced ESLint completely with `oxlint` (`"lint": "oxlint"`, `"lint:fix": "oxlint --fix"`), removed `eslint.config.js` and 84 ESLint packages, switched inline lint-disable directives to `oxlint-disable`, and updated contributor/technical documentation.
- **Vault (`src/routes/Vault.svelte`, `src/lib/fileEncryption.ts`)**:
  - Enforced an 8-character minimum passphrase length for new vault encryptions in both the Vault UI and `encryptVaultV2()`.
  - Updated CZ26 FEC vaults to place the third redundant header copy at EOF (trailing-header layout with an 88-byte front guard pad) so head-of-file wipes remain recoverable, and allowed recovery from intact front slots even when the trailing slot is damaged or absent.
- **Archives & ZIP (`src/lib/zip.ts`, `src/lib/archives.ts`, `src/routes/Archives.svelte`)**:
  - Raised Archives Workbench ZIP extraction limits to 50,000 entries, 512 MiB per file, and 1 GiB aggregate (with a 200:1 compression-ratio guard enforced incrementally while inflating to prevent memory spikes).
  - Kept self-created Workbench ZIPs (both in-memory `writeZip()` and streamed `streamZip()` via `streamCreateArchive()`) extractable by falling back to `STORE` (uncompressed) for >1 MiB entries whose deflate ratio exceeds the 200:1 guard.
  - Preserved duplicate ZIP entry names with unique suffixes (`name (2).ext`) while reserving distinct literal entry names declared later in the central directory.
- **EXIF Metadata Stripping (`src/lib/exif.ts`, `crates/compressz-core/src/exif_strip.rs`, `public/wasm/compressz_core[_simd].wasm`, `src/lib/wasm/wasmChecksums.ts`)**:
  - Preserved non-default JPEG EXIF `Orientation` tags (values `2..8`) by default during lossless stripping (with opt-out via `preserveOrientation: false`), while stripping MPF segments and discarding appended/unparseable trailing scan data (including secondary JPEGs lacking a primary EOI), and rebuilt `compressz_core.wasm` / `compressz_core_simd.wasm` with updated SHA-256 checksums.
- **CSP, CDN Proxy, Trusted Types & Preview (`public/_headers`, `vite.config.ts`, `functions/cf-cdn/[[path]].ts`, `src/lib/trustedTypesGuard.ts`, `src/lib/markdownPreview.ts`, `src/lib/telemetry.ts`)**:
  - Shortened `Content-Security-Policy` in `public/_headers` and `vite.config.ts` to stay well under Cloudflare Pages' 2,000-character `_headers` line limit (`script-src` scoped to `https://cdn.jsdelivr.net/npm/` and `https://esm.sh/`, `worker-src 'self' blob:`), while keeping exact package-prefix allowlists in `functions/cf-cdn/[[path]].ts` and `trustedTypesGuard.ts`.
  - Allowlisted `pdf-lib`/`@pdf-lib/fontkit` transitive jsDelivr dependencies (`@pdf-lib/standard-fonts`, `@pdf-lib/upng`, `pako`, `tslib`), exact `esm.sh` runtime/transitive imports (`/node/process.mjs`, `/pako@^1.0.5`, `/wasm-feature-detect@^1.2.11`), and same-repo Hugging Face `/api/resolve-cache/models/` redirects while removing the broad `/vN/` `esm.sh` wildcard.
  - Hardened HTML attribute URL validation to handle all `data:` URLs (allowing only safe raster image MIME types on image-bearing attributes), updated inline Markdown scanning to stash code spans and images before links/math (preserving stray `$`, ``[`code`](url)``, `[![alt](img)](url)`, and `$[a,b](x)$` while rejecting sentinel/image tokens inside URLs and removing `\u0000` control-character sentinels), and replaced an overlapping diagnostic redaction regex with a linear-time scanner.

### Toolchain Cleanup, Security Overrides & Browser Profile Fixes

- **Deno Removal & Standard Test Suite (`tests/*.test.ts`, `scripts/test.mjs`, `scripts/ts-loader.mjs`, `bunfig.toml`, `playwright.config.ts`)**:
  - Removed Deno fully (`tests/deno.d.ts`, `scripts/bun-preload.ts`, and Deno fallback in `playwright.config.ts`).
  - Migrated all 83 test files (609 tests) to standard `node:test`, `node:assert/strict`, and `node:fs/promises`, running natively in both Bun (`bun test --parallel`) and Node 26 (`npm test` via in-memory `scripts/ts-loader.mjs`), and deduplicated repeated fixtures in `videoMeta.test.ts`, `markdownPreview.test.ts`, and `metadataPdf.test.ts`.
  - Updated `bunfig.toml` for Bun 1.5 (`root = "tests"`, `environment = "node"`, `saveTextLockfile = true`); removed ignored `[test] timeout` and `[test] isolate` keys (Bun 1.5 uses CLI `--timeout` / per-test `{ timeout }` and `--parallel` / `--isolate=global`) and updated active documentation to reflect Bun/Node workflows.
- **Dependencies & Security Advisories (`package.json`, `package-lock.json`, `bun.lock`, `.github/appium/package.json`)**:
  - Updated `@sentry/svelte` (`11.29.0` → `11.30.0`), `svelte` (`5.63.0` → `5.64.0`), and `typescript-eslint` (`8.77.0` → `8.79.0`); kept `typescript` at `~5.9.3` for `typescript-eslint` peer compatibility.
  - Added `"ws": "^8.23.4"` overrides in both root and `.github/appium` lockfiles to resolve high-severity `ws` DoS advisories (`GHSA-8862-65x6-997w`, `GHSA-25qv-j4h4-x525`, `GHSA-rx28-c24h-x234`, `GHSA-w7p6-25gg-jppr`).
- **Browser Profile, Edge Proxy & Stability Fixes (`browserProfile.ts`, `browserCapabilities.ts`, `computeKernels.ts`, `aiWorkerClient.ts`, `settings.ts`, `functions/cf-cdn/[[path]].ts`, `cfCdn.ts`, `optimizeSvg.ts`, `init.ts`, `resourceManager.ts`)**:
  - Fixed `computeKernels.ts` and `aiWorkerClient.ts` to honor the user's configured browser profile (`resolveExecutionProfile().browserProfile`) instead of hardcoding `"auto"`.
  - Guarded `clampCanvasDimensions()` against non-finite (`NaN`, `Infinity`) and non-positive dimensions/ceilings (reporting `clamped: true` so callers recompute viewports), guarded `parseSvgLength()` against unit-conversion overflow to `Infinity`, and updated `browserCapabilities.ts` fallback copy from `"ONNX ..."` to `"Rust/WASM ..."`.
  - Canceled unread upstream/proxy response bodies on redirects, `415`/`413` responses, and all proxy fallback branches in `functions/cf-cdn/[[path]].ts` and `src/lib/cfCdn.ts`; hardened path traversal filtering to reject double-encoded separators (`%255c`, `%252f`, `%252e`) and iteratively decoded traversal segments; and matched `Error` instances with `name === "AbortError"` in `isAbort()`.
  - Replaced the static `innerHTML` splash watchdog fallback in `src/init.ts` with DOM element creation (`replaceChildren`), simplified `effectiveAutoImageCap` in `src/lib/settings.ts`, and made `WeightedSemaphore` in `src/lib/resourceManager.ts` erasable for native Node 26 type stripping.

### Audit Remediation: Not Found View, Route Titles, Security & Reliability Fixes

- **Navigation, Not Found & Metadata (`NotFound.svelte`, `AppShell.svelte`, `router.ts`, `index.html`, `robots.txt`, `sitemap.xml`)**:
  - Added a dedicated Not Found page for unknown routes instead of silently falling back to Home, with modifier-click-safe tool suggestion links.
  - Added query-aware per-route `document.title` updates (restored cleanly when closing Settings) and dynamic `<link rel="canonical">` / `og:url` syncing, and updated canonical links and QR default payload to `https://compressly26.pages.dev`.
  - Fixed desktop top nav clipping ("Docs"), Vault 320px overflow, Privacy inline code wrapping, mobile "New" pill wrapping, footer/tool-card tap target sizes (preserving ellipsis truncation), and `router.ts` normalization/history edge cases.
- **Privacy & Security Hardening (`Home.svelte`, `Privacy.svelte`, `telemetry.ts`, `trustedTypesGuard.ts`, `optimizeSvg.ts`, `vector/tracer.ts`, `redactPdf.ts`, `metadataPdf.ts`, `compressPdf.ts`, `vectorOfficePdf.ts`, `excelToPdf.ts`)**:
  - Clarified privacy headlines/trust chips for default-on anonymous Sentry diagnostics (opt-out in Settings), disclosed Google Fonts stylesheet (`fonts.googleapis.com`) and font files (`fonts.gstatic.com`), and expanded `scrubDiagnosticText` with Unicode-aware email, IPv6, and long-quoted-string redaction.
  - Hardened Trusted Types URL validation (rejecting `\`, `\t`, `\r`, `\n`, and cross-origin `blob:` URLs), SVG external DTD validation (both with and without internal subsets, comment/CDATA-aware, single/double-quoted standard W3C DTDs), and SVG tracer `background` attribute escaping across both WASM and TypeScript paths.
  - Made PDF redaction fail closed with finite coordinate and page-box intersection clipping, shared `stripPdfPrivateMetadata` between Metadata Inspector and PDF compression, clarified exact Redact/Flatten limits in PDF Suite UI, excluded DOCX `w:delText`, and excluded explicitly hidden Excel worksheets while preserving fallback for unresolved visible declarations.
- **Reliability, Cancellation & Output Validation (`types.ts`, `compressVideo.ts`, `compressAudio.ts`, `compressGif.ts`, `convertMedia.ts`, `canvasEncode.ts`, `computeKernels.ts`, `shaderPipeline.ts`, `resample.ts`, `sevenZip.ts`, `recoveryWorker.ts`, `par2.ts`, `workerBridge.ts`, `imageCodecWorker.ts`, `aiWorker.ts`, `aiWorkerClient.ts`, `ocrEngines.ts`, `ocrHandwriting.ts`, `opfsStream.ts`, `batch.ts`, `settings.ts`, `routePrefetch.ts`, `verifiedWasm.ts`, `barcodes.ts`, `organizePdf.ts`, `convertPdf.ts`, `cdnIntegrity.ts`, `engineError.ts`)**:
  - Added shared `assertNonEmptyOutput` and canvas MIME-mismatch rejection (including OffscreenCanvas HTML fallback), `maxHeight` enforcement across FFmpeg and MediaRecorder video paths, video `stripMetadata`, and `AbortSignal` wiring into FFmpeg jobs (including video-to-audio extraction).
  - Added 120s codec worker timeouts, `onmessageerror` handlers, stale-worker guards in AI client, per-device WebGPU validation error scope locking, `dstW * srcH` resampler caps before WASM dispatch (exempting `nearest`), loader-scoped `gunzipBytes` caps, safe PAR2 worker cancellation, Tesseract pool-cap enforcement, OPFS close-before-cleanup serialization, fail-fast gating for queued `runScheduled` batch items, and Barcode vCard/iCalendar escaping, required iCal headers (`PRODID`, `UID`, `DTSTAMP`), and `BEGIN:VCALENDAR` round-trip parsing.
  - Hardened PDF, EXIF, OCR, MP4, Excel, and telemetry handling: rejected JPEG EXIF APP1 payloads exceeding 65,535 bytes (`exif.ts`); reported `confidence: null` / `confidenceUnavailable: true` for TrOCR handwriting instead of fabricated scores (`ocrHandwriting.ts`, `ocrEngines.ts`, `pdfToMarkdown.ts`, `searchablePdf.ts`); validated MP4 `stco`/`co64` chunk offsets against `mdat` bounds (shifting by `+24` only when `ftyp` was omitted, preserving offsets when a 24-byte `ftyp` was stripped), bounded box nesting depth, and refused `moof`/ambiguous/out-of-bounds MP4 repairs (`repairPdf.ts`); enforced `/Decode` inversion/removal, unfiltered XObject size bounds, and inline-image `EI` boundary checks (`compressPdf.ts`); failed closed when redaction clipping eliminates all regions on a page (`redactPdf.ts`); rendered PDF comparison pages on `HTMLCanvasElement` at a shared clamped scale (`comparePdf.ts`); `selectWorkbookWorksheetTargets` prefers the decoded path for targets with encoded dot segments when both forms exist, while retaining exact percent-encoded target priority for other cases (`conversions/common.ts`); split iCalendar `SUMMARY` lines outside quoted parameter values (`barcodes.ts`); isolated abortable PAR2 jobs on dedicated workers (`recoveryWorker.ts`) and reported partial success if `.par2` creation fails after protected PDF download (`PdfSuite.svelte`); preserved apostrophes inside single-quoted diagnostic redaction (`telemetry.ts`); and replaced hardcoded `.cz-nf-path` border-radius with `var(--r-xs)` (`NotFound.svelte`).

### WebGPU WGSL Compute, Native Audio/GIF Fast Paths, AV1/AVIF Rust WASM & Hardware Probe

- **AV1 Video & AVIF Stills (`crates/compressz-av1`, `av1Wasm.ts`, `av1VideoWorker.ts`, `av1WasmVideo.ts`, `avifWorker.ts`, `avifEncode.ts`)**:
  - Added self-hosted pure-Rust `rav1e` + `avif-serialize` WASM (`compressz_av1[_simd].wasm.gz`, SHA-256 verified) executed inside same-origin module workers (`avifWorker.ts` with `@jsquash/avif` fallback, and `av1VideoWorker.ts` video-only fallback when WebCodecs AV1 and FFmpeg AV1 encoders are unavailable).
  - Enabled AV1 in WebM (`videoContainer: "webm"`) and MP4, and honored `videoContainer: "mkv"` via FFmpeg.wasm. Limits: the Rust AV1 fallback caps width at 1280px, rejects intervals over 900 frames or invalid trim starts, and produces video-only output with an `EngineWarning`.
- **WebCodecs Audio & GIF → Video Fast Paths (`webcodecsAudio.ts`, `compressAudio.ts`, `compressGif.ts`, `Gif.svelte`)**:
  - Added Web Audio PCM16 WAV encoding (falls back to FFmpeg if sample-rate resampling needs unavailable `OfflineAudioContext`), capability-gated WebCodecs + Mediabunny AAC (`.m4a`) and Opus (`audio/webm` → `.webm`), with MP3/OGG/FLAC routing through FFmpeg.wasm.
  - Added GIF → Video format presets (`WebM VP9`, `MP4 AV1`, `WebM AV1`, `MP4 H.264`) with `ImageDecoder` / Rust GIF decode + WebCodecs encoding (GIF header checked before full-file read, 64 MiB decoded source-pixel cap, 900-frame cap, `encodeQueueSize` backpressure in the `ImageDecoder` loop; no-`ImageDecoder` fallback relies on Rust's 64 MiB GIF decoder before encoding; respects profile caps & HW pref, bypasses for FPS/MKV requests), plus an `EngineWarning` when FFmpeg falls back from AV1 to VP9 WebM.
- **Shared WebGPU WGSL Compute & Hardware Probe (`src/lib/gpu/computeKernels.ts`, `src/lib/hardwareProbe.ts`, `src/lib/browserCapabilities.ts`, `SettingsDialog.svelte`)**:
  - Added shared WGSL kernels (premultiplied-alpha resampling with `nearest`/`lanczos2`/`lanczos3`/`mitchell`/`catmull-rom`/`bilinear`, Gaussian blur, Sobel edge blend, `.cube` LUT + 2D-dispatched atomic histogram, alpha masking, depth bokeh, OCR preprocessing), gated on `settings.gpu.*` and `webGpuCompute` (`auto`/`on`/`off`) with software fallback adapters skipped by default.
  - Added zero-network `probeHardwareCapabilities()` and refreshed `BrowserCapabilityNotice.svelte` after async probing, qualifying WebCodecs `prefer-hardware`/`prefer-software` hints accurately.
  - Fixed `Ocr.svelte` to preprocess an OCR-only canvas copy (preserving original page colors for searchable PDFs), fixed `SettingsDialog.svelte` `saveChanges()` persistence for `webGpuCompute`, and wired `processRgbaAsync` (`ImageStudio.svelte`) and `applyAlphaMaskRgbaAsync` (`AiVisionLab.svelte`).

## [1.16.5] - 2026-12-20

- Fixed Trusted Types (`TrustedScriptURL` / `TrustedHTML`) enforcement in Tesseract OCR and FFmpeg `core-mt` classic workers and Office HTML→PDF rendering, addressed vertical-sidebar / mobile-header / settings / preview review polish, and preserved unknown settings keys and unsupported saved color schemes across versions.


### Vertical Sidebar Navigation, Mobile Engine Optimizations & Seasonal/Retro/Arcade Themes

- **Zen Browser–Inspired Vertical Tabs & Sidebar (`AppShell.svelte`, `Header.svelte`, `Navigation.svelte`, `ToolsMegaMenu.svelte`, `settings.ts`, `earlyTheme.js`, `ShortcutsDialog.svelte`)**:
  - Added `navLayout` (`horizontal` | `vertical`), `navSide` (`left` | `right`), `navCollapsed` (`68 px` icon rail vs `228 px` expanded sidebar), and `navExpandOnHover` (debounced floating overlay preserving keyboard `:focus-within`) inside `AppearanceSettings` (`cz-settings-v2`) with zero new storage keys.
  - Added zero-FOUC bootstrap of `data-nav-layout`, `data-nav-side`, `data-nav-collapsed`, `data-nav-expand-on-hover`, `data-theme-effects`, and `--cz-sidebar-w` in `public/earlyTheme.js`, plus `Alt+Shift+V` quick toggle and Zen Compact Mode edge-peek reveal (`.cz-zen-edge-trigger`).
  - Converted `Navigation.svelte`'s active thumb indicator into a vertical left/right accent bar in sidebar mode, updated `ToolsMegaMenu.svelte` anchoring for left/right rails (plus loading/error fallback & focus return), and mirrored sidebar layouts live inside `AppearancePreview.svelte`.
- **Mobile Layout Fixes & Per-Profile Rendering Optimizations (`browserProfile.ts`, `style.css`, `workbench.css`, `Header.svelte`, `FileQueue.svelte`, `HubHeader.svelte`, `StudioShell.svelte`, `ShortcutsDialog.svelte`, `ToolsDialog.svelte`, `ActionPalette.svelte`)**:
  - Extended `BrowserProfile['ui']` (all 6 Blink/WebKit/Gecko desktop & mobile profiles + tablet refinement) with `backdropSaturatePct`, `maxSnowflakes`, `canvasEffectDprCap`, `overscrollBehavior`, and `scrollCompactThresholdPx` so mobile GPUs run lighter blur saturation, capped effect DPR/particles, `overscroll-behavior-y: contain`, and Metrolist-style scroll-compact top headers (`mobileScrollCompact`).
  - Fixed stale `#toast` bottom offset (`74px` → coordinated `--cz-toast-bottom` with `StudioShell` mobile dock), scoped legacy `#settings-btn` rule inside `.app-header`, resolved `Header.svelte` `44px` coarse-pointer crowding on `320px–360px` phones, added `env(safe-area-inset-top/bottom)` to `Header.svelte`, `.cz-zen-float-bar`, `ToolsMegaMenu.svelte`, `ToolsDialog.svelte`, and `ShortcutsDialog.svelte`, added `100dvh` fallbacks, fixed `ToolsMegaMenu` mobile `z-index` inversion (`1050` → `980`), wrapped `FileQueue.svelte` toolbar cleanly for mobile (ConvertX-style), added edge fade mask on `HubHeader.svelte`, gated un-scoped `:hover` traps under `@media (hover: hover) and (pointer: fine)`, and extended `data-reduce-transparency="true"` coverage across rails, floating bars, and dialogs.
- **New Themes: Christmas (Temp), Retro Computer & Arcade Mode (`theme.ts`, `style.css`, `workbench.css`, `SeasonalEffects.svelte`, `SettingsDialog.svelte`, `AppearancePreview.svelte`, `earlyTheme.js`, `index.html`, `PRIVACY.md`)**:
  - Added `christmas` (temporary seasonal — Frosted Pine & Holly light / Midnight Evergreen dark with twinkling header garland and accessible DPR-capped Canvas snowfall), `retro` (Bevel 98 light / CRT Phosphor P1 dark with static scanlines & vignette), and `arcade` (Daylight Cartridge light / Midnight Cabinet dark with hard offset shadows & subtle micro-grid backdrop), all calibrated for WCAG AA (`>= 4.5:1`) with zero new external font hosts or storage keys.
  - Added lazy-loaded `SeasonalEffects.svelte` controlled by `appearance.themeEffects`; all layers are hidden when `data-high-contrast="true"`, while Christmas snowfall is automatically disabled under `prefers-reduced-motion: reduce` and paused when `document.hidden`.
  - Fixed `data-high-contrast="true"` hardcoded emerald `--focus-ring` / `--highlight-border` to follow theme-aware `var(--accent-ink)`, fixed `index.html` default `meta[name="theme-color"]` to `#059669` (`polished`), and updated `PRIVACY.md §5`.
  - Extended `tests/theme.test.ts`, `tests/settings.test.ts`, `e2e/theme-contrast.spec.ts`, and added `e2e/layout-and-themes.spec.ts`.

### Vector Icon System Consolidation, Dropzone Fix & Undefined CSS Token Fixes

- **Icon Registry & Dropzone Fix (`src/lib/iconRegistry.ts`, `MacIcon.svelte`, `FileDropzone.svelte`, `HubHeader.svelte`, `tests/icons.test.ts`)**:
  - Added canonical `src/lib/iconRegistry.ts` (`MAC_ICON_NAMES`, `isMacIconName()`) and refactored `MacIcon.svelte` to share a single CSP/Trusted-Types-safe `{#snippet iconPaths(...)}` across both `glyph` and `squircle` variants so every icon works in both styles with matching `.cz-sq-*` gradients.
  - Added missing `hard-drive` icon (fixing the `Max KB` label in `Convert.svelte`) plus vector action icons (`arrow-left`, `arrow-right`, `arrow-up`, `arrow-down`, `arrow-up-down`, `chevron-left`, `plus`, `minus`, `trash`, `rotate-cw`, `refresh`, `warning`, `info`, `help-circle`, `save`, `play`, `pointer`, `type`, `pen`, `highlighter`, `keyboard`, `camera`, `tag`, `folder-open`, `clipboard`, `file-text`, `lock`, `unlock`, `film`, `hash`, `book-open`, `columns`, `ban`, `check-circle`, `x-circle`, `sort-asc`), and replaced the silent plain-circle fallback with an explicit dashed `?` missing-icon glyph + dev-mode warning.
  - Fixed `FileDropzone.svelte` rendering icon names as raw text (which showed literal words like `video`, `word`, and `markdown` in Convert and PDF to Markdown), and upgraded every `FileDropzone` call site across all routes to canonical `MacIcon` names.
  - Added `tests/icons.test.ts` guarding every registered icon, literal `<MacIcon name="...">`, `<FileDropzone icon="...">`, `toolRegistry.ts`, `studioHub.ts`, and `Convert.svelte` `CATS` entry.
- **Shared Components, Routes & Undefined CSS Token Fixes (`FileCard`, `FileQueue`, `WarningBanner`, `ProgressStatus`, `BrowserCapabilityNotice`, `SmartOrganizerBar`, `QualityControl`, `PageGrid`, `PdfCanvasEditor`, `PdfCropEditor`, `PdfDocumentReviewer`, `SignaturePad`, `ImageCompareModal`, `ActionPalette`, `Header`, `SettingsDialog`, `Convert`, `Compare`, `ImagesToPdf`, `PdfSuite`, `Home`, `About`, `Privacy`, `Docs`, `PdfMarkdown`, `PassphraseMeter`)**:
  - Replaced hand-rolled SVGs, raw Unicode symbols (`✕`, `×`, `▲`, `▼`, `◀`, `▶`, `←`, `→`, `−`, `+`, `✂`, `?`), and emoji badges/labels with canonical `MacIcon` glyphs while preserving all existing button labels and `aria-label` attributes.
  - Fixed undefined CSS variables (`--r-md`, `--t-fast`, `--border-2`, `--border-hover`, `--surface-2`) in `ActionPalette.svelte`, `PageGrid.svelte`, `PassphraseMeter.svelte`, `SignaturePad.svelte`, `PdfMarkdown.svelte`, and `PdfSuite.svelte`.
  - Added flex alignment rules to `.cz-segmented-item`, `.cz-action-btn`, `.cz-studio-btn`, `.cz-zoom-btn`, `.cz-sig-tab`, `.cz-privacy-note`, `.cz-org-badge`, and `.cz-tech-card h3` so vector icons sit centered alongside labels.

### Dark-Mode Accessibility, PR Review Fixes, Rust/WASM Safety & Multi-File Universal Drop

- **Dark-Mode & Modal Accessibility (`ShortcutsDialog.svelte`, `ToolsDialog.svelte`, `ToolsMegaMenu.svelte`, `Header.svelte`, `Navigation.svelte`, `style.css`, `workbench.css`, `ACCESSIBILITY.md`, `e2e/theme-contrast.spec.ts`)**:
  - Fixed `ShortcutsDialog.svelte` unreadable dark-mode colors caused by undefined CSS variables (`--bg-card`/`--bg-soft`/`--bg-tint` → `--surface`/`--surface2`/`--accent-soft`), removed the hidden/nested `aria-hidden` close-dot button from the Tab cycle, excluded elements without layout boxes from modal focus traps, corrected `Ctrl/Cmd+\` and `Alt+Shift+F` shortcut labels, and restored opener focus in `onDestroy`/close.
  - Boosted dark-mode and `[data-high-contrast="true"]` contrast ratios across badges, `--text-3`, `--border-strong`, `--focus-ring` (`#6ee7b7`), and `.cz-habit-chip` states; removed the `transform` from `.cz-route-enter` so `position: fixed` descendants remain anchored to the viewport.
  - Raised coarse-pointer touch targets across header buttons (`Header.svelte`) and navigation tabs (`Navigation.svelte`) to `>= 44px × 44px`, added full `Tab` trap, focus/highlight sync, and IME composition guard (`isComposing`) in `ToolsDialog.svelte` & `ToolsMegaMenu.svelte`, and expanded `e2e/theme-contrast.spec.ts` to test secondary text and `ShortcutsDialog` contrast in dark high-contrast mode.
- **Home Frequent Workflows, Icons & Code Deduplication (`Home.svelte`, `toolRegistry.ts`, `routePrefetch.ts`, `workbench.ts`, `AppShell.svelte`)**:
  - Upgraded Home `Frequent` and `Next step` workflow chips to render tool icons (`MacIcon`) and localized names from `getRouteLoadingMeta()` instead of raw route strings.
  - Consolidated duplicated tool menus (`TOOL_MENU_CATEGORIES`) and route loaders (`getRouteLoader()` + `preloadModule()`) into `toolRegistry.ts` and `routePrefetch.ts`, aligned `"compress/ocr"` loading copy with `"Searchable PDF OCR"`, added `word`/`excel`/`ppt`/`office`/`html`/`images-to-pdf`/`vector-trace` icons to `D_MAP` in `workbench.ts`, handled failed/pending lazy overlay loads in `AppShell.svelte`, and caught speculative preload rejections in `Navigation.svelte` & `UniversalUpload.svelte`.
- **Universal Drop Multi-File Validation & Consumer Fixes (`fileRouter.ts`, `ActionPalette.svelte`, `Archives.svelte`, `Ocr.svelte`, `Convert.svelte`, `Pdf.svelte`, `Video.svelte`, `Audio.svelte`, `Gif.svelte`, `PdfMarkdown.svelte`, `Compare.svelte`, `ExifEditor.svelte`)**:
  - Added `filterFilesForRouteAction()` in `fileRouter.ts` + `ActionPalette.svelte` so mixed multi-file drops skip incompatible entries and enforce single/dual-file caps per tool; updated `Pdf`, `Video`, `Audio`, `Gif`, `Compare`, `ExifEditor`, and `PdfMarkdown` to ingest multi-file staged queues safely.
  - Fixed P1 `Archives.svelte` routing bug where multi-file selections with `"extract-archive"` fell through to packaging mode, and added explicit format filtering in `Ocr.svelte` and `Convert.svelte`.
- **Engine Safety, Profiles, Warmup Progress, Telemetry & Chaos Testing (`crates/compressz-core/`, `exif.ts`, `coreWasm.ts`, `engineWarmup.ts`, `ffmpeg.ts`, `pdfLibs.ts`, `ocrEngines.ts`, `sevenZip.ts`, `ProgressStatus.svelte`, `compressGif.ts`, `compressAudio.ts`, `compressPdf.ts`, `telemetry.ts`, `main.ts`, `scripts/test.mjs`, `e2e.yml`)**:
  - Guarded `magic_sniff.rs` and `tar_core.rs` against `len > isize::MAX`, preserved regular UStar filenames when GNU `L` payloads are empty/whitespace-only, and matched Extended-XMP (`http://ns.adobe.com/xmp/extension/\0`) in `exif_strip.rs` & `exif.ts` while enforcing the `200 MiB` cap before WASM strips and a `64 MiB` + `uint32` cap guard on WASM TAR scanning.
  - Converted `engineWarmup.ts` to concurrent per-engine tracking wired through `ffmpeg.ts`, `pdfLibs.ts`, `ocrEngines.ts`, `sevenZip.ts`, and `ProgressStatus.svelte` (even when `progress > 0`).
  - Reset failed lazy Sentry imports in `telemetry.ts` for retry, exposed async init readiness (`enableTelemetryAsync`) for `SettingsDialog.svelte`, and installed `installEarlyErrorCapture()` before `mount(App)` in `main.ts`.
  - Wired `compressGif.ts`, `compressAudio.ts`, `compressPdf.ts`, and `ocrEngines.ts` to active `ExecutionProfile` / `BrowserProfile` memory & dimension limits; fixed top-level empty-suite handling in `scripts/test.mjs`; removed `paths-ignore` in `.github/workflows/e2e.yml` so docs-only PRs do not stall required checks; and added `tests/chaosResilience.test.ts` covering Chaos Monkey storage/capability/corrupt-input fault injection.

### Unified Studio & Labs Redesign, Full Tool Discoverability & Global Full-Screen / Zen Mode

- **Global Full-Screen & Zen Compact Workspace (`src/lib/settings.ts`, `src/app/Header.svelte`, `src/app/AppShell.svelte`, `src/styles/workbench.css`, `src/style.css`, all routes)**:
  - Added `workspaceWidth` (`standard` | `wide` | `fullscreen`, toggleable from the desktop header or `Alt+Shift+F`) and `zenCompactChrome` (`Ctrl/Cmd+\` with a floating reveal pill) inside `AppearanceSettings` (`cz-settings-v2`), expanding every routed view (`Home`, `Compress`, `Convert`, `PDF Suite`, `Archives`, `Vault`, `OCR`, `PDF → Markdown`, and `Studio & Labs`) via `--cz-workspace-max-w`, `--cz-workbench-max-w`, and `--cz-prose-max-w` while keeping the `SettingsDialog` modal layout unchanged.
  - Wired `data-viewport-tier`, `data-pointer-kind`, `data-browser-engine`, `data-browser-profile`, and `--cz-thumb-cols` (`browserProfile.ts`, `responsiveLayout.ts`) into `style.css`, `workbench.css`, and `StudioShell.svelte` for Blink/WebKit/Gecko desktop & mobile ergonomics (`>= 44px` coarse-pointer targets, `16px` touch input floor, safe-area sticky mobile action docks).
- **Complete Tool Visibility & Route Fixes (`src/lib/studioHub.ts`, `ToolsDialog.svelte`, `ToolsMegaMenu.svelte`, `Home.svelte`, `Ocr.svelte`, `PdfSuite.svelte`, `CompressHubHeader.svelte`)**:
  - Unified all 8 Studio & Labs routes under `STUDIO_LABS_HUB_TOOLS` so every lab links directly to `Image Studio Pro`, `Collage & Layout Lab`, `Color & Vector Lab`, `AI Vision Lab`, `EXIF & Metadata`, `Compare Pro`, `QR & Barcodes`, `Data, Diff & Hashes`, and `Compress Images`.
  - Added a dedicated **Studio & Labs** category to `ToolsDialog.svelte` and `Home.svelte`, surfaced `Compare PDFs` (`tools/compare?kind=pdf`), `PAR2 Verify & Repair` (`tools/archives?mode=recover`), `Raster → SVG Tracer` (`tools/vector`), and `Structured Data (JSON/CSV/YAML/XML) & Line Diff`, added `AI_OCR_HUB_TOOLS` `HubHeader` to `Ocr.svelte`, fixed `/pdf/sign` to open `PdfSuite` signature stamp mode, and expanded `CompressHubHeader.svelte` with `Optimize SVG` and `Images to PDF`.
- **StudioShell & Missing Lab Engine Controls (`src/components/StudioShell.svelte`, `ImageStudio.svelte`, `ColorVectorLab.svelte`, `AiVisionLab.svelte`, `LayoutLab.svelte`, `ExifEditor.svelte`, `Compare.svelte`, `Barcodes.svelte`, `Utilities.svelte`)**:
  - Built `StudioShell.svelte` combining collapsible desktop inspector panels, subtle adaptive stage tinting, expressive pill tabs, and sticky mobile bottom action docks.
  - Exposed categorized 50-filter browser chips, 4-channel (`RGB/R/G/B`) Tone Curves, 8-step Undo stack, Before/After split compare, `Fit/100%` zoom, and `PNG/WebP/JPEG/AVIF` export in `ImageStudio.svelte`; R/G/B/Luma scopes + clipping stats, fractal resolution/iterations/scale/seed + PNG download, palette search/copy, and SVG tracer smoothing/epsilon controls in `ColorVectorLab.svelte`; click/tap-to-pick point reticles for Spot-Heal & MobileSAM + Original/Result stage switch in `AiVisionLab.svelte`; and platform preset filter chips + cover/contain fit + code card line-number/padding options in `LayoutLab.svelte`.

### Self-Hosted Rust/WASM AI Engines, Cloudflare Pages `/cf-cdn/` Proxy & Security Hardening

- **Cloudflare Pages Same-Origin CDN/WASM Proxy (`functions/cf-cdn/[[path]].ts`, `src/lib/cfCdn.ts`, `tests/cfCdn.test.ts`)**:
  - Added `/cf-cdn/<host>/<path>` same-origin delivery on Cloudflare Pages for allowlisted CDN/Hugging Face hosts (`cdn.jsdelivr.net`, `esm.sh`, `tessdata.projectnaptha.com`, `huggingface.co`, `cdn-lfs*.huggingface.co`, `*.cdn.hf.co`, `cas-bridge.xethub.hf.co`) with transparent direct-CDN fallback on `localhost`/`127.0.0.1`, document MIME/extension rejection (`415`), redirect host validation, and unpinned `esm.sh` import rewriting while keeping digest-pinned scripts byte-for-byte intact.
- **Self-Hosted Rust/WASM AI & OCR Crates (`crates/compressz-ai-{common,classify,ocr,vision}`, `crates/compressz-ffi`, `src/lib/ai/*`)**:
  - Replaced `@huggingface/transformers` and `onnxruntime-web` with self-hosted Rust/WASM workers (`compressz_ai_classify.wasm.gz`, `compressz_ai_ocr.wasm.gz`, `compressz_ai_vision.wasm.gz`) powered by Hugging Face `Candle` and pure-Rust `RTen` + `tokenizers`.
  - Pinned every Hugging Face asset to immutable 40-char commit SHAs in `src/lib/ai/modelManifest.ts` (verified via `scripts/verify-ai-manifest.mjs` and `src/lib/ai/verifiedModelFetch.ts` against `cz-ai-models-v1`) and added bounded WGSL WebGPU post-processing kernels (`src/lib/ai/webgpuKernels.ts`) for Vision Lab.
- **CSP Trusted Types & CDN Integrity (`src/init.ts`, `src/lib/trustedTypesGuard.ts`, `public/_headers`, `vite.config.ts`, `src/lib/cdnIntegrity.ts`)**:
  - Enabled `require-trusted-types-for 'script'` in `public/_headers` and `vite.config.ts` backed by `src/init.ts` Trusted Types policies, re-wired `cdnIntegrity.ts` SRI/SHA-256 verification (`mammoth@1.11.0`, Tesseract.js, QPDF, 7-Zip, PDF.js worker, ZXing, html2canvas), and added `npm audit` + `cargo audit` CI gating (`.github/workflows/ci.yml`).
  - Fixed Sentry `COMPRESSZ-4` (`RangeError: Maximum call stack size exceeded.`) by adding a reentrancy latch around `DOMParser.parseFromString` inside `default.createHTML` (`src/lib/trustedTypesGuard.ts`, `tests/trustedTypes.test.ts`), blocking `localhost`/loopback Vite preview builds from reporting to the production Sentry DSN (`isLocalPreviewOrigin()` in `src/lib/telemetry.ts`), and keeping production source maps disabled in `vite.config.ts`.
- **OpenDocument (ODT/ODS/ODP), RTF, EPUB & Pure-Rust Image Codecs (`crates/compressz-office`, `crates/compressz-codecs`, `src/lib/conversions/{odf,rtf,epub}.ts`, `src/routes/Convert.svelte`)**:
  - Extended `crates/compressz-office` (`compressz_office.wasm.gz`) and its TS bridge (`officeWasm.ts`, `officeWorker.ts`) to convert LibreOffice OpenDocument (`ODT`, `ODS`, `ODP`), `RTF`, and `EPUB` inputs to PDF via Typst/`office2pdf` IR, paired with pure-TypeScript ODF/RTF/EPUB encoders, parsers, cross-converters (`DOCX↔ODT`, `XLSX↔ODS`, `PPTX↔ODP`, `RTF↔DOCX/ODT`, `PDF→ODT/ODS/ODP/RTF/EPUB`, `ODS→CSV` with formula guard), uncompressed `mimetype` entry #1 support in `zip.ts` (`store: true`), magic-byte detection in `fileRouter.ts`, and Converter UI wiring.
  - Extended `crates/compressz-codecs` (`compressz_codecs[_simd].wasm`) and `codecsWasm.ts` with pure-Rust lossless VP8L WebP encoding (`image-webp`), WebP/JPEG (`zune-jpeg`)/GIF (`gif`) WASM decoding fallbacks in `imageDecode.ts`, and lossless WebP Rust/WASM fallback encoding in `compressImage.ts` (reading pixels from canvas into Rust/WASM, or falling back to lossy JPEG below quality 0.99).
- **Documentation Sync**:
  - Updated `AGENT_ROADMAP.md`, `AGENTS.md`, `README.md`, `CONTRIBUTING.md`, `CREDITS.md`, `LIMITATIONS.md`, `PRIVACY.md`, `SECURITY.md`, `STANDARDS.md`, and `docs/*.md` to reflect the current codebase (`68` unit suites / `463` tests).
- **Header Tools Button Label (`src/app/Header.svelte`)**:
  - Added a visible `Tools` label to the `#tools-btn` header button (`.cz-hdr-btn-labeled` / `.cz-hdr-btn-label`) and tuned narrow-screen responsive layout across `<= 680px`, `<= 420px`, and `<= 350px` breakpoints with compact padding/gaps while keeping the label at least `0.75rem` (`12px`).
- **Safari PDF Suite Reliability, E2E Diagnostics & Test Deduplication (`PdfSuite.svelte`, `scripts/safari/suites.mjs`, `tests/safariProxy.test.ts`)**:
  - Added `pdf-lib` page-count fallback in `PdfSuite.svelte` `loadFile()` for non-`repair`, non-encrypted PDFs when `openPdfDocument()` (PDF.js) fails, deferred non-active form/metadata inspection and eager thumbnail rendering out of the blocking `isFileLoading` gate so action buttons (such as `Generate 2-Up PDF & Download`) enable as soon as pages are known, and guarded `renderThumbnailForPage()` to store `pageThumbnails` only for valid `data:image/` URLs (preventing `"data:,"` broken thumbnails on VMs with broken 2D canvas readback).
  - Enriched `clickButton()` timeout errors in `scripts/safari/suites.mjs` with matching button states (`disabled`, `display`, `visibility`, size), `.cz-file-pages` status, and recent `window.__czErrors`.
  - Refactored `tests/safariProxy.test.ts` to share `loadScript()`, `sendJson()`, `assertThrowsSync()`, `withHttpServer()`, `withMockWebDriver()`, `expectCreateSessionThrows()`, and `installMockHttpPost()` helpers (removing SonarCloud duplicated-line blocks) and widened `SAFARI-02` retry timeout margins against parallel load jitter.
- **Toolchain, Dependency, CI & CodeQL Updates**:
  - Updated Node.js baseline to **Node 26 LTS** (`>=26.0.0` in `package.json`, `.node-version`, `.nvmrc`, `.github/workflows/*.yml`, and documentation).
  - Updated optimal npm & Cargo dependencies (`@noble/ciphers@2.5.0`, `@noble/hashes@2.5.0`, `@sentry/svelte@11.27.0`, `@playwright/test@1.66.0`, `@lhci/cli@0.17.0`, `svelte@5.61.0`, `svelte-check@4.8.0`, `eslint@10.17.0`, `typescript-eslint@8.75.0`, `appium@4.1.0`, `serde@1.0.230`, `image-rs/image-tiff@3302936`), aligned `js-yaml` override to `^5.6.0`, updated `minimatch` override to `^11.0.13`, removed unused overrides (`tmp`, `adm-zip`, `sharp`, `uuid`), and updated `tests/globIgnore.test.ts` for `glob`-free `package-lock.json`.
  - Added `.github/workflows/codeql.yml` (CodeQL `v4` with `build-mode: none` and `security-extended` queries for `javascript-typescript` and `rust`) and hardened/optimized all GitHub Actions workflows (`persist-credentials: false`, updated SHA pins for `dtolnay/rust-toolchain` and `taiki-e/install-action@v2.91.1`, and `.github/appium` audit gating; `dependency-audit` continues to use `cache: npm`).

## [1.16.0] - 2026-12-06

### Office → Vector PDF Engine, ABI Hardening & Security Fixes

- **Self-Hosted Rust/Typst Office WASM (`crates/compressz-office`, `officeWasm.ts`, `officeWorker.ts`)**:
  - Replaced the unbacked LibreOffice WASM path with self-hosted `compressz-office` (`office2pdf` + Typst) compiled to `/wasm/compressz_office.wasm.gz` (SHA-256 verified via `verifiedWasm.ts`, served with `Cache-Control: no-cache` outside immutable rules).
  - Framed `cz_office_to_pdf` status `0` output to preserve `res.warnings` separately alongside PDF bytes and surface them in `Convert.svelte` notices; restricted `officeWasm.ts` main-thread retries strictly to worker startup/transport failures (`WorkerUnavailableError`).
  - Staged and validated WASM build outputs (`<= 64 MiB` raw, `< 24 MiB` gzipped) before writing `public/wasm/*` or `wasmChecksums.ts` (`scripts/build-wasm.mjs`), and updated `scripts/strip-oversized-assets.mjs` to fail on oversized required WASM bundles while pruning only disposable `dist/assets/ort-wasm*` files.
- **Cleanroom Vector OOXML PDF Engine (`src/lib/conversions/vectorOfficePdf.ts`)**:
  - Replaced `DOMParser` with a headless-safe zero-dependency XML DOM-lite parser supporting Node, Deno, Web Workers, and browsers.
  - Fixed `parseRelationships()` baseDir double-prefixing, `w:hyperlink` run extraction in DOCX paragraphs, `r:id` resolution & all-or-fallback slide ordering in PPTX, recursive `grpSp` group transforms, PPTX table row height multi-line fitting with omission warnings, DOCX/XLSX tall table row pagination across pages, sparse XLSX draw-area bounds (`MAX_WORKSHEET_CELLS`), `wrapLines()` newline preservation + character-level long-word splitting, concurrent `fetchNotoSansBytes()` promise caching with retry, and glyph coverage reporting (`vector-font-unsupported-glyphs`).
- **Security, CI & Quality Fixes**:
  - Updated `package.json` overrides (`"chrome-launcher": "^1.2.3"`) to eliminate transitive `rimraf@3.0.2` / `glob@7.2.3` (**GHSA-c6wh-w8c3-cv3g** / **CVE-2026-144291**, `npm audit` 0 vulnerabilities) with regression test `tests/globIgnore.test.ts`.
  - Replaced hardcoded test literals in `crates/compressz-crypto/src/lib.rs` with runtime-generated ephemeral test bytes and invalid-input coverage.
  - Resolved SonarCloud findings in `officeWorker.ts`, `vectorOfficePdf.ts`, and `.github/workflows/ci.yml` (`dtolnay/rust-toolchain` pinned to full commit SHA).
  - Pinned `tiff` in `crates/compressz-codecs/Cargo.toml` to upstream `image-rs/image-tiff` commit `e27f6fe` (fixing right-edge tile padding corruption when discarding extra samples, verified with a 17×2 RGB8 16×16-tiled unspecified extra-sample regression test and updated to `TiffDecoder::open` + `next_image()` / `DecodingSampleBuffer`), and rebuilt `public/wasm/compressz_codecs[_simd].wasm`.
  - Hardened `fetchAndInstantiateTrusted()` in `src/lib/wasm/verifiedWasm.ts` to version WASM request URLs with the expected SHA-256 prefix (`?v=<digest>`) and retry digest mismatches once with `cache: "reload"` while keeping strict SHA-256 verification enabled.

### Rust WASM Imaging Core & WebGL2 3D LUT Acceleration
- **Zero-Dependency Rust -> WASM Imaging Core (`crates/compressz-imaging/`, `public/wasm/compressz_imaging.wasm`, `src/lib/wasm/imagingWasm.ts`)**:
  - Compiled zero-dependency Apache-2.0 Rust kernels to a self-hosted **34.5 KiB** `wasm32-unknown-unknown` binary (`npm run build:wasm`, no Rust toolchain required in CI) with seamless automatic fallback to pure TypeScript.
  - Accelerated separable **Lanczos-3 resampling** (`resample.ts`, `compressImage.ts`), inward **Poisson/Harmonic Spot-Heal inpainting** (`aiVision.ts`), serpentine **Floyd-Steinberg dithering** (`ditherAscii.ts`), **256-bin R/G/B/Luma histograms** (`colorStudio.ts`), and bit-exact **dHash64** (`duplicateFinder.ts`).
- **WebGL2 `sampler3D` `.cube` LUT & Tone Curve GPU Passes (`src/lib/filters/shaderPipeline.ts`)**:
  - Upgraded `ShaderPipeline` to upload 1D Tone Curves as `256×1` RGBA textures and `.cube` 3D LUTs directly into WebGL2 `gl.TEXTURE_3D` (`sampler3D`) for hardware-interpolated GPU grading alongside GLSL ES 3.00 fragment passes.

### ImageToolbox Phase 1–4 Full Suite Integration
- **Phase 1 — Formats, EXIF, Compare, Barcodes & Utilities (`types.ts`, `codecs/`, `exif.ts`, `imageCompare.ts`, `barcodes.ts`, `batchRename.ts`, `hashTools.ts`, `base64Tools.ts`)**:
  - Added pure-TypeScript zero-dependency encoders/decoders for **QOI** (`image/qoi`), **BMP** (`image/bmp`), and multi-resolution PNG-in-**ICO** (`image/x-icon`).
  - Added lazy worker/module CDN loaders for **JPEG XL** (`@jsquash/jxl`), **OxiPNG** (`@jsquash/oxipng`), **MozJPEG** (`@jsquash/jpeg`), **TIFF** (`utif`), and **Palette PNG / APNG** (`upng-js`) with `EngineWarning` fallback notices.
  - Added separable multi-kernel RGBA resampling (`nearest`, `bilinear`, `catmull-rom`, `mitchell`, `lanczos2`, `lanczos3`) with optional linear-light gamma-correct downscaling.
  - Added `/image/exif` (Lossless EXIF & Metadata Lab), `/tools/compare` (Image Compare Pro with 5 view modes, SSIM/PSNR/MAE/RMSE/AE%, animated wipe GIF), `/tools/barcodes` (13 symbologies in SVG/PNG + offline scanner), and `/tools/utilities` (Batch Rename, 12-algo Hash Verifier, Base64/Data URI).
- **Phase 2 — Image Studio Pro (`filters/`, `imageEdit/`, `ImageStudio.svelte`)**:
  - Added `/studio/image` with 50 filter passes, Adobe `.cube` 3D LUT trilinear grading, Fritsch-Carlson monotone Tone Curves, live single-context WebGL2 ping-pong GLSL ES 3.00 Shader Studio, 14 dithering algorithms (`Bayer 2x2..16x16`, `IGN`, `Floyd-Steinberg`, `Atkinson`, `Ostromoukhov`, `Stucki`, `Jarvis-Judice-Ninke`, `Sierra`), ASCII Art generator, 4-corner homography perspective warp, 26 vector shape masks, grid splitting, diagonal watermarks, and CRC-32 checksummed LSB Steganography (`CZSG`).
- **Phase 3 — Collage & Layout Lab + Color & Vector Lab (`layout/`, `color/`, `vector/`, `duplicateFinder.ts`, `LayoutLab.svelte`, `ColorVectorLab.svelte`)**:
  - Added `/studio/batch` featuring auto-grid Collages, H/V/Grid Stitching, zero-dependency syntax-highlighted SVG Code Snippet Cards (8 themes, 9 languages), 61 Social/Web/App Store/Print export presets, and SHA-256 + perceptual 64-bit `dHash` Duplicate Finder.
  - Added `/tools/color` (`/tools/vector` alias) featuring OKLCH/HSL/HSV/CMYK conversions, WCAG 2.1 + APCA contrast, 6 color harmonies, K-means palette extraction, **42 palette exporters** (`.ase`, `.aco`, `.act`, `.gpl`, `.pal`, Tailwind v3/v4, CSS/SCSS/OKLCH, Android/Compose, Swift/SwiftUI, Flutter), Histogram Scopes, procedural Fractals/Noise, and cleanroom Raster -> SVG contour tracer.
- **Phase 4 — AI Vision, Document Scan & Spot-Heal Lab (`aiVision.ts`, `AiVisionLab.svelte`)**:
  - Added `/ai/images` with instant 0 MB Sobel Document Auto-Perspective Scan and inward Poisson Spot-Heal Inpainting alongside opt-in WebGPU -> ONNX WASM pipelines (`briaai/RMBG-1.4` background removal, `depth-anything-v2-small` depth bokeh, `swin2SR` 2x super-resolution, `slimsam-77-uniform` point segmentation, and `detr-resnet-50` privacy mosaic redaction) with explicit MB disclosures and `transformers-cache` management.

## [1.15.9] - 2026-12-04

### Appearance, UI & Engine Enhancements

- **Theme Palette Overhaul (`style.css`, `theme.ts`, `earlyTheme.js`, `init.ts`, `SettingsDialog.svelte`)**:
  - Restored **Origin** (`origin`) to the classic `CompressZ-1` indigo-blue palette (`#5b5fc7` / `#7b7fd4` / `#eeeffe` light; `#6366f1` / `#818cf8` on `#0c0c0f` / `#141418` dark).
  - Added a new OKLCH-calibrated **Lime** (`lime`) color scheme (`#3f6212` / `#4d7c0f` light; `#84cc16` / `#a3e635` on dark olive-obsidian surfaces) with `--accent-fg` contrast calibration so solid-accent buttons stay >7:1 legible at rest and ≥4.5:1 on hover.
  - Replaced heavy `Blood Moon` with lighter-toned **Soft Rose** (`soft-rose`, warm charcoal-plum surfaces and `#d63864` / `#fb7185` rose-coral accents) with automatic `localStorage` migration from legacy `blood-moon`.
  - Added color swatch previews in **Settings → Appearance**, synchronized dynamic `meta[name="theme-color"]` updates, set native `accent-color: var(--accent)`, added `@media (forced-colors: active)` high-contrast rules, and eliminated hardcoded accent color leaks (`.priv-highlight`, `.cz-file-badge`, `.cz-status-pill.is-done`, `FileCard.svelte`).
- **Footer, Global Shortcuts, Image Quality Inspector & Job Cancellation (`AppShell.svelte`, `ImageCompareModal.svelte`, `FileCard.svelte`, `FileQueue.svelte`, `Images.svelte`, `types.ts`, `compressImage.ts`, `compressPdf.ts`, `compressVideo.ts`, `webcodecsVideo.ts`)**:
  - Updated the global footer to display `CompressZ@ADJ189 · Made with ♥ · 100% client-side, zero uploads`.
  - Added `⌘K` / `Ctrl+K` keyboard shortcut to toggle the Tools Palette from anywhere and a window-level drag-and-drop overlay that routes dropped files straight into `ActionPalette`.
  - Added an interactive Before/After split-slider **Compare** modal (`ImageCompareModal.svelte`) on completed image jobs and wired `AbortSignal` job cancellation into `CompressOptions` and `Images.svelte`.

### Security, Cryptography & Data Recovery

- **256-Bit-Only Encryption Hardening (`securityPdf.ts`, `PdfSuite.svelte`, `ToolsDialog.svelte`, `ToolsMegaMenu.svelte`, `sevenZip.ts`)**:
  - Removed all 128-bit (`aes-128`, `keyLength: 128`) and deprecated R5 (`aes-256-r5`, `--force-R5`) encryption options from PDF Protect. All new PDF password protections unconditionally enforce ISO 32000-2 PDF 2.0 AES-256 (`V=5, R=6`), auto-migrating saved `cz-pdfsuite-profile` preferences while keeping `unlockPdf()` compatible with legacy encrypted PDFs.
  - Enforced newline/null control-character validation on 7-Zip AES-256 passwords (`-mhe=on` encrypted headers).
- **Future-Proof `CZ26` Encrypted Vault (`fileEncryption.ts`, `Vault.svelte`, `passphraseStrength.ts`, `PassphraseMeter.svelte`)**:
  - Upgraded Vault encryption to the versioned `CZ26` wire format featuring **Argon2id** (RFC 9106 memory-hard KDF, device-adaptive 64 MiB desktop / 19 MiB mobile with OOM decode caps), **HKDF-SHA512** per-chunk key/nonce separation, selectable **AES-256-GCM** (WebCrypto) or **XChaCha20-Poly1305** (`@noble/ciphers`, 192-bit nonce), optional **encrypted filename anonymity** (`vault-<hex>.cz26`), and optional **embedded striped `GF(2^8)` Reed-Solomon Forward Error Correction + SHA-256 shard digests** (`5%` / `10%` / `20%`) that auto-heal corrupted vaults prior to AEAD verification. Full backward-compatible decryption for legacy `.cz25` (`CZ25` / `CZ25S`) vaults is preserved.
  - Added a client-side passphrase strength & entropy meter (`evaluatePassphraseStrength` / `PassphraseMeter.svelte`) shared across Vault, PDF Protect, and 7-Zip Archive encryption.
- **PAR2 Data Recovery & Archive Checksum Manifests (`reedSolomon.ts`, `par2.ts`, `recoveryWorker.ts`, `archives.ts`, `Archives.svelte`, `fileRouter.ts`)**:
  - Added cleanroom Apache-2.0 `GF(2^8)` and `GF(2^16)` Reed-Solomon erasure coding and a full **PAR2 (Parity Archive 2.0)** create, verify, and repair engine running in a same-origin `'self'` module Web Worker (`recoveryWorker.ts`).
  - Added optional `CHECKSUMS.sha256` manifest generation in Archives and optional `.par2` recovery sidecar generation (`Off / 5% / 10% / 20%`) in Archives and PDF Protect, plus a **Verify & Repair (.par2)** workbench tab and Universal Upload routing for `.cz26` and `.par2` files.

## [1.15.8] - 2026-12-02

### Security & Dependencies

- **Dependency security update (`package.json`, `package-lock.json`)**: Updated `minimatch` override from `11.0.5` to `11.0.10` (resolving ReDoS/escape/cache advisories; `npm audit` clean with 0 vulnerabilities) and updated patch/minor toolchain dependencies.

### Changed & Fixed

- **Mobile & Tablet WebUI, Codec & Memory Optimization (`platform.ts`, `browserProfile.ts`, `settings.ts`, `compressVideo.ts`, `convertMedia.ts`, `avifEncode.ts`, `compressImage.ts`, `gpu.ts`, `aiEngine.ts`, `Ocr.svelte`, `SignaturePad.svelte`, `PdfCanvasEditor.svelte`, `Navigation.svelte`, `SettingsDialog.svelte`, `ToolsDialog.svelte`)**:
  - Fixed iPadOS desktop-UA and Android tablet classification in `classifyDeviceClass()` (`platform.ts`) and added tablet-tuned execution budgets in `tuneProfileForDeviceClass()` (`browserProfile.ts`) while preserving iOS WebKit's 4096 px / 16 MP canvas ceiling.
  - Fixed first-run mobile/tablet `settings.ts` video preset seeding so WebCodecs-capable devices stay eligible for the Mediabunny hardware fast path (`"fast"`) while using `ffmpegFallbackPreset` (`"ultrafast"` on phones, with VP9/AV1 `-row-mt 1`) only when falling back to FFmpeg.wasm.
  - Guarded WebGL2 `MAX_TEXTURE_SIZE` before uploading oversized phone photos (`gpu.ts`), aligned `aiEngine.ts` with `execProfile.aiBackendPreference` (skipping mobile WebGPU probes in `auto` mode), clamped OCR and MediaRecorder canvases via `clampCanvasDimensions()`, sped up mobile/binary-search AVIF WASM encoding (`speed: 8`), and released temporary handwriting/heuristic canvases cleanly.
  - Upgraded WebUI for phones, tablets, and landscape viewports: added `viewport-fit=cover`, `100dvh` shell/editor heights, `16px` touch inputs/selects to eliminate iOS auto-zoom, `>= 40–44px` coarse-pointer touch targets, fine-pointer-gated hover & dialog search focus, non-clipping tablet tabbar scrolling, horizontal mobile thumbnail strip in `PdfCanvasEditor.svelte`, Pointer-Event DPR-scaled `SignaturePad.svelte` with responsive breakpoints, and Playwright tablet/landscape e2e coverage in `e2e/smoke.spec.ts`.

### Fixed

- **macOS runner Safari E2E, SonarCloud shell hygiene & canvas reliability (`.github/workflows/safari.yml`, `scripts/ci-safari.sh`, `scripts/safari-e2e.mjs`, `scripts/safari/suites.mjs`, `src/lib/gpu.ts`, `src/lib/canvasEncode.ts`)**:
  - Updated the macOS Safari runner setup to apply WebKit GPU-process 2D canvas flags (`WebKitExperimentalUseGPUProcessForCanvasRenderingEnabled`, `WebKitUseGPUProcessForCanvasRenderingEnabled`, `WebKitPreferences.useGPUProcessForCanvasRenderingEnabled`) across `com.apple.Safari`, Safari's sandboxed container plist, `NSGlobalDomain`, and `/Library/Preferences/.GlobalPreferences.plist`, flush `cfprefsd`, and wake the GUI session before launching `safaridriver`.
  - Fixed the Vault `Decrypt` tab selector in `scripts/safari/suites.mjs` to scope to `.cz-vault-mode-bar` instead of matching `HubHeader`'s `role="tablist"`, updated `scripts/ci-safari.sh` conditionals to `[[ ... ]]`, and added `needsWillReadFrequently2D()` auto-fallback in `src/lib/gpu.ts` when default 2D canvas readback fails while `{ willReadFrequently: true }` succeeds.
  - Expanded `runSafariPlatformAudit()` diagnostics (`willReadFrequentlyOk`, `attachedDomOk`, `webgl2ReadPixelsOk`, and error messages) and added `--allow-vm-canvas-skip` (`SAFARI_ALLOW_VM_CANVAS_SKIP=1`) for hosted desktop macOS VMs so a broken VM `ImageBuffer` warns and skips only 2D-canvas-readback checks while still running all non-canvas Desktop Safari suites and iPhone/iPad Simulator tests.
  - Drained `CompressionStream("deflate")` concurrently with writes in `encodePngFromImageData()` (`src/lib/canvasEncode.ts`) to prevent stream backpressure deadlocks on larger PNGs.
- **v1.15.8 engine, accessibility, and Safari CI hardening**:
  - **SVG & Image/PDF engines (`optimizeSvg.ts`, `compressImage.ts`, `compressPdf.ts`, `canvasEncode.ts`)**: Sanitized and inlined safe `<style>` presentation declarations onto matching elements before stripping `<style>` while blocking unsafe CSS URLs/properties; guarded `removeEmptyGroupTags()` against self-closing `<g/>` consuming parent `</g>`; propagated `encodeCanvasBlob().usedWasmFallback` through `EncodeAttemptResult` to emit a `canvas-wasm-fallback` `EngineWarning` only when WASM fallback was actually used; returned clamped dimensions from `reencodeToJpeg()` so `structuralCompress()` writes accurate XObject `/Width` and `/Height`; updated `canvasEncode.ts` WASM retries to use query cache-busting and `mod.init()` for fresh initialization state.
  - **UI, routing & touch ergonomics (`AppShell.svelte`, `ToolsDialog.svelte`, `ToolsMegaMenu.svelte`, `PageGrid.svelte`, `SignaturePad.svelte`, `Ocr.svelte`, `PdfMarkdown.svelte`, `stagedQueue.ts`, `ActionPalette.svelte`, `compressVideo.ts`)**: Made lazy route `Retry` perform `window.location.reload()` so cached rejected chunk imports can recover; added saved-focus restoration to `ToolsDialog.svelte` and `ToolsMegaMenu.svelte` (plus `tabindex="-1"` on the mega-menu dialog); expanded coarse-pointer touch targets in `PageGrid.svelte` and `SignaturePad.svelte` to `>= 44×44px`; distinguished `"auto"` (unset) vs explicit `"fast"` video preset so explicit `"fast"` reaches FFmpeg unchanged; required exact normalized route matching for targeted items in `stagedQueue.ts` with consumer-normalized `targetRoute` in `ActionPalette.svelte`; fixed `Ocr.svelte` `clampScale` to take the minimum of width/height ratios; aborted active extractions and guarded `finally` cleanup in `PdfMarkdown.svelte`.
  - **Safari CI & test hardening (`.github/workflows/safari.yml`, `scripts/ci-safari.sh`, `scripts/safari-e2e.mjs`, `scripts/safari/pdf-inspect.mjs`, `scripts/safari/suites.mjs`, `tests/*`, `e2e/smoke.spec.ts`)**: Gated `find_wda_app` on WDA download/build success, ensured parent dir creation for `WDA_CACHE_DIR`, and removed partial `WDA_DERIVED_DIR` on `xcodebuild` failure; added `APPIUM_OWNED` tracking in `scripts/ci-safari.sh` so borrowed external Appium servers are never killed on exit; added a clean-DerivedData fresh `xcodebuild` fallback attempt and base-prefixed asset discovery in `scripts/safari-e2e.mjs`; validated `/Length` (including indirect refs) without trimming CR/LF and guarded `swap16()` against odd-length UTF-16 hex payloads in `scripts/safari/pdf-inspect.mjs`; gated Safari JPEG fallback skips on pixel readback + WASM JPEG availability; strengthened `e2e/smoke.spec.ts`, `tests/canvasEncode.test.ts`, `tests/safariProxy.test.ts`, and `tests/optimizeSvg.test.ts`.
- **Audit security, bundle, and reliability fixes**:
  - Hardened `optimizeSvg.ts` (`href`/`xlink:href` scheme allowlist blocking `vbscript:` and `data:image/svg+xml`, stripped `<style>` and SMIL animation tags, preserved `id`/`href` attributes during decimal rounding, guarded `blob.size === 0` ratio).
  - Prevented `qpdfWasm.ts` from re-running deterministic QPDF worker errors on the main UI thread; ensured even output height for `yuv420p` in `convertMedia.ts` and propagated WebCodecs fallback warnings; wired `encodeCanvasBlob()` in `compressImage.ts`; disabled production source maps in `vite.config.ts` and lazy-loaded non-Home route components in `AppShell.svelte`.
  - Wired Studio `redact` annotations back to `PdfSuite.svelte` `redactionList`, clamped redaction/Markdown raster canvases to the browser profile ceiling, skipped visual PNG rendering in `standalone-md` mode, guarded `7z-wasm` virtual FS subdirectory creation and short-password scrubbing, replaced hardcoded `"owner"` fallback in `buildQpdfEncryptionArgs`, cleaned up canvas/WebGL/thumbnail/MediaRecorder resources, synced `stagedUniversalFile` across all routes, preserved `engines.ocr` in `SettingsDialog.svelte`, and fixed keyboard focus rings, labels, and `aria-current` attributes.
- **Canvas encode failures now name the cause (`compressImage.ts`)**: When a browser can create a 2D context but cannot read or encode its pixels (`toBlob` → `null`, `OffscreenCanvas.convertToBlob` → `EncodingError`, `getImageData` → `InvalidStateError`), image compression now throws a typed `EngineError` that says so, instead of surfacing a bare "The object is in an invalid state." on the file card.
- **Safari E2E canvas preflight (`scripts/safari/suites.mjs`, `.github/workflows/safari.yml`)**: The platform audit now fails immediately, with the full capability matrix, when the Safari session cannot read or encode 2D canvas pixels, instead of timing out 120s later on a queue of broken cards. Replaced the no-op `WebKit2Accelerated2DCanvasEnabled` preference (which has never existed in Safari) with the real `WebKitUseGPUProcessForCanvasRenderingEnabled` switch.

## [1.15.7] - 2026-11-28

### Added

- **Unified Engine Warning System (`types.ts`, `warnings.ts`, `WarningBanner.svelte`, `FileCard.svelte`, `style.css`, `Convert.svelte`, `Images.svelte`, `Video.svelte`, `Pdf.svelte`, `Ocr.svelte`, `PdfSuite.svelte`, `ImagesToPdf.svelte`)**:
  - Added structured `EngineWarning` metadata across `CompressResult`, `FileEntry`, `PdfToImagesResult`, `RepairPdfResult`, `OcrPageResult`, and `getAiRuntimeInfo()` with `deduplicateWarnings()` aggregation.
  - Added accessible `<WarningBanner>` (`role="status"`, `aria-live="polite"`, expandable `Details`, WCAG AA light/dark contrast) and `.cz-status-pill.is-warn` / `.cz-card-warn-box` row indicators across compression, conversion, OCR, and PDF repair routes; fallback runs now emit `"warn"` toasts instead of silent `"success"` toasts.
  - Instrumented fallback reporting for AVIF→WebP/JPEG, WebP→JPEG, SSIM/dimension guards, WebCodecs→FFmpeg→MediaRecorder (naming substituted MIME/container), structural PDF→canvas raster, PDF.js CDN worker fallback, QPDF exit `3` / JS XREF salvage, `paddle`→Tesseract OCR substitution, low OCR confidence, text-layer script gaps, and WebGPU→WASM AI fallback.
- **Consolidated Technical Reference (`docs/TECHNICAL_REFERENCE.md`)**: Combined `docs/` engine/AI/telemetry policies, implemented `docs/superpowers/plans/`, and `docs/security/AUDIT-REPORT.md` into a single up-to-date reference aligned with the codebase.
- **Per-Browser Optimization Profiles (`browserProfile.ts`, `settings.ts`, `resourceManager.ts`, `gpu.ts`, `compressImage.ts`, `compressPdf.ts`, `convertPdf.ts`, `imagesToPdf.ts`, `compressVideo.ts`, `ocrEngines.ts`, `aiEngine.ts`, `ocrHandwriting.ts`, `PdfSuite.svelte`, `SettingsDialog.svelte`)**:
  - Added 6 dedicated runtime profiles: `chromium-desktop`, `chromium-mobile`, `webkit-desktop`, `webkit-mobile`, `gecko-desktop`, and `gecko-mobile` (selectable or auto-detected via `resolveExecutionProfile()`, surfaced in Settings → Performance & Diagnostics, and synced to `document.documentElement.dataset.browserProfile` and `--chrome-blur`).
  - Added cross-browser engine safeguards: iOS WebKit 16 MP / 4096px canvas area clamping and eager backing-store release (`width = 0`), WebKit WebGL2 context release (`WEBGL_lose_context`), runtime WebP canvas-encode verification with JPEG fallback when browsers emit PNG, Firefox `mozCaptureStream()` audio capture in MediaRecorder fallback, WASM SIMD feature probing with non-SIMD Tesseract core fallback (`tesseract-core-lstm.wasm.js`), ONNX WASM thread caps per profile, and mobile backdrop-blur / PDF thumbnail budget tuning.

### Changed

- **macOS / Apple-Inspired Tool Cards, Squircle Icons & Chrome Vibrancy (`ToolCard.svelte`, `ToolGrid.svelte`, `MacIcon.svelte`, `Header.svelte`, `Navigation.svelte`, `HubHeader.svelte`, `ToolsDialog.svelte`, `ToolsMegaMenu.svelte`, `AppShell.svelte`, `style.css`)**: Moved tool badges (e.g., `Fast`, `Bates`, `Layout`, `Studio`, `AES-256`, `New`) out from floating over the squircle icon and placed them inline beside each tool title inside the card as semantic macOS-tinted capsules; upgraded `.cz-squircle` icons with specular top-gloss and inner refraction layers; added translucent vibrancy (`--material-chrome` / `--material-elevated`), hairline edge highlights, and pointer-aware (`hover: hover`) interaction layers across the shell, cards, and navigation.

### Fixed

- **Same-Origin AVIF & WebKit PDF.js Workers (`avifEncode.ts`, `avifWorker.ts`, `pdfLibs.ts`, `tests/batchAvif.test.ts`, `tests/warnings.test.ts`, `e2e/conversions.spec.ts`)**:
  - Fixed AVIF WASM encoding failures in Chromium and Firefox under `COOP: same-origin` / `COEP: credentialless` and strict CSP `worker-src` by routing `@jsquash/avif@1.3.0` to its single-threaded `codec/enc/avif_enc.js` build inside a same-origin `'self'` module worker (`avifWorker.ts`) with main-thread fallback and WASM heap copy safety.
  - Fixed silent PDF.js fake-worker main-thread degradation on Safari/WebKit by fetching `pdf.worker.mjs` once into a same-origin `blob:` URL in `pdfLibs.ts`, with clean CDN URL fallback and warning reporting.
- **Per-Browser Optimization Profiles & Cross-Engine Fixes (`avifEncode.ts`, `compressImage.ts`, `ocrHandwriting.ts`, `settings.ts`, `PdfSuite.svelte`, `Ocr.svelte`, `AppShell.svelte`, `SettingsDialog.svelte`, `ToolCard.svelte`, `ToolGrid.svelte`, `toast.ts`, `style.css`)**: Mapped `@jsquash/avif` WASM quality to inverted `cqLevel` (0–63 range), added white-background compositing for JPEG fallbacks in `compressImage.ts` while preserving fallback flags/metadata across target-size binary search and SSIM retries, re-evaluated `aiBackendPreference` changes in `loadHandwritingPipeline()`, aligned Balanced-mode concurrency caps with `getResourcePolicy()`, recorded `PdfSuite` eager thumbnail budget across lazy loading and `loadFile()` handoff, surfaced batch OCR text-layer gap notes in aggregate summaries, restored Settings focus to whichever trigger opened it (including mobile dock), excluded `.error` toasts from preferred eviction, moved `@container` onto `.cz-tool-grid-item` after viewport breakpoints, and raised mobile `.home-eyebrow`/`.htc-tag` font sizes to `0.75rem`.
- **Handwriting OCR CDN WASM & Crop Bounds (`ocrHandwriting.ts`)**: Configured `@huggingface/transformers` CDN `wasmPaths` and `allowLocalModels = false` matching `aiEngine.ts` (avoiding 404s after `strip-oversized-assets.mjs`), destroyed the temporary WebGPU probe device, and fixed `detectTextLines()` bottom-edge crop height calculation.
- **PDF → Markdown Column Detection (`pdfToMarkdown.ts`)**: Passed scale-1 PDF point page dimensions (instead of DPI-scaled pixels) to `reconstructReadingOrder()` so multi-column detection works at all DPIs, and ensured `page.cleanup()` runs in `finally`. Also revoked previous preview blob URLs in `PdfMarkdown.svelte` via `$effect` cleanup.
- **PDF Encryption & Grayscale Guards (`compressPdf.ts`, `pdfTools/*`)**: Checked `pdfDoc.isEncrypted` in `structuralCompress()` (routing encrypted files cleanly to canvas render fallback) and across `cropPdf`, `formPdf`, `metadataPdf`, `nupPdf`, `organizePdf`, `pageNumbersPdf`, `redactPdf`, `splitPdf`, and `watermarkPdf`; fixed `/ColorSpace` `PDFName.of("ColorSpace")` lookup for raw grayscale streams; added `try/finally` canvas/page cleanup in `compressPdf.ts`, `convertPdf.ts`, `redactPdf.ts`, and `Ocr.svelte`.
- **Video, Excel & Image Options (`compressVideo.ts`, `pdfToExcel.ts`, `imagesToPdf.ts`)**: Fixed inverted FFmpeg VP9 `ultrafast` `-speed` preset, returned scaled output dimensions when `maxWidth` is set, attached `vid.onended` prior to `vid.play()` in MediaRecorder fallback, fixed numeric cell detection in `generateWorksheetXml()` (`","`, `"Infinity"`, `"0.5"`, `"00123"`), and avoided mutating caller `options.pageSize` in `imagesToPdf()`.
- **OCR & Loader Concurrency (`ocrEngines.ts`, `pdfLibs.ts`, `Ocr.svelte`)**: Deduplicated concurrent `getTesseractWorker`, `getPdfJs()`, and `getPdfLib()` calls, updated `symbolMode` to `"grc+equ"`, added script load timeout/validation in `loadTesseract()`, wired live progress callbacks through reused workers, used `decodeImageBitmap` (supporting HEIC fallback), and seeded `Ocr.svelte` defaults from `Settings` & `resolveExecutionProfile()`.
- **Markdown Preview Sanitizer (`markdownPreview.ts`)**: Stashed images and links before inline emphasis so URLs containing `*` and image fallback comments are never corrupted; prevented unclosed `<table>`/`<math>` tags from consuming subsequent Markdown blocks.
- **UI State Races, Scheduling & Accessibility**: Replaced snapshot store updates with functional `store.update` across `Images`, `Pdf`, `Video`, `Audio`, `Gif`, and `Ocr`; wrapped all heavy `Convert.svelte` and `PdfSuite.svelte` tools in `runScheduled()` and used `downloadBatch()` for Convert batch downloads; surfaced `FileResult.format` / SSIM warnings on `FileCard.svelte`; allowed retrying error entries via `FileQueue.svelte`; made `#fmt-sel` visible in `Images.svelte` and synced `Workers` count; wired live `getResourceSnapshot()` in `SettingsDialog.svelte`; cleared stale outputs on queue edits in `MergePdf.svelte` and `ImagesToPdf.svelte`; added monotonic keys in `PageGrid.svelte`, roving keyboard tab navigation in `HubHeader.svelte`, modal focus traps in `SettingsDialog.svelte` and `ToolsMegaMenu.svelte`, and inline text annotation UI in `PdfCanvasEditor.svelte`.
- **Truthful Docs & UI Copy**: Standardized `AGENTS.md`, `README.md`, `CONTRIBUTING.md`, `STANDARDS.md`, `LIMITATIONS.md`, `SECURITY.md`, `AGENT_ROADMAP.md`, `docs/ENGINE_POLICY.md`, `docs/AI_ENGINE_POLICY.md`, and UI labels to match actual engine behavior (WebCodecs browser HW/SW selection, FFmpeg palettegen GIF optimization, SSIM `0.90` floor, `145 MB` TrOCR download estimate, `--allow-env` Deno flag).

## [1.15.5] - 2026-11-23

### Added

- **Multi-Theme Color Schemes (`lib/theme.ts`, `style.css`, `public/earlyTheme.js`, `SettingsDialog.svelte`)**: Introduced selectable color schemes—`Polished` (mint/emerald, default), `Origin` (classic blue/indigo), and `Blood Moon` (crimson/scarlet)—with `cz-color-scheme` persistence, early synchronous paint to eliminate theme flicker, and high-contrast semantic toast styling that guarantees APCA and WCAG compliance across all modes.
- **CloudConvert-Style Universal Upload Modal (`ActionPalette.svelte`, `fileRouter.ts`)**: Upgraded the universal file drop palette into a comprehensive conversion hub. Displays file metadata, device-aware execution profile hints (WebCodecs GPU, WebGL2, WASM SIMD, concurrency), categorized target format matrices (PDF to Office/Images/Utilities, Video to MP4/WebM/MKV/GIF/Audio, etc.), and direct 1-click action cards.
- **Wrapped Top Tool Header (`HubHeader.svelte`)**: Eliminated single-row horizontal scrolling in top tool collection strips in favor of responsive, multi-line wrapped chips with zero sideways scrolling.
- **Refined Feature Badges (`Home.svelte`, `ToolCard.svelte`)**: Replaced cluttered 5–6 pill dumps with 1–2 high-signal capability badges using monospace typography, subtle borders, and balanced spacing.
- **Interactive Tool-First Landing Pages & Card Grids (`ToolCard.svelte`, `ToolGrid.svelte`, `PdfSuite.svelte`, `Convert.svelte`, `ToolsMegaMenu.svelte`, `tests/toolLanding.test.ts`)**: Transformed PDF Suite and Multi-Format Convert workstations into tool-first landing experiences. Users can now browse and select any tool upfront from interactive rectangular card grids featuring authentic macOS squircle icons, plain-English naming (e.g., "Split PDF", "Password Protect", "Fill & Sign", "PDF to Office Documents", "Word to PDF", "Edit & Annotate", "Crop Pages", "Redact Content", "Repair File", "Extract to Markdown"), badges, and descriptions before uploading a file. Selecting any tool dynamically focuses and scopes the target dropzone, with full keyboard accessibility (`role="button"`, `tabindex="0"`, `:focus-visible`, Enter/Space keydown handling) and Hallmark CSS floor compliance. Standardized plain-English tool naming across `ToolsMegaMenu.svelte` and ensured pre-upload category and format tuning controls seamlessly preserve state across browser reloads.
- **Legible Engine Failures (`engineError.ts`)**: Replaced generic error messages with informative, engine-specific diagnostic reports (`EngineError`) across FFmpeg, QPDF, PDF.js, pdf-lib, and Tesseract. Failures carry process exit codes and bounded logs rendered in expandable "Details" blocks on file cards and toasts.
- **Searchable PDF output for OCR (`searchablePdf.ts`)**: printed-text OCR now
  produces a real searchable PDF — each rasterised page plus an invisible,
  selectable text layer positioned from the engine's word boxes. PDFs and
  images are accepted, pages are rendered, recognised and embedded one at a
  time, and the route can also export plain text or both files. The text layer
  uses an embedded Noto Sans subset, so Latin, Cyrillic, Greek and Vietnamese
  are searchable; characters outside that coverage are reported instead of
  being drawn as tofu.
- **Chaos, fuzz and stress test suite (`tests/chaos.test.ts`)**: 28 offline
  tests that feed random, truncated and bit-flipped bytes to the ZIP, TAR,
  gzip, SVG, Markdown and settings parsers, plus concurrency, batch, abort and
  decompression-bomb stress cases. They assert only documented outcomes
  (clean parse or descriptive `Error`) so a raw `RangeError`, hang or unhandled
  rejection fails the suite.

### Fixed

- **Firefox E2E Test Isolation (`playwright.config.ts`)**: Added `-no-remote` to Firefox launch options to prevent Playwright instances from connecting to host Firefox processes and causing "could not find profile folder" errors.
- **AI Sort Queue Reconciliation (`ImagesToPdf.svelte`)**: Asynchronous AI model classification results now reconcile against the live queue, preserving user additions, deletions, and clears while sorting.
- **PDF Decoder Boundary Hardening (`compressPdf.ts`)**: Strictly enforced ISO 32000-1 §7.4.2 in `decodeAsciiHex` and handled decompression errors in `decompressFlateNode`, marking incomplete scans to prevent over-downsampling.
- **Hardened SVG Entity Resolution (`optimizeSvg.ts`)**: Safely resolved internal entity declarations before stripping, neutralized entity-defined `javascript:` URLs, and enforced memory expansion limits.
- **Search Keyword Collision (`Home.svelte`)**: Removed substring collisions from search keywords to ensure exact tool filtering.
- **Archive readers no longer trust offsets or checksums**: `readZip` bounds-
  checks the EOCD, central directory, local headers and entry data before
  reading, and reports a truncated archive instead of throwing `RangeError`.
  `readTar` now rejects a header whose checksum is present but wrong (while
  still tolerating historic writers that leave it blank), counts GNU long-name
  and PAX metadata payloads toward the byte budget, truncates UTF-8 names on a
  character boundary, and rejects octal fields that overflow or are negative.
- **Settings survive corrupted storage**: `mergeSettings()` type-checks and
  range-clamps every persisted field, so a hand-edited or stale
  `cz-settings-v2` can no longer inject numeric strings, unknown enum values or
  out-of-range quality/concurrency into engine options. The PDF Suite profile
  loader likewise accepts only a known encryption standard and one of the
  offered render DPIs.
- **SVG optimiser hardening**: named entities such as `&colon;` and
  `&NewLine;` are decoded before the `javascript:`/`data:text/html` checks, so
  they can no longer smuggle a script URL past the filter; hidden-element
  detection only reads real `style`/`display`/`visibility` attributes (an
  `aria-label="display:none"` no longer deletes visible content); and text
  nodes are preserved verbatim instead of having decimals rounded and
  whitespace collapsed.
- **Markdown preview escaping**: image `alt` text is escaped exactly once, and
  a rejected image cannot inject `-->` to close its fallback HTML comment early.
- **Resource guard applies capacity changes immediately**: raising Batch
  Concurrency while jobs are queued now drains them via `setCapacity()` instead
  of leaving waiters orphaned until the next unrelated admission, and shrinking
  a pool clamps queued weights to the live capacity.
- **Gzip streaming no longer risks an unhandled rejection**: the writer promise
  in `streamCompressBytes()` is settled even when the source stream errors.
- **UI polish, responsive layout & accessibility (`Navigation.svelte`, `HubHeader.svelte`, `Convert.svelte`, `PdfSuite.svelte`, `index.html`, `init.ts`)**: Resolved top navigation label clipping on viewports <= 820px with smooth horizontal scrolling, scroll-snap, and CSS edge fade mask; converted HubHeader tool chips into a non-wrapping horizontal scroll strip; replaced emoji tofu and stray symbols with crisp vector `<MacIcon>` glyphs; removed all-caps "MACOS PRO", "POWERFUL", and "Inspector" badge framing; removed glued arrows from action links; enhanced accessibility with `role="tab"`, `role="group"`, `aria-selected`, `aria-pressed`, and `tabindex` attributes; added early theme initialization module in `init.ts` before DOM paint to prevent dark-mode white flashes; and added `<noscript>` fallback and a 10s splash screen watchdog recovery.
- **Output fidelity & extraction improvements (`pdfToMarkdown.ts`, `markdownPreview.ts`, `cropPdf.ts`, `watermarkPdf.ts`, `excelToPdf.ts`, `common.ts`)**: Deduplicated page-break markers to strictly `pageCount - 1` delimiters; implemented cross-page repeated running header and footer detection; implemented HTML table and MathML equation generation; upgraded markdown preview to render multi-line math blocks, padded tables with escaped pipes, safe images, and protected code spans; preserved MediaBox during page cropping by targeting CropBox and TrimBox; corrected watermark placement by accounting for CropBox origin offsets; collected multi-run rich text strings in inline Excel cells; stripped invalid XML control characters across Office document generators; and guarded bundle zip downloads in standalone markdown mode.
- **Convert page correctness (`Convert.svelte`)**: Persisted target formats in user profiles and restored them only when valid for the active category; clamped quality and scale DPI inputs; prevented route change listeners from clobbering active user formats; sanitized file drops by validating extensions across conversion categories and rejecting unsupported formats with an explanatory error toast; keyed conversion results by file instance to prevent prefix collisions; and wrapped batch execution in `try/finally` blocks so controls are never locked on failure.
- Preserve submitted settings and file order in queued conversions, and schedule DOCX HTML/text and PPTX text jobs.
- Match PDF image output metadata to encoded bytes, correct video CRF slider direction, and clean up FFmpeg loading resources with a bounded initialization timeout.
- **Archive extraction is bounded**: a malformed TAR size field can no longer hang the tab, entry names are sanitised on read and write, entry counts and total bytes are capped, and a gzip bomb is cancelled at the 256 MB limit instead of exhausting memory.
- **PDF repair rebuilds a usable file**: the salvaged xref now points at the real document catalog, accounts for a prepended `%PDF-` header, and refuses to emit a file whose catalog is missing. QPDF's diagnostics are captured instead of leaking to the console.
- **MP4 “repair” is honest**: a recording without a MOOV index is reported as unrecoverable rather than downloaded unchanged, and an already-valid MP4 is no longer re-exported as “repaired”.

## [1.15.0] - 2026-11-14

### Added
- **Multi-File Compression & Archive Engines (`archives.ts`, `tar.ts`)**: Built native Web Streams multi-file archiving with zero external dependencies. Supports `.tar.gz`, `.tgz`, `.gz`, `.tar`, and `.zip` with 64 KiB streaming chunking, CRC-32 integrity checks, and browser memory guards.
- **Hardware-Accelerated WebCrypto File Encryption (`fileEncryption.ts`)**: Client-side zero-download `AES-256-GCM` authenticated encryption with PBKDF2 (100k iterations, SHA-256) for arbitrary documents and folder vaults.
- **AES-256 Standard Default PDF Encryption (`securityPdf.ts`)**: Enforced modern ISO 32000-2 PDF 2.0 (V=5, R=6) 256-bit AES encryption as default standard. Added user-facing encryption mode selector (Default AES-256, Standard PDF 1.7 AES-256-CBC, and Compatibility AES-128 with `--use-aes=y` strictly enforced).
- **Mac-Like UI Overhaul for PDF Suite & Convert**:
  - Upgraded action buttons with Apple squircle curvature, gradient highlights, and `<MacIcon />` vector glyphs.
  - Added collapsible rectangular **Advanced Options Drawer** (`.cz-advanced-drawer`) for instant customization of DPI, encryption standards, and format parameters.
  - Implemented persistent settings profiles via `localStorage` (`cz-pdfsuite-profile`, `cz-convert-profile`).
  - Added automatic Cache API caching (`compressz-engines-v1`) for QPDF WASM and models for instant offline reloads.
- **Top Navigation "Tools" Tab Distinct Border**: Gave `.cz-tab-dropdown` on the navigation shelf a prominent glowing Apple brand border and squircle badge for immediate discovery.
- **Universal Upload Button Everywhere (`UniversalUpload.svelte`)**: Modernized into an authentic glassmorphic squircle pill with spring elevation, drag pulsing aura, touch target $\ge 44\text{px}$, DPR 1x vs 2x Retina styling, Chromium/WebKit/Gecko engine tuning, and reduced-motion floor. Integrated into Header, Home Hero cluster, HubHeader, and ToolsDialog.
- **Mac-Inspired Vector Iconography (`MacIcon.svelte`)**: Replaced raw unicode emojis across navigation, header, tools dialog, and workbench with authentic Apple SF-Symbols style vector glyphs and macOS squircle gradient badges.
- **Centered Top Toolbar (`Navigation.svelte`)**: Re-oriented the top navigation bar to be center-aligned with balanced spacing, frosted acrylic glassmorphism, and a smooth sliding active pill indicator.
- **Interactive Tools Mega-Menu (`ToolsMegaMenu.svelte`)**: Added a prominent "Tools" dropdown directly adjacent to "Home", featuring animated squircle feature cards with native CSS spring elevation, real-time search filter, and category groupings (PDF Suite, Media Compression, Format Conversions, AI & OCR).
- **Advanced Standalone PDF to Markdown (`pdfToMarkdown.ts`, `PdfMarkdown.svelte`)**:
  - Standalone `.md` download is now the primary default action, exporting clean text, GFM tables, and LaTeX math equations (`$$ ... $$`) directly without requiring a ZIP archive or external images.
  - Added an Advanced Customization accordion: LaTeX math vs plain text vs HTML formatting, GFM pipe table reconstruction, header/footer filter, YAML frontmatter metadata, and configurable page delimiters.

### Fixed
- **CodeQL High Security Warning (`router.ts:39`)**: Neutralized unvalidated dynamic method call vulnerability by enforcing regex route validation and registered handler existence checks before invocation.
- **SonarCloud ReDoS Regular Expression Backtracking**:
  - `repairPdf.ts:30`: Bounded object scanner regex to `/\b(\d{1,10}) (\d{1,5}) obj\b/g` (SonarCloud issue `AaHGVmdXqaoFdu8catgT`).
  - `pdfToMarkdown.ts:314, 367, 402`: Neutralized super-linear backtracking in pipe table and running header filters (SonarCloud issues `AaHaHOeBH6_68wC1rlgT`, `AaHaHOeBH6_68wC1rlgS`).
  - `pdfToMarkdown.ts:407`: Replaced formula backtick stripping regex with deterministic linear character scanning (SonarCloud issue `AaHaawGyHSNS_W3eqGDd`).
- **SonarCloud Floating Promise Handlers**:
  - `archives.ts:109`: Awaited decompressor stream writer inside try/catch block (SonarCloud issue `AaHaawGgHSNS_W3eqGDc`).
  - `qpdfWasm.ts:62`: Explicitly marked non-blocking Cache API write with `void` operator (SonarCloud issue `AaHaawE3HSNS_W3eqGDb`).
- **CSV Formula Injection Mitigation (`excelToPdf.ts`)**: Neutralized spreadsheet cells beginning with `=`, `+`, `-`, or `@` (including leading whitespace and control characters) with a single-quote prefix.
- **Zip Bomb & Decompression Guard (`zip.ts`)**: Enforced strict per-entry (64MB) and aggregate (256MB) inflation limits in `readZip` to prevent denial-of-service via malformed archives.
- **PDF Page Splitting Integrity (`splitPdf.ts`, `organizePdf.ts`)**: Enforced `/^\d+$/` token validation rejecting `2foo` and `1e2`, and flattened form fields (`form.flatten()`) to preserve interactive form input.
- **PDF Canvas Editor Lifecycle & Transforms (`PdfCanvasEditor.svelte`)**: Cancelled in-flight PDF.js rendering tasks, converted touch/mouse listeners to unified pointer events with `touch-action: none`, and implemented rotation-aware vector export.
- **Unbounded Loop Execution (`splitPdf.ts:53-72`)**: Clamped start and end page bounds to `totalPages`, skipping out-of-bounds ranges and preventing unbounded execution on massive inputs like `1-1000000000`. Added regression test in `tests/splitPdf.test.ts`.
- **Redaction UI & Engine Property Sync (`PdfSuite.svelte`, `redactPdf.ts`)**: Standardized on `reason` across UI region creation, inspector tags, and canvas rasterization, retaining `overlayText` as backward-compatible alias.
- **Mounted Route & Staged File Reactivity (`Convert.svelte`, `PdfSuite.svelte`)**: Added Svelte 5 `$effect` subscribers listening to `currentRoute` and `consumeStagedUniversalFile()` so already-mounted views reactively reinitialize upon navigation and staged file drops.
- **Dependency Pinning (`package.json`)**: Locked `"basic-ftp": "^6.2.3"` in `overrides` to secure `get-uri` without triggering npm downgrade of `@lhci/cli` from 0.16.0 to 0.13.0.
- **Deno Tasks & Test Runner Invariants (`deno.json`, `scripts/test.mjs`)**:
  - Configured Deno tasks (`test`, `test:parallel`, `check`, `e2e`).
  - Fixed `scripts/test.mjs` with recursive directory walking so all nested TypeScript modules under `src/lib/` are transpiled to `.test-dist`, achieving 100% test pass rate under both Deno and Node runtimes.
- **Playwright Concurrency Invariant**: Capped Playwright workers at maximum 3 for balanced multi-process execution.

## [1.14.1] - 2026-11-11

<!-- /coderabbit-ai-generated:v1 -->

### Fixed — Conversion option contracts (every route → engine mapping)

- **Images → PDF crash**: The reported error

  ```
  Conversion failed: `width` must be of type `number`, but was actually of type `undefined`
  ```

  came from the route passing the page-size *id* (`"auto"`) where `imagesToPdf()`
  expects PDF points (`{ w, h }`). Fixed at the source, and `imagesToPdf()` now
  rejects a malformed `pageSize`/`quality` with a readable message instead of
  letting pdf-lib throw an internal type error.
- **One shared UI → engine mapper (`src/lib/options.ts`)**: `imageOptions`,
  `pdfOptions`, `videoOptions`, `audioOptions`, `gifOptions` and
  `imagesToPdfOptions` are now the single translation layer for Images, PDF,
  Video, Audio, GIF, Images → PDF and Convert. The previous per-route copies had
  drifted from the engine vocabulary (the root cause of the crash above).
- **Audio**: Routes sent `format`/`bitrate`/`stripMeta`; `compressAudio()` reads
  `audioFormat`/`audioBitrate`/`sampleRate`/`stripMetadata`. Both the Audio page
  and the Convert page now pass the keys the engine actually reads.
- **Video**: The codec `<option>` emitted `hevc` while the engine switches on
  `h265`, so H.265 silently encoded as H.264.
- **PDF → Images (Convert)**: Was called as `pdfToImages(file, { format }, 150)`
  and read a non-existent `res.zipBlob`; now `(file, format, 150)` with
  `res.blob`. Added WebP output (flattened onto white, like JPEG).
- **Convert targets**: Added DOCX → HTML, and Images → PDF as its own conversion
  category (ordered, single document).
- **GIF → video copy**: The UI promised MP4, but `compressGif()` writes WebM
  VP9. Labels now say WebM.
- **Download filenames follow the bytes**: Names are derived from the produced
  blob's MIME type via `outputFilename()`/`extensionForMime()` in `types.ts`
  instead of the requested format, so AVIF → WebP fallbacks, GIF → WebM,
  single-page PDF renders (`.png`) and multi-page renders (`.zip`) and
  AAC-in-MP4 (`.m4a`) all download with the correct extension.
- **Adaptive Resource Guard coverage**: Images, PDF, Video, Audio, GIF, OCR,
  Merge PDF, Images → PDF and Convert now run through `runScheduled()`, so no
  route bypasses the global admission control.
- **Quality units**: The sliders store percentages (default 82) but the engines
  take 0.01–0.99, so `compressImage()` was clamping every image to **0.99**
  (the slider did nothing) and `compressGif()` was asking FFmpeg for a
  19k-colour palette. Both now convert through `qualityToUnit()`, and the GIF
  palette stays inside FFmpeg's 256-colour limit. Expect smaller image output
  at the default 82% setting.
- **Typing**: `FileEntry` now declares `name`, `originalSize`, optional
  `progress`, `compressedBlob`, `compressedSize` and `thumbUrl` (the routes and
  `FileCard` were already using them). `SettingsDialog` imports `AppSettings`,
  and `__APP_VERSION__` moved into `vite-env.d.ts`.
- **Merge PDF download**: Fixed a fatal bug in `MergePdf.svelte` where `mergePdf()` returned a `MergeResult` object (`{ blob, pageCount, totalInputSize }`) which was assigned directly to `mergedBlob`. `URL.createObjectURL(mergedBlob)` threw `TypeError: Failed to execute 'createObjectURL' on 'URL': Overload resolution failed`, preventing merged document downloads. Now assigns `res.blob` and toasts the page count.
- **FFmpeg.wasm CDN & cross-origin worker resolution**:
  - Resolved `Failed to construct 'Worker': Script at 'https://esm.sh/@ffmpeg/ffmpeg@0.12.10/es2022/worker.js' cannot be accessed from origin` by fetching the worker script from jsDelivr, inlining internal relative modules (`const.js`, `errors.js`), and providing a completely self-contained same-origin blob URL via `classWorkerURL`. This eliminates cross-origin module imports that previously triggered `Importing a module script failed` in WebKit / Safari.
  - Resolved `TypeError: Failed to resolve module specifier "/node/buffer.mjs". Invalid relative url or base scheme isn't hierarchical` by pointing `CORE_ST` to jsDelivr (`@ffmpeg/core@0.12.6/dist/esm`), which provides a clean self-contained ESM build without root-relative Node polyfill imports.
  - Pinned browser FFmpeg execution to the stable single-threaded core (`CORE_ST`), avoiding deadlock issues with multi-threaded pthread workers trying to import core scripts from blob URLs.
  - Replaced `@ffmpeg/util`'s `fetchFile` with native `file.arrayBuffer()` in `ffFetch` (`src/lib/ffmpeg.ts`) for `Blob`/`File` inputs. This eliminates the legacy `FileReader` path that threw `File could not be read! Code=8` (`NotFoundError`/`NotReadableError`) in WebKit/Safari, and removes an external CDN runtime dependency on `@ffmpeg/util`.
- **Playwright worker-isolated test fixtures (`e2e/conversions.spec.ts`)**:
  - Isolated synthetic fixture directories per worker (`test-results/conversion-fixtures/worker-${testInfo.workerIndex}`) and resolved them to absolute paths. This eliminates Windows NTFS file-locking and truncation collisions when multiple parallel Playwright workers concurrently run tests across browser profiles.
- **Cross-browser OffscreenCanvas runtime guard**:
  - In environments lacking `OffscreenCanvas` (e.g. WebKit on Windows or legacy Safari), evaluating bare `c instanceof OffscreenCanvas` previously threw `ReferenceError: Can't find variable: OffscreenCanvas`.
  - Added safe `typeof OffscreenCanvas !== "undefined"` guards in `src/lib/compressImage.ts` and `src/lib/imagesToPdf.ts` before checking `c instanceof OffscreenCanvas`.
- **Firefox Playwright download configuration (`playwright.config.ts`)**:
  - In Firefox, `browser.download.viewableInternally.enabledTypes` defaults to `"xml,svg,webp,avif"`, causing Firefox to route downloaded WebP and AVIF files into an internal in-browser viewer tab instead of triggering a browser download event.
  - Added `launchOptions.firefoxUserPrefs["browser.download.viewableInternally.enabledTypes"] = ""` in `playwright.config.ts` for the `firefox-desktop` project, enabling full automated test verification for WebP and AVIF downloads.
- **End-to-end Playwright conversion matrix (`e2e/conversions.spec.ts`)**: Added comprehensive integration testing that uploads real files across all conversion categories (Images→WebP, Images→PDF, PDF compression, Merge PDF, Convert image→WebP, Convert images→PDF, Convert PDF→PNG, Convert DOCX→TXT, Convert DOCX→HTML, GIF optimization, GIF→WebM, Audio WAV→MP3, Video WebM→MP4) and verifies valid magic bytes and download file naming.
- **Tests**: Added `tests/options.test.ts` — 10 contract tests over the option
  builders, Images → PDF page points, GIF palette bounds, blob-derived
  extensions and download naming. The offline suite is now 48 passing.
- **GIF-to-WebM control semantics & test action alignment (`src/routes/Gif.svelte`, `src/pages/gif.ts`, `e2e/conversions.spec.ts`)**:
  - Aligned the GIF output format selector in `src/routes/Gif.svelte` and `src/pages/gif.ts` to use a semantic segmented button group (`role="group" aria-label="Output format"`) with accessible `aria-pressed` states and `id="out-gif"` / `id="out-webm"`.
  - Updated `e2e/conversions.spec.ts` to interact with the control as a button, asserting `aria-pressed="false"`, clicking the button, and verifying `aria-pressed="true"`.
- **SonarCloud duplication elimination (`e2e/conversions.spec.ts`)**:
  - Extracted shared UI helper functions `clickConvertDownload()` and `runCompression()`, parameterized DOCX format conversions (`Plain Text` and `HTML`), and streamlined canvas base64 serialization.
  - Reduced duplicate lines density in `e2e/conversions.spec.ts` from 5.2% (30 duplicated lines) down to 0.0%, easily beating the SonarCloud 2.5% threshold.

## [1.14.0] - 2026-11-09

### Changed & Fixed — Node 24+, Desktop Tools Layout, Navigation & Limitations Overhaul

- **Node 24 Upgrade & Pinning**: Updated minimum runtime requirements to Node.js 24 (`>=24.0.0`) in `package.json`, `package-lock.json`, `.node-version` (`24`), `.nvmrc` (`24`), CI workflows, and documentation.
- **Desktop Tools Grid Resolution**: Resolved squished single-row 6-column card layout on desktop viewports by updating `.cz-wb-quick` to a responsive 3-column layout on desktop (>860px) while maintaining 2-column rendering on mobile viewports (<560px).
- **Hero Title Descender Separation**: Increased `.home-title` line height to `1.2` and added vertical separation on `.ht-plain` and `.ht-grad`, completely eliminating descender collisions between "Compress anything." and "Stay private.".
- **PDF to Markdown Navigation Highlighting**: Fixed multi-tab active conflict where both `Convert` and `PDF to Markdown` tabs matched `/convert/pdf-markdown`, ensuring the gliding navigation thumb accurately locks onto the PDF to Markdown tab.
- **Inherent Limitations Matrix Overhaul (`LIMITATIONS.md` & `Docs.svelte`)**: Promoted the operational limitations matrix to the top of `LIMITATIONS.md` directly under the introduction, focused exclusively on browser workload boundaries without extraneous comparison columns, and removed all emojis for clean professional readability. Synchronized the shortened matrix directly into the in-app documentation.
- **Export Actions Differentiation & Contrast**: Refined export buttons in `PdfMarkdown.svelte` with clear visual hierarchy (Primary Bundle ZIP, Secondary Accent Markdown Download, Secondary Copy Markdown, Ghost New Document) and verified high-contrast styling across both Light Mode and Dark Mode.

### Added — Original Home Design, Zen/macOS Inspector UI, WebAssembly Acceleration & Visual Reordering

- **Original Home Page Design Port**: Restored the complete original Home design from `CompressZ-main` (`home-hero`, `ey-pill`, `home-title` with `ht-grad`, 4 trust chips, 10 `.htc` tool cards with hover glide arrows, 01–04 "How it works" step cards, and the full `priv-highlight` banner) implemented as a clean, reactive Svelte 5 component.
- **Zen Browser Floating Active Capsule & Gliding Navigation**: Fixed tab highlighting desync with Svelte 5 `tick()`, implemented Zen Browser / iOS floating active pill styling with animated glowing gliding thumb indicator, normalized route matching (`""` vs `"home"`), and relocated "About" to the persistent bottom footer.
- **Visual Reordering & Live Previews (`Merge PDF` & `Images to PDF`)**: Added live image thumbnails and PDF document cover cards, smooth Svelte FLIP transitions (`animate:flip`), native drag-and-drop reordering, explicit Move Up `▲` / Move Down `▼` buttons, and Natural 1-9 numeric sorting.
- **Apple macOS Sonoma/Sequoia Conversion Inspector (`Convert.svelte`)**: Added an Inspector panel with SF-style iconography and iOS `.mac-toggle` switches for CRF quality levels (HQ/Balanced/Small), resolution downscaling (Native/1080p/720p/480p), framerate capping, audio bitrate selection, audio muting (`-an`), FastStart streaming (`-movflags +faststart`), and EXIF privacy stripping.
- **Hardware-Speed WebAssembly Acceleration (`src/lib/wasmMath.ts`)**: Built an inline zero-dependency 146-byte compiled WebAssembly module for IEEE 802.3 CRC-32 checksum calculation in ZIP creation and validation, with seamless pure-JS fallback for restricted environments.
- **Browser & Engine Limitations Documentation (`LIMITATIONS.md` & `/docs`)**: Authored comprehensive architectural boundary documentation covering 32-bit WASM 2 GiB memory limits, WebCodecs GPU support matrices, mobile background tab throttling, and high-DPI PDF memory footprints.
- **SonarCloud Duplication Fix (`e2e/engines.spec.ts`)**: Streamlined quality guard assertions and parameterized route fixtures, eliminating duplicate line warnings (down to 0%).
- **Theme Contrast & Text Overlap Resolution**: Added native `color-scheme: light / dark` to root styles, removed hardcoded `#fff` in `PdfMarkdown.svelte`, and redesigned settings dialog layout with flex wrapping and mobile column stacking.

### Added — Repository, Review Standards & Toolchain Isolation for GitHub & Cloudflare Pages

- **Unified npm Test Runner (`scripts/test.mjs`)**: Added zero-dependency test runner executing all 29 unit and compliance test suites under Node.js / npm (`npm test`) and Deno (`deno test --allow-read`), resolving imports dynamically without build artifacts.
- **Strict npm Purity & Zero Deno Remote Leakage**: Removed all Deno mentions from `package.json` and `package-lock.json`. Isolated `deno.json`, `deno.lock`, and `.deno/` in `.gitignore` so local developer testing never leaks to remote repositories.
- **Cloudflare Pages Runtime Pinning**: Pinned `.node-version` (`22.14.0`) and `.nvmrc` (`22.14.0`) to prevent Cloudflare Pages runtime auto-detection confusion and ensure builds run on Node 22+.
- **GitHub Actions Workflow Modernization**: Fixed all workflow actions in `ci.yml`, `e2e.yml`, and `lighthouse.yml` from non-existent `@v7` tags to official `@v4` tags (`actions/checkout@v4`, `actions/setup-node@v4`, `actions/upload-artifact@v4`), and added automated `npm test` gate to CI.
- **GitHub Review Standards Specification (`STANDARDS.md`)**: Created comprehensive pre-upload manual re-review checklist, toolchain isolation standards, Cloudflare Pages build limits, and architectural invariants.

### Added — Svelte 5 UI Migration, Anti-Slop Compact Design, PDF → Markdown & Dual OCR

- **Svelte 5 Full UI Migration**: Migrated the entire user interface to Svelte 5
  with reactive runes (`$state`, `$derived`, `$props`). Includes `AppShell`,
  `Navigation`, `Header`, `ToolsDialog`, `SettingsDialog`, and all 14 tool and
  information views (`Home`, `Images`, `Pdf`, `Video`, `Audio`, `Gif`, `Ocr`,
  `MergePdf`, `ImagesToPdf`, `Convert`, `PdfMarkdown`, `About`, `Docs`, `Privacy`,
  `Settings`).
- **Framework-Independent Processing Architecture**: The entire processing core
  in `src/lib/` remains pure, framework-independent TypeScript (zero Svelte imports),
  allowing headless execution, strict type safety, and testability across runtimes.
- **PDF → Markdown & Structured ZIP Export** (`src/lib/pdfToMarkdown.ts`, `/convert/pdf-markdown`):
  - Deterministic SHA-256 computation over original PDF content.
  - Column-aware reading order extraction, grouping headings by font-size scale,
    paragraphs, lists, and Markdown pipe tables.
  - Equation and figure crop extraction (`assets/figures/*.png`) — mathematical
    formulas and complex diagrams are preserved as visual crops rather than
    hallucinated into fake LaTeX code.
  - Full-page previews rendered to `assets/pages/page-*.png`.
  - Self-contained portable ZIP export containing `document.md`, `manifest.json`,
    `extraction.json`, `source/original.pdf`, and visual asset folders.
- **Distinct OCR Modes (Printed vs Handwriting Recognition)**:
  - Printed Text OCR: Tesseract.js 5 baseline + optional PaddleOCR PP-OCRv3.
  - English Handwriting Recognition (`src/lib/ocrHandwriting.ts`): Candidate model
    `Xenova/trocr-small-handwritten` (~60 MB weights) with horizontal projection
    line segmentation (`detectTextLines`), WebGPU device verification with WASM
    fallback, and explicit English-only scoping.
  - **Zero LaTeX Hallucination**: Hand-drawn equations and formulas are preserved
    as image crops and never hallucinated into invented LaTeX.
- **Anti-Slop Design System**:
  - Implemented principles from all 4 Antigravity design skills: `design-taste-frontend`,
    `frontend-design`, `hallmark`, and `impeccable`.
  - Compact density with scannable tables and queues; verb + noun button labels
    ("Extract Markdown", "Process Document", "Download ZIP"); strict CSS tokenization;
    instant `:focus-visible` rings; `overflow-x: clip` on `html` and `body`; full
    reduced-motion bypass (`prefers-reduced-motion`).
  - Completely eliminated AI design tells: no isolated purple accent words, no
    all-caps letter-tracked eyebrows, no em-dash fragments, and no glued arrows (`→`).
- **Dependency & Performance Cleanups**:
  - Completely removed React (`react`, `react-dom`, `@types/react`, `@types/react-dom`,
    and all legacy `src/components/*.tsx` files).
  - Completely removed `animejs`; replaced with native Web Animations API
    (`Element.prototype.animate`) in `src/lib/motion.ts`.
  - Path traversal and 4 GiB size checks added to ZIP engine (`src/lib/zip.ts`).
  - Added comprehensive offline Deno test suite (`deno test --allow-read --unstable-sloppy-imports`)
    covering Hallmark rules, OCR candidates, PDF reading order, quality guard scaling,
    recommendations, resource manager, and zip security (25/25 tests passing).

### Added — Adaptive Resource Guard, home workbench, contextual suggestions

- **Adaptive Resource Guard** (`src/lib/resourceManager.ts`). Every heavy
  engine now asks for a slot through `runScheduled()` before it starts, with
  separate heavy (FFmpeg, OCR, PDF rasterisation, AI) and light (Canvas
  image/PDF encode) pools. Job weight is estimated from file size, pixel count
  and page count. Batches can no longer flood the tab by starting every file
  at once, and a long batch no longer starves a video encode.
- `getResourceSnapshot()` exposes an honest, estimate-only view: mode label,
  running/queued counts, admission limit, engine hint and any automatic
  pressure reduction. It deliberately does not pretend to read free RAM —
  browsers don't expose it — and both the UI and docs say so.
- **`resourceMode`** (`auto` / `memory-saver` / `balanced` / `maximum`)
  replaces the old Performance Mode (`efficient`/`balanced`/`powerful`) as the
  single resource control. Existing installs are migrated on first read; the
  legacy value is no longer rendered as a second overlapping control. It
  remains a resource mode — format, quality and resolution are never lowered
  behind your back, and per-engine overrides still win.
- **Home workbench**: tool search/filter, quick actions, pin favourites,
  recently opened tools, and a live **Processing queue** panel fed by the
  Resource Guard. The home page is useful before JavaScript runs and the
  workbench is loaded on demand.
- **Contextual suggestions** (`src/lib/recommendations.ts`): one compact,
  dismissible notice per workflow. Rules are deterministic and local —
  natural filename ordering, photo input → WebP instead of PNG, very high
  quality → 82, fixed page size → Auto, PDF Extreme/large Low →
  Recommended, and OCR engine choice by script. They never reorder files,
  change quality or start a job on their own; dismissals persist in
  `cz-recommendations-v1`.
- **Sectioned Settings dialog**: General, Appearance, Performance, AI engine,
  Suggestions, Compression, Privacy & data, Diagnostics. Adds a live Resource
  Guard status card, per-section reset buttons, model-cache clearing, a
  dismissed-suggestion counter/clear action, a local-data clear action, and
  **Copy diagnostics** (JSON containing capability/preference data only, with
  a download fallback when the clipboard is blocked). Closing the dialog with
  Escape or the close button returns focus to the control that opened it.
- **Undo for applied suggestions**: applying a contextual suggestion is now
  reversible from the toast for reordering, format/quality, page size, PDF
  preset and OCR engine changes. `Reset all settings` and `Clear local data`
  require a second, explicit confirmation click before they run.
- **Appearance**: light / dark / **system**, stored under the existing
  `theme` key. `data-theme` always receives the resolved value, so every
  existing dark-theme rule keeps working; the header button is still a quick
  light/dark flip.
- **Incremental OCR**: pages are now rendered, recognised and embedded one at
  a time (`openPageRenderer()` + incremental `createSearchablePdfBuilder()`),
  releasing each page bitmap before the next is decoded. A 200-page scan no
  longer pins every rendered page in memory before OCR starts.
- New UI styles live in `src/styles/workbench.css` and every selector is
  prefixed `.cz-`, so the new workbench, recommendation and settings layouts
  cannot restyle the legacy `.tool-wrap` / `.settings-card` markup.
- Playwright now runs five projects (`chromium-desktop`, `chromium-mobile`,
  `webkit-desktop`, `webkit-mobile`, `firefox-desktop`) and covers the
  workbench search/pins/recents, system-theme persistence, live Resource Guard
  status, suggestion apply + Undo + dismissal persistence, all eight Settings
  sections, the legacy `performanceMode` migration, destructive-action
  confirmation, no non-GET/upload requests during local workflows, 320–1440
  responsive overflow (home, tool page and Settings), and the real app version
  from `package.json`. Pure `e2e/engines.spec.ts` tests cover WebCodecs
  routing, video/image size planning, bitrate budgeting and the SSIM guard.

### Fixed — review follow-ups

- **Video preset is no longer ignored by the fast path.** Mediabunny exposes
  no encoder-speed preset, so only the app-default `fast` may take the
  WebCodecs route; an explicit `ultrafast`/`medium`/`slow` choice now falls
  through to FFmpeg, which actually applies it.
- **Target-size budgets reserve audio only when the input has audio.** The
  WebCodecs route now reads the input's track list before computing the video
  bitrate instead of assuming an audio track exists.
- **Image SSIM measurement decodes a bounded sample**, using
  `createImageBitmap(..., { resizeWidth, resizeHeight })` and header-only
  dimension reads (JPEG/WebP/AVIF). A 6000px output is no longer materialised
  at full resolution just to compare it.
- The SSIM zero-denominator check now treats non-finite/near-zero values as
  identical input instead of comparing a computed float to `0`.
- The home workbench mounts once per rendered host, so a late chunk load after
  navigation cannot attach duplicate search/star/queue handlers.
- The opt-in WebCodecs test probes the H.264/AAC encoders separately and now
  **fails** (instead of skipping) when the encoders exist but the route drops
  audio or returns no file.

### Added — WebCodecs/Mediabunny video fast path, image quality guard, five-project CI

- **WebCodecs + Mediabunny video fast path** (`src/lib/webcodecsVideo.ts`).
  Simple, verified requests — H.264/HEVC/AV1 in MP4 and VP8/VP9 in WebM, with
  AAC or Opus audio — encode through the browser and are muxed into a real
  container by Mediabunny (MPL-2.0, lazy-loaded from `esm.sh`, not an npm
  dependency). Every run probes `canEncodeVideo`/`canEncodeAudio`, input and
  track decodability, and discarded tracks. Anything unsupported — 10-bit,
  edit proxy, two-pass, audio passthrough, multi-audio or subtitle
  passthrough — falls back to FFmpeg.wasm, then MediaRecorder. Audio is never
  silently dropped and raw NAL units are never concatenated.
- **Image quality guard** (`src/lib/qualityGuard.ts`). Lossy image output is
  sampled to a ≤96×96 luma grid and measured with SSIM. Below 0.90 CompressZ
  retries once at a **higher** quality (never lower) when no byte target is
  active, and otherwise shows a short note on the file card. Max dimensions
  never upscale, and target-size mode warns instead of silently changing the
  requested quality.
- **Shared video size planner** (`src/lib/videoMeta.ts`): even dimensions and
  no upscaling for both the WebCodecs and MediaRecorder paths.
- **Benchmark harness**: `npm run bench` (opt-in `BENCH=1`) runs the shipped
  `compressImage()` on deterministic 1/3.1/8 MP images in Chromium, prints a
  table and writes gitignored JSON to `bench-results/`. It is not part of CI.
- **Real-encode proof for the video fast path**: `npm run test:webcodecs`
  (opt-in `WEBCODECS_E2E=1`) records a real VP8/Opus clip with MediaRecorder,
  runs the shipped `videoViaWebCodecs()`, and re-opens the output with
  Mediabunny to assert a readable MP4 with decodable video **and** audio. It
  is excluded from normal runs and CI because it needs `esm.sh` and a browser
  with a WebCodecs encoder.
- **Manual real-device Safari checklist**
  (`docs/SAFARI_DEVICE_CHECKLIST.md`), linked from the README and contributor
  guide. Playwright's WebKit projects are not real Safari or iOS, so this
  remains a manual release gate.

### Changed — One execution profile for device performance

- Added `resolveExecutionProfile()` in `src/lib/settings.ts` as the single
  source of truth for the session's resource profile: resolved performance
  tier, AI model tier, preferred AI backend, batch concurrency, image-dimension
  cap, FFmpeg threading and video preset. Previously each resolver called
  `recommend(detectPlatform())` separately, so a manual resource mode
  changed the label but not the AI model, concurrency or threading.
- `resolvedAiModelTier()`, `resolvedConcurrency()` and
  `resolvedMaxImageDim()` now read that profile. Explicit per-engine overrides
  (`ai.modelTier`, `ai.backend`, `resourceLimits.concurrency`,
  `resourceLimits.maxImageDim`, video preset) still win over the resource mode.
- The resource mode remains a *resource* mode: it does not silently lower
  output quality or resolution.

### Fixed — Local AI backend selection now reflects reality

- The AI loader feature-tests WebGPU with a real
  `navigator.gpu.requestAdapter()` **and** `requestDevice()` probe, tries
  fp16/fp32 WebGPU, then falls back to WASM (q8/default).
- `getAiRuntimeInfo()` reports the backend and model that actually loaded, so
  Settings no longer implies GPU acceleration for a WASM run.
- Documented that Smart Analyze sorts by **predicted label**; it does not
  compute embeddings or visual-similarity groups.

### Changed — OCR defaults and naming

- Tesseract.js is now the default OCR engine (`auto` resolves to Tesseract).
- The optional engine is labeled **PaddleOCR PP-OCRv3 (experimental)**. It was
  previously presented as PaddleOCR-VL 1.5, whose VLM weights the app never
  loaded. The UI now says plainly that it is not a vision-language model and
  has no table/layout understanding.
- The OCR page seeds engine/language from Settings and render DPI from the
  resolved resource mode (Memory Saver 200, Balanced 250, Maximum 300).
- Math/Greek symbol mode remains Tesseract-only and says so.

### Fixed — GPU diagnostics and Smart Sort wording

- `gpuAvailable()` now means WebGL2 only; `canvasPathAvailable()` separately
  reports WebGL2/OffscreenCanvas. OffscreenCanvas is no longer treated as proof
  of GPU acceleration.
- Settings → Diagnostics reports WebGL2, WebGPU, OffscreenCanvas and WebCodecs
  separately.
- Settings → Diagnostics → Image path now honors the Images GPU toggle, so
  turning WebGL2 resize off is reflected immediately instead of still
  reporting browser support.
- Settings → Performance → the `Auto (n)` batch label now resolves a
  temporary `concurrency: 'auto'` profile, so it keeps showing what Auto would
  use while a manual value is selected. Previously it echoed the manual value.
- Renamed `sortBySmartAnalysis` → `sortByPredictedLabel` and corrected Images /
  Images → PDF copy to match what the classifier actually does.

### Fixed — Build and dependency hygiene

- Repaired malformed/duplicate entries in `package.json` and regenerated
  `package-lock.json`; `npm ci` now completes cleanly.
- Fixed `scripts/strip-oversized-assets.mjs` silently skipping every file on
  Windows: `new URL(...).pathname` produced an invalid `/C:/…` path, so the
  ~26 MiB `ort-wasm-simd-threaded.asyncify-*.wasm` was never removed. It now
  uses `fileURLToPath()`; production builds correctly strip that asset before
  Cloudflare Pages' 25 MiB per-file limit rejects it.
- Default image quality is documented consistently as **82**.
- Removed the dead `.htc` home-card CSS block left behind by the workbench
  rewrite, so the shipped stylesheet no longer contains rules for markup that
  no longer exists.

### Changed — AI backend is now a real Settings preference

- Settings → AI Engine adds **Inference backend** (`auto` / `webgpu` /
  `wasm`). `wasm` is an explicit CPU opt-out that skips the WebGPU probe
  entirely; `webgpu` still falls back to WASM if the adapter/device probe
  fails. Changing it releases the in-memory model so the next Smart action
  uses the new path; downloaded weights stay cached.
- `resolveExecutionProfile()` exposes the resolved `aiBackendPreference`, and
  AI Engine / Settings diagnostics show the backend that actually loaded.
- Playwright coverage now opens Settings and verifies the backend control
  persists an explicit `wasm` choice.

### Changed — one Node/npm toolchain

- GitHub Actions, Cloudflare Pages, Playwright and Lighthouse all use
  **Node/npm** (`npm ci`, `npm run typecheck|lint|build|test:e2e`).
- The repository ships a single manifest (`package.json` + `package-lock.json`)
  and a single Lighthouse config (`lighthouserc.json`); there is no alternate
  runtime toolchain to keep in sync.
- e2e workers are capped at 2 locally / 4 in CI because 8 workers caused
  timeout flakes on constrained machines.

### Docs

- Added `AGENTS.md` with engine invariants, the settings/execution-profile
  model, privacy rules and the verification checklist.
- Updated `README.md`, `PRIVACY.md`, `CREDITS.md`, `CONTRIBUTING.md` and the
  in-app About/Docs/Privacy templates: FFmpeg → MediaRecorder only (no
  WebCodecs tier), Tesseract default, PP-OCRv3 labeling, WebGPU/WASM backend
  reporting, sort-by-label wording, target-size iteration count, default
  quality 82, Node-first commands, and the
  current localStorage/CDN lists.
- Credited `heic2any` and `onnxruntime-web`, and corrected PaddleOCR's role.
- Replaced the placeholder `SECURITY.md` with a real vulnerability-reporting
  policy (private GitHub advisory, scope, safe harbor). Its security boundary
  now states the truth: file bytes stay local, while trusted third-party
  engine code and model weights are downloaded from the documented CDNs.
- Corrected the FFmpeg.wasm privacy description: `esm.sh` serves its
  JavaScript wrapper, core scripts, worker, and WebAssembly binaries — not
  "WebAssembly binaries only". File bytes are still never sent there.
- Playwright coverage now also verifies that the Diagnostics panel's Image path
  follows the Images GPU toggle and that the manual batch limit does not
  change the `Auto (n)` label. `e2e/rules.spec.ts` adds pure Node tests for
  natural ordering, every recommendation rule and the Resource Guard's
  `estimateJob()` / `isAllocationFailure()` helpers. The suite runs 445 tests
  across five projects: Chromium and WebKit desktop + mobile, plus Firefox
  desktop.

- Expose LogoMarquee's accessible region label and reset TiltCard when reduced
  motion is enabled during use.

### [1.13.0-a1] - UI branch fixes (follow-up)

- `src/index.ts` exported modules that don't exist (Sparkle, hooks, …), so
  `npm run typecheck` failed. It now exports only the shipped components.
- `ScrambleText` splits custom alphabets by code point (emoji no longer
  break). `OversubscribedMeter` lands exactly on fractional targets.
  `CommandPalette` no longer steals focus back from `onSelect`.
  `CursorTrail`/`Magnetic` honour reduced motion changed mid-session.
- `package.json`/`tsconfig.json` merge damage repaired; lockfile regenerated.
- CI now runs on every branch push, so Playwright runs on feature branches.
- Docs: README/CONTRIBUTING layout, Vite version and router description.

### [1.13.0-a1] - HEIC decode fix, thumbnail previews, all-tools picker, manual resource limits

**HEIC/HEIF photos silently failing outside Safari (the actual bug, root-caused):**
every image entry point called `createImageBitmap(file)` directly and just
threw on failure. Only Safari/WebKit (macOS + iOS, including Chrome/Firefox
_on_ iOS since Apple mandates WebKit there) can decode HEIC through that
path — Chrome, Firefox and Edge on Android, Windows, Linux and ChromeOS all
fail on a real iPhone-shot `.heic`, which is the single most common photo
format people drag in. Added `src/lib/imageDecode.ts`: tries native decode
first everywhere (free, unaffected for every other format and for HEIC
itself on WebKit), and only when that fails on a file that looks like
HEIC/HEIF does it lazy-load a WASM decoder (`heic2any`, CDN, load-on-first-
use like the app's existing FFmpeg/pdf.js loaders) as a fallback, with
per-file caching so the same HEIC is never decoded twice. Wired into Images/
Convert (`compressImage.ts`), Images → PDF (`imagesToPdf.ts`), and Smart
Sort/tagging (`aiEngine.ts`).

**Preview thumbnails for manual reordering:** added `src/lib/thumb.ts` — small
(≤96px), cached, concurrency-limited thumbnail generation for images (via the
new HEIC-aware decoder) and PDFs (first-page render via pdf.js). Wired into
the two reorderable queues, Images → PDF and Merge PDF, so you can actually
see what you're reordering instead of a generic icon, and into the shared
`renderFileCard` component (Images/PDF/Video/Audio/GIF pages) for the same
benefit there. Thumbnail object URLs are explicitly revoked when a file is
removed from any of these queues, so removing/re-adding files repeatedly in
one session doesn't accumulate blob URLs.

**De-duped three copies of pdf.js's loader/worker setup** (`compressPdf.ts`,
`convertPdf.ts`, `pages/ocr.ts` each independently re-imported and
re-configured `GlobalWorkerOptions.workerSrc`) into a single cached
`getPdfJs()`/`openPdfDocument()` in `pdfLibs.ts` — the module is now fetched
once per session no matter how many PDF tools run, and it's what the new
PDF thumbnail generator uses too.

**"All tools" picker — one tap instead of scrolling the tab bar:** added a
new header button (left of theme/settings) that opens a categorized grid of
every tool (Compress / Combine / Recognize & Convert), each a large tappable
card with icon, name and one-line description. Reuses the same
`data-nav`-driven routing as the tab bar and home grid, so no new routing
logic was needed — it just closes itself the moment a tool is picked.

**Manual RAM/CPU resource limits (Settings → Performance — Resource Limits):**
new segmented controls for how many files a batch processes at once (Images/
PDF "Compress all") and the max image dimension processed, both defaulting
to **Auto** — which now actually scales the dimension cap to the detected
device tier (efficient → 6000px, balanced → 10000px, powerful → unlimited)
rather than being a no-op. Raising either speeds up large batches/preserves
more detail but increases CPU/GPU load and peak RAM (can slow the device,
spin up the fan, or in extreme cases crash the tab on very large batches at
"Unlimited"); lowering either trades some speed/detail for a lighter
footprint. Explanatory copy in Settings spells out both directions plainly.

**Settings button made more prominent:** the header's gear icon is now
visibly larger (42px vs. the other 38px header buttons) and accent-tinted,
since it's the one header button that opens a whole page of controls rather
than a one-tap toggle or external link — it was previously identical in
size/treatment to the theme toggle and GitHub link and easy to miss.

### [1.12.7] - Fixed — buttons silently unclickable app-wide, OCR batch overload, missing combine progress

**"Most buttons aren't clickable" (root cause, confirmed with a headless-
browser click-target audit across every route):** the Settings dialog
(`#settings-dialog`, `.dialog`) carries the `hidden` attribute at rest, which
the browser's UA stylesheet turns into `display:none` — but `.dialog` also
declares `display: flex` for its open state, and that author rule has equal
CSS specificity to `[hidden]`'s UA rule. Author stylesheets always come after
the UA stylesheet in the cascade, so `.dialog`'s `display:flex` silently won
the tie regardless of the `hidden` attribute being present. The practical
effect: an invisible (`opacity:0`) but fully interactive ~560×680px panel sat
fixed dead-center of every page, at z-index 510, from first load — before
Settings was ever opened — eating clicks on anything underneath it. Since
most tool pages' format/quality/codec dropdowns and sliders live in exactly
that screen region, this presented as "most of the buttons don't do
anything." `.dialog-overlay` never had this problem since it doesn't set
`display` itself, which is why the bug was inconsistent rather than total.
Fixed with `.dialog[hidden], .dialog-overlay[hidden] { display: none }` —
specificity (0,2,0) beats `.dialog` alone outright, so this holds regardless
of source order and closes the same trap for any future `[hidden]` element
that also carries a class setting `display`.

**OCR "Run all" could overwhelm and crash the engine:** the OCR page's batch
button fired every queued file's `processEntry()` from inside a bare
`.forEach()` without awaiting — the exact "fire every job at once" bug
already fixed months ago on Convert/Video/Audio/GIF's queues, but missed
here. OCR is the single heaviest engine in the app (a full pdf.js render
pass plus a PaddleOCR-VL or Tesseract.js worker per file), so running a
multi-file batch concurrently meant N renders and N OCR engine instances all
competing for the same WASM heap and CPU/GPU budget at once — this is what
"engine gets overwhelmed and breaks" was actually describing. Switched to
the same sequential `for`-loop-with-`await` pattern used everywhere else;
canvas-only engines (Images, PDF) were already correctly routed through
`batch.ts`'s hardware-aware `runBatch()` and didn't need this.

**Convert page's Images→PDF combine had no progress indicator:** `imagesToPdf()`
already reports real per-image percentage via its `onProgress` callback (the
dedicated `/compress/images-to-pdf` tool page displays it fine), but the
Convert page's `img2pdf` category call site discarded the number and just
re-rendered — so combining a batch showed a static "Combining…" label the
whole time with nothing else moving, exactly matching "no loading or
resolving visualization during conversion." Now tracks and displays the
percentage with the same `fc-progress` bar used by every per-file queue in
the app, and disables reorder/remove on the in-flight file list while busy.

Verified with a headless-Chrome audit (`elementFromPoint` at the center of
every visible button/select/input/link/tab across all 13 routes) that no
element is now covered by another at rest, and with a live combine run that
the new progress bar actually updates mid-operation.

### [1.12.6] - Fixed — Cloudflare build, adm-zip advisory, platform-detection audit

**Cloudflare Pages build failure:** `npm ci` was refusing to install because
`package-lock.json` had drifted out of sync with `package.json` (missing
`proxy-agent-negotiate` and its own transitive deps). Regenerated the lock
file via `npm install`.

**Security — adm-zip arbitrary file overwrite (GHSA-vwc7-r8mq-g2x9):**
`adm-zip` 0.5.9–0.6.0 follows destination symlinks during extraction,
reachable transitively via `@huggingface/transformers` → `onnxruntime-node`.
No fix existed when the advisory first landed, but `adm-zip 0.6.1` shipped
the day after with the fix ("Blocked extraction from writing through
symlinks inside the target"). Bumped the existing `overrides.adm-zip` from
`^0.6.0` to `^0.6.1`. (This dependency never ships in the actual browser
bundle — `@huggingface/transformers`'s browser export condition resolves to
`onnxruntime-web` instead — but it still runs during `npm ci` on the build
machine, which is where the advisory applies.)

**Platform-detection engine (`lib/platform.ts`) audit:**

- Consolidated `platform.ts`'s and `gpu.ts`'s separate throwaway WebGL2
  detection contexts into a single shared one (new `lib/webgl.ts`) — no
  functional change, just one fewer live WebGL context opened per session
  on browsers (notably Safari) with tight context budgets.
- Fixed `computeTier()` over-crediting devices with unknown
  `navigator.deviceMemory` (Chromium-only API): every iOS browser lacks it
  regardless of engine, so iPhones were scored the same as memory-unknown
  desktops and could land in a higher performance tier than they can
  actually sustain. The "unknown memory" bonus now only applies when
  `deviceClass === 'desktop'`.
- Added `navigator.userAgentData.mobile` as a supplementary signal in
  `detectDeviceClass()` so requesting the desktop site on an Android phone
  (which strips the `Mobile` token from the UA string) no longer
  misclassifies it as a tablet.

**Cross-browser CSS:** `color-mix()` (`.edit-banner`, `.dz.drag-active`,
`.file-card.is-done`) has no fallback on Safari <16.4 / Firefox <113 — an
unsupported value invalidates the whole declaration rather than degrading
gracefully, silently dropping the background/border entirely. Added a
plain solid-color declaration ahead of each `color-mix()` line.

### [1.12.5] - Fixed — Accessibility (Lighthouse CI was failing at 0.86, needed ≥0.90)

All three failures only showed up at the mobile viewport Lighthouse CI
tests by default (≤768px), where the tab bar switches to icon-only:

- **`button-name`**: the "More" button's only text ("More") is hidden by
  `.tab-more-btn span:last-of-type { display: none }` below 768px,
  leaving two bare icon `<svg>`s with no accessible name. Added a static
  `aria-label="More"`.
- **`link-name`**: same story for the header logo (`.app-logo-text`
  hidden below 768px, icon-only) and the Home tab (its icon is a bare
  inline `<svg>` with no `.tab-emoji` fallback, and its text span is
  hidden by the same breakpoint rule that hides every other tab's label).
  Added an explicit `aria-label` to every tab item and to the logo link,
  matching its visible text — this also stops relying on an emoji
  character alone as the accessible name for the other tabs, which is
  inconsistent across screen readers.
- **`color-contrast`**: `.home-sub` and `.trust-chip` both use
  `--text-3`, which was `#71717a` against the light theme's `--bg`
  (`#f4f4f2`) — 4.39:1, just under the 4.5:1 WCAG AA minimum for
  normal-size text. Darkened to `#68686f` (5.02:1). Dark theme's
  `--text-3` (`#a1a1aa`) was already comfortably compliant (7.6:1).

Verified locally with `npx lighthouse` against the production build —
accessibility score is now 1.00 with zero failing audits (mobile and
desktop). Also bumped `lighthouserc.json`'s `startServerReadyTimeout`
from 20s to 60s — the CI log showed a "Timed out waiting for the server
to start listening" warning even though it didn't end up blocking that
particular run, which is exactly the kind of intermittent failure a
slower/colder CI runner would hit for real.

## [1.12.0]

### Fixed — Horizontal tab bar regressions from the sidebar→tab-bar redesign

- **"More" dropdown was unusable**: `#tab-more-menu` was `position: absolute`
  nested inside `.tabbar-scroll`, which has `overflow-y: hidden` (needed so
  the row's horizontal drag-scroll doesn't also scroll vertically). That
  silently clipped the dropdown to zero visible height every time it
  opened — it wasn't broken, it was invisible and un-clickable, clipped by
  its own scrolling ancestor. Menu is now `position: fixed`, positioned by
  JS (`positionMoreMenu()` in `main.ts`, via `getBoundingClientRect()`) so
  it escapes that ancestor's clip box entirely.
- **Tab items didn't look or act clickable**: every `<a data-nav>` in the
  tab bar (and the header logo) had no `href` attribute, so browsers gave
  them the default non-interactive cursor instead of a pointer, and they
  weren't keyboard-focusable or middle-click/"open in new tab"-able. All
  of them now carry a real `href` alongside `data-nav`; the router still
  intercepts the click for client-side navigation.
- **OCR page's side panel could render off-screen**: `.ocr-side`'s
  `max-height: calc(100vh - 2.5rem)` was sized against the whole viewport,
  left over from before the redesign. The fixed header + tab bar now eat
  `var(--header-h) + var(--tabbar-h)` (98px) off the top before the
  scrollable content area even starts, so on shorter viewports the bottom
  of the engine picker could sit below the fold. Now subtracts both.

### Changed — About/Docs promoted out of "More"

- Ported CompressF's flat nav structure: About and Docs are now
  always-visible tabs in the main row instead of hidden behind the (now
  also just-fixed) "More" menu, matching how CompressF surfaces them
  directly. "More" now holds Privacy only. (Content itself wasn't ported
  from CompressF — CompressZ's About/Docs already cover its own broader
  feature set in more depth; this was about visibility, not text.)

### Added — Lighting animation + snappier press feedback on the tab bar

- The active-tab indicator now has a slow animated gradient sweep and a
  breathing glow (`thumbGlow`) instead of a flat static bar.
- Hovering a tab plays a quick diagonal light-sweep across it (`tabSweep`).
- Added a fast (120ms), smooth scale-down `:active` press state to tab
  items, the "More" menu items, `.htc` home tool cards, and the
  `.btn-primary`/`.btn-ghost`/`.btn-white` buttons.

### Fixed — Cloudflare Pages build failure

- `package-lock.json` had drifted out of sync with `package.json` (a stale
  `proxy-agent@6.5.0` subtree where the `@puppeteer/browsers` override now
  resolves to `proxy-agent@8.x`), so `npm ci` failed on Cloudflare Pages
  with `Missing: proxy-agent@8.0.2 from lock file` before the build could
  even start. Regenerated the lockfile; `npm ci` now completes cleanly.

### Fixed — Dependabot security alerts

- **adm-zip** (transitive, via `onnxruntime-node` — never reaches the
  browser bundle, only flagged in the lockfile): pinned to `^0.6.0` via
  `package.json` overrides, fixing the crafted-ZIP 4GB memory-allocation
  advisory. `npm audit` confirmed `<0.6.0` is the actual vulnerable range
  (not `<0.5.18` as the advisory title implies).
- **sharp** (transitive, via `@huggingface/transformers`'s Node-side image
  path — also never reaches the browser bundle): pinned to `^0.35.3` via
  overrides, resolving to `0.35.4`, which bundles a libvips release fixing
  CVE-2026-33327, CVE-2026-33328, CVE-2026-35590, and CVE-2026-35591.
- `npm audit --omit=dev` now reports 0 vulnerabilities.

### Fixed — Hardware-aware batch concurrency wasn't actually wired up

- `platform.ts` already computed a per-device `batchConcurrency`
  recommendation (1/2/3 depending on CPU cores, memory, and GPU), but the
  Images and PDF pages' "Compress All" ignored it entirely — firing every
  queued file's compression at once via an unbounded `.forEach()`. On a
  low-power device that meant dozens of concurrent `canvas`/`toBlob()` jobs
  competing for the same CPU/GPU the recommendation had already flagged as
  weak.
- Added `src/lib/batch.ts`: a small concurrency-limited task runner that
  defaults to `platform.recommend().batchConcurrency`. Wired it into
  `images.ts` and `pdf.ts`'s `compressAll()`.
- Video/Audio/GIF/Convert are intentionally left sequential — they share
  one FFmpeg.wasm singleton, so concurrent jobs there would just queue on
  the same WASM module rather than actually parallelize.

### Added — More anime.js coverage

- Toasts now pop in/out via a real spring animation (`lib/motion.ts`
  `toastIn`/`toastOut`) instead of a plain CSS `@keyframes` entrance with no
  matching exit animation; removal is now awaited so it never gets yanked
  mid-fade.
- Images and PDF file-card lists now reveal with the same staggered
  fade+rise already used for Smart Analyze results and the Settings page,
  applied only on actual list changes (add/clear/reorder) — not on every
  per-file progress tick, which still goes through the lighter
  `patchFileCard` path.

## [1.11.0] — Device-Aware Performance, Local AI Engine, Settings Overhaul

### Added — Forked from CompressF

- CompressZ is a fork of [CompressF](https://github.com/ADJ189/CompressF).
  README now says so up front, and notes that CompressF is still maintained
  as its own project (a leaner, format-focused sister site) rather than a
  predecessor CompressZ replaced.

### Added — Platform detection engine (`src/lib/platform.ts`)

- New module that feature-detects (never UA-sniffs alone) OS family, device
  class (mobile/tablet/desktop), browser rendering engine, CPU core count,
  device memory (where the browser reports it), GPU/WebGL2/WebGPU
  availability and renderer string, cross-origin isolation (gates
  multi-threaded WASM), effective network type, and `prefers-reduced-motion`.
- Derives a `PerformanceTier` (`efficient` / `balanced` / `powerful`) from
  those signals and a `recommend()` function that turns the tier into
  concrete engine choices: GPU toggle defaults, video encode preset, FFmpeg
  threading eligibility, batch concurrency, and which AI model tier to use.
  Everything runs locally and synchronously — no network calls.

### Added — Settings: Performance Mode & Device info

- New "This Device" section: a read-only snapshot of everything
  `platform.ts` detected, plus the resolved performance tier as a pill.
- New "Performance Mode" section: `Auto` (follows the device recommendation)
  or a manual `Efficient` / `Balanced` / `Powerful` override. `Auto` seeds
  GPU-acceleration defaults and the video preset on a device's first visit
  only — it never overwrites a toggle you've already hand-picked.
- `lib/settings.ts` moved to a versioned `cz-settings-v2` storage key; a
  returning user's existing `cz-settings-v1` GPU/engine choices are carried
  over automatically (same shape, no reset), with the new `performanceMode`
  and `ai` fields seeded from device detection on that first v1→v2 read.

### Added — Local AI engine (`src/lib/aiEngine.ts`) + Smart Analyze/Sort

- Real on-device image understanding via `@huggingface/transformers`
  (dynamically imported — zero cost until a "Smart" action is actually
  used, same lazy-load pattern as FFmpeg.wasm/PaddleOCR): an image-
  classification model tags what's actually in each image, entirely in the
  browser (WASM, or WebGPU where available). No image or file is ever
  uploaded — consistent with the rest of the app's privacy stance.
- Two model tiers, picked by Settings → AI Engine → Model tier (`Auto`
  follows Performance Mode): `efficient` (`Xenova/mobilenet_v2_1.0_224`,
  ~14MB) and `powerful` (`Xenova/vit-base-patch16-224`, ~90MB). Weights are
  cached by the browser after first download.
- A second, model-free heuristic (`guessContentType()`) samples a
  downscaled canvas for edge density and palette size to guess "photo" vs.
  "graphic/screenshot/document" and suggest a format + quality for that
  content type.
- **Images page**: new "✨ Smart Analyze & Sort (AI)" action — tags every
  queued file, groups images with the same predicted label together
  (replacing upload order), and
  — if "Auto-apply suggested settings" is on in Settings — rewrites each
  untouched file's format/quality to the content-type suggestion. Tags
  render as a chip on the file card (`components.ts`).
- **Images → PDF page**: new "✨ Smart Sort (AI)" action — same tagging and
  label grouping, without touching per-file compression options (this tool has
  none) — reorders the page sequence before combining.
- New Settings → "AI Engine — Local" section: master enable toggle
  (disabled outright if `WebAssembly` isn't available), model tier
  selector, and the auto-apply toggle.

### Added — anime.js for the new UI (`src/lib/motion.ts`)

- Added `animejs` as a dependency, wrapped in a small dynamically-imported
  helper (`revealStagger`, `popIn`, `pulse`, `progressTo`) used for the new
  Settings sections' entrance and the Smart Analyze/Sort file-card
  reordering. Respects `prefers-reduced-motion` (applies the end state
  instantly, no animation, rather than skipping the state change). This is
  additive — the app's existing CSS-transition system (`--t2`/`--t3`/
  `--ease-fluid`) is untouched everywhere else.

### Changed — Small-screen refinements

- Added a `≤420px` breakpoint tightening padding, title sizes, the OCR
  engine-matrix grid, and dialog width for narrow phones, on top of the
  existing `≤768px`/`≤960px` breakpoints.

### Audit — Feature regression check

- Cross-checked every engine page (Video: 10-bit, edit-proxy, 2-pass,
  multi-track audio, subtitle passthrough, per-file editing; PDF: tri-state
  metadata control; OCR: dual engine + Math/Greek symbol mode; Audio:
  passthrough; GIF; Merge PDF; Convert: video/audio/image/PDF⇄images/
  DOCX/PPTX) against this changelog's history. Everything documented as
  shipped is present and wired up — no regressions found.

## [1.0] — Images → PDF, GPU Acceleration, Settings Page, Code Dedup

### Added — Images → PDF tool

- New `compress/images-to-pdf` page: drop two or more images, reorder them
  with ↑/↓ controls, pick a page size (Auto/A4/Letter) and JPEG quality,
  then combine into a single PDF, one image per page, in that order.
  `src/lib/imagesToPdf.ts` is the shared implementation — the Convert
  page's existing PDF ⇄ Images "combine" flow now delegates to it too,
  removing a second copy of the same logic.
- Added to the sidebar (next to Merge PDF) and the home page tools grid.

### Added — GPU acceleration

- `src/lib/gpu.ts`: WebGL2/OffscreenCanvas capability detection, a shared
  `makeCanvas`/`get2D` (applies the `desynchronized` canvas hint when a
  per-engine toggle is on) and a real WebGL2 texture-draw `resizeViaWebGL()`
  used for hardware-filtered image downscaling, with a silent Canvas2D
  fallback if WebGL2 is unavailable or the draw throws.
- Wired into the Images engine (real resize acceleration), PDF/OCR page
  rasterisation, and the Video engine's MediaRecorder fallback canvas.
  FFmpeg.wasm itself (Video's primary path, plus all of Audio and GIF) is
  CPU/WASM-only — browsers don't expose a GPU encode path to WebAssembly —
  so those toggles are shown in Settings for a consistent layout but are
  honest about doing nothing where nothing applies.

### Added — Settings page

- New `compress` sidebar-adjacent `settings` page (Apple/iOS "grouped
  list" style, reusing the existing `.settings-card` component) with a
  GPU Acceleration toggle per engine and default-value controls for every
  engine (Images, PDF, Video, Audio, GIF, OCR). `src/lib/settings.ts`
  persists all of it to localStorage (Safari-private-mode-safe, same
  pattern as the rest of the app) and every tool's store now seeds its
  initial state from these defaults instead of hardcoded numbers.
- Added to the sidebar bottom actions, next to the GitHub link.

### Changed — Code dedup

- `compressImage.ts`, `compressPdf.ts`, `convertPdf.ts`, and `ocr.ts` each
  had their own local canvas-creation helper; all now use the shared ones
  in `gpu.ts`.
- Fixed a stale home-page tile description claiming a three-tier
  "FFmpeg.wasm → WebCodecs GPU → MediaRecorder" video pipeline — the
  WebCodecs tier was removed in an earlier pass (see the note in
  `compressVideo.ts`) but the copy wasn't updated; it now describes the
  actual two-tier chain.

## [0.9] — Merge PDF, Splash Animation Ported from CompressF, Code Dedup

### Added — Merge PDF tool

- New `compress/merge-pdf` page: drop two or more PDFs, reorder them with
  ↑/↓ controls, then merge into a single file in that exact order.
  `src/lib/mergePdf.ts` uses pdf-lib's `PDFDocument.copyPages()` to clone
  each page's content stream and resources directly — no rasterisation, so
  text stays selectable and vectors stay sharp, same principle as the
  structural strategy already used in `compressPdf.ts`.
- Loads PDFs with `ignoreEncryption: true` (same permissive load used
  elsewhere) so owner-password-restricted PDFs still merge; a PDF that
  genuinely needs a password to open is reported by name rather than
  silently failing the whole batch.
- Added to the sidebar (under Compress, next to PDF), the home page tools
  grid, and documented in the Docs page's options reference.

### Changed — Splash animation and wordmark font ported from CompressF

- The startup splash's wave-chevron icon used to just appear; each wave now
  draws itself in via `stroke-dasharray`/`stroke-dashoffset`, matching the
  animation CompressF's splash uses. Icon and wordmark now pop in on their
  own independent spring timings (was one shared container rise), and the
  whole splash fades out starting at .8s over .4s, also matching CompressF.
- Removed the progress-bar fill under the wordmark — CompressF's splash
  doesn't have one, and the ported choreography doesn't call for it.
- The splash wordmark now renders in Plus Jakarta Sans (added to the
  Google Fonts request in `index.html`, splash-only) — the face CompressF's
  splash used. No other typography changed; see the `[0.8]` entry below for
  why a wholesale font swap is out of scope here.

### Changed — Deduplicated repeated markup and constants

- The wordmark icon SVG (rounded square + 3 chevrons) was inlined in full
  three times (splash, mobile topbar, sidebar). Defined once as an SVG
  `<symbol>` in `index.html` and referenced via `<use>` in the topbar and
  sidebar; the splash keeps its own inline copy since its waves are
  individually animated and `<use>` shadow trees can't be targeted by
  external CSS animations.
- The `pdfjs-dist`/`pdf-lib` CDN version pins and URLs were declared
  independently in four places (`compressPdf.ts`, `convertPdf.ts`,
  `convertOffice.ts`, `pages/ocr.ts` — one of them under a differently
  spelled constant name). Consolidated into `src/lib/pdfLibs.ts`, imported
  by all four plus the new `mergePdf.ts`.

## [0.8] — Sidebar Overflow Fix, More Group, Floating Theme Toggle, Font System

### Fixed — Sidebar content could overflow below the visible viewport on mobile

- `#app-shell`, `.sidebar`, and `.main-panel` used a plain `100vh`, which on
  mobile browsers doesn't account for the address bar/toolbar chrome that
  shrinks the actually-visible area — the sidebar's own height could exceed
  what was on screen even though `.sb-nav` already had `overflow-y: auto`.
  Added `100dvh` (with the `100vh` line kept as a fallback for browsers that
  don't support it) so the sidebar's real height always matches the visible
  viewport.
- Fixed a bug the new "More" toggle would otherwise have hit immediately:
  the existing "close mobile sidebar on nav" click listener matched any
  `.sb-item` click, which would have collapsed the drawer the instant you
  tapped "More" — before you could ever see the expanded group. Excluded
  from that listener now.

### Changed — About / Docs / Privacy collapsed into a "More" group

- These three were always-visible sidebar rows under an "Info" label,
  adding a fixed amount of height regardless of whether you use them.
  Replaced with a single "More" disclosure toggle (⋯) that expands to show
  them; state persists in `localStorage` and auto-expands when you're
  actually on one of those three pages.

### Changed — Light/dark toggle moved out of the sidebar

- Was a full-width row in `.sb-bottom`. Moved to a floating button fixed to
  the top-right of the viewport, independent of the sidebar and the mobile
  topbar — repositioned via media query on mobile to sit left of the
  hamburger button instead of overlapping it.

### Added — Font system (IBM Plex Mono / Noto Sans Mono / Space Grotesk / Redaction)

- `--mono` (IBM Plex Mono) — About/Docs/Privacy body copy, tech-card text,
  badges/chips, on top of its existing use for file-size and progress
  labels.
- `--mono-btn` (Noto Sans Mono) — primary action and download buttons only.
- `--feature` (Space Grotesk) — compression-ratio numbers, as a distinct
  accent for the one number users actually came to see.
- `--display` (Redaction, intended) — logo text, page titles, home hero
  heading. Redaction itself isn't on Google Fonts or any CDN worth
  hotlinking in shipped code (the only sources are third-party "free font"
  mirror sites), so the `@font-face` is included **commented out**, ready
  to activate by dropping licensed `.woff2` files at `/fonts/` and
  uncommenting — no other change needed. Until then `--display` resolves to
  Courier Prime (a real, Google-Fonts-hosted typewriter face) so nothing
  404s or shows a missing-font gap in the meantime.
- Base UI font (Inter) left as-is — a wholesale swap wasn't asked for and
  would need visual QA across every page this couldn't verify in a
  browser-less environment.

## [0.7] — Batch Queue, Multi-track Audio, Subtitle Passthrough, 2-pass

### Fixed — Batch "Compress All" raced on the shared FFmpeg.wasm instance

- `compressAll()`/`processAll()` on the Video, Audio, GIF, and Convert pages
  fired every queued file's compression via `.forEach()` without awaiting
  any of them. All four share one FFmpeg.wasm singleton and write to fixed
  in-memory filenames (`vin.*`/`vout.*`, `input{ext}`/`output.{fmt}`, etc.),
  so "concurrent" jobs were actually racing on the same virtual files —
  one file's input or output could get overwritten mid-encode by another
  queued file. Each page now processes its queue strictly one file at a
  time. FFmpeg.wasm was never actually encoding two files in parallel
  anyway, so this is a correctness fix with no real throughput cost.

### Changed — Video queue now supports true per-file settings

- Previously `compressEntry()` re-read the global settings panel at the
  moment "Compress" was clicked, silently discarding whatever a file's
  `options` snapshot held — every queued file always used whatever the
  panel currently showed, regardless of what it looked like when the file
  was added. Fixed: each file now compresses with its own settings.
- Added a ✎ edit button on each queued video file (new optional `onEdit`
  callback on the shared file card component) that loads that file's own
  settings back into the panel for editing, with a "Save to this file" /
  "Cancel" banner so it's clear the edit only affects that one item.

### Added — Multi-track audio (video page)

- "Default track only" (previous behavior, unchanged default) or "Keep all
  tracks", each either transcoded or passed through untouched, with an
  optional stereo downmix for transcoded tracks. Implemented via ffmpeg's
  `-map 0:a?` / `-map 0:a:0?` stream wildcards rather than a manual
  per-track picker with probed indices — simpler and less fragile, at the
  cost of not being able to include track 3 but exclude track 2 from a
  file with several tracks.

### Added — Subtitle track passthrough (video page)

- "Keep all (copy)" mode passthrough-copies every subtitle stream via
  `-map 0:s? -c:s copy`. No burn-in rendering — that needs libass compiled
  into the FFmpeg.wasm core, which the default CDN-loaded core doesn't
  reliably include, so it isn't implemented rather than shipping something
  unverified.
- Multi-track audio and/or subtitles now force the output container to
  `.mkv` regardless of the selected video codec, since MP4/WebM can't
  reliably carry arbitrary passthrough audio/subtitle codecs the way
  Matroska can. Shown in the UI when it applies.

### Added — 2-pass encoding (video page, bitrate/target-size modes)

- Optional second pass for more accurate bitrate targeting, using
  `-pass 1 -f null` followed by `-pass 2` with a per-job `-passlogfile`
  prefix. Not offered in CRF mode, which has no bitrate target for a first
  pass to gather stats against.

## [0.6] — Video Container Fix, 10-bit/Proxy/Passthrough, PDF Metadata Control

### Fixed — VP8/VP9 video output was muxed into a hardcoded `.mp4`

- `compressVideo.ts` wrote every codec's output to `vout.mp4` regardless of
  which codec was selected. VP8 isn't a legal codec inside the MP4/ISO-BMFF
  muxer at all — ffmpeg rejects it, which silently sent VP8 jobs down the
  MediaRecorder fallback path instead of FFmpeg.wasm — and VP9 + Opus inside
  MP4 plays inconsistently outside Chrome. VP8/VP9 now mux into `.webm`
  (their native container); H.264/H.265/AV1 stay in `.mp4`. The result's
  MIME type, filename extension, and `+faststart` flag now follow the
  actual container instead of assuming MP4.

### Added — 10-bit encoding toggle (H.265 / AV1)

- Exposed for H.265 and AV1 only — the default ffmpeg.wasm core's libx264
  is an 8-bit-only build, so H.264 was left out rather than offering a
  toggle that silently no-ops.

### Added — Audio passthrough (stream copy, no re-encode)

- New "Passthrough" mode on the Audio compressor and as an option when
  re-encoding video, using `-c:a copy` to carry the original audio codec
  through untouched — for lossless/surround tracks (TrueHD, DTS, PCM, etc.)
  that a transcode would otherwise degrade or fail on. Falls back to an
  `.mka` (Matroska audio) container when the source extension can't hold
  the copied codec.

### Added — Edit proxy mode for video

- All-intra encoding (`-g 1 -bf 0`, every frame a keyframe, no B-frames) so
  NLEs like DaVinci Resolve can seek/scrub without decoding a GOP. A
  one-click quick-preset applies H.264 · 960px · 24fps · ultrafast on top
  of it. Not intended as a delivery format — trades file size for editing
  responsiveness.

### Changed — PDF metadata stripping is now independent of compression level

- Previously, stripping title/author/producer/creator tags was hardcoded to
  the "Extreme" preset only. Added an explicit Auto / Strip / Keep control
  so metadata can be stripped at "Low" or "Recommended" quality too, or
  kept at "Extreme" if the person wants that instead. "Auto" preserves the
  original per-preset default.

### Note — Image metadata

- No code change needed: the image compressor already strips EXIF/GPS data
  as a side effect of re-encoding through canvas. Added a one-line note in
  the UI so this is visible rather than silent.

## [0.5] — OCR Layout Rework & Docs Cleanup

### Fixed — Sidebar section labels clipped on some browsers

- `.sb-section-label` ("OVERVIEW", "COMPRESS", "TOOLS", "INFO") and
  `.sb-logo-text` had `overflow: hidden` but no explicit `line-height`, so
  each inherited the browser/font-stack default `normal` — a value that
  isn't fixed, it's computed per user agent and active font fallback. On
  browsers where that computed line-height came out shorter than the bold
  uppercase glyphs' actual height, `overflow: hidden` sliced the tops off
  the text. Gave both an explicit `line-height` so the box is always tall
  enough regardless of browser/font metrics.

### Fixed — Duplicated CSS causing layout/scaling bugs

- `.dz`, `.settings-card`, `.seg`, `select.si`, the range slider, `.file-card`,
  `.fc-btn`, and `.btn-sm` were each defined **twice** — an original rule set,
  followed later in the file by a near-identical block re-declaring the same
  selectors with `!important` to win the cascade. That's what produced the
  reported scaling glitches (e.g. the settings rows collapsing to a
  left-aligned sliver at some widths, per the bug the old comment in the CSS
  already documented). Consolidated every duplicated selector into one
  definition, removed all non-essential `!important`s, and shrank the
  shipped CSS from ~52 KB to ~34 KB in the process.

### Changed — PDF OCR page: two-column layout

- Restructured `pages/ocr.ts` and its CSS into a two-column grid on screens
  ≥960px: **drop zone + file queue on the left**, **engine picker and
  customization settings on the right**, with the right-hand settings rail
  `position: sticky` so it stays reachable while a long file queue scrolls.
  Below 960px it stacks into a single column (drop zone first), matching the
  existing mobile breakpoint.
- Narrowed the engine-comparison-matrix label column (110px → 84px) so it
  reads comfortably at the new, narrower right-column width.

### Docs — Credits, privacy, and repo docs

- Added `CREDITS.md`: full attribution and license table for every
  open-source project CompressZ depends on or loads at runtime (PDF.js,
  pdf-lib, FFmpeg.wasm, Tesseract.js + tessdata, PaddleOCR/Paddle.js,
  mammoth.js, html2canvas, Vite, TypeScript).
- Added `PRIVACY.md`: a standalone copy of the in-app `/privacy` page so
  it's readable directly from the repo.
- Updated the in-app **About**, **Docs**, and **Privacy** pages with a
  Credits section / expanded third-party library list, and linked
  `CREDITS.md` from both.
- README: added a Credits & Acknowledgments section, linked `PRIVACY.md`,
  and added both new files to the architecture tree.

## [0.1] to [0.4] — OCR Symbols & Dedicated Convert Page

### Added — OCR: Math & Greek symbol recognition

- New **"Math & Greek symbols (θ π α β Σ Δ ∞ …)"** toggle in the OCR
  settings, shown whenever the selected document language uses a Latin
  script (or is set to Auto-detect). Enabling it loads Tesseract's Greek
  (`grc`) and equation-layout (`equ`) traineddata alongside the base
  language, using Tesseract's native `lang1+lang2` multi-language syntax.
  - `grc` gives reliable recognition of individual Greek letters (θ, π, α,
    β, Σ, Δ, Ω, …) inline with normal text — the common case of a symbol
    like theta showing up in otherwise-English scientific/math text.
  - `equ` improves detection of equation-shaped regions (operators,
    fractions, sub/superscripts). Full formula transcription is still
    rough — there's no drop-in LaTeX-quality math OCR available
    client-side, and the settings UI says so rather than overselling it.
  - Symbol mode always runs on the Tesseract engine, since PaddleOCR-VL's
    recognition models are fixed and can't load extra traineddata; this
    is handled automatically (with an on-screen note) regardless of which
    engine is selected.

### Added — Dedicated Convert page

A new **Convert** tool (sidebar + home page), separate from the existing
compressors, for pure format conversion:

- **Video** — MP4 / WebM / MOV / MKV / AVI / GIF, any → any, via
  FFmpeg.wasm at a near-lossless quality tier (CRF 18) rather than the
  compress-focused defaults used elsewhere in the app.
- **Audio** — MP3 / AAC / OGG / Opus / FLAC / WAV, any → any (reuses the
  existing, already fully format-parameterised `compressAudio`, with a
  higher default bitrate suited to conversion rather than shrinking).
- **Images** — JPEG / PNG / WebP / AVIF, any → any (reuses `compressImage`
  at quality 0.95).
- **PDF → Images** — one PNG/JPEG per page, automatically zipped when a
  PDF has more than one page.
- **Images → PDF** — combine any number of selected images into a single
  PDF, with a reorderable list (move up/down, remove) before combining,
  since this is a many-files-to-one-file operation unlike every other
  conversion on the page.
- **Word (.docx) → PDF / TXT / HTML** — via mammoth.js for the DOCX →
  HTML/text extraction; PDF output rasterises that HTML with html2canvas
  and assembles it page-by-page with pdf-lib. This is an image-based PDF
  like any browser-side HTML→PDF approach without a full layout engine —
  formatting and embedded images carry over well, but text isn't
  selectable, and the UI says so and points to the TXT option for
  selectable output. Legacy `.doc` is explicitly out of scope.
- **PowerPoint (.pptx) → PDF / TXT** — PPTX is a ZIP of XML files, so
  slide text is extracted directly from the DrawingML (`<a:t>`) runs,
  slide-by-slide, and reconstructed as clean, correctly-ordered plain
  text (optionally laid out into a simple PDF). This is explicitly a text
  reconstruction, not a visual/layout-accurate conversion — there's no
  reasonable client-side PPTX rendering engine, and the UI is upfront
  about that rather than shipping something that only half-works and
  claiming otherwise. Legacy `.ppt` is out of scope for the same reason
  DOCX's legacy `.doc` is.

**New zero-dependency ZIP module (`src/lib/zip.ts`).** Rather than adding
a JS zip library, PDF→Images bundling and PPTX reading both use a small
ZIP reader/writer built on the native `CompressionStream` /
`DecompressionStream('deflate-raw')` APIs (Chrome/Edge 80+, Firefox 113+,
Safari 16.4+). Verified bidirectionally against the system `zip`/`unzip`
tools — archives written here open in any standard ZIP tool, and this
reader correctly parses archives written by other tools (which is what
matters, since DOCX/PPTX/XLSX are just ZIP containers). Falls back with a
clear error message on browsers without `CompressionStream` instead of
failing silently.

### Changed — Theme / code consistency for the new page

- Convert's UI reuses the app's existing file-card, batch-bar, and
  settings-card components/classes rather than introducing new visual
  patterns, so it matches every other tool page's look automatically
  under both themes (all colors route through the existing CSS custom
  properties). Only two small additions were needed: a `.badge.convert`
  color (teal, following the same pattern as every other tool's badge
  color) and `.cv-tabs`/`.cv-tab` for the category picker.
- Reused the existing `pdfjs-dist` and `pdf-lib` CDN loading pattern
  (same versions, same jsDelivr URLs) already used by `compressPdf.ts`
  and the OCR page, so there's no new loading behavior to audit there.

### Fixed — Layout / Alignment

- **Root cause of the settings-card alignment issue: every settings row was
  shrink-wrapped and pushed to the right edge, leaving a large empty gap on
  the left of every field.** The original `.s-row` rule was written for a
  row-wrapping flex layout and set `align-items: flex-end`. A later rule
  turned `.s-row` into a **column**-direction flex container (for the
  Apple grouped-list redesign) but never re-declared `align-items` — and
  because only one rule in the whole stylesheet touched that property, the
  old `flex-end` value kept applying. In a column flex container,
  `align-items` controls the _horizontal_ axis, so every row was right-
  aligned and sized to its own content instead of stretching full width.
  Fixed by explicitly setting `align-items: stretch` on the scoped
  `.settings-card .s-row` rule.

- **Unstyled tool-page subtitles on Images, Audio, GIF and Video pages.**
  Those four pages used `class="page-desc"` for their subtitle paragraph,
  but no CSS rule for `.page-desc` existed anywhere — only `.page-sub` was
  defined, and only the PDF and OCR pages used that class. The result was
  an unstyled, misaligned subtitle line under the page title on 4 of the 6
  tool pages. All pages now consistently use `.page-sub`.
- **GIF page — "Convert to WebM" info note was squeezed into the 160px
  label column** instead of spanning the settings row. The Apple-style
  grouped-list CSS turns each `.s-field` into a 2-column grid
  (`160px 1fr`), and a lone `<p>` child with no label sibling was
  auto-placed into the narrow first column. Added a `.s-field.full`
  modifier (`display:block`) and applied it to this field.
- **Audio page — "Lossless — no bitrate setting" notice** had the same
  narrow-column squeeze for the same reason; now uses `.s-field.full` too.
- Broadened the `.settings-card .s-field > div[style]` helper selector to
  also match `p[style]`, so future single-paragraph hint text placed
  directly in a field (not just `<div>`s) lays out correctly instead of
  silently falling back to default grid placement.

### Fixed — Security

- **Unescaped error text in file cards (`components.ts`).** The `⚠ {error}`
  message shown on failed compressions was interpolated directly into
  `innerHTML` with no HTML-escaping, unlike the equivalent OCR error
  display, which already escaped it. Any HTML/script-like characters
  surfacing in a thrown error message could have been rendered as markup.
  Now routed through the existing `esc()` helper.
- **SVG optimiser only stripped `<script>` tags.** The "security" cleanup
  pass removed script elements but left inline event-handler attributes
  (`onload`, `onclick`, …) and `javascript:` URIs in `href`/`xlink:href`
  untouched — both are valid SVG XSS vectors if the file is ever rendered
  inline (e.g. via `innerHTML`, `<object>`, or `<img>` in some contexts).
  Both are now stripped/neutralised alongside `<script>` removal.

### Fixed — OCR Engine

- **Tesseract.js loader could permanently break for the rest of a session.**
  `loadTesseract()` cached its loading promise in a module-level variable
  but never cleared it on failure, so a single transient CDN hiccup (e.g. a
  dropped request to the jsDelivr worker/core script) left every later OCR
  call replaying the same cached rejection until the page was reloaded.
  The loader now clears its lock on failure so the next call retries.
- **PaddleOCR-VL loader had the identical permanent-failure lock**, plus a
  second, separate bug: once loaded, the cached instance was reused
  regardless of script family. Because Latin and CJK text use different
  recognition models (`PADDLE_REC_EN` vs `PADDLE_REC_CJK`), OCR-ing a CJK
  document in the same session after a Latin document (or vice versa)
  would silently keep using the wrong recognition model instead of
  reloading it — producing garbled or empty text with no visible error.
  The loader now tracks which model family is loaded and reloads when the
  requested language's script family differs, and releases its lock on
  failure so it can be retried.

### Fixed — Cross-Browser Compatibility

- **AVIF-encode support detection relied on `navigator.userAgent.includes
('Firefox/')`**, which only caught one browser that can't encode AVIF via
  canvas and is inherently fragile (breaks on UA spoofing, doesn't cover
  Safari, doesn't adapt to future browser changes). Replaced with a real
  feature-detection check (`canvas.toDataURL('image/avif')`), run once and
  cached, so any browser without AVIF canvas-encode support — Safari
  included — now falls back to WebP automatically instead of silently
  failing or producing an unexpected format.

### Fixed — Reliability / Performance

- **FFmpeg.wasm singleton loader had the same permanent-failure lock bug**
  as the OCR loaders: a failed `ff.load()` (e.g. a dropped wasm fetch) left
  `_loading` pointing at a cached rejected promise forever, permanently
  breaking Video/Audio/GIF compression for the rest of the session. Now
  releases the lock on failure so it can be retried on the next file.
- **Unbounded `'progress'` event listener growth on the shared FFmpeg
  instance.** Video, Audio, and GIF compression each called `ff.on
('progress', …)` on every single compress call without ever removing the
  previous listener. Since the FFmpeg instance is a session-wide singleton,
  compressing several files in a row accumulated one listener per file —
  each subsequent progress event then fired every prior file's (already
  finished) callback too, and the listener count grew without bound for
  the life of the tab. Added `setProgressHandler()` in `ffmpeg.ts`, which
  swaps out the single active listener instead of stacking a new one, and
  updated `compressAudio.ts`, `compressGif.ts`, and `compressVideo.ts` to
  use it.

### Changed

- Minor cleanup: removed a hard-to-read unspaced ternary
  (`T?resolve(T):reject(...)`) in the Tesseract script-load handler in
  favor of a normal `if`.

### Documentation

- **README license badge and footer said MIT; the repository's actual
  `LICENSE` file is Apache License 2.0.** Updated the badge and footer to
  correctly reflect Apache 2.0.
- Added this CHANGELOG.

---

## Prior History (from repository README, for context)

- PDF compression: two-strategy (structural resample + canvas-render
  fallback) with binary-search target-size mode.
- PDF OCR: Tesseract.js 5 (stable default) + optional PaddleOCR PP-OCRv3
  (experimental). Earlier docs mislabeled that second engine as
  "PaddleOCR-VL 1.5"; the app never loaded those vision-language weights.
  Auto language detection uses Tesseract OSD.
- Image, Video, Audio, GIF, and SVG compression tools, all running
  entirely client-side (OffscreenCanvas, FFmpeg.wasm, pure-TS SVG
  optimiser).
- Cloudflare Pages deployment with COOP/COEP headers for SharedArrayBuffer
  (multithreaded FFmpeg).
