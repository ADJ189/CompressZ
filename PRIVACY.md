# Privacy Policy

_Last updated: December 2026_

This is the same privacy policy shown at [/privacy](https://compressly26.pages.dev/privacy)
inside the app. It's mirrored here so it's readable directly from the
repo without running the site.

**The short version:** CompressZ processes all files locally in your
browser. We do not have servers that receive your files. We collect no
personal data, run no analytics, and set no cookies. Your files and
their contents are never transmitted to us or any third party.

## 1. Who we are

CompressZ is an open-source, client-side web application for file
compression and OCR. The application is served as a static website
hosted on Cloudflare Pages. Source code is publicly available on
GitHub.

## 2. Data we do NOT collect

- We do **not** collect or store any files you process.
- We do **not** collect names, email addresses, or any personal identifiers.
- We do **not** use cookies for tracking or advertising.
- We do **not** run analytics scripts (no Google Analytics, Mixpanel, or similar).
- We do **not** sell, share, or transfer user files to third parties (anonymous crash diagnostics may be transmitted to Sentry when enabled; see §4).
- We do **not** have a backend server that touches your files.

## 3. How file processing works

All compression, conversion, PDF Suite & Studio operations (splitting, permanent cropping,
watermarking, signing, AcroForm filling, true redaction with 300-DPI raster stream purge,
PDF 2.0 AES-256 R=6 password protection, and corrupt file recovery), two-way Office document conversions,
PDF to Markdown extraction, OCR (printed and English handwriting recognition), Encrypted Vault
(`CZ26` Argon2id + AES-256-GCM / XChaCha20-Poly1305 + optional Reed-Solomon parity & hidden filenames),
multi-file archives with optional `CHECKSUMS.sha256` / `.par2` recovery, and local-AI
operations run entirely inside your browser using WebAssembly, WebCrypto, the Canvas API, and Web platform
APIs. Your files are read from your device into browser memory (RAM), processed locally,
and the output is written back to your device. For large streaming jobs (such as
chunked Vault encryption/decryption or streaming archive downloads when
`showSaveFilePicker` is unavailable), CompressZ also writes temporary output bytes
as scratch files in your browser's Origin Private File System (OPFS, under
`cz-tmp`) so multi-hundred-MB or multi-GB outputs do not overflow RAM. Staged
OPFS files are deleted when cleared, replaced, or when the view unmounts, and
fallback Blob downloads schedule cleanup after 60 seconds. Closing or leaving the
tab before explicit cleanup or that 60-second timer completes can leave scratch
files in OPFS until an abandoned unlocked entry older than 10 minutes is swept
on a later OPFS run—or until you clear site data / storage for this origin in
your browser settings. At no point do your files traverse a network connection to
our infrastructure.

When extracting Markdown from a PDF, document layout analysis, reading order
reconstruction, figure crop generation, and ZIP packaging run entirely client-side.
When using the English handwriting recognition engine, line segmentation and
TrOCR neural inference occur completely within your browser's WebGPU or WASM runtime.
Zero text or visual crop data leaves your device.

You can verify this yourself by opening your browser's Network tab
while using CompressZ — you will see no requests containing your file
data.

## 4. Third-party libraries loaded at runtime

Some processing engines and model weights are loaded from a CDN on
first use and cached by your browser thereafter. Full attribution and
licenses for all of these are in [CREDITS.md](CREDITS.md); the
privacy-relevant summary is:

- **FFmpeg.wasm** — loaded from `esm.sh` and jsDelivr (`cdn.jsdelivr.net`) (video/audio/GIF). `esm.sh` serves
  the package wrapper and utilities; jsDelivr (`cdn.jsdelivr.net`) serves the core scripts, worker, and WebAssembly binaries.
  No file data is sent to either host.
- **Mediabunny** — loaded from `esm.sh` only when the browser supports
  WebCodecs and the requested output codec configuration is encodable
  (video fast path). It demuxes and muxes media in-memory; no file data is
  sent to esm.sh.
- **PDF.js** — loaded from jsDelivr (`cdn.jsdelivr.net`) (PDF rendering).
- **pdf-lib** — loaded from `cdn.jsdelivr.net` (PDF generation).
- **Tesseract.js** — loaded from `cdn.jsdelivr.net` (runtime/worker/WASM verified via SRI & SHA-256) and
  `tessdata.projectnaptha.com` (trained language data).
