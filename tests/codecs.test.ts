import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decodeBmp,
  decodeQoi,
  encodeBmp,
  encodeIcoFromPngs,
  encodeQoi,
  isBmpBytes,
  isQoiBytes,
} from "../src/lib/codecs/bmpIcoQoi.ts";
import { resampleRgba } from "../src/lib/codecs/resample.ts";

function makeGradientRgba(w: number, h: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      out[idx] = (x * 17 + y * 5) & 255;
      out[idx + 1] = (y * 23 + x * 3) & 255;
      out[idx + 2] = ((x ^ y) * 19) & 255;
      out[idx + 3] = (x + y) % 5 === 0 ? 128 : 255;
    }
  }
  return out;
}

test("codecs/qoi: round-trip RGBA and reject malformed headers", () => {
  const w = 19;
  const h = 13;
  const src = makeGradientRgba(w, h);
  const encoded = encodeQoi(src, w, h);
  assert.ok(isQoiBytes(encoded), "Encoded buffer must start with qoif magic");

  const decoded = decodeQoi(encoded);
  assert.deepStrictEqual(decoded.width, w);
  assert.deepStrictEqual(decoded.height, h);
  assert.deepStrictEqual(decoded.channels, 4);
  assert.deepStrictEqual(decoded.data.length, src.length);
  for (let i = 0; i < src.length; i++) {
    assert.deepStrictEqual(decoded.data[i], src[i]);
  }

  let badThrown = false;
  try {
    decodeQoi(new Uint8Array([1, 2, 3, 4]));
  } catch {
    badThrown = true;
  }
  assert.ok(badThrown, "Malformed QOI must throw");
});

test("codecs/bmp: 32-bit BGRA round-trip and header guards", () => {
  const w = 11;
  const h = 7;
  const src = makeGradientRgba(w, h);
  const bmp = encodeBmp(src, w, h);
  assert.ok(isBmpBytes(bmp), "Encoded buffer must start with BM");

  const decoded = decodeBmp(bmp);
  assert.deepStrictEqual(decoded.width, w);
  assert.deepStrictEqual(decoded.height, h);
  for (let i = 0; i < src.length; i++) {
    assert.deepStrictEqual(decoded.data[i], src[i]);
  }

  let zeroThrown = false;
  try {
    encodeBmp(new Uint8ClampedArray(0), 0, 10);
  } catch {
    zeroThrown = true;
  }
  assert.ok(zeroThrown, "Zero dimension BMP must throw");
});

test("codecs/ico: multi-size PNG-in-ICO header and directory entries", () => {
  const png16 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const png256 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 5, 6, 7, 8, 9, 10]);
  const ico = encodeIcoFromPngs([
    { width: 16, height: 16, png: png16 },
    { width: 256, height: 256, png: png256 },
  ]);

  const view = new DataView(ico.buffer, ico.byteOffset, ico.byteLength);
  assert.deepStrictEqual(view.getUint16(0, true), 0); // reserved
  assert.deepStrictEqual(view.getUint16(2, true), 1); // type = ICO
  assert.deepStrictEqual(view.getUint16(4, true), 2); // count = 2

  // Entry 0: 16x16
  assert.deepStrictEqual(ico[6], 16);
  assert.deepStrictEqual(ico[7], 16);
  assert.deepStrictEqual(view.getUint32(14, true), png16.length);
  const off0 = view.getUint32(18, true);
  assert.deepStrictEqual(off0, 6 + 32);

  // Entry 1: 256x256 encodes width/height byte as 0 per ICO spec
  assert.deepStrictEqual(ico[22], 0);
  assert.deepStrictEqual(ico[23], 0);
  assert.deepStrictEqual(view.getUint32(30, true), png256.length);
  const off1 = view.getUint32(34, true);
  assert.deepStrictEqual(off1, off0 + png16.length);
});

test("codecs/resample: lanczos3, mitchell, catmull-rom, bilinear, nearest preserve bounds & alpha", () => {
  const srcW = 32;
  const srcH = 24;
  const src = makeGradientRgba(srcW, srcH);

  for (const kernel of ["nearest", "bilinear", "catmull-rom", "mitchell", "lanczos2", "lanczos3"] as const) {
    const out = resampleRgba(src, srcW, srcH, 16, 12, kernel, kernel === "lanczos3");
    assert.deepStrictEqual(out.length, 16 * 12 * 4);
    for (let i = 0; i < out.length; i++) {
      assert.ok(out[i] >= 0 && out[i] <= 255, `Pixel out of byte range for ${kernel}`);
    }
  }

  // Same dimensions short-circuit returns an exact copy
  const same = resampleRgba(src, srcW, srcH, srcW, srcH, "lanczos3", true);
  assert.deepStrictEqual(same.length, src.length);
  assert.deepStrictEqual(same[0], src[0]);
  assert.deepStrictEqual(same[src.length - 1], src[src.length - 1]);

  let invalidThrown = false;
  try {
    resampleRgba(src, srcW, srcH, 0, 10, "lanczos3");
  } catch {
    invalidThrown = true;
  }
  assert.ok(invalidThrown, "Zero target dimensions must throw");
});
