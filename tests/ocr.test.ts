import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { assert, assertEquals } from "./assert.ts";
import { AI_MODEL_MANIFEST } from "../src/lib/ai/modelManifest.ts";
import { resetSettings, updateSettings } from "../src/lib/settings.ts";
import {
  getTesseractWorker,
  isLanguageSupported,
  runPrintedOcr,
  terminateOcrWorkers,
  withTesseractSlot,
  TESSERACT_LANGUAGES,
  PADDLE_LANGUAGES,
} from "../src/lib/ocrEngines.ts";
import {
  TROCR_MODEL_ID,
  TROCR_ESTIMATED_DOWNLOAD_MB,
  runHandwritingOcr,
} from "../src/lib/ocrHandwriting.ts";

test("ocrEngines: validates language support correctly per engine", () => {
  assert(TESSERACT_LANGUAGES.size > 20);
  assert(PADDLE_LANGUAGES.size > 0);

  // Tesseract supports broad range
  assertEquals(isLanguageSupported("tesseract", "eng"), true);
  assertEquals(isLanguageSupported("tesseract", "hin"), true);
  assertEquals(isLanguageSupported("tesseract", "ben"), true);
  assertEquals(isLanguageSupported("tesseract", "chi_sim"), true);

  // Paddle supports English & Chinese (only bundled models)
  assertEquals(isLanguageSupported("paddle", "chi_sim"), true);
  assertEquals(isLanguageSupported("paddle", "eng"), true);
  assertEquals(isLanguageSupported("paddle", "jpn"), false);
  assertEquals(isLanguageSupported("paddle", "kor"), false);
  assertEquals(isLanguageSupported("paddle", "hin"), false);

  // TrOCR is English-only candidate
  assertEquals(isLanguageSupported("trocr", "eng"), true);
  assertEquals(isLanguageSupported("trocr", "auto"), true);
  assertEquals(isLanguageSupported("trocr", "hin"), false);
  assertEquals(isLanguageSupported("trocr", "chi_sim"), false);
});

test("ocrHandwriting: pinned candidate model and size disclosure", () => {
  assertEquals(TROCR_MODEL_ID, "Xenova/trocr-small-handwritten");
  const totalBytes = AI_MODEL_MANIFEST["ocr-handwriting"].files.reduce(
    (sum, f) => sum + f.bytes,
    0,
  );
  const expectedMb = Math.round(totalBytes / (1024 * 1024));
  assertEquals(TROCR_ESTIMATED_DOWNLOAD_MB, expectedMb);
});

test("ocrEngines: symbolMode preserves selected language with +equ and defaults to eng+equ", async () => {
  const createdLangs: string[] = [];
  const globalObj = globalThis as unknown as { window?: unknown };
  const origWindow = globalObj.window;
  globalObj.window = {
    Tesseract: {
      createWorker: async (lang: string) => {
        createdLangs.push(lang);
        return {
          recognize: async () => ({ data: { text: "ok", confidence: 95, lines: [] } }),
          terminate: async () => {},
        };
      },
    },
  };

  try {
    await runPrintedOcr({} as HTMLCanvasElement, { symbolMode: true });
    await runPrintedOcr({} as HTMLCanvasElement, { language: "fra", symbolMode: true });
    assertEquals(createdLangs, ["eng+equ", "fra+equ"]);
  } finally {
    await terminateOcrWorkers();
    globalObj.window = origWindow;
  }
});

test("ocrEngines: overlapping runPrintedOcr jobs serialize worker switching and isolate progress", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  let terminatedWhileInFlight = false;
  const createdLangs: string[] = [];
  const logA: number[] = [];
  const logB: number[] = [];

  const globalObj = globalThis as unknown as { window?: unknown };
  const origWindow = globalObj.window;
  globalObj.window = {
    Tesseract: {
      createWorker: async (
        lang: string,
        _oem: number,
        opts: { logger?: (m: { status: string; progress?: number }) => void },
      ) => {
        createdLangs.push(lang);
        let terminated = false;
        return {
          recognize: async () => {
            if (terminated) throw new Error("Worker used after termination");
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            opts.logger?.({ status: "recognizing text", progress: 0.5 });
            await new Promise((r) => setTimeout(r, 25));
            opts.logger?.({ status: "recognizing text", progress: 1.0 });
            inFlight--;
            return { data: { text: lang, confidence: 90, lines: [] } };
          },
          terminate: async () => {
            if (inFlight > 0) terminatedWhileInFlight = true;
            terminated = true;
          },
        };
      },
    },
  };

  try {
    updateSettings((s) => {
      s.resourceLimits.concurrency = 1;
    });
    const [resA, resB] = await Promise.all([
      runPrintedOcr({} as HTMLCanvasElement, {
        language: "eng",
        onProgress: (p) => logA.push(p),
      }),
      runPrintedOcr({} as HTMLCanvasElement, {
        language: "deu",
        onProgress: (p) => logB.push(p),
      }),
    ]);

    assertEquals(resA.text, "eng");
    assertEquals(resB.text, "deu");
    assertEquals(maxInFlight, 1);
    assertEquals(terminatedWhileInFlight, false);
    assertEquals(createdLangs, ["eng", "deu"]);
    assertEquals(logA, [0.5, 1.0]);
    assertEquals(logB, [0.5, 1.0]);
  } finally {
    await terminateOcrWorkers();
    resetSettings();
    globalObj.window = origWindow;
  }
});