- **Self-hosted Rust AI Engine (`compressz_ai_classify.wasm`, `compressz_ai_ocr.wasm`, `compressz_ai_vision.wasm`)** —
  compiled directly into `'self'` `/wasm/*` using Hugging Face `Candle` (Safetensors), `RTen` (pure-Rust ONNX),
  and `tokenizers`, running inside an isolated same-origin Web Worker. Commit-pinned model weights
  (`onnx-community/mobilenet_v2_1.0_224`, `google/vit-base-patch16-224`, `Xenova/trocr-small-handwritten`,
  `PaddlePaddle/PP-OCRv5_mobile_det_onnx`, `PaddlePaddle/en_PP-OCRv5_mobile_rec_onnx`,
  `PaddlePaddle/PP-OCRv5_mobile_rec_onnx`, and `monkt/paddleocr-onnx` PP-OCRv5 dictionaries) are fetched directly from
  `huggingface.co` (following Hugging Face LFS CDN redirects on `cdn-lfs*.huggingface.co`, `*.cdn.hf.co`,
  and `cas-bridge.xethub.hf.co`) only on demand and verified against hardcoded SHA-256 checksums before loading.
  Zero pickle weights are ever fetched, and nothing is uploaded.
- **mammoth.js** and **html2canvas** — loaded from jsDelivr (`cdn.jsdelivr.net`) with browser-enforced SRI
  (`Word` / `HTML → PDF` conversion).
- **heic2any** — loaded from `esm.sh` only when a HEIC/HEIF file can't
  be decoded natively.
- **Self-hosted Rust AV1 & AVIF Engine (`compressz_av1[_simd].wasm.gz`)** — the Rust WASM encoder (`rav1e`, BSD-2-Clause, and `avif-serialize`, BSD-3-Clause) is served directly from `'self'` `/wasm/` and verified by SHA-256 before instantiation. AVIF stills encode in-worker with zero CDN requests. When AV1 video is requested and neither WebCodecs AV1 nor an FFmpeg AV1 encoder is available, the isolated worker (`av1VideoWorker.ts`) encodes frames to AV1 OBU packets locally and `av1WasmVideo.ts` muxes the MP4/WebM container on the main thread via Mediabunny (lazy-loaded from `esm.sh` when not already cached). All pixels and frames stay in this tab; nothing is uploaded.
- **@jsquash/avif** — loaded from `esm.sh` only when AVIF output is requested
  in a browser without native Canvas AVIF encoding and `compressz_av1.wasm` is unavailable. Image pixels stay in this
  tab; nothing is uploaded.
- **@jsquash/jpeg** and **@jsquash/webp** — loaded from `esm.sh` only when the
  browser's own canvas encoder cannot produce bytes (some virtualized/restricted
  WebKit sessions can draw to a canvas but not read it back) or when MozJPEG
  encoding is explicitly selected. The already-decoded pixels are handed to the
  WASM encoder inside this tab; nothing is uploaded.
- **@jsquash/jxl** — loaded from `esm.sh` inside a same-origin module worker only
  when encoding or decoding JPEG XL (`.jxl`) images. Image pixels stay in this
  tab; nothing is uploaded.
- **@jsquash/oxipng** — self-hosted pure-Rust PNG optimizer (`compressz_codecs.wasm`) runs locally first; loaded from `esm.sh` only as a fallback if self-hosted WASM is unavailable. PNG bytes stay in this tab; nothing is uploaded.
- **utif** — self-hosted pure-Rust TIFF codec (`compressz_codecs.wasm`) runs locally first; loaded from `esm.sh` only as a fallback if self-hosted WASM is unavailable. Image data stays in this tab; nothing is uploaded.
- **upng-js** — self-hosted pure-Rust quantized PNG/APNG codec (`compressz_codecs.wasm`) runs locally first; loaded from `esm.sh` only as a fallback if self-hosted WASM is unavailable. Image data stays in this tab; nothing is uploaded.
- **zxing-wasm** — loaded from `cdn.jsdelivr.net` (WASM binary digest-verified before execution) only when generating QR/1D/2D
  barcodes or scanning barcodes from an image when native `BarcodeDetector` is
  unavailable. All image pixels and payloads stay in this tab; nothing is uploaded.
