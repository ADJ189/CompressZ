# Processing Engine Policy & Architecture

This document specifies the technical architecture, operational boundaries, and security policies for each media processing engine in CompressZ.

---

## 1. Engine Architecture Matrix

| Engine | Primary Duties | Technologies / Libraries | Isolation Mode | Maximum Memory Cap |
| :--- | :--- | :--- | :--- | :--- |
| **Image Engine** | Compression, format conversion (WebP, AVIF, JPEG, PNG, SVG) | Canvas 2D, OffscreenCanvas, WebGPU WGSL compute (`computeKernels.ts`), WebGL2 resize, self-hosted `compressz_av1.wasm` (`rav1e` + `avif-serialize`), `@jsquash/avif` ST WASM fallback | Same-origin `'self'` module worker (`avifWorker.ts`) / Main thread | Resource Guard concurrency & admission |
| **Video Engine** | Transcoding, bitrate budgeting, downscaling | WebCodecs API (HW/SW probed: H.264/HEVC in MP4, VP8/VP9 in WebM, AV1 in MP4/WebM), Mediabunny, FFmpeg WASM (`-encoders` probed), self-hosted `compressz_av1.wasm` (`rav1e`) fallback | Main thread (WebCodecs / Mediabunny, MediaRecorder) / dedicated `blob:` Web Worker (FFmpeg) / module Web Worker (`av1VideoWorker.ts`) | 1.5 GiB per task |
| **Audio Engine** | Transcoding (MP3, WAV, OGG, Opus, AAC, FLAC), sample rate conversion, passthrough remux | Native WebCodecs `AudioEncoder` + Mediabunny (AAC/Opus) & Web Audio PCM16 WAV fast path; FFmpeg WASM (`compressAudio.ts`) fallback | Dedicated `blob:` Web Worker / Main thread | 256 MiB per task |
| **PDF Suite & Studio** | Splitting, merging, watermarking, redaction, AcroForms, repair | QPDF WASM, pdf-lib, PDF.js (same-origin `blob:` worker) | Same-origin `blob:` Worker / Virtual FS | 1.0 GiB per task |
| **Office Conversion** | Two-way conversions (PDF ↔ Word, Excel, PPTX) | Self-hosted Rust/Typst WASM (`compressz-office`), Vector OOXML (`pdf-lib` + `zip.ts`) | Same-origin `'self'` module Worker (`officeWorker.ts`) when available; main-thread fallback in `officeWasm.ts` (worker isolation not guaranteed for every conversion) | 1.0 GiB per task |
| **OCR Engine** | Printed text extraction, CJK character recognition, handwriting | Tesseract.js 5, self-hosted Rust/WASM (`compressz_ai_ocr.wasm`: PaddleOCR PP-OCRv5 + TrOCR) | Same-origin `'self'` module Worker (`aiWorker.ts`) / Tesseract worker | 1.0 GiB per task |
| **Archive Engine** | Multi-file packaging, ZIP (Zip64), `.7z` (AES-256 + `-mhe=on`), TAR & GZIP, `CHECKSUMS.sha256`, PAR2 verify/repair | Native `CompressionStream`/`DecompressionStream`, `zip.ts` (Zip64), `tar.ts`, lazy CDN `7z-wasm`, `par2.ts` | Worker (`sevenZipWorker.ts` / `recoveryWorker.ts`) / OPFS stream | Zip64 >4 GiB (`streamZip`); `.7z` 128–256 MB capped |
| **Vault Engine** | Zero-knowledge file encryption/decryption (`CZ26` / legacy `CZ25` & `CZ25S`) | Argon2id + HKDF-SHA512 + WebCrypto AES-256-GCM / XChaCha20-Poly1305 + optional `GF(2^8)` RS FEC | Main thread async WebCrypto / Argon2id | 4 MiB chunks via `showSaveFilePicker` / OPFS |

---

## 2. Detailed Per-Engine Policy

### 2.1 Image Processing Engine
- **Quality Guard**: Evaluates lossy image compressions using SSIM (Structural Similarity Index Measure). If SSIM falls below `0.90`, the engine automatically retries once at a higher quality floor unless a byte target is active or requested quality is `<0.70`.
- **SVG Sanitization**: SVG optimization strips XML declarations, metadata namespaces (Inkscape/Sodipodi), inline event handlers (`onload`, `onclick`), `<script>` elements, and `javascript:` URIs to prevent Cross-Site Scripting (XSS). Decimal precision is trimmed without polynomial backtracking.
- **HEIC/HEIF Decoding**: Handled via browser `createImageBitmap` when supported or dedicated converter; avoids leaking raw user filenames in thrown errors.

