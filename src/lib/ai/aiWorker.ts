/**
 * aiWorker.ts — Isolated same-origin module Web Worker hosting Rust/WASM AI engines.
 *
 * Security & memory invariants:
 * - Loads `compressz_ai_classify`, `compressz_ai_ocr`, and `compressz_ai_vision` exclusively
 *   from `'self'` `/wasm/*` with gzip + SHA-256 verification before `WebAssembly.instantiate`.
 * - Fetches model weights exclusively through `fetchVerifiedModelFile` (40-char commit SHA,
 *   redirect host allowlist, size limit, and WebCrypto SHA-256 digest verification).
 * - Explicitly frees every WASM linear-memory allocation (`cz_free`) after copying results.
 */

import {
  createWasmShimImports,
  loadTrustedWasmPair,
} from "../wasm/verifiedWasm";
import type { TrustedWasmUrl } from "../wasm/wasmChecksums";
import { AI_MODEL_MANIFEST, type VerifiedModelFileSpec } from "./modelManifest";
import { fetchVerifiedModelFile } from "./verifiedModelFetch";

interface BaseAiExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  cz_alloc: (len: number) => number;
  cz_free: (ptr: number, len: number) => void;
}

interface ClassifyExports extends BaseAiExports {
  cz_ai_classify_abi_version: () => number;
  cz_ai_classify_init_onnx: (
    onnxPtr: number,
    onnxLen: number,
    cfgPtr: number,
    cfgLen: number,
    outLenPtr: number,
  ) => number;
  cz_ai_classify_init_vit: (
    stPtr: number,
    stLen: number,
    cfgPtr: number,
    cfgLen: number,
    outLenPtr: number,
  ) => number;
  cz_ai_classify_run: (
    rgbaPtr: number,
    srcW: number,
    srcH: number,
    topk: number,
    outLenPtr: number,
  ) => number;
  cz_ai_classify_unload: () => void;
}

interface OcrExports extends BaseAiExports {
  cz_ai_ocr_abi_version: () => number;
  cz_ocr_init_trocr: (
    encPtr: number,
    encLen: number,
    decPtr: number,
    decLen: number,
    tokPtr: number,
    tokLen: number,
    startTokenId: number,
    eosTokenId: number,
    outLenPtr: number,
  ) => number;
  cz_ocr_run_trocr_line: (
    rgbaPtr: number,
    srcW: number,
    srcH: number,
    outLenPtr: number,
  ) => number;
  cz_ocr_init_paddle: (
    detPtr: number,
    detLen: number,
    recPtr: number,
    recLen: number,
    dictPtr: number,
    dictLen: number,
    outLenPtr: number,
  ) => number;
  cz_ocr_run_paddle: (
    rgbaPtr: number,
    srcW: number,
    srcH: number,
    outLenPtr: number,
  ) => number;
  cz_ocr_unload: () => void;
}

interface VisionExports extends BaseAiExports {
  cz_ai_vision_abi_version: () => number;
  cz_vision_init_depth: (stPtr: number, stLen: number, outLenPtr: number) => number;
  cz_vision_run_depth: (
    rgbaPtr: number,
    srcW: number,
    srcH: number,
    outLenPtr: number,
  ) => number;
  cz_vision_init_sam: (stPtr: number, stLen: number, outLenPtr: number) => number;
  cz_vision_run_sam: (
    rgbaPtr: number,
    srcW: number,
    srcH: number,
    ptX: number,
    ptY: number,
    outLenPtr: number,
  ) => number;
  cz_vision_init_onnx: (
    kind: number,
    onnxPtr: number,
    onnxLen: number,
    cfgPtr: number,
    cfgLen: number,
    outLenPtr: number,
  ) => number;
  cz_vision_run_rmbg: (
    rgbaPtr: number,
    srcW: number,
    srcH: number,
    outLenPtr: number,
  ) => number;
  cz_vision_run_upscale: (
    rgbaPtr: number,
    srcW: number,
    srcH: number,
    outLenPtr: number,
  ) => number;
  cz_vision_run_privacy: (
    rgbaPtr: number,
    srcW: number,
    srcH: number,
    threshold: number,
    outLenPtr: number,
  ) => number;
  cz_vision_unload: () => void;
}

