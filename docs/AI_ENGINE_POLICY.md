# AI Engine Policy & Privacy Specification

This document defines CompressZ's policy and technical implementation for client-side Artificial Intelligence (AI) and Machine Learning (ML) inference.

---

## 1. Core Principles

1. **100% Client-Side Local Execution**: All AI/ML models run strictly inside the user's browser runtime. At no time are model inputs (prompts, images, documents, audio) or outputs transmitted to external servers, cloud inference APIs, or third-party platforms.
2. **Deterministic & Stateless**: Model runs do not maintain persistent memory or conversational state across sessions. When an AI task completes, memory buffers are unmapped and garbage-collected.
3. **No Training or Model Telemetry**: User data processed by AI engines is never used for model training, reinforcement learning, fine-tuning, or feedback loops.
4. **Transparent Resource Governance**: AI workloads are strictly throttled and monitored by the Adaptive Resource Guard to prevent device overheating, out-of-memory (OOM) browser crashes, or thread starvation.

---

## 2. Supported AI Frameworks & Runtime Backends

CompressZ runs all AI inference inside memory-safe Rust/WebAssembly engines isolated in a same-origin Web Worker (`aiWorker.ts`):

| Framework | Primary Task | Execution Runtime | Acceleration Scope |
| :--- | :--- | :--- | :--- |
| **Hugging Face Candle + Safetensors** (`compressz-ai-*`) | ViT-Base classification, Depth-Anything-V2, MobileSAM | Rust/WASM (`cpu`, isolated worker) | CPU Rust/WASM + Canvas/RGBA post-processing in Vision Lab |
| **RTen Pure-Rust ONNX + `tokenizers`** | MobileNetV2 q8, TrOCR Handwriting, PaddleOCR PP-OCRv4, RMBG-1.4, Swin2SR, DETR | Rust/WASM (`cpu`, isolated worker) | CPU Rust/WASM + Canvas/RGBA post-processing in Vision Lab |

### 2.1 Honest Backend Reporting Policy
- **Isolated Rust/WASM Neural Inference**: Neural network forward passes execute strictly in self-hosted Rust/WASM (`compressz_ai_classify.wasm`, `compressz_ai_ocr.wasm`, `compressz_ai_vision.wasm`) compiled without `unsafe` FFI leaks or arbitrary Python pickle loaders, and are honestly reported as `"wasm"`.
- **Vision Lab Post-Processing (`webgpuKernels.ts` + `compressz_imaging.wasm`)**: Bounded WGSL WebGPU compute shaders accelerate Vision Lab post-processing stages (alpha matting and depth bokeh) when enabled and supported by hardware, falling back cleanly to CPU Rust/WASM (`compressz_imaging.wasm`) and TypeScript RGBA routines.

---

## 3. Model Weight Acquisition & Caching Policy

1. **On-Demand Fetching**: Model weights are never bundled in initial static assets; they are fetched only when invoked by a user action.
2. **Commit-Pinned & SHA-256 Verified Sources**: Every weight file is pinned to an immutable 40-character Git commit SHA on Hugging Face (`huggingface.co` + LFS CDNs, delivered same-origin via Cloudflare Pages `/cf-cdn/` when active), strictly excludes `pytorch_model.bin` / pickle formats, enforces byte size limits, and checks WebCrypto SHA-256 checksums before loading into Rust/WASM.
3. **Local CacheStorage (`cz-ai-models-v1`)**: Downloaded weights are cached locally under `cz-ai-models-v1` and re-verified against their pinned SHA-256 digest on every cache read before execution.
4. **Cloudflare Pages 25 MiB Limit**: Self-hosted WASM modules are gzipped and checked against Cloudflare Pages' 25 MiB per-file ceiling (`scripts/strip-oversized-assets.mjs`).

---

## 4. Privacy Boundaries

- **Zero Remote Prompts**: CompressZ does not interface with proprietary LLM APIs (OpenAI, Anthropic, Google Cloud AI).
- **Ephemeral Input Buffers**: Decoded RGBA buffers transferred into the AI worker are freed via `cz_free` immediately after each inference call completes.
- **No File Logging**: Weight/shape errors report safe diagnostics via `EngineError(..., "ai")` without exposing filenames or file content.

---

## 5. Memory Management & Lifecycle

- **Concurrency Capping**: The AI engine enforces concurrency bounds via `resourceManager.ts`, allowing at most 1 heavy model execution at a time.
- **Disposal**: Unloading models or cancelling requests terminates the worker (`terminateAiWorker()`) and releases cached Rust model state and WebGPU device buffers.
