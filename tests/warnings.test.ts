import { test } from "node:test";
import assert from "node:assert/strict";
import { deduplicateWarnings, mergeWarnings } from "../src/lib/warnings.ts";
import { runPrintedOcr, terminateOcrWorkers } from "../src/lib/ocrEngines.ts";
import {
  classifyImage,
  getAiRuntimeInfo,
  setAiPipelineForTesting,
  unloadModels,
} from "../src/lib/aiEngine.ts";
import { updateSettings } from "../src/lib/settings.ts";
import type { EngineWarning } from "../src/lib/types.ts";

test("warnings: deduplicateWarnings aggregates identical warnings with counts and upgrades severity", () => {
  const input: EngineWarning[] = [
    {
      code: "avif-wasm-fallback",
      engine: "image",
      severity: "info",
      message: "AVIF WASM encoding failed; saved as WebP instead.",
      detail: "network error",
    },
    {
      code: "avif-wasm-fallback",
      engine: "image",
      severity: "warn",
      message: "AVIF WASM encoding failed; saved as WebP instead.",
      detail: "network error",
    },
    {
      code: "low-ssim",
      engine: "image",
      severity: "warn",
      message: "Visual similarity (SSIM) fell below 0.90 at the requested quality.",
    },
  ];

  const deduped = deduplicateWarnings(input);
  assert.deepStrictEqual(deduped.length, 2);
  assert.deepStrictEqual(deduped[0].code, "avif-wasm-fallback");
  assert.deepStrictEqual(deduped[0].count, 2);
  assert.deepStrictEqual(deduped[0].severity, "warn");
  assert.deepStrictEqual(deduped[1].code, "low-ssim");
  assert.deepStrictEqual(deduped[1].count, 1);
});

test("warnings: mergeWarnings returns undefined when all groups are empty", () => {
  assert.deepStrictEqual(mergeWarnings(undefined, []), undefined);
  const merged = mergeWarnings(undefined, [
    { code: "a", engine: "video", message: "one" },
  ]);
  assert.deepStrictEqual(merged?.length, 1);
  assert.deepStrictEqual(merged?.[0].code, "a");
});

test("warnings: runPrintedOcr emits paddle-fallback-tesseract and ocr-low-confidence EngineWarnings", async () => {
  const globalObj = globalThis as unknown as { window?: unknown };
  const origWindow = globalObj.window;
  globalObj.window = {
    Tesseract: {
      createWorker: async () => ({
        recognize: async () => ({
          data: {
            text: "blurry scan",
            confidence: 42,
            lines: [
              {
                text: "blurry scan",
                confidence: 42,
                bbox: { x0: 0, y0: 0, x1: 10, y1: 10 },
                words: [],
              },
            ],
          },
        }),
        terminate: async () => {},
      }),
    },
  };

  try {
    const res = await runPrintedOcr({} as HTMLCanvasElement, {
      language: "eng",
      preferredEngine: "paddle",
    });

    assert.deepStrictEqual(res.engineId, "tesseract");
    const codes = (res.engineWarnings ?? []).map((w) => w.code);
    assert.ok(codes.includes("paddle-fallback-tesseract"), "Expected paddle fallback warning");
    assert.ok(codes.includes("ocr-low-confidence"), "Expected low confidence warning");
  } finally {
    await terminateOcrWorkers();
    globalObj.window = origWindow;
  }
});

test("warnings: deduplicateWarnings treats omitted severity as warn regardless of order", () => {
  const infoThenOmitted = deduplicateWarnings([
    { code: "x", engine: "ocr", severity: "info", message: "msg" },
    { code: "x", engine: "ocr", message: "msg" },
  ]);
  assert.deepStrictEqual(infoThenOmitted.length, 1);
  assert.deepStrictEqual(infoThenOmitted[0].severity, "warn");
  assert.deepStrictEqual(infoThenOmitted[0].count, 2);

  const omittedThenInfo = deduplicateWarnings([
    { code: "x", engine: "ocr", message: "msg" },
    { code: "x", engine: "ocr", severity: "info", message: "msg" },
  ]);
  assert.deepStrictEqual(omittedThenInfo.length, 1);
  assert.deepStrictEqual(omittedThenInfo[0].severity, "warn");

  const infoOnly = deduplicateWarnings([
    { code: "x", engine: "ocr", severity: "info", message: "msg" },
    { code: "x", engine: "ocr", severity: "info", message: "msg" },
  ]);
  assert.deepStrictEqual(infoOnly.length, 1);
  assert.deepStrictEqual(infoOnly[0].severity, "info");
});