let classifyMod: ClassifyExports | null = null;
let classifyModPromise: Promise<ClassifyExports> | null = null;
const classifyInitByMod = new WeakMap<ClassifyExports, string>();

let ocrMod: OcrExports | null = null;
let ocrModPromise: Promise<OcrExports> | null = null;
const trocrInitMods = new WeakSet<OcrExports>();
const paddleInitByMod = new WeakMap<OcrExports, string>();

let visionMod: VisionExports | null = null;
let visionModPromise: Promise<VisionExports> | null = null;
const visionInitByMod = new WeakMap<VisionExports, Set<string>>();

function copyToWasm(exp: BaseAiExports, bytes: Uint8Array): [number, number] {
  if (bytes.byteLength === 0) return [0, 0];
  const ptr = exp.cz_alloc(bytes.byteLength);
  if (!ptr) throw new Error("WASM linear memory allocation failed.");
  try {
    new Uint8Array(exp.memory.buffer, ptr, bytes.byteLength).set(bytes);
  } catch (err) {
    try {
      exp.cz_free(ptr, bytes.byteLength);
    } catch {
      /* ignore free error */
    }
    throw err;
  }
  return [ptr, bytes.byteLength];
}

function withOutLen(exp: BaseAiExports, fn: (outLenPtr: number) => number): Uint8Array {
  const outLenPtr = exp.cz_alloc(4);
  if (!outLenPtr) throw new Error("WASM outLen allocation failed.");
  let outPtr = 0;
  let outLen = 0;
  try {
    outPtr = fn(outLenPtr);
    outLen = new DataView(exp.memory.buffer, outLenPtr, 4).getUint32(0, true);
    const memLen = exp.memory.buffer.byteLength;
    if (!outPtr || outLen === 0 || outPtr < 0 || outPtr + outLen > memLen) {
      throw new Error("Rust AI WASM returned an invalid or out-of-bounds status buffer.");
    }
    const view = new Uint8Array(exp.memory.buffer, outPtr, outLen);
    const status = view[0];
    const payload = view.slice(1);
    if (status !== 0) {
      throw new Error(new TextDecoder().decode(payload) || "Rust AI WASM execution failed.");
    }
    return payload;
  } finally {
    exp.cz_free(outLenPtr, 4);
    if (outPtr > 0 && outLen > 0 && outPtr + outLen <= exp.memory.buffer.byteLength) {
      exp.cz_free(outPtr, outLen);
    }
  }
}

async function withWasmBuffers<T>(
  exp: BaseAiExports,
  buffers: readonly Uint8Array[],
  fn: (allocs: Array<[number, number]>) => T,
): Promise<T> {
  const allocs: Array<[number, number]> = [];
  try {
    for (const buf of buffers) {
      allocs.push(copyToWasm(exp, buf));
    }
    return fn(allocs);
  } finally {
    for (const [ptr, len] of allocs) {
      if (ptr && len > 0) exp.cz_free(ptr, len);
    }
  }
}

async function runRgbaInWasm(
  exp: BaseAiExports,
  rgbaBuf: ArrayBuffer,
  fn: (ptr: number, outLenPtr: number) => number,
): Promise<Uint8Array> {
  const rgba = new Uint8Array(rgbaBuf);
  return withWasmBuffers(exp, [rgba], ([[pImg]]) =>
    withOutLen(exp, (outLen) => fn(pImg, outLen)),
  );
}

async function runRgbaJsonInWasm(
  exp: BaseAiExports,
  rgbaBuf: ArrayBuffer,
  fn: (ptr: number, outLenPtr: number) => number,
): Promise<{ result: unknown }> {
  const jsonBytes = await runRgbaInWasm(exp, rgbaBuf, fn);
  return { result: JSON.parse(new TextDecoder().decode(jsonBytes)) };
}

