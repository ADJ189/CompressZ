import { test } from "node:test";
import { assert, assertEquals } from "./assert.ts";
import { computeComparisonMetrics, renderPixelDiffRgba } from "../src/lib/imageCompare.ts";

test("imageCompare: identical images yield SSIM 1, MAE 0, RMSE 0, AE 0", () => {
  const w = 16;
  const h = 16;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 100;
    rgba[i + 1] = 150;
    rgba[i + 2] = 200;
    rgba[i + 3] = 255;
  }

  const m = computeComparisonMetrics(rgba, rgba, w, h);
  assert(Math.abs(m.ssim - 1) < 1e-6, `Expected SSIM=1, got ${m.ssim}`);
  assertEquals(m.mae, 0);
  assertEquals(m.rmse, 0);
  assertEquals(m.aePercent, 0);
  assertEquals(m.psnr, Infinity);
});

test("imageCompare: analytical MAE, RMSE, PSNR, AE and heatmap on known delta", () => {
  const w = 8;
  const h = 8;
  const a = new Uint8ClampedArray(w * h * 4);
  const b = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < a.length; i += 4) {
    a[i] = 100;
    a[i + 1] = 100;
    a[i + 2] = 100;
    a[i + 3] = 255;

    b[i] = 110; // +10 across all 3 RGB channels
    b[i + 1] = 110;
    b[i + 2] = 110;
    b[i + 3] = 255;
  }

  const m = computeComparisonMetrics(a, b, w, h);
  assert(Math.abs(m.mae - 10) < 1e-6, `Expected MAE=10, got ${m.mae}`);
  assert(Math.abs(m.rmse - 10) < 1e-6, `Expected RMSE=10, got ${m.rmse}`);
  assertEquals(m.aePercent, 100);
  // PSNR = 20 * log10(255 / 10) ≈ 28.1308 dB
  assert(Math.abs(m.psnr - 20 * Math.log10(255 / 10)) < 0.01);

  const diff = renderPixelDiffRgba(a, b, w, h, 4);
  assertEquals(diff.length, a.length);
  assertEquals(diff[3], 255);
  assert(diff[0] > 0 || diff[1] > 0 || diff[2] > 0, "Diff heatmap must highlight changed pixels");
});
