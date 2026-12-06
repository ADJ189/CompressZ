import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, assertEquals } from "./assert.ts";
import {
  initImagingWasmFromBytes,
  resampleLanczos3Wasm,
  inpaintHarmonicWasm,
  ditherFloydSteinbergWasm,
  histogramRgbaWasm,
  dhash64Wasm,
} from "../src/lib/wasm/imagingWasm.ts";
import { resampleRgbaAsync } from "../src/lib/codecs/resample.ts";
import { computeImageScopes, computeImageScopesAsync } from "../src/lib/color/colorStudio.ts";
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

Deno.test("wasmImaging: loads compiled Rust/WASM and matches TS reference parity", async () => {
  const wasmPath = join(process.cwd(), "public", "wasm", "compressz_imaging.wasm");
  const wasmBytes = await readFile(wasmPath);
  const exports = await initImagingWasmFromBytes(wasmBytes);
  assert(exports !== null, "Expected compressz_imaging.wasm to instantiate cleanly");

  const w = 32;
  const h = 24;
  const src = makePatternRgba(w, h);

  // 1. Lanczos-3 resampling (solid preserve + async fast path)
  const solid = new Uint8ClampedArray(16 * 16 * 4);
  for (let i = 0; i < solid.length; i += 4) {
    solid[i] = 44; solid[i + 1] = 128; solid[i + 2] = 212; solid[i + 3] = 255;
  }
  const resampledSolid = await resampleLanczos3Wasm(solid, 16, 16, 8, 8);
  assert(resampledSolid !== null && resampledSolid.length === 8 * 8 * 4);
  assertEquals([resampledSolid[0], resampledSolid[1], resampledSolid[2], resampledSolid[3]], [44, 128, 212, 255]);

  const scaledAsync = await resampleRgbaAsync(src, w, h, 16, 12, "lanczos3", false);
  assertEquals(scaledAsync.length, 16 * 12 * 4);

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
  assert(healed !== null);
  const cIdx = (7 * 16 + 7) * 4;
  assert(Math.abs(healed[cIdx] - 80) <= 3, `Expected R~80, got ${healed[cIdx]}`);
  assert(Math.abs(healed[cIdx + 1] - 160) <= 3, `Expected G~160, got ${healed[cIdx + 1]}`);
  assert(Math.abs(healed[cIdx + 2] - 220) <= 3, `Expected B~220, got ${healed[cIdx + 2]}`);

  // 3. Serpentine Floyd-Steinberg Dither
  const dithered = await ditherFloydSteinbergWasm(src, w, h, 2, true);
  assert(dithered !== null);
  for (let i = 0; i < dithered.length; i += 4) {
    assert(dithered[i] === 0 || dithered[i] === 255, `Expected binary level, got ${dithered[i]}`);
  }

  // 4. Single-pass Histogram parity
  const tsScopes = computeImageScopes(src);
  const wasmHist = await histogramRgbaWasm(src);
  const asyncScopes = await computeImageScopesAsync(src);
  assert(wasmHist !== null);
  assertEquals(Array.from(wasmHist.histR), Array.from(tsScopes.histR));
  assertEquals(Array.from(wasmHist.histG), Array.from(tsScopes.histG));
  assertEquals(Array.from(wasmHist.histB), Array.from(tsScopes.histB));
  assertEquals(Array.from(wasmHist.histLuma), Array.from(tsScopes.histLuma));
  assertEquals(asyncScopes.meanLuma, tsScopes.meanLuma);

  // 5. Bit-exact dHash64 parity
  const tsHash = computeDHash64(src, w, h);
  const wasmHash = await dhash64Wasm(src, w, h);
  const asyncHash = await computeDHash64Async(src, w, h);
  assert(wasmHash === tsHash, `WASM dHash64 ${wasmHash} !== TS dHash64 ${tsHash}`);
  assert(asyncHash === tsHash, `Async dHash64 ${asyncHash} !== TS dHash64 ${tsHash}`);
});
