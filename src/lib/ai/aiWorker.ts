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
let classifyInitKey: string | null = null;

let ocrMod: OcrExports | null = null;
let trocrInitDone = false;
let paddleInitKey: string | null = null;

let visionMod: VisionExports | null = null;
const visionInitKeys = new Set<string>();

function copyToWasm(exp: BaseAiExports, bytes: Uint8Array): [number, number] {
  if (bytes.byteLength === 0) return [0, 0];
  const ptr = exp.cz_alloc(bytes.byteLength);
  if (!ptr) throw new Error("WASM linear memory allocation failed.");
  new Uint8Array(exp.memory.buffer, ptr, bytes.byteLength).set(bytes);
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
    if (!outPtr || outLen === 0) {
      throw new Error("Rust AI WASM returned an empty status buffer.");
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
    if (outPtr && outLen > 0) {
      exp.cz_free(outPtr, outLen);
    }
  }
}

async function getClassifyMod(): Promise<ClassifyExports> {
  if (classifyMod) return classifyMod;
  const loaded = await loadTrustedWasmPair<ClassifyExports>(
    "/wasm/compressz_ai_classify_simd.wasm.gz",
    "/wasm/compressz_ai_classify.wasm.gz",
    { gzip: true, maxBytes: 16 * 1024 * 1024, imports: createWasmShimImports },
  );
  if (!loaded || loaded.cz_ai_classify_abi_version() !== 1) {
    throw new Error("Failed to load verified compressz_ai_classify WASM module.");
  }
  classifyMod = loaded;
  return loaded;
}

async function getOcrMod(): Promise<OcrExports> {
  if (ocrMod) return ocrMod;
  const loaded = await loadTrustedWasmPair<OcrExports>(
    "/wasm/compressz_ai_ocr_simd.wasm.gz",
    "/wasm/compressz_ai_ocr.wasm.gz",
    { gzip: true, maxBytes: 16 * 1024 * 1024, imports: createWasmShimImports },
  );
  if (!loaded || loaded.cz_ai_ocr_abi_version() !== 1) {
    throw new Error("Failed to load verified compressz_ai_ocr WASM module.");
  }
  ocrMod = loaded;
  return loaded;
}

async function getVisionMod(): Promise<VisionExports> {
  if (visionMod) return visionMod;
  const loaded = await loadTrustedWasmPair<VisionExports>(
    "/wasm/compressz_ai_vision_simd.wasm.gz",
    "/wasm/compressz_ai_vision.wasm.gz",
    { gzip: true, maxBytes: 16 * 1024 * 1024, imports: createWasmShimImports },
  );
  if (!loaded || loaded.cz_ai_vision_abi_version() !== 1) {
    throw new Error("Failed to load verified compressz_ai_vision WASM module.");
  }
  visionMod = loaded;
  return loaded;
}

async function fetchSpecFiles(
  reqId: string,
  files: readonly VerifiedModelFileSpec[],
  label: string,
): Promise<Uint8Array<ArrayBuffer>[]> {
  const out: Uint8Array<ArrayBuffer>[] = [];
  const totalBytes = files.reduce((s, f) => s + f.bytes, 0) || 1;
  let completedBytes = 0;

  for (const file of files) {
    const bytes = await fetchVerifiedModelFile(file, {
      onProgress: (loaded) => {
        const pct = Math.min(99, Math.round(((completedBytes + loaded) / totalBytes) * 100));
        postWorkerProgress(reqId, pct, `Downloading ${label} (${file.path})...`);
      },
    });
    completedBytes += file.bytes;
    out.push(bytes);
  }
  return out;
}