function unpackImageBufferResult(out: Uint8Array): {
  result: { buffer: ArrayBuffer; width: number; height: number };
  transfer: Transferable[];
} {
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const w = dv.getUint32(0, true);
  const h = dv.getUint32(4, true);
  const data = out.slice(8);
  return { result: { buffer: data.buffer, width: w, height: h }, transfer: [data.buffer] };
}

async function loadAiModule<T extends BaseAiExports>(
  simdUrl: TrustedWasmUrl,
  baseUrl: TrustedWasmUrl,
  getAbi: (mod: T) => number,
  moduleName: string,
): Promise<T> {
  const loaded = await loadTrustedWasmPair<T>(simdUrl, baseUrl, {
    gzip: true,
    maxBytes: 16 * 1024 * 1024,
    imports: createWasmShimImports,
  });
  if (!loaded || getAbi(loaded) !== 1) {
    throw new Error(`Failed to load verified ${moduleName} WASM module.`);
  }
  return loaded;
}

async function getClassifyMod(): Promise<ClassifyExports> {
  if (classifyMod) return classifyMod;
  if (!classifyModPromise) {
    classifyModPromise = loadAiModule<ClassifyExports>(
      "/wasm/compressz_ai_classify_simd.wasm.gz",
      "/wasm/compressz_ai_classify.wasm.gz",
      (m) => m.cz_ai_classify_abi_version(),
      "compressz_ai_classify",
    )
      .then((mod) => {
        classifyMod = mod;
        return mod;
      })
      .catch((err) => {
        classifyModPromise = null;
        throw err;
      });
  }
  return classifyModPromise;
}

async function getOcrMod(): Promise<OcrExports> {
  if (ocrMod) return ocrMod;
  if (!ocrModPromise) {
    ocrModPromise = loadAiModule<OcrExports>(
      "/wasm/compressz_ai_ocr_simd.wasm.gz",
      "/wasm/compressz_ai_ocr.wasm.gz",
      (m) => m.cz_ai_ocr_abi_version(),
      "compressz_ai_ocr",
    )
      .then((mod) => {
        ocrMod = mod;
        return mod;
      })
      .catch((err) => {
        ocrModPromise = null;
        throw err;
      });
  }
  return ocrModPromise;
}

async function getVisionMod(): Promise<VisionExports> {
  if (visionMod) return visionMod;
  if (!visionModPromise) {
    visionModPromise = loadAiModule<VisionExports>(
      "/wasm/compressz_ai_vision_simd.wasm.gz",
      "/wasm/compressz_ai_vision.wasm.gz",
      (m) => m.cz_ai_vision_abi_version(),
      "compressz_ai_vision",
    )
      .then((mod) => {
        visionMod = mod;
        return mod;
      })
      .catch((err) => {
        visionModPromise = null;
        throw err;
      });
  }
  return visionModPromise;
}

async function ensureVisionInit(
  mod: VisionExports,
  key: string,
  reqId: string,
  manifestKey: keyof typeof AI_MODEL_MANIFEST,
  label: string,
  initFn: (allocs: Array<[number, number]>, outLen: number) => number,
): Promise<void> {
  let initSet = visionInitByMod.get(mod);
  if (initSet?.has(key)) return;
  const files = await fetchSpecFiles(reqId, AI_MODEL_MANIFEST[manifestKey].files, label);
  await withWasmBuffers(mod, files, (allocs) =>
    withOutLen(mod, (outLen) => initFn(allocs, outLen)),
  );
  initSet = visionInitByMod.get(mod);
  if (!initSet) {
    initSet = new Set<string>();
    visionInitByMod.set(mod, initSet);
  }
  initSet.add(key);
}

