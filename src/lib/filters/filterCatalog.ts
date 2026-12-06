import {
  applyCubeLutWasmSync,
  blurRgbaWasmSync,
  edgeEmbossRgbaWasmSync,
  getImagingWasm,
  kuwaharaRgbaWasmSync,
} from "../wasm/imagingWasm.ts";

export interface CubeLut {
  title: string;
  size: number;
  domainMin: [number, number, number];
  domainMax: [number, number, number];
  table: Float32Array;
}

export interface CurvePoint {
  x: number;
  y: number;
}

export interface ToneCurves {
  master?: CurvePoint[];
  red?: CurvePoint[];
  green?: CurvePoint[];
  blue?: CurvePoint[];
}

export type FilterKind =
  | "brightness"
  | "contrast"
  | "saturation"
  | "vibrance"
  | "hue"
  | "exposure"
  | "gamma"
  | "temperature"
  | "tint"
  | "highlights"
  | "shadows"
  | "whites"
  | "blacks"
  | "clarity"
  | "dehaze"
  | "vignette"
  | "grain"
  | "sharpen"
  | "gaussianBlur"
  | "boxBlur"
  | "motionBlur"
  | "radialBlur"
  | "pixelate"
  | "mosaic"
  | "halftone"
  | "posterize"
  | "solarize"
  | "threshold"
  | "invert"
  | "grayscale"
  | "sepia"
  | "sobelEdge"
  | "laplacianEdge"
  | "emboss"
  | "kuwahara"
  | "oilPaint"
  | "chromaticAberration"
  | "crtScanlines"
  | "vhsTracking"
  | "glitchShift"
  | "bloom"
  | "duotone"
  | "colorBlindProtanopia"
  | "colorBlindDeuteranopia"
  | "colorBlindTritanopia"
  | "crossProcess"
  | "kodachrome"
  | "tealOrange"
  | "vintageFade"
  | "noir";

export interface FilterStep {
  id: string;
  kind: FilterKind;
  intensity: number; // typically -1..1 or 0..1 depending on filter
  params?: Record<string, number | string>;
  enabled?: boolean;
}

export interface FilterPresetMeta {
  kind: FilterKind;
  label: string;
  category: "Tone & Color" | "Film & Stylize" | "Blur & Sharpen" | "Edge & Artistic" | "Retro & Glitch" | "Accessibility";
  min: number;
  max: number;
  step: number;
  defaultIntensity: number;
}

