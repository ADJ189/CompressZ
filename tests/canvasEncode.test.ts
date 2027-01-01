import { test } from "node:test";
import assert from "node:assert/strict";
import {
  encodeCanvasBlob,
  setCanvasWasmEncodersForTesting,
} from "../src/lib/canvasEncode.ts";

class MockOffscreenCanvas {
  width: number;
  height: number;
  private pixels: Uint8ClampedArray;
  private failConvert: boolean;

  constructor(w: number, h: number, failConvert: boolean) {
    this.width = w;
    this.height = h;
    this.failConvert = failConvert;
    this.pixels = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      this.pixels[i * 4] = 11;
      this.pixels[i * 4 + 1] = 110;
      this.pixels[i * 4 + 2] = 79;
      this.pixels[i * 4 + 3] = 255;
    }
  }

  getContext(kind: string) {
    if (kind !== "2d") return null;
    return {
      getImageData: () => ({
        width: this.width,
        height: this.height,
        data: this.pixels,
      }),
    };
  }

  async convertToBlob(opts: { type: string; quality?: number }): Promise<Blob> {
    if (this.failConvert) {
      throw new DOMException(
        "The encoding operation (either encoded or decoding) failed.",
        "EncodingError",
      );
    }
    return new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: opts.type });
  }
}

const g = globalThis as unknown as {
  OffscreenCanvas?: unknown;
  document?: unknown;
};

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

async function assertPngBlob(blob: Blob): Promise<void> {
  assert.deepStrictEqual(blob.type, "image/png");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  assert.deepStrictEqual([...bytes.subarray(0, 8)], PNG_SIGNATURE);
}

async function withMockCanvasEnv(
  options: {
    toBlob?: (cb: (b: Blob | null) => void, mime: string) => void;
    resetEncoders?: boolean;
  },
  fn: () => Promise<void>,
): Promise<void> {
  const prevOffscreen = g.OffscreenCanvas;
  const prevDocument = g.document;
  g.OffscreenCanvas = MockOffscreenCanvas;
  if (options.toBlob) {
    const toBlob = options.toBlob;
    g.document = {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: () => {} }),
        toBlob,
      }),
    };
  }
  try {
    await fn();
  } finally {
    if (options.resetEncoders) {
      setCanvasWasmEncodersForTesting({ jpeg: null, webp: null, loadModule: null });
    }
    g.OffscreenCanvas = prevOffscreen;
    g.document = prevDocument;
  }
}

test("canvasEncode: uses native convertToBlob when available", async () => {
  await withMockCanvasEnv({}, async () => {
    const canvas = new MockOffscreenCanvas(8, 8, false) as unknown as OffscreenCanvas;
    const res = await encodeCanvasBlob(canvas, "image/jpeg", 0.9);
    assert.deepStrictEqual(res.usedWasmFallback, false);
    assert.deepStrictEqual(res.blob.type, "image/jpeg");
    assert.deepStrictEqual(res.blob.size, 4);
  });
});

test("canvasEncode: falls back to HTMLCanvasElement.toBlob before WASM", async () => {
  await withMockCanvasEnv(
    {
      toBlob: (cb, mime) => cb(new Blob([new Uint8Array([1, 2, 3, 4])], { type: mime })),
    },
    async () => {
      const canvas = new MockOffscreenCanvas(8, 8, true) as unknown as OffscreenCanvas;
      const res = await encodeCanvasBlob(canvas, "image/jpeg", 0.85);
      assert.deepStrictEqual(res.usedWasmFallback, false);
      assert.deepStrictEqual(res.blob.type, "image/jpeg");
      assert.deepStrictEqual(res.blob.size, 4);
    },
  );
});