async function runVisionImageOp(
  key: string,
  reqId: string,
  manifestKey: keyof typeof AI_MODEL_MANIFEST,
  label: string,
  rgbaBuf: ArrayBuffer,
  initFn: (mod: VisionExports, allocs: Array<[number, number]>, outLen: number) => number,
  runFn: (mod: VisionExports, pImg: number, outLen: number) => number,
): Promise<{ result: { buffer: ArrayBuffer; width: number; height: number }; transfer: Transferable[] }> {
  const mod = await getVisionMod();
  await ensureVisionInit(mod, key, reqId, manifestKey, label, (allocs, outLen) =>
    initFn(mod, allocs, outLen),
  );
  postWorkerProgress(reqId, 100, `Running ${label}...`, "inference");
  const out = await runRgbaInWasm(mod, rgbaBuf, (pImg, outLen) => runFn(mod, pImg, outLen));
  return unpackImageBufferResult(out);
}

async function fetchSpecFiles(
  reqId: string,
  files: readonly VerifiedModelFileSpec[],
  label: string,
  progressState?: { completedBytes: number; totalBytes: number },
): Promise<Uint8Array<ArrayBuffer>[]> {
  const out: Uint8Array<ArrayBuffer>[] = [];
  const totalBytes = progressState?.totalBytes ?? (files.reduce((s, f) => s + f.bytes, 0) || 1);
  let completedBytes = progressState?.completedBytes ?? 0;

  for (const file of files) {
    const bytes = await fetchVerifiedModelFile(file, {
      onProgress: (loaded) => {
        const pct = Math.min(99, Math.round(((completedBytes + loaded) / totalBytes) * 100));
        postWorkerProgress(reqId, pct, `Downloading ${label} (${file.path})...`);
      },
    });
    completedBytes += file.bytes;
    if (progressState) progressState.completedBytes = completedBytes;
    out.push(bytes);
  }
  return out;
}

function postWorkerProgress(
  id: string,
  pct: number,
  note: string,
  phase: "download" | "inference" = "download",
): void {
  if (typeof self !== "undefined" && typeof self.postMessage === "function") {
    self.postMessage({ type: "progress", id, pct, note, phase });
  }
}

export type AiWorkerRequest =
  | { id: string; op: "classify"; tier: "efficient" | "powerful"; rgba: ArrayBuffer; width: number; height: number; topk: number }
  | { id: string; op: "trocr-line"; rgba: ArrayBuffer; width: number; height: number }
  | { id: string; op: "paddle-ocr"; language: "eng" | "chi"; rgba: ArrayBuffer; width: number; height: number }
  | { id: string; op: "vision-depth"; rgba: ArrayBuffer; width: number; height: number }
  | { id: string; op: "vision-sam"; rgba: ArrayBuffer; width: number; height: number; pointX: number; pointY: number }
  | { id: string; op: "vision-rmbg"; rgba: ArrayBuffer; width: number; height: number }
  | { id: string; op: "vision-upscale"; rgba: ArrayBuffer; width: number; height: number }
  | { id: string; op: "vision-privacy"; rgba: ArrayBuffer; width: number; height: number; threshold: number }
  | { id: string; op: "unload-all" };

