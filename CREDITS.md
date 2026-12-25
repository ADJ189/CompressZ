# Credits & Acknowledgments

CompressZ is built on top of the work of a lot of other open-source
projects. None of them are affiliated with CompressZ or endorse it —
they're just excellent tools that make client-side compression and OCR
possible in a browser. This file exists to give them proper credit and
to make the licensing situation clear at a glance.

CompressZ itself is licensed under **Apache 2.0** ([LICENSE](LICENSE)).
Everything below is loaded either as a build-time dependency or fetched
from a CDN at runtime (see [PRIVACY.md](PRIVACY.md) for what that means
for your data).

## OCR

| Project | What it does here | License | Link |
|---|---|---|---|
| **Tesseract.js** | LSTM OCR engine, SIMD WebAssembly build, 100+ languages | Apache 2.0 | https://github.com/naptha/tesseract.js |
| **tesseract.js-core** | WASM core powering Tesseract.js | Apache 2.0 | https://github.com/naptha/tesseract.js-core |
| **Tesseract OCR** | The underlying OCR engine Tesseract.js wraps, originally developed at HP and now maintained by Google | Apache 2.0 | https://github.com/tesseract-ocr/tesseract |
| **tessdata (fast)** | Trained language data, hosted by the Tesseract.js project via `tessdata.projectnaptha.com` | Apache 2.0 | https://github.com/tesseract-ocr/tessdata_fast |
| **PaddleOCR / PP-OCRv5** | Self-hosted Rust/WASM ONNX PP-OCRv5 detection + recognition models (`PaddlePaddle/PP-OCRv5_mobile_det_onnx`, `PaddlePaddle/en_PP-OCRv5_mobile_rec_onnx`, `PaddlePaddle/PP-OCRv5_mobile_rec_onnx`) and dictionaries (`monkt/paddleocr-onnx`) via `compressz_ai_ocr.wasm` | Apache 2.0 | https://huggingface.co/PaddlePaddle |

## PDF

| Project | What it does here | License | Link |
|---|---|---|---|
| **PDF.js** | Renders PDF pages to canvas for compression, OCR, and PDF→image conversion | Apache 2.0 | https://github.com/mozilla/pdf.js |
| **pdf-lib** | Builds and edits PDFs client-side (structural compression, searchable-PDF output, images→PDF, split, crop, watermark, forms) | MIT | https://github.com/Hopding/pdf-lib |
| **QPDF WASM** | WebAssembly build of QPDF powering AES-256 encryption, password decryption, and deep xref repair | Apache 2.0 | https://github.com/neslinesli93/qpdf-wasm |
| **CompressZ Rust Office Core (`crates/compressz-office`)** | Pure-Rust `office2pdf` + Typst + `roxmltree` + `zip` WebAssembly engine for DOCX/XLSX/PPTX/ODT/ODS/ODP/RTF/EPUB → vector PDF conversion | Apache 2.0 / MIT | https://github.com/developer0hye/office2pdf |

## Video / Audio / GIF

| Project | What it does here | License | Link |
|---|---|---|---|
| **FFmpeg.wasm** | WebAssembly build of FFmpeg powering video, audio, and GIF compression/conversion | MIT (wasm build) | https://github.com/ffmpegwasm/ffmpeg.wasm |
| **FFmpeg** | The underlying multimedia framework FFmpeg.wasm compiles to WASM | LGPL 2.1+ / GPL 2+ depending on build config | https://ffmpeg.org |
| **Mediabunny** | Demuxes, muxes, and converts media for the capability-gated WebCodecs video fast path | MPL 2.0 | https://github.com/Vanilagy/mediabunny |

CompressZ uses the LGPL-configured build of FFmpeg.wasm — no GPL-only
codecs are enabled, so no source-distribution obligations beyond
FFmpeg's own are triggered by using it as a dynamically-loaded library.

## Office document conversion

| Project | What it does here | License | Link |
|---|---|---|---|
| **mammoth.js** | Converts `.docx` to HTML and plain text for the Word → HTML/TXT tool | BSD 2-Clause | https://github.com/mwilliamson/mammoth.js |
| **html2canvas** | Rasterizes sanitized HTML for the remaining HTML → PDF conversion path | MIT | https://github.com/niklasvh/html2canvas |

