import { assert, assertEquals } from "./assert.ts";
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

Deno.test("phase2/filters: exposes >= 45 catalog filters, .cube LUT, curves, and CPU pipeline", () => {
  assert(FILTER_CATALOG.length >= 45, `Expected >= 45 filters, got ${FILTER_CATALOG.length}`);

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
  assertEquals(lut.size, 2);
  assertEquals(lut.title, "Channel Swap R<->B");
  const px = new Uint8ClampedArray([255, 0, 0, 255]);
  const outLut = applyCubeLutRgba(px, lut, 1);
  assertEquals([outLut[0], outLut[1], outLut[2]], [0, 0, 255]);

  const curveLut = evaluateCurveLut([
    { x: 0, y: 0 },
    { x: 0.5, y: 0.75 },
    { x: 1, y: 1 },
  ]);
  assertEquals(curveLut.length, 256);
  assertEquals(curveLut[0], 0);
  assertEquals(curveLut[255], 255);
  assert(curveLut[128] > 180, `Expected lifted midtone > 180, got ${curveLut[128]}`);

  const src = gradientRgba(16, 16);
  const outChain = applyFilterChainRgba(src, 16, 16, {
    filters: [
      { id: "1", kind: "gaussianBlur", intensity: 1.5 },
      { id: "2", kind: "pixelate", intensity: 4 },
      { id: "3", kind: "invert", intensity: 1 },
    ],
  });
  assertEquals(outChain.length, src.length);
  assert(outChain[0] > 128, "Expected top-left red channel > 128 after invert");
});

Deno.test("phase2/dither: quantizes pixels to binary levels & converts RGBA to ASCII", () => {
  const src = gradientRgba(16, 16);
  for (const algo of ["bayer-4x4", "bayer-16x16", "ign", "floyd-steinberg", "atkinson", "ostromoukhov"] as const) {
    const out = applyDitherRgba(src, 16, 16, { algorithm: algo, levels: 2, grayscale: true });
    for (let i = 0; i < out.length; i += 4) {
      assert(out[i] === 0 || out[i] === 255, `${algo} emitted non-binary level ${out[i]}`);
    }
  }

  const art = rgbaToAscii(gradientRgba(32, 32), 32, 32, { columns: 24, charset: "minimal" });
  const lines = art.split("\n");
  assertEquals(lines.length, 12);
  assertEquals(lines[0].length, 24);
});

Deno.test("phase2/geometry+stego: perspective warp, masks, grid split, rotate, and LSB steganography", () => {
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
  assertEquals(H.length, 9);
  const warped = warpPerspectiveRgba(
    src,
    srcW,
    srcH,
    [{ x: 8, y: 8 }, { x: 23, y: 8 }, { x: 23, y: 23 }, { x: 8, y: 23 }],
    16,
    16,
  );
  assertEquals(warped[0], 250);
  assertEquals(warped[(15 * 16 + 15) * 4], 250);

  const heart = getShapeMaskPath("heart", 100, 100);
  assert(heart.startsWith("M "), "Expected valid SVG path");
  const tiles = planImageGridSplit(100, 90, 3, 2, "shot");
  assertEquals(tiles.length, 6);
  assertEquals(tiles[0].filename, "shot_r1_c1.png");
  assertEquals(tiles[5].x + tiles[5].width, 100);
  assertEquals(tiles[5].y + tiles[5].height, 90);

  const rot = rotateFlipRgba(gradientRgba(4, 2), 4, 2, 1);
  assertEquals(rot.width, 2);
  assertEquals(rot.height, 4);

  const stegoSrc = gradientRgba(32, 32);
  const cap = maxStegoCapacityBytes(32, 32);
  assert(cap > 200, `Expected > 200 bytes stego capacity, got ${cap}`);
  const secret = "CompressZ offline stego test";
  const encoded = embedLsbMessage(stegoSrc, 32, 32, secret);
  const decoded = extractLsbMessage(encoded);
  assertEquals(decoded.found, true);
  assertEquals(decoded.crcValid, true);
  assertEquals(decoded.message, secret);

  const corrupted = new Uint8ClampedArray(encoded);
  corrupted[100] ^= 1;
  const bad = extractLsbMessage(corrupted);
  assertEquals(bad.found, true);
  assertEquals(bad.crcValid, false);
});