export const FILTER_CATALOG: readonly FilterPresetMeta[] = [
  { kind: "brightness", label: "Brightness", category: "Tone & Color", min: -1, max: 1, step: 0.02, defaultIntensity: 0.15 },
  { kind: "contrast", label: "Contrast", category: "Tone & Color", min: -1, max: 1, step: 0.02, defaultIntensity: 0.2 },
  { kind: "saturation", label: "Saturation", category: "Tone & Color", min: -1, max: 1, step: 0.02, defaultIntensity: 0.25 },
  { kind: "vibrance", label: "Vibrance", category: "Tone & Color", min: -1, max: 1, step: 0.02, defaultIntensity: 0.3 },
  { kind: "hue", label: "Hue Shift", category: "Tone & Color", min: -180, max: 180, step: 1, defaultIntensity: 30 },
  { kind: "exposure", label: "Exposure (EV)", category: "Tone & Color", min: -2, max: 2, step: 0.05, defaultIntensity: 0.4 },
  { kind: "gamma", label: "Gamma", category: "Tone & Color", min: 0.2, max: 3, step: 0.05, defaultIntensity: 1.2 },
  { kind: "temperature", label: "Warmth / Temp", category: "Tone & Color", min: -1, max: 1, step: 0.02, defaultIntensity: 0.2 },
  { kind: "tint", label: "Green / Magenta Tint", category: "Tone & Color", min: -1, max: 1, step: 0.02, defaultIntensity: 0.15 },
  { kind: "highlights", label: "Highlights", category: "Tone & Color", min: -1, max: 1, step: 0.02, defaultIntensity: -0.25 },
  { kind: "shadows", label: "Shadows", category: "Tone & Color", min: -1, max: 1, step: 0.02, defaultIntensity: 0.25 },
  { kind: "whites", label: "Whites", category: "Tone & Color", min: -1, max: 1, step: 0.02, defaultIntensity: 0.15 },
  { kind: "blacks", label: "Blacks", category: "Tone & Color", min: -1, max: 1, step: 0.02, defaultIntensity: -0.15 },
  { kind: "clarity", label: "Clarity", category: "Tone & Color", min: 0, max: 1, step: 0.02, defaultIntensity: 0.35 },
  { kind: "dehaze", label: "Dehaze", category: "Tone & Color", min: 0, max: 1, step: 0.02, defaultIntensity: 0.3 },
  { kind: "invert", label: "Invert", category: "Tone & Color", min: 0, max: 1, step: 0.05, defaultIntensity: 1 },
  { kind: "grayscale", label: "Grayscale", category: "Tone & Color", min: 0, max: 1, step: 0.05, defaultIntensity: 1 },
  { kind: "sepia", label: "Sepia", category: "Film & Stylize", min: 0, max: 1, step: 0.02, defaultIntensity: 0.85 },
  { kind: "vignette", label: "Vignette", category: "Film & Stylize", min: 0, max: 1, step: 0.02, defaultIntensity: 0.45 },
  { kind: "grain", label: "Film Grain", category: "Film & Stylize", min: 0, max: 1, step: 0.02, defaultIntensity: 0.25 },
  { kind: "crossProcess", label: "Cross Process", category: "Film & Stylize", min: 0, max: 1, step: 0.02, defaultIntensity: 0.7 },
  { kind: "kodachrome", label: "Kodachrome Film", category: "Film & Stylize", min: 0, max: 1, step: 0.02, defaultIntensity: 0.75 },
  { kind: "tealOrange", label: "Teal & Orange", category: "Film & Stylize", min: 0, max: 1, step: 0.02, defaultIntensity: 0.65 },
  { kind: "vintageFade", label: "Vintage Fade", category: "Film & Stylize", min: 0, max: 1, step: 0.02, defaultIntensity: 0.7 },
  { kind: "noir", label: "High-Contrast Noir", category: "Film & Stylize", min: 0, max: 1, step: 0.02, defaultIntensity: 0.9 },
  { kind: "duotone", label: "Duotone Indigo/Amber", category: "Film & Stylize", min: 0, max: 1, step: 0.02, defaultIntensity: 0.85 },
  { kind: "gaussianBlur", label: "Gaussian Blur", category: "Blur & Sharpen", min: 0, max: 12, step: 0.5, defaultIntensity: 2.5 },
  { kind: "boxBlur", label: "Box Blur", category: "Blur & Sharpen", min: 0, max: 12, step: 1, defaultIntensity: 2 },
  { kind: "motionBlur", label: "Motion Blur", category: "Blur & Sharpen", min: 0, max: 16, step: 1, defaultIntensity: 6 },
  { kind: "radialBlur", label: "Radial Spin/Zoom Blur", category: "Blur & Sharpen", min: 0, max: 1, step: 0.02, defaultIntensity: 0.35 },
  { kind: "sharpen", label: "Unsharp Mask", category: "Blur & Sharpen", min: 0, max: 2, step: 0.05, defaultIntensity: 0.65 },
  { kind: "bloom", label: "Bloom Glow", category: "Blur & Sharpen", min: 0, max: 1, step: 0.02, defaultIntensity: 0.45 },
  { kind: "pixelate", label: "Pixelate", category: "Edge & Artistic", min: 2, max: 48, step: 1, defaultIntensity: 8 },
  { kind: "mosaic", label: "Mosaic Tiles", category: "Edge & Artistic", min: 2, max: 48, step: 1, defaultIntensity: 10 },
  { kind: "halftone", label: "Halftone Dots", category: "Edge & Artistic", min: 3, max: 24, step: 1, defaultIntensity: 6 },
  { kind: "posterize", label: "Posterize Levels", category: "Edge & Artistic", min: 2, max: 16, step: 1, defaultIntensity: 5 },
  { kind: "solarize", label: "Solarize", category: "Edge & Artistic", min: 0, max: 1, step: 0.02, defaultIntensity: 0.5 },
  { kind: "threshold", label: "Binary Threshold", category: "Edge & Artistic", min: 0, max: 1, step: 0.02, defaultIntensity: 0.5 },
  { kind: "sobelEdge", label: "Sobel Edge Detect", category: "Edge & Artistic", min: 0, max: 1, step: 0.02, defaultIntensity: 1 },
  { kind: "laplacianEdge", label: "Laplacian Edge", category: "Edge & Artistic", min: 0, max: 1, step: 0.02, defaultIntensity: 1 },
  { kind: "emboss", label: "3D Emboss", category: "Edge & Artistic", min: 0, max: 2, step: 0.05, defaultIntensity: 1 },
  { kind: "kuwahara", label: "Kuwahara Painterly", category: "Edge & Artistic", min: 1, max: 5, step: 1, defaultIntensity: 2 },
  { kind: "oilPaint", label: "Oil Paint Quantize", category: "Edge & Artistic", min: 1, max: 4, step: 1, defaultIntensity: 2 },
  { kind: "chromaticAberration", label: "Chromatic Aberration", category: "Retro & Glitch", min: 0, max: 12, step: 1, defaultIntensity: 4 },
  { kind: "crtScanlines", label: "CRT Scanlines", category: "Retro & Glitch", min: 0, max: 1, step: 0.02, defaultIntensity: 0.6 },
  { kind: "vhsTracking", label: "VHS Tape Tracking", category: "Retro & Glitch", min: 0, max: 1, step: 0.02, defaultIntensity: 0.5 },
  { kind: "glitchShift", label: "RGB Glitch Slice", category: "Retro & Glitch", min: 0, max: 1, step: 0.02, defaultIntensity: 0.45 },
  { kind: "colorBlindProtanopia", label: "Sim: Protanopia", category: "Accessibility", min: 0, max: 1, step: 0.05, defaultIntensity: 1 },
  { kind: "colorBlindDeuteranopia", label: "Sim: Deuteranopia", category: "Accessibility", min: 0, max: 1, step: 0.05, defaultIntensity: 1 },
  { kind: "colorBlindTritanopia", label: "Sim: Tritanopia", category: "Accessibility", min: 0, max: 1, step: 0.05, defaultIntensity: 1 },
];

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

/**
 * Parse an Adobe / Iridas `.cube` 3D LUT text file.
 */