test("canvasEncode: falls back to PNG deflate and WASM JPEG/WebP when native encoders fail", async () => {
  let seenJpegQ = -1;
  let seenWebpQ = -1;
  setCanvasWasmEncodersForTesting({
    jpeg: async (_data, opts) => {
      seenJpegQ = opts?.quality ?? -1;
      return new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer;
    },
    webp: async (_data, opts) => {
      seenWebpQ = opts?.quality ?? -1;
      return new Uint8Array([0x52, 0x49, 0x46, 0x46]).buffer;
    },
  });
  await withMockCanvasEnv({ toBlob: (cb) => cb(null), resetEncoders: true }, async () => {
    const canvas = new MockOffscreenCanvas(4, 4, true) as unknown as OffscreenCanvas;

    const pngRes = await encodeCanvasBlob(canvas, "image/png");
    assert.deepStrictEqual(pngRes.usedWasmFallback, true);
    await assertPngBlob(pngRes.blob);

    const jpgRes = await encodeCanvasBlob(canvas, "image/jpeg", 0.85);
    assert.deepStrictEqual(jpgRes.usedWasmFallback, true);
    assert.deepStrictEqual(jpgRes.blob.type, "image/jpeg");
    assert.deepStrictEqual(seenJpegQ, 85);

    const webpRes = await encodeCanvasBlob(canvas, "image/webp", 0.82);
    assert.deepStrictEqual(webpRes.usedWasmFallback, true);
    assert.deepStrictEqual(webpRes.blob.type, "image/webp");
    assert.deepStrictEqual(seenWebpQ, 82);
    assert.ok(webpRes.blob.size === 4);

    // Large PNG (>1 MiB raw RGBA) must not deadlock on CompressionStream backpressure
    const largeCanvas = new MockOffscreenCanvas(512, 512, true) as unknown as OffscreenCanvas;
    const largePng = await encodeCanvasBlob(largeCanvas, "image/png");
    assert.deepStrictEqual(largePng.usedWasmFallback, true);
    await assertPngBlob(largePng.blob);
  });
});

test("canvasEncode: retries WASM JPEG/WebP with fresh initialization state after encode failure", async () => {
  const loadedUrls: string[] = [];
  const cachedByNonFragmentUrl = new Map<
    string,
    {
      initCount: number;
      initPromise: Promise<void>;
      init: () => Promise<void>;
      encode: () => Promise<ArrayBuffer>;
    }
  >();
  let nextAttemptSucceeds = false;
  setCanvasWasmEncodersForTesting({
    jpeg: null,
    webp: null,
    loadModule: async (url: string) => {
      loadedUrls.push(url);
      // Key by URL without #fragment: a #retry= fragment alone reuses the cached failed state
      const nonFragmentUrl = url.split("#")[0];
      let mod = cachedByNonFragmentUrl.get(nonFragmentUrl);
      if (!mod) {
        const shouldFail = !nextAttemptSucceeds;
        mod = {
          initCount: 1,
          initPromise: shouldFail
            ? Promise.reject(new Error("retained init failure"))
            : Promise.resolve(),
          init: () => {
            mod!.initCount += 1;
            mod!.initPromise = Promise.resolve();
            return mod!.initPromise;
          },
          encode: async () => {
            await mod!.initPromise;
            return new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer;
          },
        };
        mod.initPromise.catch(() => {});
        cachedByNonFragmentUrl.set(nonFragmentUrl, mod);
      }
      return mod;
    },
  });

  await withMockCanvasEnv({ toBlob: (cb) => cb(null), resetEncoders: true }, async () => {
    const canvas = new MockOffscreenCanvas(4, 4, true) as unknown as OffscreenCanvas;
    let firstFailed = false;
    try {
      await encodeCanvasBlob(canvas, "image/jpeg", 0.8);
    } catch (err) {
      firstFailed = String(err).includes("retained init failure");
    }
    assert.deepStrictEqual(firstFailed, true);

    nextAttemptSucceeds = true;
    const retryRes = await encodeCanvasBlob(canvas, "image/jpeg", 0.8);
    assert.deepStrictEqual(retryRes.usedWasmFallback, true);
    assert.deepStrictEqual(retryRes.blob.type, "image/jpeg");
    assert.deepStrictEqual(loadedUrls.length, 2);
    assert.deepStrictEqual(loadedUrls[0].split("#")[0] === loadedUrls[1].split("#")[0], false);
  });
});