test("aiEngine: explicit webgpu request warns on probe failure, wasm stays clean, and cache hits restore tier runtime info", async () => {
  const storageMap = new Map<string, string>();
  const globalObj = globalThis as unknown as {
    localStorage?: Storage;
    navigator?: { gpu?: unknown };
  };
  const origStorage = globalObj.localStorage;
  const origNavigator = globalObj.navigator;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  globalObj.localStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, v);
    },
    removeItem: (k: string) => {
      storageMap.delete(k);
    },
    clear: () => storageMap.clear(),
    key: (i: number) => [...storageMap.keys()][i] ?? null,
    get length() {
      return storageMap.size;
    },
  } as Storage;
  URL.createObjectURL = () => "blob:mock-ai-image";
  URL.revokeObjectURL = () => {};

  const file = new File([new Uint8Array([1, 2, 3])], "sample.png", { type: "image/png" });

  try {
    unloadModels();
    Object.defineProperty(globalObj, "navigator", {
      value: {},
      configurable: true,
    });
    updateSettings((s) => {
      s.ai.backend = "webgpu";
    });
    setAiPipelineForTesting(async (_task, _model, opts) => {
      if (opts.device === "webgpu") {
        throw new Error("no webgpu");
      }
      return async () => [{ label: "tabby cat", score: 0.95 }];
    });

    const tag1 = await classifyImage(file, "efficient");
    assert.deepStrictEqual(tag1?.label, "Tabby Cat");
    const info1 = getAiRuntimeInfo();
    assert.deepStrictEqual(info1?.tier, "efficient");
    assert.deepStrictEqual(info1?.backend, "wasm");
    assert.deepStrictEqual(info1?.lastFallbackWarning?.code, "ai-webgpu-wasm-fallback");

    // Explicit wasm selection must remain warning-free
    unloadModels();
    updateSettings((s) => {
      s.ai.backend = "wasm";
    });
    const tagWasm = await classifyImage(file, "efficient");
    assert.deepStrictEqual(tagWasm?.label, "Tabby Cat");
    const infoWasm = getAiRuntimeInfo();
    assert.deepStrictEqual(infoWasm?.backend, "wasm");
    assert.deepStrictEqual(infoWasm?.lastFallbackWarning, undefined);

    // Load 'efficient' with WebGPU fallback warning, then load 'powerful' on WebGPU (warning-free),
    // then hit 'efficient' cache and verify getAiRuntimeInfo() restores efficient's backend and warning.
    unloadModels();
    Object.defineProperty(globalObj, "navigator", {
      value: {
        gpu: {
          requestAdapter: async () => ({
            requestDevice: async () => ({ destroy: () => {} }),
          }),
        },
      },
      configurable: true,
    });
    updateSettings((s) => {
      s.ai.backend = "webgpu";
    });
    setAiPipelineForTesting(async (_task, model, opts) => {
      if (model.includes("mobilenet") && opts.device === "webgpu") {
        throw new Error("mobilenet webgpu unsupported");
      }
      return async () => [{ label: "golden retriever", score: 0.9 }];
    });

    await classifyImage(file, "efficient");
    assert.deepStrictEqual(getAiRuntimeInfo()?.tier, "efficient");
    assert.deepStrictEqual(getAiRuntimeInfo()?.backend, "wasm");
    assert.deepStrictEqual(getAiRuntimeInfo()?.lastFallbackWarning?.code, "ai-webgpu-wasm-fallback");

    await classifyImage(file, "powerful");
    assert.deepStrictEqual(getAiRuntimeInfo()?.tier, "powerful");
    assert.deepStrictEqual(getAiRuntimeInfo()?.backend, "webgpu");
    assert.deepStrictEqual(getAiRuntimeInfo()?.lastFallbackWarning, undefined);

    await classifyImage(file, "efficient");
    assert.deepStrictEqual(getAiRuntimeInfo()?.tier, "efficient");
    assert.deepStrictEqual(getAiRuntimeInfo()?.backend, "wasm");
    assert.deepStrictEqual(getAiRuntimeInfo()?.lastFallbackWarning?.code, "ai-webgpu-wasm-fallback");
  } finally {
    unloadModels();
    setAiPipelineForTesting(null);
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    globalObj.localStorage = origStorage;
    Object.defineProperty(globalObj, "navigator", {
      value: origNavigator,
      configurable: true,
    });
  }
});