## Local AI & Vision Models

| Project | What it does here | License | Link |
|---|---|---|---|
| **Hugging Face Candle & Safetensors** | Memory-safe pure-Rust neural network framework executing ViT-Base, Depth-Anything-V2, and MobileSAM inside CompressZ's isolated WASM worker | Apache 2.0 / MIT | https://github.com/huggingface/candle |
| **RTen & Tokenizers** | Pure-Rust ONNX runtime (`rten`) and `tokenizers` (`fancy-regex` backend) BPE/WordPiece tokenizer running quantized MobileNetV2, TrOCR, PaddleOCR, RMBG-1.4, Swin2SR, and DETR safely without `onnxruntime-web` | MIT / Apache 2.0 | https://github.com/robertknight/rten |
| **MobileNetV2 q8 / ViT-Base Safetensors** | The two selectable classifier tiers (`Efficient`/`Powerful`) backing Smart Analyze | Apache 2.0 | https://huggingface.co/onnx-community/mobilenet_v2_1.0_224 |
| **TrOCR Small Handwritten (ONNX q8)** | Line-oriented model powering client-side English handwriting recognition in `compressz_ai_ocr.wasm` | Apache 2.0 | https://huggingface.co/Xenova/trocr-small-handwritten |
| **RMBG-1.4 / Depth Anything V2 Small / Swin2SR / MobileSAM / DETR** | Optional commit-pinned & SHA-256-verified models downloaded only on demand in AI Vision Lab | Apache 2.0 (see Hugging Face model card) | https://huggingface.co/briaai/RMBG-1.4 |
| **ImageToolbox (Feature Inspiration)** | Inspired cleanroom TypeScript / WebGL2 implementations of Studio Filters, 14 Dithers, 42 Palette Exporters, Code Cards, SVG Tracing, and Perceptual Duplicate Clustering | Apache 2.0 | https://github.com/T8RIN/ImageToolbox |

## Image decoding & encoding

| Project | What it does here | License | Link |
|---|---|---|---|
| **heic2any** | Lazy-loaded WASM fallback for decoding HEIC/HEIF photos in browsers without native support | MIT | https://github.com/alexcorvi/heic2any |
| **@jsquash/avif** | Lazy-loaded WebAssembly AVIF encoder fallback for browsers without native Canvas AVIF encoding | Apache 2.0 | https://github.com/jamsinclair/jSquash |
| **@jsquash/jpeg** and **@jsquash/webp** | Lazy-loaded WebAssembly JPEG/WebP encoders (MozJPEG and libwebp builds) | Apache 2.0 | https://github.com/jamsinclair/jSquash |
| **@jsquash/jxl** and **@jsquash/oxipng** | Lazy-loaded WebAssembly JPEG XL codec and lossless OxiPNG optimizer | Apache 2.0 / MIT | https://github.com/jamsinclair/jSquash |
| **UTIF.js** and **UPNG.js** | Lazy-loaded TIFF and quantized/animated PNG CDN fallbacks | MIT | https://github.com/photopea/UTIF.js |
| **CompressZ Rust Codecs (`crates/compressz-codecs`: `image-webp`, `zune-jpeg`, `gif`, `png`, `exoquant`, `image-tiff`)** | Self-hosted pure-Rust WASM codecs for lossless VP8L WebP encoding, WebP/JPEG/GIF/TIFF decoding, and PNG/APNG optimization/quantization | Apache 2.0 / MIT | In-repo (`crates/compressz-codecs/`) |
| **CompressZ Rust AV1/AVIF (`crates/compressz-av1`: `rav1e`, `avif-serialize`)** | Self-hosted pure-Rust WASM AV1 video encoder (low-overhead OBUs muxed via Mediabunny) and AVIF still encoder | BSD 2-Clause (`rav1e`) / BSD 3-Clause (`avif-serialize`) | https://github.com/xiph/rav1e |
| **zxing-wasm** | Lazy-loaded WebAssembly QR & 1D/2D barcode scanner/generator | Apache 2.0 | https://github.com/sec-ant/zxing-wasm |

## Frontend Framework & UI