- **QPDF WASM** — loaded from `cdn.jsdelivr.net` (SHA-256 verified) for AES-256 PDF encryption,
  password removal and deep cross-reference repair in PDF Suite. The PDF bytes
  are processed inside the WebAssembly module in this tab; nothing is uploaded.
- **Noto Sans (OCR text layer)** — the Unicode font embedded into searchable
  PDFs is fetched from `cdn.jsdelivr.net` on the first OCR run. Only the font
  file is downloaded; OCR text and page images stay in this tab.
- **7z-wasm** — loaded from `cdn.jsdelivr.net` inside a same-origin module
  worker only when creating or extracting `.7z` archives. Its WebAssembly binary
  (`7zz.wasm`) is cached in browser `CacheStorage` under `compressz-engines-v1`
  (alongside QPDF WASM) and can be removed anytime by clearing site data /
  storage for this origin in your browser settings. All compression and
  extraction run locally inside browser WebAssembly memory; nothing is uploaded.

These CDN requests are for static assets (JavaScript, WebAssembly and
model weights) only. Your file content is never included in these
requests. On Cloudflare Pages deployments, allowlisted asset requests from
those hosts may be delivered same-origin through `/cf-cdn/<host>/<path>`
(`functions/cf-cdn/[[path]].ts`) to preserve COOP/COEP isolation and block
document-capable MIME types; local development servers fetch directly from
the pinned CDN URLs. Standard CDN/edge access logs (IP address, timestamp,
asset requested) may be retained by the hosting/CDN providers per their own
privacy policies.

