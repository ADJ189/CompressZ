import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import {
  initImagingWasmFromBytes,
  resampleLanczos3Wasm,
  inpaintHarmonicWasm,
  ditherFloydSteinbergWasm,
  histogramRgbaWasm,
  dhash64Wasm,
  detectContentBoundsWasm,
  sauvolaBinarizeWasm,
  analyzeContentComplexityWasm,
} from "../src/lib/wasm/imagingWasm.ts";
import { resampleRgba, resampleRgbaAsync } from "../src/lib/codecs/resample.ts";
import { applyDitherRgba, applyDitherRgbaAsync } from "../src/lib/filters/ditherAscii.ts";
import {
  applyCubeLutRgba,
  applyFilterChainRgba,
  parseCubeLut,
} from "../src/lib/filters/filterCatalog.ts";
import {
  computeComparisonMetrics,
  computeComparisonMetricsAsync,
  renderPixelDiffRgba,
  renderPixelDiffRgbaAsync,
} from "../src/lib/imageCompare.ts";
import {
  warpPerspectiveRgba,
  warpPerspectiveRgbaAsync,
} from "../src/lib/imageEdit/geometry.ts";
import {
  applyDepthBokehRgba,
  applyDepthBokehRgbaAsync,
  detectDocumentQuad,
  detectDocumentQuadAsync,
} from "../src/lib/aiVision.ts";
import { decodeQoi, encodeQoi } from "../src/lib/codecs/bmpIcoQoi.ts";
import {
  computeImageScopes,
  computeImageScopesAsync,
  renderProceduralRgba,
  renderProceduralRgbaAsync,
} from "../src/lib/color/colorStudio.ts";
import { traceRgbaToSvgAsync } from "../src/lib/vector/tracer.ts";
import { computeDHash64, computeDHash64Async } from "../src/lib/duplicateFinder.ts";

function makePatternRgba(w: number, h: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      out[i] = (x * 13 + y * 5) & 255;
      out[i + 1] = (y * 17 + x * 3) & 255;
      out[i + 2] = ((x * 7) ^ (y * 11)) & 255;
      out[i + 3] = 255;
    }
  }
  return out;
}

function assertCloseBytes(a: Uint8ClampedArray, b: Uint8ClampedArray, tol: number, label: string): void {
  assert.deepStrictEqual(a.length, b.length, `${label} length mismatch`);
  for (let i = 0; i < a.length; i++) {
    const diff = Math.abs(a[i] - b[i]);
    assert.ok(diff <= tol, `${label} byte[${i}] diff=${diff} (${a[i]} vs ${b[i]}) > tol=${tol}`);
  }
}