export function parseCubeLut(text: string): CubeLut {
  let title = "Untitled LUT";
  let size = 0;
  let domainMin: [number, number, number] = [0, 0, 0];
  let domainMax: [number, number, number] = [1, 1, 1];
  const values: number[] = [];

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const commentIdx = rawLine.indexOf("#");
    const line = (commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine).trim();
    if (!line) continue;
    const upper = line.toUpperCase();
    if (upper.startsWith("TITLE")) {
      const m = line.match(/TITLE\s+"?([^"]*)"?/i);
      if (m) title = m[1].trim() || title;
      continue;
    }
    if (upper.startsWith("LUT_3D_SIZE")) {
      const parts = line.split(/\s+/);
      size = Number.parseInt(parts[1] ?? "0", 10);
      if (!Number.isFinite(size) || size < 2 || size > 65) {
        throw new Error(`Invalid LUT_3D_SIZE: ${parts[1] ?? "missing"}`);
      }
      continue;
    }
    if (upper.startsWith("DOMAIN_MIN")) {
      const p = line.split(/\s+/).slice(1).map(Number);
      if (p.length === 3 && p.every(Number.isFinite)) domainMin = [p[0], p[1], p[2]];
      continue;
    }
    if (upper.startsWith("DOMAIN_MAX")) {
      const p = line.split(/\s+/).slice(1).map(Number);
      if (p.length === 3 && p.every(Number.isFinite)) domainMax = [p[0], p[1], p[2]];
      continue;
    }
    if (/^[A-Z_]+/.test(upper) && !/^[+-]?\d/.test(line)) continue;
    const nums = line.split(/\s+/);
    if (nums.length >= 3) {
      const r = Number(nums[0]);
      const g = Number(nums[1]);
      const b = Number(nums[2]);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        values.push(r, g, b);
      }
    }
  }

  if (size < 2) {
    const inferred = Math.round(Math.cbrt(values.length / 3));
    if (inferred >= 2 && inferred * inferred * inferred * 3 === values.length) {
      size = inferred;
    } else {
      throw new Error("Missing or invalid LUT_3D_SIZE in .cube file.");
    }
  }
  const expected = size * size * size * 3;
  if (values.length < expected) {
    throw new Error(`Incomplete .cube LUT: expected ${expected / 3} entries, got ${values.length / 3}.`);
  }
  return { title, size, domainMin, domainMax, table: new Float32Array(values.slice(0, expected)) };
}

/**
 * Apply a 3D `.cube` LUT to RGBA pixel buffer via trilinear interpolation.
 */
export function applyCubeLutRgba(
  src: Uint8ClampedArray,
  lut: CubeLut,
  strength = 1,
): Uint8ClampedArray {
  const wasmOut = applyCubeLutWasmSync(
    src,
    lut.table,
    lut.size,
    lut.domainMin,
    lut.domainMax,
    strength,
  );
  if (wasmOut) return wasmOut;
  const out = new Uint8ClampedArray(src.length);
  const s = lut.size;
  const maxIdx = s - 1;
  const t = lut.table;
  const mix = clamp01(strength);
  const minR = lut.domainMin[0];
  const minG = lut.domainMin[1];
  const minB = lut.domainMin[2];
  const spanR = lut.domainMax[0] - minR || 1;
  const spanG = lut.domainMax[1] - minG || 1;
  const spanB = lut.domainMax[2] - minB || 1;

  const sample = (ri: number, gi: number, bi: number, ch: number): number =>
    t[((bi * s + gi) * s + ri) * 3 + ch];

  for (let i = 0; i < src.length; i += 4) {
    const sr = src[i] / 255;
    const sg = src[i + 1] / 255;
    const sb = src[i + 2] / 255;
    const fr = clamp01((sr - minR) / spanR) * maxIdx;
    const fg = clamp01((sg - minG) / spanG) * maxIdx;
    const fb = clamp01((sb - minB) / spanB) * maxIdx;

    const r0 = Math.floor(fr);
    const g0 = Math.floor(fg);
    const b0 = Math.floor(fb);
    const r1 = Math.min(maxIdx, r0 + 1);
    const g1 = Math.min(maxIdx, g0 + 1);
    const b1 = Math.min(maxIdx, b0 + 1);
    const dr = fr - r0;
    const dg = fg - g0;
    const db = fb - b0;

    for (let ch = 0; ch < 3; ch++) {
      const c000 = sample(r0, g0, b0, ch);
      const c100 = sample(r1, g0, b0, ch);
      const c010 = sample(r0, g1, b0, ch);
      const c110 = sample(r1, g1, b0, ch);
      const c001 = sample(r0, g0, b1, ch);
      const c101 = sample(r1, g0, b1, ch);
      const c011 = sample(r0, g1, b1, ch);
      const c111 = sample(r1, g1, b1, ch);

      const c00 = c000 + (c100 - c000) * dr;
      const c10 = c010 + (c110 - c010) * dr;
      const c01 = c001 + (c101 - c001) * dr;
      const c11 = c011 + (c111 - c011) * dr;
      const c0 = c00 + (c10 - c00) * dg;
      const c1 = c01 + (c11 - c01) * dg;
      const mapped = c0 + (c1 - c0) * db;
      const orig = ch === 0 ? sr : ch === 1 ? sg : sb;
      out[i + ch] = clampByte((orig + (mapped - orig) * mix) * 255);
    }
    out[i + 3] = src[i + 3];
  }
  return out;
}

/**
 * Evaluate monotone cubic Hermite spline (Fritsch-Carlson) into a 256-byte LUT.
 */