async function handleRequest(req: AiWorkerRequest): Promise<{ result: unknown; transfer?: Transferable[] }> {
  switch (req.op) {
    case "unload-all": {
      if (classifyMod) {
        classifyMod.cz_ai_classify_unload();
        classifyInitByMod.delete(classifyMod);
      }
      if (ocrMod) {
        ocrMod.cz_ocr_unload();
        trocrInitMods.delete(ocrMod);
        paddleInitByMod.delete(ocrMod);
      }
      if (visionMod) {
        visionMod.cz_vision_unload();
        visionInitByMod.get(visionMod)?.clear();
      }
      return { result: { ok: true } };
    }

    case "classify": {
      const mod = await getClassifyMod();
      if (classifyInitByMod.get(mod) !== req.tier) {
        const isEfficient = req.tier === "efficient";
        const [cfgBytes, modelBytes] = await fetchSpecFiles(
          req.id,
          AI_MODEL_MANIFEST[isEfficient ? "classify-efficient" : "classify-powerful"].files,
          isEfficient ? "MobileNetV2 (WASM)" : "ViT-Base (Candle Safetensors)",
        );
        await withWasmBuffers(mod, [modelBytes, cfgBytes], ([[pModel, lModel], [pCfg, lCfg]]) =>
          withOutLen(mod, (outLen) =>
            isEfficient
              ? mod.cz_ai_classify_init_onnx(pModel, lModel, pCfg, lCfg, outLen)
              : mod.cz_ai_classify_init_vit(pModel, lModel, pCfg, lCfg, outLen),
          ),
        );
        classifyInitByMod.set(mod, req.tier);
      }

      postWorkerProgress(req.id, 100, "Running image classification...", "inference");
      return runRgbaJsonInWasm(mod, req.rgba, (pImg, outLen) =>
        mod.cz_ai_classify_run(pImg, req.width, req.height, req.topk, outLen),
      );
    }

    case "trocr-line": {
      const mod = await getOcrMod();
      if (!trocrInitMods.has(mod)) {
        const [cfgBytes, tokBytes, encBytes, decBytes] = await fetchSpecFiles(
          req.id,
          AI_MODEL_MANIFEST["ocr-handwriting"].files,
          "TrOCR Handwriting",
        );
        let startTok = 2;
        let eosTok = 2;
        try {
          const cfg = JSON.parse(new TextDecoder().decode(cfgBytes)) as {
            decoder?: { decoder_start_token_id?: number; eos_token_id?: number };
            decoder_start_token_id?: number;
            eos_token_id?: number;
          };
          startTok = cfg.decoder?.decoder_start_token_id ?? cfg.decoder_start_token_id ?? 2;
          eosTok = cfg.decoder?.eos_token_id ?? cfg.eos_token_id ?? 2;
        } catch {
          /* defaults 2, 2 */
        }
        await withWasmBuffers(mod, [encBytes, decBytes, tokBytes], ([[pEnc, lEnc], [pDec, lDec], [pTok, lTok]]) =>
          withOutLen(mod, (outLen) =>
            mod.cz_ocr_init_trocr(pEnc, lEnc, pDec, lDec, pTok, lTok, startTok, eosTok, outLen),
          ),
        );
        trocrInitMods.add(mod);
      }

      postWorkerProgress(req.id, 100, "Recognizing handwriting line...", "inference");
      const textBytes = await runRgbaInWasm(mod, req.rgba, (pImg, outLen) =>
        mod.cz_ocr_run_trocr_line(pImg, req.width, req.height, outLen),
      );
      return { result: new TextDecoder().decode(textBytes) };
    }

    case "paddle-ocr": {
      const mod = await getOcrMod();
      if (paddleInitByMod.get(mod) !== req.language) {
        const detSpec = AI_MODEL_MANIFEST["ocr-paddle-det"].files;
        const recSpec =
          req.language === "chi"
            ? AI_MODEL_MANIFEST["ocr-paddle-rec-ch"].files
            : AI_MODEL_MANIFEST["ocr-paddle-rec-en"].files;
        const dictSpec =
          req.language === "chi"
            ? AI_MODEL_MANIFEST["ocr-paddle-dict-ch"].files
            : AI_MODEL_MANIFEST["ocr-paddle-dict-en"].files;
        const progressState = {
          completedBytes: 0,
          totalBytes:
            [...detSpec, ...recSpec, ...dictSpec].reduce((s, f) => s + f.bytes, 0) || 1,
        };

        const [detBytes] = await fetchSpecFiles(
          req.id,
          detSpec,
          "PaddleOCR PP-OCRv5 Det",
          progressState,
        );
        const [recBytes] = await fetchSpecFiles(
          req.id,
          recSpec,
          "PaddleOCR PP-OCRv5 Rec",
          progressState,
        );
        const [dictBytes] = await fetchSpecFiles(
          req.id,
          dictSpec,
          "PaddleOCR Dict",
          progressState,
        );

        await withWasmBuffers(mod, [detBytes, recBytes, dictBytes], ([[pDet, lDet], [pRec, lRec], [pDict, lDict]]) =>
          withOutLen(mod, (outLen) =>
            mod.cz_ocr_init_paddle(pDet, lDet, pRec, lRec, pDict, lDict, outLen),
          ),
        );
        paddleInitByMod.set(mod, req.language);
      }

      postWorkerProgress(req.id, 100, "Running PaddleOCR PP-OCRv5...", "inference");
      return runRgbaJsonInWasm(mod, req.rgba, (pImg, outLen) =>
        mod.cz_ocr_run_paddle(pImg, req.width, req.height, outLen),
      );
    }

    case "vision-depth":
      return runVisionImageOp(
        "depth",
        req.id,
        "vision-depth",
        "Depth-Anything-V2",
        req.rgba,
        (mod, [[pSt, lSt]], outLen) => mod.cz_vision_init_depth(pSt, lSt, outLen),
        (mod, pImg, outLen) => mod.cz_vision_run_depth(pImg, req.width, req.height, outLen),
      );

    case "vision-sam":
      return runVisionImageOp(
        "sam",
        req.id,
        "vision-sam",
        "MobileSAM",
        req.rgba,
        (mod, [[pSt, lSt]], outLen) => mod.cz_vision_init_sam(pSt, lSt, outLen),
        (mod, pImg, outLen) =>
          mod.cz_vision_run_sam(pImg, req.width, req.height, req.pointX, req.pointY, outLen),
      );

    case "vision-rmbg":
      return runVisionImageOp(
        "rmbg",
        req.id,
        "vision-rmbg",
        "RMBG-1.4",
        req.rgba,
        (mod, [[pOnnx, lOnnx]], outLen) => mod.cz_vision_init_onnx(0, pOnnx, lOnnx, 0, 0, outLen),
        (mod, pImg, outLen) => mod.cz_vision_run_rmbg(pImg, req.width, req.height, outLen),
      );

    case "vision-upscale":
      return runVisionImageOp(
        "upscale",
        req.id,
        "vision-upscale",
        "Swin2SR 2x",
        req.rgba,
        (mod, [[pOnnx, lOnnx]], outLen) => mod.cz_vision_init_onnx(1, pOnnx, lOnnx, 0, 0, outLen),
        (mod, pImg, outLen) => mod.cz_vision_run_upscale(pImg, req.width, req.height, outLen),
      );

    case "vision-privacy": {
      const mod = await getVisionMod();
      await ensureVisionInit(mod, "privacy", req.id, "vision-privacy", "DETR Privacy Detector", (allocs, outLen) => {
        const [[pCfg, lCfg], [pOnnx, lOnnx]] = allocs;
        return mod.cz_vision_init_onnx(2, pOnnx, lOnnx, pCfg, lCfg, outLen);
      });
      postWorkerProgress(req.id, 100, "Running DETR privacy detection...", "inference");
      return runRgbaJsonInWasm(mod, req.rgba, (pImg, outLen) =>
        mod.cz_vision_run_privacy(pImg, req.width, req.height, req.threshold, outLen),
      );
    }
  }
}

if (
  typeof self !== "undefined" &&
  typeof (self as unknown as { document?: unknown }).document === "undefined"
) {
  self.onmessage = async (ev: MessageEvent<AiWorkerRequest>) => {
    if (ev.origin === "null") return;
    if (ev.origin !== "") {
      if (ev.origin !== self.location?.origin) return;
    }
    const req = ev.data;
    if (!req || typeof req !== "object" || req.id === undefined) {
      return;
    }
    try {
      const { result, transfer } = await handleRequest(req);
      self.postMessage(
        { type: "result", id: req.id, ok: true, result },
        transfer ? { transfer } : undefined,
      );
    } catch (err) {
      self.postMessage({
        type: "result",
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}