test("wasmImaging: loads compiled Rust/WASM (baseline + SIMD) and matches TS reference parity", async () => {
  for (const filename of ["compressz_imaging.wasm", "compressz_imaging_simd.wasm"]) {
    const wasmPath = join(process.cwd(), "public", "wasm", filename);
    const wasmBytes = await readFile(wasmPath);
    const exports = await initImagingWasmFromBytes(wasmBytes);
    assert.ok(exports !== null, `Expected ${filename} to instantiate cleanly`);

    const w = 32;
    const h = 24;
    const src = makePatternRgba(w, h);

    // 1. Resampling (all kernels + linear light)
    const solid = new Uint8ClampedArray(16 * 16 * 4);
    for (let i = 0; i < solid.length; i += 4) {
      solid[i] = 44; solid[i + 1] = 128; solid[i + 2] = 212; solid[i + 3] = 255;
    }
    const resampledSolid = await resampleLanczos3Wasm(solid, 16, 16, 8, 8);
    assert.ok(resampledSolid !== null && resampledSolid.length === 8 * 8 * 4);
    assert.deepStrictEqual([resampledSolid[0], resampledSolid[1], resampledSolid[2], resampledSolid[3]], [44, 128, 212, 255]);

    for (const kernel of ["nearest", "bilinear", "catmull-rom", "mitchell", "lanczos2", "lanczos3"] as const) {
      for (const linear of [false, true]) {
        const tsOut = resampleRgba(src, w, h, 16, 12, kernel, linear);
        const wasmOut = await resampleRgbaAsync(src, w, h, 16, 12, kernel, linear);
        assertCloseBytes(wasmOut, tsOut, 1, `${filename} resample(${kernel}, linear=${linear})`);
      }
    }

    // 2. Harmonic Spot-Heal Inpainting
    const canvas = new Uint8ClampedArray(16 * 16 * 4);
    const mask = new Uint8Array(16 * 16);
    for (let p = 0; p < 16 * 16; p++) {
      canvas[p * 4] = 80; canvas[p * 4 + 1] = 160; canvas[p * 4 + 2] = 220; canvas[p * 4 + 3] = 255;
    }
    for (let y = 6; y <= 9; y++) {
      for (let x = 6; x <= 9; x++) {
        const p = y * 16 + x;
        canvas[p * 4] = 255; canvas[p * 4 + 1] = 0; canvas[p * 4 + 2] = 255;
        mask[p] = 1;
      }
    }
    const healed = await inpaintHarmonicWasm(canvas, mask, 16, 16, 20);
    assert.ok(healed !== null);
    const cIdx = (7 * 16 + 7) * 4;
    assert.ok(Math.abs(healed[cIdx] - 80) <= 3, `Expected R~80, got ${healed[cIdx]}`);

    // 3. All Dithering algorithms
    const ditheredFs = await ditherFloydSteinbergWasm(src, w, h, 2, true);
    assert.ok(ditheredFs !== null);
    for (const algo of ["bayer-4x4", "bayer-16x16", "ign", "atkinson", "stucki", "ostromoukhov"] as const) {
      const wasmD = await applyDitherRgbaAsync(src, w, h, { algorithm: algo, levels: 2, grayscale: true });
      const tsD = applyDitherRgba(src, w, h, { algorithm: algo, levels: 2, grayscale: true });
      for (let i = 0; i < wasmD.length; i += 4) {
        assert.ok(wasmD[i] === 0 || wasmD[i] === 255, `${algo} emitted non-binary level ${wasmD[i]}`);
      }
      assert.deepStrictEqual(wasmD.length, tsD.length);
    }

    // 4. Filters + .cube 3D LUT
    const lut = parseCubeLut(
      ['TITLE "Swap"', "LUT_3D_SIZE 2", "0 0 0", "0 0 1", "0 1 0", "0 1 1", "1 0 0", "1 0 1", "1 1 0", "1 1 1"].join("\n"),
    );
    const px = new Uint8ClampedArray([255, 0, 0, 255]);
    const lutOut = applyCubeLutRgba(px, lut, 1);
    assert.deepStrictEqual([lutOut[0], lutOut[1], lutOut[2]], [0, 0, 255]);
    const filtered = applyFilterChainRgba(src, w, h, {
      filters: [
        { id: "1", kind: "gaussianBlur", intensity: 1.5 },
        { id: "2", kind: "kuwahara", intensity: 2 },
        { id: "3", kind: "sobelEdge", intensity: 1 },
      ],
    });
    assert.deepStrictEqual(filtered.length, src.length);

    // 5. Image Compare metrics & diff heatmap
    const modified = new Uint8ClampedArray(src);
    modified[0] = (modified[0] + 20) & 255;
    const mWasm = await computeComparisonMetricsAsync(src, modified, w, h);
    const mTs = computeComparisonMetrics(src, modified, w, h);
    assert.ok(Math.abs(mWasm.ssim - mTs.ssim) < 1e-6);
    assert.ok(Math.abs(mWasm.mae - mTs.mae) < 1e-6);
    assert.ok(Math.abs(mWasm.psnr - mTs.psnr) < 1e-6);
    const diffWasm = await renderPixelDiffRgbaAsync(src, modified, w, h, 4);
    const diffTs = renderPixelDiffRgba(src, modified, w, h, 4);
    assertCloseBytes(diffWasm, diffTs, 1, `${filename} pixelDiff`);

    // 6. Perspective warp, depth bokeh, document quad
    const quad = [
      { x: 2, y: 2 },
      { x: w - 3, y: 2 },
      { x: w - 3, y: h - 3 },
      { x: 2, y: h - 3 },
    ] as const;
    const warpWasm = await warpPerspectiveRgbaAsync(src, w, h, quad, 16, 12);
    const warpTs = warpPerspectiveRgba(src, w, h, quad, 16, 12);
    assertCloseBytes(warpWasm, warpTs, 1, `${filename} warpPerspective`);

    const depth = new Uint8Array(w * h).fill(64);
    const bokehWasm = await applyDepthBokehRgbaAsync(src, depth, w, h, 180, 4);
    const bokehTs = applyDepthBokehRgba(src, depth, w, h, 180, 4);
    assertCloseBytes(bokehWasm, bokehTs, 1, `${filename} depthBokeh`);

    const quadWasm = await detectDocumentQuadAsync(src, w, h);
    const quadTs = detectDocumentQuad(src, w, h);
    assert.deepStrictEqual(quadWasm.corners.length, quadTs.corners.length);

    // 7. QOI round-trip via WASM
    const qoiEnc = encodeQoi(src, w, h, 4);
    const qoiDec = decodeQoi(qoiEnc);
    assert.deepStrictEqual(qoiDec.width, w);
    assert.deepStrictEqual(qoiDec.height, h);
    assertCloseBytes(qoiDec.data, src, 0, `${filename} QOI`);

    // 8. Procedural fractals, Histogram, dHash64, Vector tracer
    const procWasm = await renderProceduralRgbaAsync("mandelbrot", 16, 16, { iterations: 24 });
    const procTs = renderProceduralRgba("mandelbrot", 16, 16, { iterations: 24 });
    assertCloseBytes(procWasm, procTs, 1, `${filename} procedural`);

    const traced = await traceRgbaToSvgAsync(src, w, h, { colors: 4, smoothPasses: 1 });
    assert.ok(traced.pathCount >= 1 && traced.svg.includes("<svg"));

    const tsScopes = computeImageScopes(src);
    const wasmHist = await histogramRgbaWasm(src);
    const asyncScopes = await computeImageScopesAsync(src);
    assert.ok(wasmHist !== null);
    assert.deepStrictEqual(Array.from(wasmHist.histR), Array.from(tsScopes.histR));
    assert.deepStrictEqual(Array.from(wasmHist.histLuma), Array.from(tsScopes.histLuma));
    assert.deepStrictEqual(asyncScopes.meanLuma, tsScopes.meanLuma);

    const tsHash = computeDHash64(src, w, h);
    const wasmHash = await dhash64Wasm(src, w, h);
    const asyncHash = await computeDHash64Async(src, w, h);
    assert.ok(wasmHash === tsHash, `WASM dHash64 ${wasmHash} !== TS dHash64 ${tsHash}`);
    assert.ok(asyncHash === tsHash, `Async dHash64 ${asyncHash} !== TS dHash64 ${tsHash}`);

    // 9. Content bounds, Sauvola binarization, and complexity analysis
    const sheet = new Uint8ClampedArray(20 * 20 * 4).fill(255);
    for (let y = 4; y <= 12; y++) {
      for (let x = 5; x <= 14; x++) {
        const idx = (y * 20 + x) * 4;
        sheet[idx] = 20;
        sheet[idx + 1] = 30;
        sheet[idx + 2] = 40;
      }
    }
    const bounds = await detectContentBoundsWasm(sheet, 20, 20, 12);
    assert.deepStrictEqual(bounds, { x: 5, y: 4, width: 10, height: 9 });
    const complexity = await analyzeContentComplexityWasm(sheet, 20, 20);
    assert.ok(complexity !== null && complexity.flatUiScore > 0.5);
    const doc = new Uint8ClampedArray(20 * 20 * 4).fill(255);
    for (let y = 8; y <= 9; y++) {
      for (let x = 3; x <= 16; x++) {
        const idx = (y * 20 + x) * 4;
        doc[idx] = 20;
        doc[idx + 1] = 25;
        doc[idx + 2] = 30;
      }
    }
    const bin = await sauvolaBinarizeWasm(doc, 20, 20, 4, 0.2);
    assert.ok(bin !== null && bin[(8 * 20 + 9) * 4] === 0 && bin[0] === 255);
  }
});
