import { test } from "node:test";
import assert from "node:assert/strict";
import {
  planCollageLayout,
  planStitchLayout,
  SOCIAL_EXPORT_PRESETS,
  tokenizeCodeSnippet,
  renderCodePreviewSvg,
} from "../src/lib/layout/collageStitch.ts";
import {
  inspectColor,
  computeContrast,
  generateHarmony,
  extractPaletteRgba,
  PALETTE_FORMATS,
  exportPalette,
  parsePaletteText,
  computeImageScopes,
  renderProceduralRgba,
} from "../src/lib/color/colorStudio.ts";
import { traceRgbaToSvg, traceRgbaToSvgAsync } from "../src/lib/vector/tracer.ts";
import {
  computeDHash64,
  hammingDistance64,
  clusterDuplicates,
} from "../src/lib/duplicateFinder.ts";

test("phase3/layout+code: collage, stitch, 61 presets, and SVG code preview card", () => {
  const slots = planCollageLayout({ count: 5, canvasWidth: 1000, canvasHeight: 1000, padding: 20, spacing: 10 });
  assert.deepStrictEqual(slots.length, 5);
  assert.ok(slots.every((s) => s.width > 0 && s.height > 0), "All collage slots must have positive area");

  const hStitch = planStitchLayout([{ width: 100, height: 50 }, { width: 200, height: 100 }], "horizontal", 10, true);
  assert.deepStrictEqual(hStitch.canvasHeight, 100);
  assert.deepStrictEqual(hStitch.canvasWidth, 200 + 10 + 200);
  const vStitch = planStitchLayout([{ width: 100, height: 50 }, { width: 200, height: 100 }], "vertical", 8, true);
  assert.deepStrictEqual(vStitch.canvasWidth, 200);
  assert.deepStrictEqual(vStitch.canvasHeight, 100 + 8 + 100);
  assert.ok(SOCIAL_EXPORT_PRESETS.length >= 60, `Expected >= 60 social presets, got ${SOCIAL_EXPORT_PRESETS.length}`);

  const rows = tokenizeCodeSnippet('const x = 42; // comment\nconst s = "hi";', "typescript");
  assert.deepStrictEqual(rows.length, 2);
  assert.ok(rows[0].some((t) => t.kind === "keyword" && t.text === "const"), "Should highlight const keyword");
  assert.ok(rows[0].some((t) => t.kind === "comment"), "Should detect line comment");
  const svg = renderCodePreviewSvg("const hello = 1;", "typescript", "midnight-prism", "demo.ts");
  assert.ok(svg.includes("<svg") && svg.includes("demo.ts"), "SVG card should render code & title");
});

test("phase3/color: conversions, WCAG/APCA, 42 palette formats, scopes, and fractals", () => {
  const c = inspectColor("#2563eb");
  assert.deepStrictEqual([c.rgb.r, c.rgb.g, c.rgb.b], [37, 99, 235]);
  assert.ok(c.oklch.L > 0.4 && c.oklch.L < 0.7, "Expected perceptual L between 0.4 and 0.7");

  const contrast = computeContrast("#ffffff", "#1e3a8a");
  assert.ok(contrast.aaNormal && contrast.aaaNormal, `Expected white on navy to pass AAA (${contrast.wcagRatio})`);
  assert.deepStrictEqual(generateHarmony("#ff0000", "triadic").length, 3);

  const px = new Uint8ClampedArray(16 * 16 * 4);
  for (let i = 0; i < 16 * 16; i++) {
    const o = i * 4;
    if (i % 2 === 0) { px[o] = 220; px[o + 1] = 40; px[o + 2] = 40; }
    else { px[o] = 30; px[o + 1] = 120; px[o + 2] = 240; }
    px[o + 3] = 255;
  }
  const palette = extractPaletteRgba(px, 2);
  assert.deepStrictEqual(palette.length, 2);
  assert.ok(PALETTE_FORMATS.length >= 41, `Expected >= 41 formats, got ${PALETTE_FORMATS.length}`);

  for (const fmt of PALETTE_FORMATS) {
    const res = exportPalette(palette, fmt.id, "TestPalette");
    if (fmt.binary) {
      assert.ok(res.data instanceof Uint8Array && res.data.length > 0, `${fmt.id} should return binary bytes`);
    } else {
      assert.ok(typeof res.data === "string" && res.data.length > 0, `${fmt.id} should return text`);
    }
  }

  const ase = exportPalette(palette, "ase", "Test").data as Uint8Array;
  assert.deepStrictEqual(String.fromCharCode(ase[0], ase[1], ase[2], ase[3]), "ASEF");
  assert.deepStrictEqual(parsePaletteText("#DC2828\n#1E78F0").length, 2);
  const gplParsed = parsePaletteText(`GIMP Palette\n255   128   0   Warm Orange\n10 20 30\n1234 ${" ".repeat(200)} tail`);
  assert.deepStrictEqual(gplParsed.length, 2);
  assert.deepStrictEqual(gplParsed[0].name, "Warm Orange");
  assert.deepStrictEqual(gplParsed[0].hex, "#FF8000");

  const fractal = renderProceduralRgba("mandelbrot", 24, 24, { iterations: 24 });
  assert.deepStrictEqual(fractal.length, 24 * 24 * 4);
  const scopes = computeImageScopes(fractal);
  assert.deepStrictEqual(scopes.pixelCount, 576);
  assert.deepStrictEqual(scopes.histR.reduce((a, b) => a + b, 0), 576);
});