export function evaluateCurveLut(points: readonly CurvePoint[]): Uint8Array {
  const lut = new Uint8Array(256);
  const sorted = [...points]
    .map((p) => ({ x: clamp01(p.x), y: clamp01(p.y) }))
    .sort((a, b) => a.x - b.x);
  if (sorted.length === 0) {
    for (let i = 0; i < 256; i++) lut[i] = i;
    return lut;
  }
  if (sorted.length === 1) {
    lut.fill(clampByte(sorted[0].y * 255));
    return lut;
  }
  // Deduplicate identical x
  const pts: CurvePoint[] = [];
  for (const p of sorted) {
    if (pts.length && Math.abs(pts[pts.length - 1].x - p.x) < 1e-4) {
      pts[pts.length - 1] = p;
    } else {
      pts.push(p);
    }
  }
  const n = pts.length;
  const dx = new Float64Array(n - 1);
  const dy = new Float64Array(n - 1);
  const slope = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    dx[i] = pts[i + 1].x - pts[i].x;
    dy[i] = pts[i + 1].y - pts[i].y;
    slope[i] = dy[i] / Math.max(1e-6, dx[i]);
  }
  const tangents = new Float64Array(n);
  tangents[0] = slope[0];
  tangents[n - 1] = slope[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (slope[i - 1] * slope[i] <= 0) {
      tangents[i] = 0;
    } else {
      tangents[i] = (slope[i - 1] + slope[i]) * 0.5;
    }
  }
  for (let i = 0; i < n - 1; i++) {
    if (Math.abs(slope[i]) < 1e-6) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
    } else {
      const a = tangents[i] / slope[i];
      const b = tangents[i + 1] / slope[i];
      const mag = a * a + b * b;
      if (mag > 9) {
        const tau = 3 / Math.sqrt(mag);
        tangents[i] = tau * a * slope[i];
        tangents[i + 1] = tau * b * slope[i];
      }
    }
  }

  for (let i = 0; i < 256; i++) {
    const x = i / 255;
    if (x <= pts[0].x) {
      lut[i] = clampByte(pts[0].y * 255);
      continue;
    }
    if (x >= pts[n - 1].x) {
      lut[i] = clampByte(pts[n - 1].y * 255);
      continue;
    }
    let seg = 0;
    while (seg < n - 2 && x > pts[seg + 1].x) seg++;
    const h = dx[seg];
    const t = (x - pts[seg].x) / h;
    const t2 = t * t;
    const t3 = t2 * t;
    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;
    const y = h00 * pts[seg].y + h10 * h * tangents[seg] + h01 * pts[seg + 1].y + h11 * h * tangents[seg + 1];
    lut[i] = clampByte(clamp01(y) * 255);
  }
  return lut;
}

export function applyToneCurvesRgba(src: Uint8ClampedArray, curves: ToneCurves): Uint8ClampedArray {
  const mLut = curves.master ? evaluateCurveLut(curves.master) : null;
  const rLut = curves.red ? evaluateCurveLut(curves.red) : null;
  const gLut = curves.green ? evaluateCurveLut(curves.green) : null;
  const bLut = curves.blue ? evaluateCurveLut(curves.blue) : null;
  if (!mLut && !rLut && !gLut && !bLut) return new Uint8ClampedArray(src);

  const out = new Uint8ClampedArray(src.length);
  for (let i = 0; i < src.length; i += 4) {
    let r = src[i];
    let g = src[i + 1];
    let b = src[i + 2];
    if (rLut) r = rLut[r];
    if (gLut) g = gLut[g];
    if (bLut) b = bLut[b];
    if (mLut) {
      r = mLut[r];
      g = mLut[g];
      b = mLut[b];
    }
    out[i] = r;
    out[i + 1] = g;
    out[i + 2] = b;
    out[i + 3] = src[i + 3];
  }
  return out;
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) * 0.5;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h / 6, s, l];
}

function hue2rgb(p: number, q: number, t: number): number {
  let tt = t;
  if (tt < 0) tt += 1;
  if (tt > 1) tt -= 1;
  if (tt < 1 / 6) return p + (q - p) * 6 * tt;
  if (tt < 1 / 2) return q;
  if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
  return p;
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [hue2rgb(p, q, h + 1 / 3), hue2rgb(p, q, h), hue2rgb(p, q, h - 1 / 3)];
}

function separablyBlur(src: Uint8ClampedArray, w: number, h: number, radius: number, gaussian: boolean): Uint8ClampedArray {
  const wasmOut = blurRgbaWasmSync(src, w, h, radius, gaussian);
  if (wasmOut) return wasmOut;
  const r = Math.max(1, Math.min(24, Math.round(radius)));
  const kSize = r * 2 + 1;
  const kernel = new Float32Array(kSize);
  let kSum = 0;
  const sigma = Math.max(0.5, r * 0.5);
  for (let i = -r; i <= r; i++) {
    const wt = gaussian ? Math.exp(-(i * i) / (2 * sigma * sigma)) : 1;
    kernel[i + r] = wt;
    kSum += wt;
  }
  for (let i = 0; i < kSize; i++) kernel[i] /= kSum;

  const tmp = new Float32Array(src.length);
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      let ar = 0, ag = 0, ab = 0, aa = 0;
      for (let k = -r; k <= r; k++) {
        const sx = x + k < 0 ? 0 : x + k >= w ? w - 1 : x + k;
        const idx = (rowOff + sx) * 4;
        const wt = kernel[k + r];
        ar += src[idx] * wt;
        ag += src[idx + 1] * wt;
        ab += src[idx + 2] * wt;
        aa += src[idx + 3] * wt;
      }
      const o = (rowOff + x) * 4;
      tmp[o] = ar;
      tmp[o + 1] = ag;
      tmp[o + 2] = ab;
      tmp[o + 3] = aa;
    }
  }

  const out = new Uint8ClampedArray(src.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let ar = 0, ag = 0, ab = 0, aa = 0;
      for (let k = -r; k <= r; k++) {
        const sy = y + k < 0 ? 0 : y + k >= h ? h - 1 : y + k;
        const idx = (sy * w + x) * 4;
        const wt = kernel[k + r];
        ar += tmp[idx] * wt;
        ag += tmp[idx + 1] * wt;
        ab += tmp[idx + 2] * wt;
        aa += tmp[idx + 3] * wt;
      }
      const o = (y * w + x) * 4;
      out[o] = clampByte(ar);
      out[o + 1] = clampByte(ag);
      out[o + 2] = clampByte(ab);
      out[o + 3] = clampByte(aa);
    }
  }
  return out;
}