| Project | What it does here | License | Link |
|---|---|---|---|
| **Svelte 5** | Reactive UI framework powering application shell, routes, and UI components | MIT | https://github.com/sveltejs/svelte |

## Cryptography & Data Recovery

| Project | What it does here | License | Link |
|---|---|---|---|
| **@noble/hashes** | Audited pure-TypeScript Argon2id (RFC 9106), HKDF-SHA512, and SHA-256/SHA-512 primitives for CZ26 Vault key derivation and FEC verification | MIT | https://github.com/paulmillr/noble-hashes |
| **@noble/ciphers** | Audited pure-TypeScript XChaCha20-Poly1305 authenticated encryption for CZ26 Vault | MIT | https://github.com/paulmillr/noble-ciphers |
| **Cleanroom PAR2 & Reed-Solomon (`par2.ts`, `reedSolomon.ts`)** | Pure-TypeScript GF(2^8) embedded Vault FEC and GF(2^16) PAR2 create/verify/repair engine | Apache 2.0 | In-repo (`src/lib/`) |
| **CompressZ Rust Imaging Core (`crates/compressz-imaging`)** | Zero-dependency Rust -> `wasm32-unknown-unknown` WASM kernels (Lanczos-3 resample, harmonic Spot-Heal inpaint, Floyd-Steinberg dither, RGB/Luma histograms, dHash64) | Apache 2.0 | In-repo (`crates/compressz-imaging/`) |

## Build & Test Tooling

| Project | What it does here | License | Link |
|---|---|---|---|
| **Vite** | Dev server and production bundler | MIT | https://github.com/vitejs/vite |
| **TypeScript** | Language and type checking | Apache 2.0 | https://github.com/microsoft/TypeScript |
| **Node.js** | Canonical runtime and npm toolchain for CI, Cloudflare Pages builds, Playwright, ESLint, and `scripts/test.mjs` | MIT | https://github.com/nodejs/node |
| **Bun** | Fast JavaScript/TypeScript runtime, native parallel/AOT/type-checked test runner (`bun test` via `bunfig.toml` & `scripts/bun-preload.ts`), script runner (`bun run`), and text lockfile (`bun.lock`, parity enforced by `tests/hallmark.test.ts`) | MIT | https://github.com/oven-sh/bun |
| **Deno** | Legacy headless test runner executing offline unit & Hallmark compliance test suites (transitional; slated for removal) | MIT | https://github.com/denoland/deno |

## Fonts & hosting

- **Google Fonts** — typography, loaded from `fonts.googleapis.com`. See
  [PRIVACY.md](PRIVACY.md) for what that means for your IP address.
- **Cloudflare Pages** — static hosting and same-origin `/cf-cdn/<host>/<path>` edge delivery (`functions/cf-cdn/[[path]].ts`).
- **jsDelivr** — CDN used to serve PDF.js, pdf-lib, Tesseract.js, QPDF WASM, 7z-wasm, zxing-wasm, mammoth.js, html2canvas, and FFmpeg.wasm core assets at runtime.
- **esm.sh** — CDN used to serve FFmpeg.wasm's package wrappers, Mediabunny for the WebCodecs video path, plus heic2any and `@jsquash/*` fallback image codecs.
- **Hugging Face** — hosts the commit-pinned, SHA-256-verified Safetensors and ONNX model weights (`onnx-community/mobilenet_v2_1.0_224`, `google/vit-base-patch16-224`, `Xenova/trocr-small-handwritten`, `PaddlePaddle/PP-OCRv5_mobile_det_onnx`, `PaddlePaddle/en_PP-OCRv5_mobile_rec_onnx`, `PaddlePaddle/PP-OCRv5_mobile_rec_onnx`, `monkt/paddleocr-onnx` dictionaries, `briaai/RMBG-1.4`, `depth-anything/Depth-Anything-V2-Small-hf`, `Xenova/swin2SR-classical-sr-x2-64`, `lmz/candle-sam`, `Xenova/detr-resnet-50`) downloaded on first use by the local AI/OCR Rust/WASM workers.

---

If you notice a missing or incorrect attribution, please open an issue
or a PR — it's not intentional, and we want this list to be accurate.