test("phase3/vector+duplicates: raster -> SVG trace & dHash64 perceptual duplicate clustering", () => {
  const w = 16, h = 16;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 4; y < 12; y++) {
    for (let x = 4; x < 12; x++) {
      const i = (y * w + x) * 4;
      rgba[i] = 20; rgba[i + 1] = 140; rgba[i + 2] = 255; rgba[i + 3] = 255;
    }
  }
  const res = traceRgbaToSvg(rgba, w, h, { colors: 2, smoothPasses: 1 });
  assert.ok(res.pathCount >= 1, "Expected at least 1 traced path");
  assert.ok(res.svg.includes("<path ") && res.svg.includes("</svg>"), "Expected valid SVG document");

  const dw = 32, dh = 32;
  const imgA = new Uint8ClampedArray(dw * dh * 4);
  const imgB = new Uint8ClampedArray(dw * dh * 4);
  const imgC = new Uint8ClampedArray(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      const i = (y * dw + x) * 4;
      const g = Math.round((x / dw) * 200);
      imgA[i] = g; imgA[i + 1] = g; imgA[i + 2] = g; imgA[i + 3] = 255;
      imgB[i] = g + 5; imgB[i + 1] = g + 5; imgB[i + 2] = g + 5; imgB[i + 3] = 255;
      const g2 = Math.round(((dw - 1 - x) / dw) * 200);
      imgC[i] = g2; imgC[i + 1] = g2; imgC[i + 2] = g2; imgC[i + 3] = 255;
    }
  }

  const hA = computeDHash64(imgA, dw, dh);
  const hB = computeDHash64(imgB, dw, dh);
  const hC = computeDHash64(imgC, dw, dh);
  assert.ok(hammingDistance64(hA, hB) <= 2, "Slight exposure change must keep small dHash distance");
  assert.ok(hammingDistance64(hA, hC) > 15, "Flipped gradient must diverge strongly");

  const clusters = clusterDuplicates([
    { id: "small", name: "a_small.jpg", bytes: 12000, width: 640, height: 480, dhash64: hA },
    { id: "hd", name: "a_hd.png", bytes: 45000, width: 1920, height: 1080, dhash64: hB },
    { id: "other", name: "b.png", bytes: 20000, width: 800, height: 600, dhash64: hC },
  ], 8);
  assert.deepStrictEqual(clusters.length, 1);
  assert.deepStrictEqual(clusters[0].keepId, "hd");
});

test("phase3/vector: traceRgbaToSvgAsync does not double-escape background on TS fallback", async () => {
  const w = 4, h = 4;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = 20;
    rgba[i * 4 + 1] = 140;
    rgba[i * 4 + 2] = 255;
    rgba[i * 4 + 3] = 255;
  }
  const res = await traceRgbaToSvgAsync(rgba, w, h, {
    colors: 2,
    background: 'white" & <test>',
  });
  assert.ok(res.svg.includes('fill="white&quot; &amp; &lt;test&gt;"'), `Unexpected background escaping: ${res.svg}`);
  assert.deepStrictEqual(res.svg.includes("&amp;amp;"), false);
  assert.deepStrictEqual(res.svg.includes("&amp;quot;"), false);
});