### 2.2 Video Processing Engine
- **Fast Path (WebCodecs)**: When capability-gated checks (`canEncodeVideo` / `canEncodeAudio`) accept the exact output configuration and preset is `fast`, CompressZ uses the browser `VideoEncoder` and `AudioEncoder` APIs through `Mediabunny`. The browser selects hardware or software encoding per codec/device.
- **Fallback Path (FFmpeg WASM)**: Used when custom bitrates, legacy containers, or non-hardware codecs are requested. Runs inside an isolated Web Worker with shared memory (`SharedArrayBuffer`) protected by COOP/COEP headers.
- **Bitrate Budgeting**: In target-size mode, video bitrates are calculated dynamically by reserving audio bitrate and container overhead from the target byte allocation, never budgeting below a safe visual floor.

### 2.3 Audio Processing Engine
- **Transcoding (`compressAudio.ts`)**: Processes all audio conversions (MP3 via `libmp3lame`, AAC, OGG via `libvorbis`, Opus via `libopus`, FLAC, and PCM WAV) through FFmpeg.wasm inside an isolated `blob:` Web Worker, supporting optional sample-rate conversion (`-ar`) and metadata stripping (`-map_metadata -1`).
- **Passthrough & Cleanup**: Passthrough mode (`audioPassthrough`) remuxes the audio track directly (`-map 0:a -c:a copy`) without re-encoding, keeping compatible source containers or falling back to `.mka`; temporary virtual FS input/output files are deleted immediately after output is read.

### 2.4 PDF Suite & Studio Engine
- **QPDF WASM**: Provides ISO 32000-2 PDF 2.0 AES-256 (V=5, R=6) password protection, legacy PDF decryption, linearized web optimization, and object recovery for corrupt documents inside an emulated memory virtual file system.
- **Content Stream Parsers**: PDF content stream tokens and text arrays (`TJ`/`Tj`) are parsed with guaranteed forward progress. Array delimiters (`[`, `]`) and nested strings (`(`, `)`) are bounded to prevent infinite parser loops.
- **True Redaction**: Redacted page regions are permanently excised from the underlying PDF content streams; visual overlays are accompanied by a 300-DPI raster purge to prevent text extraction from obscured layers.

### 2.5 Office Conversion Engine
- **Native OOXML Fast Path**: Converts structured tables, text runs, and presentations between PDF and Office containers (DOCX, XLSX, PPTX) natively in TypeScript using stream ZIP compression without external binaries.
- **Typst Office WASM (`compressz-office`)**: Self-hosted pure-Rust `office2pdf` + Typst WebAssembly engine (`/wasm/compressz_office.wasm.gz`, ~16.7 MB gzipped, SHA-256 verified via `verifiedWasm.ts`) running inside a same-origin `'self'` module Web Worker (`officeWorker.ts`) when available, with `officeWasm.ts` retrying failed worker startup/execution on the main thread (so worker isolation is not guaranteed for every conversion). Surfaces non-fatal `office2pdf` notices as `EngineWarning` entries and falls back automatically to `vectorOfficePdf.ts` if WASM loading or conversion fails.

### 2.6 Archive & Batch Engine
- **32-Bit ZIP Boundary Enforcement**: Classic ZIP archives cannot exceed $2^{32} - 1$ bytes (4 GiB) in total archive size, central directory offsets, or entry sizes.
- **Overhead Pre-calculation**: `estimateZipArchiveSize()` factors in local headers (30 B), central directory headers (46 B), file name byte lengths, and EOCD records (22 B).
- **Graceful Multi-Download Fallback**: If a batch is projected to exceed the 4 GiB ZIP limit, CompressZ falls back immediately to sequential individual downloads within the active user gesture, preventing popup blocking and avoiding out-of-memory crashes.

---

## 3. Sandboxing & Memory Lifecycle

1. **Cross-Origin Isolation**: Enabled via `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: credentialless` headers, allowing secure multi-threading with `SharedArrayBuffer` on Chromium/Firefox (Safari ignores `credentialless` and cleanly falls back to single-threaded WASM). Same-origin CDN delivery on Cloudflare Pages (`/cf-cdn/<host>/<path>` via `functions/cf-cdn/[[path]].ts` + `src/lib/cfCdn.ts`) avoids cross-origin COEP/CORS and redirect issues.
2. **Memory Leak Prevention**: Blob URLs created for previewing or downloading are tracked and explicitly revoked via `URL.revokeObjectURL()` within 4 seconds of generation.
3. **Adaptive Resource Guard**: Monitors active memory usage and CPU core count (`navigator.hardwareConcurrency`). Automatically queues heavy tasks and prevents launching concurrent jobs that would exhaust system RAM.
