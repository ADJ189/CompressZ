import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FILTER_CATALOG,
  parseCubeLut,
  applyCubeLutRgba,
  evaluateCurveLut,
  applyFilterChainRgba,
} from "../src/lib/filters/filterCatalog.ts";
import { applyDitherRgba, rgbaToAscii } from "../src/lib/filters/ditherAscii.ts";
import {
  getShapeMaskPath,
  computeHomography,
  warpPerspectiveRgba,
  planImageGridSplit,
  rotateFlipRgba,
} from "../src/lib/imageEdit/geometry.ts";
import {
  maxStegoCapacityBytes,
  embedLsbMessage,
  extractLsbMessage,
} from "../src/lib/imageEdit/watermarkStego.ts";
import {
  createStudioSnapshot,
  estimateUndoBytes,
  pushBoundedUndoSnapshot,
  type StudioCurveState,
  type StudioSnapshot,
} from "../src/lib/imageEdit/studioHistory.ts";

function gradientRgba(w: number, h: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      buf[i] = Math.round((x / Math.max(1, w - 1)) * 255);
      buf[i + 1] = Math.round((y / Math.max(1, h - 1)) * 255);
      buf[i + 2] = 128;
      buf[i + 3] = 255;
    }
  }
  return buf;
}

test("phase2/filters: exposes >= 45 catalog filters, .cube LUT, curves, and CPU pipeline", () => {
  assert.ok(FILTER_CATALOG.length >= 45, `Expected >= 45 filters, got ${FILTER_CATALOG.length}`);

  const lines = [
    'TITLE "Channel Swap R<->B"',
    "LUT_3D_SIZE 2",
    "0 0 0",
    "0 0 1",
    "0 1 0",
    "0 1 1",
    "1 0 0",
    "1 0 1",
    "1 1 0",
    "1 1 1",
  ];
  const lut = parseCubeLut(lines.join("\n"));
  assert.deepStrictEqual(lut.size, 2);
  assert.deepStrictEqual(lut.title, "Channel Swap R<->B");
  const px = new Uint8ClampedArray([255, 0, 0, 255]);
  const outLut = applyCubeLutRgba(px, lut, 1);
  assert.deepStrictEqual([outLut[0], outLut[1], outLut[2]], [0, 0, 255]);

  const curveLut = evaluateCurveLut([
    { x: 0, y: 0 },
    { x: 0.5, y: 0.75 },
    { x: 1, y: 1 },
  ]);
  assert.deepStrictEqual(curveLut.length, 256);
  assert.deepStrictEqual(curveLut[0], 0);
  assert.deepStrictEqual(curveLut[255], 255);
  assert.ok(curveLut[128] > 180, `Expected lifted midtone > 180, got ${curveLut[128]}`);

  const src = gradientRgba(16, 16);
  const outChain = applyFilterChainRgba(src, 16, 16, {
    filters: [
      { id: "1", kind: "gaussianBlur", intensity: 1.5 },
      { id: "2", kind: "pixelate", intensity: 4 },
      { id: "3", kind: "invert", intensity: 1 },
    ],
  });
  assert.deepStrictEqual(outChain.length, src.length);
  assert.ok(outChain[0] > 128, "Expected top-left red channel > 128 after invert");
});

test("phase2/dither: quantizes pixels to binary levels & converts RGBA to ASCII", () => {
  const src = gradientRgba(16, 16);
  for (const algo of ["bayer-4x4", "bayer-16x16", "ign", "floyd-steinberg", "atkinson", "ostromoukhov"] as const) {
    const out = applyDitherRgba(src, 16, 16, { algorithm: algo, levels: 2, grayscale: true });
    for (let i = 0; i < out.length; i += 4) {
      assert.ok(out[i] === 0 || out[i] === 255, `${algo} emitted non-binary level ${out[i]}`);
    }
  }

  const art = rgbaToAscii(gradientRgba(32, 32), 32, 32, { columns: 24, charset: "minimal" });
  const lines = art.split("\n");
  assert.deepStrictEqual(lines.length, 12);
  assert.deepStrictEqual(lines[0].length, 24);
});