function applySingleFilterCpu(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  step: FilterStep,
): Uint8ClampedArray {
  const intensity = step.intensity;
  const out = new Uint8ClampedArray(src.length);
  const pixelCount = w * h;

  const matrixFilter = (m: readonly number[], mix: number): Uint8ClampedArray => {
    const t = clamp01(mix);
    for (let i = 0; i < src.length; i += 4) {
      const r = src[i], g = src[i + 1], b = src[i + 2];
      const nr = m[0] * r + m[1] * g + m[2] * b;
      const ng = m[3] * r + m[4] * g + m[5] * b;
      const nb = m[6] * r + m[7] * g + m[8] * b;
      out[i] = clampByte(r + (nr - r) * t);
      out[i + 1] = clampByte(g + (ng - g) * t);
      out[i + 2] = clampByte(b + (nb - b) * t);
      out[i + 3] = src[i + 3];
    }
    return out;
  };

  switch (step.kind) {
    case "gaussianBlur":
      return separablyBlur(src, w, h, Math.max(0.5, intensity), true);
    case "boxBlur":
      return separablyBlur(src, w, h, Math.max(1, intensity), false);
    case "motionBlur": {
      const dist = Math.max(1, Math.min(24, Math.round(intensity)));
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let ar = 0, ag = 0, ab = 0;
          for (let k = -dist; k <= dist; k++) {
            const sx = x + k < 0 ? 0 : x + k >= w ? w - 1 : x + k;
            const idx = (y * w + sx) * 4;
            ar += src[idx];
            ag += src[idx + 1];
            ab += src[idx + 2];
          }
          const denom = dist * 2 + 1;
          const o = (y * w + x) * 4;
          out[o] = clampByte(ar / denom);
          out[o + 1] = clampByte(ag / denom);
          out[o + 2] = clampByte(ab / denom);
          out[o + 3] = src[o + 3];
        }
      }
      return out;
    }
    case "radialBlur": {
      const amt = clamp01(intensity) * 0.08;
      const cx = w * 0.5;
      const cy = h * 0.5;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let ar = 0, ag = 0, ab = 0;
          for (let s = 0; s < 7; s++) {
            const scale = 1 - amt * (s / 6);
            const sx = Math.max(0, Math.min(w - 1, Math.round(cx + (x - cx) * scale)));
            const sy = Math.max(0, Math.min(h - 1, Math.round(cy + (y - cy) * scale)));
            const idx = (sy * w + sx) * 4;
            ar += src[idx];
            ag += src[idx + 1];
            ab += src[idx + 2];
          }
          const o = (y * w + x) * 4;
          out[o] = clampByte(ar / 7);
          out[o + 1] = clampByte(ag / 7);
          out[o + 2] = clampByte(ab / 7);
          out[o + 3] = src[o + 3];
        }
      }
      return out;
    }
    case "sharpen":
    case "clarity": {
      const blur = separablyBlur(src, w, h, step.kind === "clarity" ? 3 : 1, true);
      const amt = step.kind === "clarity" ? intensity * 1.1 : intensity;
      for (let i = 0; i < src.length; i += 4) {
        out[i] = clampByte(src[i] + (src[i] - blur[i]) * amt);
        out[i + 1] = clampByte(src[i + 1] + (src[i + 1] - blur[i + 1]) * amt);
        out[i + 2] = clampByte(src[i + 2] + (src[i + 2] - blur[i + 2]) * amt);
        out[i + 3] = src[i + 3];
      }
      return out;
    }
    case "bloom": {
      const blur = separablyBlur(src, w, h, 4, true);
      const amt = clamp01(intensity);
      for (let i = 0; i < src.length; i += 4) {
        const luma = (0.299 * blur[i] + 0.587 * blur[i + 1] + 0.114 * blur[i + 2]) / 255;
        const boost = luma > 0.55 ? (luma - 0.55) * 2.2 * amt : 0;
        out[i] = clampByte(src[i] + blur[i] * boost);
        out[i + 1] = clampByte(src[i + 1] + blur[i + 1] * boost);
        out[i + 2] = clampByte(src[i + 2] + blur[i + 2] * boost);
        out[i + 3] = src[i + 3];
      }
      return out;
    }
    case "pixelate":
    case "mosaic": {
      const block = Math.max(2, Math.round(intensity));
      for (let by = 0; by < h; by += block) {
        for (let bx = 0; bx < w; bx += block) {
          const sx = Math.min(w - 1, bx + Math.floor(block * 0.5));
          const sy = Math.min(h - 1, by + Math.floor(block * 0.5));
          const si = (sy * w + sx) * 4;
          const r = src[si], g = src[si + 1], b = src[si + 2];
          for (let y = by; y < Math.min(h, by + block); y++) {
            for (let x = bx; x < Math.min(w, bx + block); x++) {
              const di = (y * w + x) * 4;
              if (step.kind === "mosaic" && (x === bx || y === by)) {
                out[di] = clampByte(r * 0.72);
                out[di + 1] = clampByte(g * 0.72);
                out[di + 2] = clampByte(b * 0.72);
              } else {
                out[di] = r;
                out[di + 1] = g;
                out[di + 2] = b;
              }
              out[di + 3] = src[di + 3];
            }
          }
        }
      }
      return out;
    }
    case "halftone": {
      const cell = Math.max(3, Math.round(intensity));
      const half = cell * 0.5;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const cx = Math.floor(x / cell) * cell + half;
          const cy = Math.floor(y / cell) * cell + half;
          const sx = Math.min(w - 1, Math.floor(cx));
          const sy = Math.min(h - 1, Math.floor(cy));
          const si = (sy * w + sx) * 4;
          const lum = (0.299 * src[si] + 0.587 * src[si + 1] + 0.114 * src[si + 2]) / 255;
          const dist = Math.hypot(x - cx, y - cy) / (half * Math.SQRT2);
          const v = dist > (1 - lum) ? 245 : 22;
          const di = (y * w + x) * 4;
          out[di] = v;
          out[di + 1] = v;
          out[di + 2] = v;
          out[di + 3] = src[di + 3];
        }
      }
      return out;
    }
    case "sobelEdge":
    case "laplacianEdge":
    case "emboss": {
      const mode = step.kind === "sobelEdge" ? 0 : step.kind === "laplacianEdge" ? 1 : 2;
      const wasmOut = edgeEmbossRgbaWasmSync(src, w, h, mode, intensity);
      if (wasmOut) return wasmOut;
      const luma = new Float32Array(pixelCount);
      for (let i = 0; i < pixelCount; i++) {
        const j = i * 4;
        luma[i] = 0.299 * src[j] + 0.587 * src[j + 1] + 0.114 * src[j + 2];
      }
      const mix = step.kind === "emboss" ? clamp01(intensity * 0.5) : clamp01(intensity);
      const getL = (x: number, y: number) =>
        luma[Math.max(0, Math.min(h - 1, y)) * w + Math.max(0, Math.min(w - 1, x))];
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          let edge: number;
          if (step.kind === "sobelEdge") {
            const gx = -getL(x - 1, y - 1) - 2 * getL(x - 1, y) - getL(x - 1, y + 1) +
              getL(x + 1, y - 1) + 2 * getL(x + 1, y) + getL(x + 1, y + 1);
            const gy = -getL(x - 1, y - 1) - 2 * getL(x, y - 1) - getL(x + 1, y - 1) +
              getL(x - 1, y + 1) + 2 * getL(x, y + 1) + getL(x + 1, y + 1);
            edge = Math.min(255, Math.hypot(gx, gy));
          } else if (step.kind === "laplacianEdge") {
            const lap = 4 * getL(x, y) - getL(x - 1, y) - getL(x + 1, y) - getL(x, y - 1) - getL(x, y + 1);
            edge = Math.min(255, Math.abs(lap) * 2.2);
          } else {
            const e = 128 + (-2 * getL(x - 1, y - 1) - getL(x, y - 1) - getL(x - 1, y) + getL(x + 1, y) + getL(x, y + 1) + 2 * getL(x + 1, y + 1)) * intensity;
            edge = Math.max(0, Math.min(255, e));
          }
          out[i] = clampByte(src[i] + (edge - src[i]) * mix);
          out[i + 1] = clampByte(src[i + 1] + (edge - src[i + 1]) * mix);
          out[i + 2] = clampByte(src[i + 2] + (edge - src[i + 2]) * mix);
          out[i + 3] = src[i + 3];
        }
      }
      return out;
    }
    case "kuwahara":
    case "oilPaint": {
      const r = Math.max(1, Math.min(4, Math.round(intensity)));
      const levels = step.kind === "oilPaint" ? 12 : 0;
      const wasmOut = kuwaharaRgbaWasmSync(src, w, h, r, levels);
      if (wasmOut) return wasmOut;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let bestVar = Infinity;
          let bestR = src[(y * w + x) * 4];
          let bestG = src[(y * w + x) * 4 + 1];
          let bestB = src[(y * w + x) * 4 + 2];
          const quads = [
            [-r, 0, -r, 0],
            [0, r, -r, 0],
            [-r, 0, 0, r],
            [0, r, 0, r],
          ];
          for (const [x0, x1, y0, y1] of quads) {
            let sr = 0, sg = 0, sb = 0, sl = 0, sl2 = 0, cnt = 0;
            for (let dy = y0; dy <= y1; dy++) {
              const yy = Math.max(0, Math.min(h - 1, y + dy));
              for (let dx = x0; dx <= x1; dx++) {
                const xx = Math.max(0, Math.min(w - 1, x + dx));
                const idx = (yy * w + xx) * 4;
                const rv = src[idx], gv = src[idx + 1], bv = src[idx + 2];
                const lum = 0.299 * rv + 0.587 * gv + 0.114 * bv;
                sr += rv; sg += gv; sb += bv; sl += lum; sl2 += lum * lum; cnt++;
              }
            }
            const mean = sl / cnt;
            const variance = sl2 / cnt - mean * mean;
            if (variance < bestVar) {
              bestVar = variance;
              bestR = sr / cnt;
              bestG = sg / cnt;
              bestB = sb / cnt;
            }
          }
          const o = (y * w + x) * 4;
          if (levels > 0) {
            const q = 255 / levels;
            out[o] = clampByte(Math.round(bestR / q) * q);
            out[o + 1] = clampByte(Math.round(bestG / q) * q);
            out[o + 2] = clampByte(Math.round(bestB / q) * q);
          } else {
            out[o] = clampByte(bestR);
            out[o + 1] = clampByte(bestG);
            out[o + 2] = clampByte(bestB);
          }
          out[o + 3] = src[o + 3];
        }
      }
      return out;
    }
    case "chromaticAberration": {
      const shift = Math.max(0, Math.round(intensity));
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const xr = Math.max(0, Math.min(w - 1, x - shift));
          const xb = Math.max(0, Math.min(w - 1, x + shift));
          const o = (y * w + x) * 4;
          out[o] = src[(y * w + xr) * 4];
          out[o + 1] = src[o + 1];
          out[o + 2] = src[(y * w + xb) * 4 + 2];
          out[o + 3] = src[o + 3];
        }
      }
      return out;
    }
    case "glitchShift":
    case "vhsTracking": {
      const strength = clamp01(intensity);
      const maxShift = Math.max(1, Math.round(w * 0.05 * strength));
      for (let y = 0; y < h; y++) {
        const wave = Math.sin(y * 0.25) * Math.cos(y * 0.07);
        const rowShift = step.kind === "glitchShift"
          ? (Math.abs(wave) > 0.72 ? Math.round(wave * maxShift) : 0)
          : (y % 17 < 2 ? Math.round(Math.sin(y) * maxShift * 0.6) : 0);
        for (let x = 0; x < w; x++) {
          const sxR = Math.max(0, Math.min(w - 1, x + rowShift));
          const sxG = Math.max(0, Math.min(w - 1, x));
          const sxB = Math.max(0, Math.min(w - 1, x - rowShift));
          const o = (y * w + x) * 4;
          out[o] = src[(y * w + sxR) * 4];
          out[o + 1] = src[(y * w + sxG) * 4 + 1];
          out[o + 2] = src[(y * w + sxB) * 4 + 2];
          out[o + 3] = src[o + 3];
        }
      }
      return out;
    }
    case "sepia":
      return matrixFilter([0.393, 0.769, 0.189, 0.349, 0.686, 0.168, 0.272, 0.534, 0.131], intensity);
    case "colorBlindProtanopia":
      return matrixFilter([0.567, 0.433, 0, 0.558, 0.442, 0, 0, 0.242, 0.758], intensity);
    case "colorBlindDeuteranopia":
      return matrixFilter([0.625, 0.375, 0, 0.7, 0.3, 0, 0, 0.3, 0.7], intensity);
    case "colorBlindTritanopia":
      return matrixFilter([0.95, 0.05, 0, 0, 0.433, 0.567, 0, 0.475, 0.525], intensity);
    default: {
      // Fast per-pixel branch
      const halfW = w * 0.5;
      const halfH = h * 0.5;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          let r = src[i] / 255;
          let g = src[i + 1] / 255;
          let b = src[i + 2] / 255;
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;

          switch (step.kind) {
            case "brightness":
              r += intensity; g += intensity; b += intensity;
              break;
            case "contrast": {
              const f = 1 + intensity;
              r = (r - 0.5) * f + 0.5;
              g = (g - 0.5) * f + 0.5;
              b = (b - 0.5) * f + 0.5;
              break;
            }
            case "exposure": {
              const mul = Math.pow(2, intensity);
              r *= mul; g *= mul; b *= mul;
              break;
            }
            case "gamma": {
              const inv = 1 / Math.max(0.1, intensity);
              r = Math.pow(clamp01(r), inv);
              g = Math.pow(clamp01(g), inv);
              b = Math.pow(clamp01(b), inv);
              break;
            }
            case "saturation": {
              const f = 1 + intensity;
              r = lum + (r - lum) * f;
              g = lum + (g - lum) * f;
              b = lum + (b - lum) * f;
              break;
            }
            case "vibrance": {
              const mx = Math.max(r, g, b);
              const mn = Math.min(r, g, b);
              const sat = mx - mn;
              const boost = 1 + intensity * (1 - sat);
              r = lum + (r - lum) * boost;
              g = lum + (g - lum) * boost;
              b = lum + (b - lum) * boost;
              break;
            }
            case "hue": {
              const [hh, ss, ll] = rgbToHsl(clamp01(r), clamp01(g), clamp01(b));
              const nh = (hh + intensity / 360 + 1) % 1;
              [r, g, b] = hslToRgb(nh, ss, ll);
              break;
            }
            case "temperature":
              r += intensity * 0.16;
              b -= intensity * 0.16;
              break;
            case "tint":
              g += intensity * 0.14;
              r -= intensity * 0.06;
              b -= intensity * 0.06;
              break;
            case "highlights": {
              const wgt = clamp01((lum - 0.5) * 2);
              const delta = intensity * 0.35 * wgt;
              r += delta; g += delta; b += delta;
              break;
            }
            case "shadows": {
              const wgt = clamp01((0.5 - lum) * 2);
              const delta = intensity * 0.35 * wgt;
              r += delta; g += delta; b += delta;
              break;
            }
            case "whites": {
              const wgt = clamp01((lum - 0.72) * 3.5);
              r += intensity * 0.3 * wgt; g += intensity * 0.3 * wgt; b += intensity * 0.3 * wgt;
              break;
            }
            case "blacks": {
              const wgt = clamp01((0.28 - lum) * 3.5);
              r += intensity * 0.3 * wgt; g += intensity * 0.3 * wgt; b += intensity * 0.3 * wgt;
              break;
            }
            case "dehaze": {
              const lift = -0.08 * intensity;
              const gain = 1 + 0.25 * intensity;
              r = (r + lift) * gain;
              g = (g + lift) * gain;
              b = (b + lift) * gain;
              break;
            }
            case "invert": {
              const t = clamp01(intensity);
              r = r + ((1 - r) - r) * t;
              g = g + ((1 - g) - g) * t;
              b = b + ((1 - b) - b) * t;
              break;
            }
            case "grayscale": {
              const t = clamp01(intensity);
              r = r + (lum - r) * t;
              g = g + (lum - g) * t;
              b = b + (lum - b) * t;
              break;
            }
            case "vignette": {
              const dx = (x - halfW) / Math.max(1, halfW);
              const dy = (y - halfH) / Math.max(1, halfH);
              const d = Math.hypot(dx, dy);
              const vig = 1 - clamp01((d - 0.45) * 0.9) * clamp01(intensity);
              r *= vig; g *= vig; b *= vig;
              break;
            }
            case "grain": {
              // Deterministic spatial hash grain so tests & repeats remain reproducible
              const hash = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
              const n = (hash - Math.floor(hash) - 0.5) * intensity * 0.28;
              r += n; g += n; b += n;
              break;
            }
            case "posterize": {
              const lv = Math.max(2, Math.round(intensity)) - 1;
              r = Math.round(clamp01(r) * lv) / lv;
              g = Math.round(clamp01(g) * lv) / lv;
              b = Math.round(clamp01(b) * lv) / lv;
              break;
            }
            case "solarize": {
              const th = 1 - clamp01(intensity) * 0.7;
              if (r > th) r = 1 - r;
              if (g > th) g = 1 - g;
              if (b > th) b = 1 - b;
              break;
            }
            case "threshold": {
              const bin = lum >= clamp01(intensity) ? 1 : 0;
              r = bin; g = bin; b = bin;
              break;
            }
            case "crossProcess": {
              const t = clamp01(intensity);
              const nr = clamp01(r * 1.15 - 0.04);
              const ng = clamp01(g * 1.05 + 0.04);
              const nb = clamp01(b * 0.85 + 0.14);
              r += (nr - r) * t; g += (ng - g) * t; b += (nb - b) * t;
              break;
            }
            case "kodachrome": {
              const t = clamp01(intensity);
              const nr = clamp01(r * 1.12 + 0.02);
              const ng = clamp01(g * 0.98);
              const nb = clamp01(b * 0.88 - 0.02);
              r += (nr - r) * t; g += (ng - g) * t; b += (nb - b) * t;
              break;
            }
            case "tealOrange": {
              const t = clamp01(intensity);
              const w = clamp01((lum - 0.35) * 1.6);
              const nr = r * (1 - w * 0.2) + w * 0.95 * 0.25;
              const ng = g * 0.96 + (1 - w) * 0.08;
              const nb = b + (1 - w) * 0.16 - w * 0.12;
              r += (nr - r) * t; g += (ng - g) * t; b += (nb - b) * t;
              break;
            }
            case "vintageFade": {
              const t = clamp01(intensity);
              const nr = 0.08 + r * 0.86;
              const ng = 0.07 + g * 0.84;
              const nb = 0.11 + b * 0.78;
              r += (nr - r) * t; g += (ng - g) * t; b += (nb - b) * t;
              break;
            }
            case "noir": {
              const t = clamp01(intensity);
              const c = clamp01((lum - 0.45) * 1.7 + 0.45);
              r += (c - r) * t; g += (c - g) * t; b += (c - b) * t;
              break;
            }
            case "duotone": {
              const t = clamp01(intensity);
              const dr = 0.11 + lum * (0.96 - 0.11);
              const dg = 0.14 + lum * (0.68 - 0.14);
              const db = 0.38 + lum * (0.12 - 0.38);
              r += (dr - r) * t; g += (dg - g) * t; b += (db - b) * t;
              break;
            }
            case "crtScanlines": {
              const scan = y % 2 === 0 ? 1 : 1 - clamp01(intensity) * 0.55;
              r *= scan; g *= scan; b *= scan;
              break;
            }
            default:
              break;
          }

          out[i] = clampByte(clamp01(r) * 255);
          out[i + 1] = clampByte(clamp01(g) * 255);
          out[i + 2] = clampByte(clamp01(b) * 255);
          out[i + 3] = src[i + 3];
        }
      }
      return out;
    }
  }
}

export interface FilterChainOptions {
  filters?: readonly FilterStep[];
  curves?: ToneCurves;
  cubeLut?: CubeLut | null;
  lutStrength?: number;
}

/**
 * Pure-TS CPU reference pipeline for any combination of FilterSteps, ToneCurves, and .cube 3D LUT.
 */
export function applyFilterChainRgba(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  opts: FilterChainOptions,
): Uint8ClampedArray {
  let current: Uint8ClampedArray = new Uint8ClampedArray(src);
  for (const step of opts.filters ?? []) {
    if (step.enabled === false) continue;
    current = applySingleFilterCpu(current, width, height, step);
  }
  if (opts.curves) {
    current = applyToneCurvesRgba(current, opts.curves);
  }
  if (opts.cubeLut) {
    current = applyCubeLutRgba(current, opts.cubeLut, opts.lutStrength ?? 1);
  }
  return current;
}

/** Async wrapper that ensures Rust/WASM imaging kernels are loaded before running `applyFilterChainRgba`. */
export async function applyFilterChainRgbaAsync(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  opts: FilterChainOptions,
): Promise<Uint8ClampedArray> {
  await getImagingWasm();
  return applyFilterChainRgba(src, width, height, opts);
}
