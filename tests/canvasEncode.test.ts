import { assert, assertEquals } from "./assert.ts";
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

Deno.test("canvasEncode: uses native convertToBlob when available", async () => {
  const prevOffscreen = g.OffscreenCanvas;
  g.OffscreenCanvas = MockOffscreenCanvas;
  try {
    const canvas = new MockOffscreenCanvas(8, 8, false) as unknown as OffscreenCanvas;
    const res = await encodeCanvasBlob(canvas, "image/jpeg", 0.9);
    assertEquals(res.usedWasmFallback, false);
    assertEquals(res.blob.type, "image/jpeg");
    assertEquals(res.blob.size, 4);
  } finally {
    g.OffscreenCanvas = prevOffscreen;
  }
});

Deno.test("canvasEncode: falls back to HTMLCanvasElement.toBlob before WASM", async () => {
  const prevOffscreen = g.OffscreenCanvas;
  const prevDocument = g.document;
  g.OffscreenCanvas = MockOffscreenCanvas;
  g.document = {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: () => {} }),
      toBlob: (cb: (b: Blob | null) => void, mime: string) =>
        cb(new Blob([new Uint8Array([1, 2, 3, 4])], { type: mime })),
    }),
  };
  try {
    const canvas = new MockOffscreenCanvas(8, 8, true) as unknown as OffscreenCanvas;
    const res = await encodeCanvasBlob(canvas, "image/jpeg", 0.85);
    assertEquals(res.usedWasmFallback, false);
    assertEquals(res.blob.type, "image/jpeg");
    assertEquals(res.blob.size, 4);
  } finally {
    g.OffscreenCanvas = prevOffscreen;
    g.document = prevDocument;
  }
});

Deno.test("canvasEncode: falls back to PNG deflate and WASM JPEG/WebP when native encoders fail", async () => {
  const prevOffscreen = g.OffscreenCanvas;
  const prevDocument = g.document;
  g.OffscreenCanvas = MockOffscreenCanvas;
  g.document = {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: () => {} }),
      toBlob: (cb: (b: Blob | null) => void) => cb(null),
    }),
  };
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
  try {
    const canvas = new MockOffscreenCanvas(4, 4, true) as unknown as OffscreenCanvas;

    const pngRes = await encodeCanvasBlob(canvas, "image/png");
    assertEquals(pngRes.usedWasmFallback, true);
    assertEquals(pngRes.blob.type, "image/png");
    const pngBytes = new Uint8Array(await pngRes.blob.arrayBuffer());
    assertEquals([...pngBytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    const jpgRes = await encodeCanvasBlob(canvas, "image/jpeg", 0.85);
    assertEquals(jpgRes.usedWasmFallback, true);
    assertEquals(jpgRes.blob.type, "image/jpeg");
    assertEquals(seenJpegQ, 85);

    const webpRes = await encodeCanvasBlob(canvas, "image/webp", 0.82);
    assertEquals(webpRes.usedWasmFallback, true);
    assertEquals(webpRes.blob.type, "image/webp");
    assertEquals(seenWebpQ, 82);
    assert(webpRes.blob.size === 4);

    // Large PNG (>1 MiB raw RGBA) must not deadlock on CompressionStream backpressure
    const largeCanvas = new MockOffscreenCanvas(512, 512, true) as unknown as OffscreenCanvas;
    const largePng = await encodeCanvasBlob(largeCanvas, "image/png");
    assertEquals(largePng.usedWasmFallback, true);
    assertEquals(largePng.blob.type, "image/png");
    const largeBytes = new Uint8Array(await largePng.blob.arrayBuffer());
    assertEquals([...largeBytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  } finally {
    setCanvasWasmEncodersForTesting({ jpeg: null, webp: null });
    g.OffscreenCanvas = prevOffscreen;
    g.document = prevDocument;
  }
});

Deno.test("canvasEncode: retries WASM JPEG/WebP with a fresh module specifier after encode failure", async () => {
  const prevOffscreen = g.OffscreenCanvas;
  const prevDocument = g.document;
  g.OffscreenCanvas = MockOffscreenCanvas;
  g.document = {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: () => {} }),
      toBlob: (cb: (b: Blob | null) => void) => cb(null),
    }),
  };

  const loadedUrls: string[] = [];
  const moduleFailures = new Set<string>();
  setCanvasWasmEncodersForTesting({
    jpeg: null,
    webp: null,
    loadModule: async (url: string) => {
      loadedUrls.push(url);
      // First module instance retains a permanent failed init state across calls
      if (!url.includes("#retry=")) {
        moduleFailures.add(url);
      }
      return {
        encode: async () => {
          if (moduleFailures.has(url)) {
            throw new Error("retained init failure");
          }
          return new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer;
        },
      };
    },
  });

  try {
    const canvas = new MockOffscreenCanvas(4, 4, true) as unknown as OffscreenCanvas;
    let firstFailed = false;
    try {
      await encodeCanvasBlob(canvas, "image/jpeg", 0.8);
    } catch (err) {
      firstFailed = String(err).includes("retained init failure");
    }
    assertEquals(firstFailed, true);

    const retryRes = await encodeCanvasBlob(canvas, "image/jpeg", 0.8);
    assertEquals(retryRes.usedWasmFallback, true);
    assertEquals(retryRes.blob.type, "image/jpeg");
    assertEquals(loadedUrls.length, 2);
    assertEquals(loadedUrls[0].includes("#retry="), false);
    assertEquals(loadedUrls[1].includes("#retry=1"), true);
  } finally {
    setCanvasWasmEncodersForTesting({ jpeg: null, webp: null, loadModule: null });
    g.OffscreenCanvas = prevOffscreen;
    g.document = prevDocument;
  }
});