test("ocrEngines: pooled workers execute concurrent jobs in parallel with isolated progress", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const logA: number[] = [];
  const logB: number[] = [];

  const globalObj = globalThis as unknown as { window?: unknown };
  const origWindow = globalObj.window;
  globalObj.window = {
    Tesseract: {
      createWorker: async (
        lang: string,
        _oem: number,
        opts: { logger?: (m: { status: string; progress?: number }) => void },
      ) => ({
        recognize: async () => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          opts.logger?.({ status: "recognizing text", progress: 0.4 });
          await new Promise((r) => setTimeout(r, 30));
          opts.logger?.({ status: "recognizing text", progress: 1.0 });
          inFlight--;
          return { data: { text: lang, confidence: 92, lines: [] } };
        },
        terminate: async () => {},
      }),
    },
  };

  try {
    updateSettings((s) => {
      s.resourceLimits.concurrency = 2;
    });
    const [resA, resB] = await Promise.all([
      runPrintedOcr({} as HTMLCanvasElement, {
        language: "eng",
        onProgress: (p) => logA.push(p),
      }),
      runPrintedOcr({} as HTMLCanvasElement, {
        language: "deu",
        onProgress: (p) => logB.push(p),
      }),
    ]);

    assertEquals(resA.text, "eng");
    assertEquals(resB.text, "deu");
    assertEquals(maxInFlight, 2);
    assertEquals(logA, [0.4, 1.0]);
    assertEquals(logB, [0.4, 1.0]);
  } finally {
    await terminateOcrWorkers();
    resetSettings();
    globalObj.window = origWindow;
  }
});

test("Ocr.svelte: language select includes every supported Tesseract language and ignores resource-tier DPI overrides", async () => {
  const ocrSvelte = await readFile(new URL("../src/routes/Ocr.svelte", import.meta.url), "utf-8");
  for (const lang of TESSERACT_LANGUAGES) {
    assert(
      ocrSvelte.includes(`code: "${lang}"`),
      `Ocr.svelte language selector missing supported language "${lang}"`,
    );
  }
  assert(
    !ocrSvelte.includes("dpiForTier") && !ocrSvelte.includes("profile.mode"),
    "Ocr.svelte must keep default renderDpi independent of resource profile.mode",
  );
});

test("ocrHandwriting: nonblank unsegmentable canvas warns and skips full-page trocr-line", async () => {
  const width = 400;
  const height = 200;
  // White canvas with a single scattered dark pixel (dark ink present, cannot form >=4px line band)
  const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
  rgba[0] = 0;
  rgba[1] = 0;
  rgba[2] = 0;
  rgba[3] = 255;

  const fakeCanvas = {
    width,
    height,
    getContext: () => ({
      getImageData: () => ({ data: rgba, width, height }),
    }),
  } as unknown as HTMLCanvasElement;

  const res = await runHandwritingOcr(fakeCanvas);
  assertEquals(res.text, "");
  assertEquals(res.lines.length, 0);
  assert(
    (res.warnings ?? []).some((w) => /could not be segmented/i.test(w)),
    `Expected segmentation warning, got: ${JSON.stringify(res.warnings)}`,
  );
});

