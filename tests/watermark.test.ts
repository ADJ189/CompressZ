/**
 * watermark.test.ts — Unit tests for watermark positioning and calculations.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  hexToRgb01,
  calculateWatermarkPositions,
  resolveTargetPages,
  sanitizeWinAnsi,
} from "../src/lib/pdfTools/watermarkPdf.ts";

test("watermark: hexToRgb01 converts hex to 0..1 RGB floats", () => {
  // #FFFFFF -> 1, 1, 1
  const white = hexToRgb01("#ffffff");
  assert.deepStrictEqual(white.r, 1);
  assert.deepStrictEqual(white.g, 1);
  assert.deepStrictEqual(white.b, 1);

  // #000000 -> 0, 0, 0
  const black = hexToRgb01("#000000");
  assert.deepStrictEqual(black.r, 0);
  assert.deepStrictEqual(black.g, 0);
  assert.deepStrictEqual(black.b, 0);

  // 3-digit hex #f00 -> 1, 0, 0
  const red = hexToRgb01("#f00");
  assert.deepStrictEqual(red.r, 1);
  assert.deepStrictEqual(red.g, 0);
  assert.deepStrictEqual(red.b, 0);
});

test("watermark: calculateWatermarkPositions centers when not tiled", () => {
  const pos = calculateWatermarkPositions(600, 800, false);
  assert.deepStrictEqual(pos.length, 1);
  assert.deepStrictEqual(pos[0], { x: 300, y: 400 });
});

test("watermark: F8 calculateWatermarkPositions accounts for CropBox origin offset", () => {
  const pos = calculateWatermarkPositions(600, 800, false, 220, 50, 100);
  assert.deepStrictEqual(pos.length, 1);
  assert.deepStrictEqual(pos[0], { x: 350, y: 500 }); // 50 + 300, 100 + 400
});

test("watermark: calculateWatermarkPositions tiles grid across page", () => {
  const pos = calculateWatermarkPositions(400, 400, true, 200);
  // With width 400 and height 400, spacing 200 -> at least 4 positions
  assert.deepStrictEqual(pos.length >= 4, true);
  for (const p of pos) {
    assert.deepStrictEqual(p.x > 0 && p.x <= 400 + 100, true);
    assert.deepStrictEqual(p.y > 0 && p.y <= 400 + 100, true);
  }
});

test("watermark: resolveTargetPages filters and deduplicates target pages safely", () => {
  assert.deepStrictEqual(resolveTargetPages(5, "all"), [0, 1, 2, 3, 4]);
  assert.deepStrictEqual(resolveTargetPages(5, "first"), [0]);
  assert.deepStrictEqual(resolveTargetPages(5, [1, 3, 9]), [1, 3]); // 9 clamped out
  assert.deepStrictEqual(resolveTargetPages(5, [1, 1, 2, 2, 4]), [1, 2, 4]);
});

test("watermark: sanitizeWinAnsi neutralizes non-WinAnsi glyphs", () => {
  assert.deepStrictEqual(sanitizeWinAnsi("CONFIDENTIAL"), "CONFIDENTIAL");
  assert.deepStrictEqual(sanitizeWinAnsi("Price: 100 €"), "Price: 100 €");
  // Cyrillic, Chinese, and Emoji are replaced with '?' to prevent pdf-lib crash
  assert.deepStrictEqual(sanitizeWinAnsi("Секретно"), "????????");
  assert.deepStrictEqual(sanitizeWinAnsi("机密"), "??");
  assert.deepStrictEqual(sanitizeWinAnsi("🔒 TOP SECRET"), "? TOP SECRET");
});
