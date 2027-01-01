import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AI_VISION_MODELS,
  detectDocumentQuad,
  inpaintMaskRgba,
  applyDepthBokehRgba,
  runBackgroundRemoval,
  runPrivacyObjectDetection,
  setVisionPipelineForTesting,
  inspectTransformersCache,
} from "../src/lib/aiVision.ts";

test("phase4/doc+heal+bokeh: detects document corners, inpaints mask, and blurs by depth", () => {
  const w = 48, h = 48;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const inside = x >= 8 && x <= 39 && y >= 10 && y <= 37;
      const v = inside ? 240 : 20;
      const i = (y * w + x) * 4;
      rgba[i] = v; rgba[i + 1] = v; rgba[i + 2] = v; rgba[i + 3] = 255;
    }
  }
  const quad = detectDocumentQuad(rgba, w, h);
  assert.ok(quad.confidence >= 0.7, `Expected confident document quad, got ${quad.confidence}`);
  assert.ok(quad.corners[0].x <= 12 && quad.corners[0].y <= 14, "Top-left corner near (8,10)");
  assert.ok(quad.corners[2].x >= 35 && quad.corners[2].y >= 33, "Bottom-right corner near (39,37)");

  const hw = 16, hh = 16;
  const hRgba = new Uint8ClampedArray(hw * hh * 4);
  const mask = new Uint8Array(hw * hh);
  for (let p = 0; p < hw * hh; p++) {
    hRgba[p * 4] = 80; hRgba[p * 4 + 1] = 160; hRgba[p * 4 + 2] = 220; hRgba[p * 4 + 3] = 255;
  }
  for (let y = 6; y <= 9; y++) {
    for (let x = 6; x <= 9; x++) {
      const p = y * hw + x;
      hRgba[p * 4] = 255; hRgba[p * 4 + 1] = 0; hRgba[p * 4 + 2] = 255;
      mask[p] = 1;
    }
  }
  const healed = inpaintMaskRgba(hRgba, mask, hw, hh, 20);
  const center = (7 * hw + 7) * 4;
  assert.ok(Math.abs(healed[center] - 80) <= 3, `Expected R~80, got ${healed[center]}`);
  assert.ok(Math.abs(healed[center + 1] - 160) <= 3, `Expected G~160, got ${healed[center + 1]}`);
  assert.ok(Math.abs(healed[center + 2] - 220) <= 3, `Expected B~220, got ${healed[center + 2]}`);

  const bw = 12, bh = 12;
  const bSrc = new Uint8ClampedArray(bw * bh * 4);
  const depth = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const p = y * bw + x;
      const v = (x + y) % 2 === 0 ? 255 : 0;
      bSrc[p * 4] = v; bSrc[p * 4 + 1] = v; bSrc[p * 4 + 2] = v; bSrc[p * 4 + 3] = 255;
      depth[p] = x < 6 ? 200 : 10;
    }
  }
  const bokeh = applyDepthBokehRgba(bSrc, depth, bw, bh, 200, 4);
  assert.deepStrictEqual(bokeh[0], bSrc[0]);
  const rightPx = (6 * bw + 9) * 4;
  assert.ok(bokeh[rightPx] > 40 && bokeh[rightPx] < 215, `Expected blurred distant pixel, got ${bokeh[rightPx]}`);
});

test("phase4/models: curated ONNX registry discloses MB sizes & executes mocked pipeline", async () => {
  const keys = Object.keys(AI_VISION_MODELS) as Array<keyof typeof AI_VISION_MODELS>;
  assert.deepStrictEqual(keys.length, 5);
  for (const k of keys) {
    assert.ok(AI_VISION_MODELS[k].downloadMb > 0, `${k} must disclose downloadMb`);
    assert.ok(AI_VISION_MODELS[k].modelId.includes("/"), `${k} must specify modelId`);
  }

  setVisionPipelineForTesting(async (task) => {
    if (task === "background-removal") {
      return async () => ({
        data: new Uint8ClampedArray([255, 255, 255, 255]),
        width: 1,
        height: 1,
        channels: 4,
      });
    }
    if (task === "object-detection") {
      return async () => [{ label: "person", score: 0.96, box: { xmin: 10, ymin: 10, xmax: 50, ymax: 80 } }];
    }
    throw new Error(`Unexpected task ${task}`);
  });

  try {
    const bg = await runBackgroundRemoval("blob:fake");
    assert.deepStrictEqual(bg.mask.width, 1);
    assert.deepStrictEqual(bg.meta.backend, "wasm");

    const det = await runPrivacyObjectDetection("blob:fake", 0.5);
    assert.deepStrictEqual(det.boxes.length, 1);
    assert.deepStrictEqual(det.boxes[0].label, "person");
  } finally {
    setVisionPipelineForTesting(null);
  }

  const cacheStats = await inspectTransformersCache();
  assert.deepStrictEqual(cacheStats.supported, false);
});