test("ocrEngines: paddle fallback reports exact reason for unsupported language and missing Worker", async () => {
  const globalObj = globalThis as unknown as { window?: unknown; Worker?: unknown };
  const origWindow = globalObj.window;
  const origWorker = globalObj.Worker;
  const createdLangs: string[] = [];
  globalObj.window = {
    Tesseract: {
      createWorker: async (lang: string) => {
        createdLangs.push(lang);
        return {
          recognize: async () => ({ data: { text: "ok", confidence: 95, lines: [] } }),
          terminate: async () => {},
        };
      },
    },
  };

  try {
    // Unsupported language names the language code
    globalObj.Worker = class FakeWorker {} as unknown;
    const hinRes = await runPrintedOcr({} as HTMLCanvasElement, {
      preferredEngine: "paddle",
      language: "hin",
      symbolMode: true,
    });
    assertEquals(hinRes.engineId, "tesseract");
    assert(
      (hinRes.engineWarnings ?? []).some((w) => w.code === "paddle-fallback-tesseract" && w.message.includes('"hin"')),
      `Expected unsupported language warning for hin, got: ${JSON.stringify(hinRes.engineWarnings)}`,
    );

    // Missing Worker reports Web Workers explicitly (not a generic message)
    globalObj.Worker = undefined;
    const noWorkerRes = await runPrintedOcr({} as HTMLCanvasElement, {
      preferredEngine: "paddle",
      language: "eng",
      symbolMode: true,
    });
    assertEquals(noWorkerRes.engineId, "tesseract");
    assert(
      (noWorkerRes.engineWarnings ?? []).some((w) => w.code === "paddle-fallback-tesseract" && /Web Workers/i.test(w.message)),
      `Expected Web Workers warning, got: ${JSON.stringify(noWorkerRes.engineWarnings)}`,
    );

    // Supported language + symbolMode attempts PaddleOCR when Worker is present, then falls back cleanly to eng+equ
    const progressNotes: string[] = [];
    let postMessageCalls = 0;
    const origImageData = (globalThis as unknown as { ImageData?: unknown }).ImageData;
    class FakeImageData {
      data: Uint8ClampedArray;
      width: number;
      height: number;
      constructor(data: Uint8ClampedArray, width: number, height: number) {
        this.data = data;
        this.width = width;
        this.height = height;
      }
    }
    const ImageDataCtor =
      typeof origImageData === "function"
        ? (origImageData as typeof ImageData)
        : (FakeImageData as unknown as typeof ImageData);
    if (typeof origImageData !== "function") {
      (globalThis as unknown as { ImageData?: unknown }).ImageData = FakeImageData;
    }
    globalObj.Worker = class FakeWorker {
      addEventListener() {}
      removeEventListener() {}
      postMessage() {
        postMessageCalls++;
        throw new Error("mock worker unavailable");
      }
      terminate() {}
    } as unknown;
    try {
      const fixture = new ImageDataCtor(new Uint8ClampedArray(4 * 4 * 4), 4, 4);
      const symRes = await runPrintedOcr(fixture, {
        preferredEngine: "paddle",
        language: "eng",
        symbolMode: true,
        onProgress: (_p, note) => progressNotes.push(note),
      });
      assert(
        progressNotes.some((n) => /PaddleOCR PP-OCRv5/i.test(n)),
        `Expected paddle+symbolMode to attempt PP-OCRv5, got progress: ${JSON.stringify(progressNotes)}`,
      );
      assert(postMessageCalls > 0, "Expected FakeWorker.postMessage() to be reached");
      assert(
        (symRes.engineWarnings ?? []).some(
          (w) =>
            w.code === "paddle-fallback-tesseract" &&
            w.message.includes("mock worker unavailable"),
        ),
        `Expected fallback warning to include mocked worker error, got: ${JSON.stringify(symRes.engineWarnings)}`,
      );
      assertEquals(symRes.engineId, "tesseract");
      assertEquals(createdLangs, ["hin+equ", "eng+equ"]);
    } finally {
      if (typeof origImageData !== "function") {
        if (origImageData === undefined) {
          delete (globalThis as unknown as { ImageData?: unknown }).ImageData;
        } else {
          (globalThis as unknown as { ImageData?: unknown }).ImageData = origImageData;
        }
      }
    }
  } finally {
    await terminateOcrWorkers();
    globalObj.window = origWindow;
    globalObj.Worker = origWorker;
  }
});

test("ocrEngines: getTesseractWorker returns an isolated worker never recycled by withTesseractSlot", async () => {
  const terminatedLangs: string[] = [];
  const globalObj = globalThis as unknown as { window?: unknown };
  const origWindow = globalObj.window;
  globalObj.window = {
    Tesseract: {
      createWorker: async (lang: string) => {
        let terminated = false;
        return {
          lang,
          recognize: async () => {
            if (terminated) throw new Error("Worker was terminated while checked out");
            return { data: { text: lang, confidence: 90, lines: [] } };
          },
          terminate: async () => {
            terminated = true;
            terminatedLangs.push(lang);
          },
        };
      },
    },
  };

  try {
    updateSettings((s) => {
      s.resourceLimits.concurrency = 1;
    });
    const standalone = await getTesseractWorker("eng");
    // Exercise pooled checkout and language switching under concurrency=1
    await withTesseractSlot("fra", undefined, async (w) => {
      assert(w !== standalone, "withTesseractSlot must not share standalone worker");
      const res = await w.recognize();
      assertEquals(res.data.text, "fra");
    });
    await withTesseractSlot("deu", undefined, async (w) => {
      const res = await w.recognize();
      assertEquals(res.data.text, "deu");
    });
    // Standalone worker must still be alive and usable
    const standaloneRes = await standalone.recognize();
    assertEquals(standaloneRes.data.text, "eng");
    assertEquals(terminatedLangs.includes("fra"), true);
    assertEquals(terminatedLangs.includes("eng"), false);
    await standalone.terminate();
  } finally {
    resetSettings();
    await terminateOcrWorkers();
    globalObj.window = origWindow;
  }
});