Google Fonts is used for typography and is loaded from
`fonts.googleapis.com`. Subresource Integrity (`integrity`) is omitted on the
stylesheet link because Google Fonts serves User-Agent-specific CSS rules
rather than a single fixed stylesheet across all browsers (accepted low risk;
mitigated by narrowing `img-src` to `'self' blob: data:` so CSS cannot trigger
external image beacons). This may log your IP address per
[Google's privacy policy](https://policies.google.com/privacy). Heavy
engines are downloaded on first use and cached; there is no full
offline pack yet.

Cross-Origin Opener/Embedder headers (`COOP: same-origin` + `COEP: credentialless`)
enable `SharedArrayBuffer` multithreaded FFmpeg on Chromium and Firefox desktop,
while Safari ignores `credentialless` and cleanly falls back to single-threaded WASM.
Strict-Transport-Security (`max-age=31536000; includeSubDomains`) omits `preload`
intentionally until domain configuration is finalized.

- **Anonymous Error Diagnostics (Sentry)** — to detect crashes, unhandled
  exceptions, and WASM engine failures, anonymous diagnostics are sent to
  `sentry.io`. This is enabled by default. Client-side error payloads strictly
  scrub and exclude user identifiers, filenames, file paths, and document contents.
  Client IP addresses are deleted from the event payload; as with all web requests,
  the ingestion endpoint briefly processes socket transport metadata during the HTTPS handshake.
  Users can opt out anytime in Settings under Privacy & data (persisted locally via `cz-telemetry-opt-out`),
  which stops reporting immediately without requiring a reload. For complete details, see [docs/TELEMETRY_POLICY.md](docs/TELEMETRY_POLICY.md).

For comprehensive technical specifications on each processing engine and on-device AI inference, see:
- [docs/ENGINE_POLICY.md](docs/ENGINE_POLICY.md) — Media, PDF, Office, and Archive engine specifications
- [docs/AI_ENGINE_POLICY.md](docs/AI_ENGINE_POLICY.md) — On-device AI/ML runtime and privacy policy
- [docs/TELEMETRY_POLICY.md](docs/TELEMETRY_POLICY.md) — Complete error reporting and anonymization pipeline

## 5. Local storage

CompressZ stores these keys in your browser's `localStorage`:

- `theme` — your appearance preference: `light`, `dark`, or `system`
  (follow the operating system).
- `cz-color-scheme` — the active color palette: `polished` (emerald),
  `origin` (classic indigo-blue), `lime` (botanical/electric lime),
  `soft-rose` (soft rose; legacy `blood-moon` values migrate automatically),
  `christmas` (temporary seasonal evergreen & snow), `retro` (classic
  workstation / CRT phosphor), or `arcade` (daylight cartridge / midnight
  cabinet).
- `cz-settings-v2` — engine defaults, GPU toggles, appearance/navigation
  preferences (including vertical sidebar layout, side, collapse, hover
  expand, mobile scroll-compact header, and decorative theme effects), the
  Adaptive Resource Guard mode and limits, local-AI options, and whether
  contextual suggestions are enabled.
- `cz-settings-v1` — a legacy settings blob, only read once to migrate an
  older install.
- `cz-recommendations-v1` — the small set of suggestions you have dismissed,
  stored as rule/action ids (no file names).
- `cz-recent-tools` — the route names of tools you opened recently, used for
  the "Pinned & recent" panel on the home page.
- `cz-favourite-tools` — the route names you pinned on the home page.
- `cz-convert-profile` — the last category, target format and quality settings you
  used on the Multi-Format Converter (format names only, never file names).
- `cz-pdfsuite-profile` — the encryption standard, render DPI and permission
  toggles you last picked in PDF Suite.
- `cz-tool-prefs-v1` — your per-tool remembered compression quality, bitrates,
  and preset choices when per-tool quality memory is enabled.
- `cz-workflow-memory-v1` — local counters of your frequently used tools and
  multi-step route pairs, stored only on this device to surface smart shortcuts.
- `cz-telemetry-opt-out` — indicates whether anonymous error diagnostics have been disabled (enabled by default).
- `cz-boot-seen` (`sessionStorage`, per-tab session only) — remembers whether a themed startup intro (`retro`, `arcade`, or `christmas`) has already played during this browser session so it only runs once.

These values never leave your device. Contextual suggestions are evaluated
locally from metadata that is already in the page (file names, byte sizes,
MIME types and the options you picked); the rules have no network access and
never run a model unless you explicitly allow local AI for suggestions. No
file metadata, file contents, or file paths are stored in localStorage. The
home page's "Pinned & recent" panel stores tool route names only.

Model/binary caches (including `CacheStorage` entries such as
`compressz-engines-v1` for QPDF, 7-Zip, Tesseract worker/core, PDF.js worker, and ZXing WASM, and `cz-ai-models-v1`
— plus legacy `transformers-cache` cleared alongside it — for optional commit-pinned,
SHA-256-verified Hugging Face AI models such as `briaai/RMBG-1.4`,
`depth-anything/Depth-Anything-V2-Small-hf`, `Xenova/swin2SR-classical-sr-x2-64`,
`lmz/candle-sam`, and `Xenova/detr-resnet-50` downloadable on demand
from `huggingface.co` / Hugging Face LFS CDNs) and temporary OPFS scratch files
(`cz-tmp`, retained up to 60 seconds after fallback Blob downloads or until
cleared/unmounted, with 10-minute stale sweeps if the tab is closed early) are
managed by your browser's HTTP, `CacheStorage`, OPFS, and IndexedDB storage and
can be removed immediately at any time by clearing site data / storage for this
origin in your browser settings. (Settings → General → Clear Local Cache clears
UI recents, pins, and dismissed hints stored in `localStorage`.)

## 6. Hosting and infrastructure

CompressZ is served from **Cloudflare Pages**. When you access the
website, Cloudflare's servers handle the HTTP request to deliver the
static HTML, CSS, and JavaScript files. Cloudflare may log access
requests (IP address, browser user agent, timestamp) per their
[privacy policy](https://www.cloudflare.com/privacypolicy/). These
logs do not contain your file data.

## 7. Children's privacy

CompressZ does not knowingly collect any information from anyone,
including children under 13. Because we collect no personal data
whatsoever, there is nothing age-specific to disclose.

## 8. Changes to this policy

If we make material changes to this policy, we will update the "Last
updated" date at the top, in both this file and the in-app privacy
page. Because CompressZ collects no contact information, we cannot
notify you directly — please check this page periodically if you are
concerned.

## 9. Contact

If you have questions about this privacy policy or CompressZ's data
practices, please open an issue on our
[GitHub repository](https://github.com/ADJ189/compressz).