test("phase2/geometry+stego: perspective warp, masks, grid split, rotate, and LSB steganography", () => {
  const srcW = 32;
  const srcH = 32;
  const src = new Uint8ClampedArray(srcW * srcH * 4);
  for (let y = 8; y < 24; y++) {
    for (let x = 8; x < 24; x++) {
      const i = (y * srcW + x) * 4;
      src[i] = 250;
      src[i + 1] = 40;
      src[i + 2] = 40;
      src[i + 3] = 255;
    }
  }
  const H = computeHomography(
    [{ x: 0, y: 0 }, { x: 15, y: 0 }, { x: 15, y: 15 }, { x: 0, y: 15 }],
    [{ x: 8, y: 8 }, { x: 23, y: 8 }, { x: 23, y: 23 }, { x: 8, y: 23 }],
  );
  assert.deepStrictEqual(H.length, 9);
  const warped = warpPerspectiveRgba(
    src,
    srcW,
    srcH,
    [{ x: 8, y: 8 }, { x: 23, y: 8 }, { x: 23, y: 23 }, { x: 8, y: 23 }],
    16,
    16,
  );
  assert.deepStrictEqual(warped[0], 250);
  assert.deepStrictEqual(warped[(15 * 16 + 15) * 4], 250);

  const heart = getShapeMaskPath("heart", 100, 100);
  assert.ok(heart.startsWith("M "), "Expected valid SVG path");
  const tiles = planImageGridSplit(100, 90, 3, 2, "shot");
  assert.deepStrictEqual(tiles.length, 6);
  assert.deepStrictEqual(tiles[0].filename, "shot_r1_c1.png");
  assert.deepStrictEqual(tiles[5].x + tiles[5].width, 100);
  assert.deepStrictEqual(tiles[5].y + tiles[5].height, 90);

  const rot = rotateFlipRgba(gradientRgba(4, 2), 4, 2, 1);
  assert.deepStrictEqual(rot.width, 2);
  assert.deepStrictEqual(rot.height, 4);

  const stegoSrc = gradientRgba(32, 32);
  const cap = maxStegoCapacityBytes(32, 32);
  assert.ok(cap > 200, `Expected > 200 bytes stego capacity, got ${cap}`);
  const secret = "CompressZ offline stego test";
  const encoded = embedLsbMessage(stegoSrc, 32, 32, secret);
  const decoded = extractLsbMessage(encoded);
  assert.deepStrictEqual(decoded.found, true);
  assert.deepStrictEqual(decoded.crcValid, true);
  assert.deepStrictEqual(decoded.message, secret);

  const corrupted = new Uint8ClampedArray(encoded);
  corrupted[100] ^= 1;
  const bad = extractLsbMessage(corrupted);
  assert.deepStrictEqual(bad.found, true);
  assert.deepStrictEqual(bad.crcValid, false);
});

test("phase2/studioHistory: reuses unchanged buffers, preserves rotation/effect state, and evicts by byte budget", () => {
  const curves: StudioCurveState = {
    master: { shadows: 0, mid: 0.5, highlights: 1 },
    red: { shadows: 0, mid: 0.5, highlights: 1 },
    green: { shadows: 0, mid: 0.5, highlights: 1 },
    blue: { shadows: 0, mid: 0.5, highlights: 1 },
  };
  const base = new Uint8ClampedArray(1024);
  const s1 = createStudioSnapshot({
    baseRgba: base,
    workingRgba: base,
    width: 16,
    height: 16,
    activeFilters: [],
    lutInfo: null,
    lutStrength: 1,
    curveState: curves,
    rotateSteps: 1,
    flipH: true,
    flipV: false,
    shaderSource: "",
    shaderIntensity: 0.8,
  });
  assert.ok(s1.baseRgba === s1.workingRgba, "Identical working buffer should share base reference");
  assert.deepStrictEqual(estimateUndoBytes([s1]), 1024);
  assert.deepStrictEqual(s1.rotateSteps, 1);
  assert.deepStrictEqual(s1.flipH, true);
  assert.deepStrictEqual(s1.flipV, false);

  const work2 = new Uint8ClampedArray(1024);
  const s2 = createStudioSnapshot(
    {
      baseRgba: new Uint8ClampedArray(base),
      workingRgba: work2,
      width: 16,
      height: 16,
      activeFilters: [{ id: "f1", kind: "invert", intensity: 1, enabled: true }],
      lutInfo: null,
      lutStrength: 1,
      curveState: curves,
      rotateSteps: 2,
      flipH: false,
      flipV: true,
      shaderSource: "",
      shaderIntensity: 0.8,
    },
    s1,
  );
  // Note: different buffer reference for baseRgba if cloned, same reference if unchanged
  const s2Shared = createStudioSnapshot(
    {
      baseRgba: base,
      workingRgba: work2,
      width: 16,
      height: 16,
      activeFilters: [{ id: "f1", kind: "invert", intensity: 1, enabled: true }],
      lutInfo: null,
      lutStrength: 1,
      curveState: curves,
      rotateSteps: 2,
      flipH: false,
      flipV: true,
      shaderSource: "",
      shaderIntensity: 0.8,
    },
    s1,
  );
  assert.ok(s2Shared.baseRgba === s1.baseRgba, "Unchanged base buffer should be reused across snapshots");
  assert.deepStrictEqual(estimateUndoBytes([s1, s2Shared]), 2048);

  const work3 = new Uint8ClampedArray(1024);
  const s3 = createStudioSnapshot(
    {
      baseRgba: base,
      workingRgba: work3,
      width: 16,
      height: 16,
      activeFilters: [],
      lutInfo: null,
      lutStrength: 1,
      curveState: curves,
      rotateSteps: 0,
      flipH: false,
      flipV: false,
      shaderSource: "",
      shaderIntensity: 0.8,
    },
    s2Shared,
  );

  let stack: StudioSnapshot[] = [];
  stack = pushBoundedUndoSnapshot(stack, s1, { maxEntries: 8, maxBytes: 2500 });
  stack = pushBoundedUndoSnapshot(stack, s2Shared, { maxEntries: 8, maxBytes: 2500 });
  stack = pushBoundedUndoSnapshot(stack, s3, { maxEntries: 8, maxBytes: 2500 });
  // Total unique bytes for [s1, s2Shared, s3] is 3072 > 2500, so oldest (s1) stays evicted; s2+s3 is 3072? Wait:
  // s2Shared references base + work2 (2048), s3 references base + work3 (+1024 = 3072), so s2Shared is also evicted leaving [s3] (2048 <= 2500).
  assert.deepStrictEqual(stack.length, 1);
  assert.deepStrictEqual(stack[0], s3);
  assert.ok(estimateUndoBytes(stack) <= 2500);
  // Sanity check s2 exists for TypeScript
  assert.deepStrictEqual(s2.flipV, true);
});