function postWorkerProgress(id: string, pct: number, note: string): void {
  if (typeof self !== "undefined" && typeof self.postMessage === "function") {
    self.postMessage({ type: "progress", id, pct, note });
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
      classifyMod?.cz_ai_classify_unload();
      classifyInitKey = null;
      ocrMod?.cz_ocr_unload();
      trocrInitDone = false;
      paddleInitKey = null;
      visionMod?.cz_vision_unload();
      visionInitKeys.clear();
      return { result: { ok: true } };
    }

    case "classify": {
      const mod = await getClassifyMod();
      if (classifyInitKey !== req.tier) {
        if (req.tier === "efficient") {
          const [cfgBytes, onnxBytes] = await fetchSpecFiles(
            req.id,
            AI_MODEL_MANIFEST["classify-efficient"].files,
            "MobileNetV2 (WASM)",
          );
          const [pOnnx, lOnnx] = copyToWasm(mod, onnxBytes);
          const [pCfg, lCfg] = copyToWasm(mod, cfgBytes);
          try {
            withOutLen(mod, (outLen) =>
              mod.cz_ai_classify_init_onnx(pOnnx, lOnnx, pCfg, lCfg, outLen),
            );
          } finally {
            mod.cz_free(pOnnx, lOnnx);
            mod.cz_free(pCfg, lCfg);
          }
        } else {
          const [cfgBytes, stBytes] = await fetchSpecFiles(
            req.id,
            AI_MODEL_MANIFEST["classify-powerful"].files,
            "ViT-Base (Candle Safetensors)",
          );
          const [pSt, lSt] = copyToWasm(mod, stBytes);
          const [pCfg, lCfg] = copyToWasm(mod, cfgBytes);
          try {
            withOutLen(mod, (outLen) =>
              mod.cz_ai_classify_init_vit(pSt, lSt, pCfg, lCfg, outLen),
            );
          } finally {
            mod.cz_free(pSt, lSt);
            mod.cz_free(pCfg, lCfg);
          }
        }
        classifyInitKey = req.tier;
      }

      const rgba = new Uint8Array(req.rgba);
      const [pImg, lImg] = copyToWasm(mod, rgba);
      try {
        const jsonBytes = withOutLen(mod, (outLen) =>
          mod.cz_ai_classify_run(pImg, req.width, req.height, req.topk, outLen),
        );
        return { result: JSON.parse(new TextDecoder().decode(jsonBytes)) };
      } finally {
        mod.cz_free(pImg, lImg);
      }
    }

    case "trocr-line": {
      const mod = await getOcrMod();
      if (!trocrInitDone) {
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
        const [pEnc, lEnc] = copyToWasm(mod, encBytes);
        const [pDec, lDec] = copyToWasm(mod, decBytes);
        const [pTok, lTok] = copyToWasm(mod, tokBytes);
        try {
          withOutLen(mod, (outLen) =>
            mod.cz_ocr_init_trocr(pEnc, lEnc, pDec, lDec, pTok, lTok, startTok, eosTok, outLen),
          );
        } finally {
          mod.cz_free(pEnc, lEnc);
          mod.cz_free(pDec, lDec);
          mod.cz_free(pTok, lTok);
        }
        trocrInitDone = true;
      }

      const rgba = new Uint8Array(req.rgba);
      const [pImg, lImg] = copyToWasm(mod, rgba);
      try {
        const textBytes = withOutLen(mod, (outLen) =>
          mod.cz_ocr_run_trocr_line(pImg, req.width, req.height, outLen),
        );
        return { result: new TextDecoder().decode(textBytes) };
      } finally {
        mod.cz_free(pImg, lImg);
      }
    }

    case "paddle-ocr": {
      const mod = await getOcrMod();
      if (paddleInitKey !== req.language) {
        const recSpec =
          req.language === "chi"
            ? AI_MODEL_MANIFEST["ocr-paddle-rec-ch"].files
            : AI_MODEL_MANIFEST["ocr-paddle-rec-en"].files;
        const dictSpec =
          req.language === "chi"
            ? AI_MODEL_MANIFEST["ocr-paddle-dict-ch"].files
            : AI_MODEL_MANIFEST["ocr-paddle-dict-en"].files;

        const [detBytes] = await fetchSpecFiles(
          req.id,
          AI_MODEL_MANIFEST["ocr-paddle-det"].files,
          "PaddleOCR PP-OCRv4 Det",
        );
        const [recBytes] = await fetchSpecFiles(req.id, recSpec, "PaddleOCR PP-OCRv4 Rec");
        const [dictBytes] = await fetchSpecFiles(req.id, dictSpec, "PaddleOCR Dict");

        const [pDet, lDet] = copyToWasm(mod, detBytes);
        const [pRec, lRec] = copyToWasm(mod, recBytes);
        const [pDict, lDict] = copyToWasm(mod, dictBytes);
        try {
          withOutLen(mod, (outLen) =>
            mod.cz_ocr_init_paddle(pDet, lDet, pRec, lRec, pDict, lDict, outLen),
          );
        } finally {
          mod.cz_free(pDet, lDet);
          mod.cz_free(pRec, lRec);
          mod.cz_free(pDict, lDict);
        }
        paddleInitKey = req.language;
      }

      const rgba = new Uint8Array(req.rgba);
      const [pImg, lImg] = copyToWasm(mod, rgba);
      try {
        const jsonBytes = withOutLen(mod, (outLen) =>
          mod.cz_ocr_run_paddle(pImg, req.width, req.height, outLen),
        );
        return { result: JSON.parse(new TextDecoder().decode(jsonBytes)) };
      } finally {
        mod.cz_free(pImg, lImg);
      }
    }

    case "vision-depth": {
      const mod = await getVisionMod();
      if (!visionInitKeys.has("depth")) {
        const [stBytes] = await fetchSpecFiles(
          req.id,
          AI_MODEL_MANIFEST["vision-depth"].files,
          "Depth-Anything-V2",
        );
        const [pSt, lSt] = copyToWasm(mod, stBytes);
        try {
          withOutLen(mod, (outLen) => mod.cz_vision_init_depth(pSt, lSt, outLen));
        } finally {
          mod.cz_free(pSt, lSt);
        }
        visionInitKeys.add("depth");
      }
      const rgba = new Uint8Array(req.rgba);
      const [pImg, lImg] = copyToWasm(mod, rgba);
      try {
        const out = withOutLen(mod, (outLen) =>
          mod.cz_vision_run_depth(pImg, req.width, req.height, outLen),
        );
        const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
        const w = dv.getUint32(0, true);
        const h = dv.getUint32(4, true);
        const data = out.slice(8);
        return { result: { buffer: data.buffer, width: w, height: h }, transfer: [data.buffer] };
      } finally {
        mod.cz_free(pImg, lImg);
      }
    }

    case "vision-sam": {
      const mod = await getVisionMod();
      if (!visionInitKeys.has("sam")) {
        const [stBytes] = await fetchSpecFiles(
          req.id,
          AI_MODEL_MANIFEST["vision-sam"].files,
          "MobileSAM",
        );
        const [pSt, lSt] = copyToWasm(mod, stBytes);
        try {
          withOutLen(mod, (outLen) => mod.cz_vision_init_sam(pSt, lSt, outLen));
        } finally {
          mod.cz_free(pSt, lSt);
        }
        visionInitKeys.add("sam");
      }
      const rgba = new Uint8Array(req.rgba);
      const [pImg, lImg] = copyToWasm(mod, rgba);
      try {
        const out = withOutLen(mod, (outLen) =>
          mod.cz_vision_run_sam(pImg, req.width, req.height, req.pointX, req.pointY, outLen),
        );
        const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
        const w = dv.getUint32(0, true);
        const h = dv.getUint32(4, true);
        const data = out.slice(8);
        return { result: { buffer: data.buffer, width: w, height: h }, transfer: [data.buffer] };
      } finally {
        mod.cz_free(pImg, lImg);
      }
    }

    case "vision-rmbg": {
      const mod = await getVisionMod();
      if (!visionInitKeys.has("rmbg")) {
        const [onnxBytes] = await fetchSpecFiles(
          req.id,
          AI_MODEL_MANIFEST["vision-rmbg"].files,
          "RMBG-1.4",
        );
        const [pOnnx, lOnnx] = copyToWasm(mod, onnxBytes);
        try {
          withOutLen(mod, (outLen) => mod.cz_vision_init_onnx(0, pOnnx, lOnnx, 0, 0, outLen));
        } finally {
          mod.cz_free(pOnnx, lOnnx);
        }
        visionInitKeys.add("rmbg");
      }
      const rgba = new Uint8Array(req.rgba);
      const [pImg, lImg] = copyToWasm(mod, rgba);
      try {
        const out = withOutLen(mod, (outLen) =>
          mod.cz_vision_run_rmbg(pImg, req.width, req.height, outLen),
        );
        const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
        const w = dv.getUint32(0, true);
        const h = dv.getUint32(4, true);
        const data = out.slice(8);
        return { result: { buffer: data.buffer, width: w, height: h }, transfer: [data.buffer] };
      } finally {
        mod.cz_free(pImg, lImg);
      }
    }

    case "vision-upscale": {
      const mod = await getVisionMod();
      if (!visionInitKeys.has("upscale")) {
        const [onnxBytes] = await fetchSpecFiles(
          req.id,
          AI_MODEL_MANIFEST["vision-upscale"].files,
          "Swin2SR 2x",
        );
        const [pOnnx, lOnnx] = copyToWasm(mod, onnxBytes);
        try {
          withOutLen(mod, (outLen) => mod.cz_vision_init_onnx(1, pOnnx, lOnnx, 0, 0, outLen));
        } finally {
          mod.cz_free(pOnnx, lOnnx);
        }
        visionInitKeys.add("upscale");
      }
      const rgba = new Uint8Array(req.rgba);
      const [pImg, lImg] = copyToWasm(mod, rgba);
      try {
        const out = withOutLen(mod, (outLen) =>
          mod.cz_vision_run_upscale(pImg, req.width, req.height, outLen),
        );
        const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
        const w = dv.getUint32(0, true);
        const h = dv.getUint32(4, true);
        const data = out.slice(8);
        return { result: { buffer: data.buffer, width: w, height: h }, transfer: [data.buffer] };
      } finally {
        mod.cz_free(pImg, lImg);
      }
    }

    case "vision-privacy": {
      const mod = await getVisionMod();
      if (!visionInitKeys.has("privacy")) {
        const [cfgBytes, onnxBytes] = await fetchSpecFiles(
          req.id,
          AI_MODEL_MANIFEST["vision-privacy"].files,
          "DETR Privacy Detector",
        );
        const [pOnnx, lOnnx] = copyToWasm(mod, onnxBytes);
        const [pCfg, lCfg] = copyToWasm(mod, cfgBytes);
        try {
          withOutLen(mod, (outLen) =>
            mod.cz_vision_init_onnx(2, pOnnx, lOnnx, pCfg, lCfg, outLen),
          );
        } finally {
          mod.cz_free(pOnnx, lOnnx);
          mod.cz_free(pCfg, lCfg);
        }
        visionInitKeys.add("privacy");
      }
      const rgba = new Uint8Array(req.rgba);
      const [pImg, lImg] = copyToWasm(mod, rgba);
      try {
        const jsonBytes = withOutLen(mod, (outLen) =>
          mod.cz_vision_run_privacy(pImg, req.width, req.height, req.threshold, outLen),
        );
        return { result: JSON.parse(new TextDecoder().decode(jsonBytes)) };
      } finally {
        mod.cz_free(pImg, lImg);
      }
    }
  }
}

if (
  typeof self !== "undefined" &&
  typeof (self as unknown as { document?: unknown }).document === "undefined"
) {
  self.onmessage = async (ev: MessageEvent<AiWorkerRequest>) => {
    const req = ev.data;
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
