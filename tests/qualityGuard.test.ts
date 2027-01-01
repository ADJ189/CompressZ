import { test } from "node:test";
import assert from "node:assert/strict";
import { planOutputSize } from "../src/lib/qualityGuard.ts";

test("qualityGuard: planOutputSize downscales maintaining aspect ratio", () => {
  const result = planOutputSize(4000, 2000, 2000);
  assert.deepStrictEqual(result.width, 2000);
  assert.deepStrictEqual(result.height, 1000);
  assert.ok(result.scale < 1);
});

test("qualityGuard: planOutputSize never upscales smaller images", () => {
  const result = planOutputSize(800, 600, 1920);
  assert.deepStrictEqual(result.width, 800);
  assert.deepStrictEqual(result.height, 600);
  assert.deepStrictEqual(result.scale, 1);
});

test("qualityGuard: planOutputSize uncapped when maxDim is 0", () => {
  const result = planOutputSize(5000, 3000, 0);
  assert.deepStrictEqual(result.width, 5000);
  assert.deepStrictEqual(result.height, 3000);
  assert.deepStrictEqual(result.scale, 1);
});
