import { histogramRgbaWasm, renderProceduralWasm } from "../wasm/imagingWasm.ts";

export interface RgbColor {
  r: number; // 0..255
  g: number; // 0..255
  b: number; // 0..255
}

export interface PaletteEntry {
  name: string;
  hex: string;
  rgb: RgbColor;
  ratio?: number;
}

export interface ColorConversions {
  hex: string;
  rgb: RgbColor;
  hsl: { h: number; s: number; l: number };
  hsv: { h: number; s: number; v: number };
  oklab: { L: number; a: number; b: number };
  oklch: { L: number; C: number; h: number };
  cmyk: { c: number; m: number; y: number; k: number };
}

function clamp255(n: number): number {
  return n < 0 ? 0 : n > 255 ? 255 : Math.round(n);
}

export function normalizeHex(hex: string): string {
  const clean = hex.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`.toUpperCase();
  }
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    return `#${clean}`.toUpperCase();
  }
  return "#000000";
}

export function hexToRgb(hex: string): RgbColor {
  const norm = normalizeHex(hex);
  return {
    r: Number.parseInt(norm.slice(1, 3), 16),
    g: Number.parseInt(norm.slice(3, 5), 16),
    b: Number.parseInt(norm.slice(5, 7), 16),
  };
}

export function rgbToHex(rgb: RgbColor): string {
  const h = (n: number) => clamp255(n).toString(16).padStart(2, "0").toUpperCase();
  return `#${h(rgb.r)}${h(rgb.g)}${h(rgb.b)}`;
}

export function rgbToHsl(rgb: RgbColor): { h: number; s: number; l: number } {
  const r = rgb.r / 255;
  const g = rgb.g / 255;
  const b = rgb.b / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) * 0.5;
  if (max === min) return { h: 0, s: 0, l: Math.round(l * 100) };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return { h: Math.round(h * 60), s: Math.round(s * 100), l: Math.round(l * 100) };
}

export function hslToRgb(h: number, s: number, l: number): RgbColor {
  const hh = (((h % 360) + 360) % 360) / 360;
  const ss = Math.max(0, Math.min(100, s)) / 100;
  const ll = Math.max(0, Math.min(100, l)) / 100;
  if (ss === 0) {
    const v = clamp255(ll * 255);
    return { r: v, g: v, b: v };
  }
  const q = ll < 0.5 ? ll * (1 + ss) : ll + ss - ll * ss;
  const p = 2 * ll - q;
  const hue2 = (t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return {
    r: clamp255(hue2(hh + 1 / 3) * 255),
    g: clamp255(hue2(hh) * 255),
    b: clamp255(hue2(hh - 1 / 3) * 255),
  };
}

function srgbToLinear(c: number): number {
  const x = c / 255;
  return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
}

export function rgbToOklab(rgb: RgbColor): { L: number; a: number; b: number } {
  const r = srgbToLinear(rgb.r);
  const g = srgbToLinear(rgb.g);
  const b = srgbToLinear(rgb.b);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return {
    L: Number((0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s).toFixed(4)),
    a: Number((1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s).toFixed(4)),
    b: Number((0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s).toFixed(4)),
  };
}

export function inspectColor(hex: string): ColorConversions {
  const norm = normalizeHex(hex);
  const rgb = hexToRgb(norm);
  const hsl = rgbToHsl(rgb);
  const r = rgb.r / 255;
  const g = rgb.g / 255;
  const b = rgb.b / 255;
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const sHsv = mx === 0 ? 0 : Math.round(((mx - mn) / mx) * 100);
  const vHsv = Math.round(mx * 100);

  const k = 1 - mx;
  const cmyk = k >= 1
    ? { c: 0, m: 0, y: 0, k: 100 }
    : {
      c: Math.round(((1 - r - k) / (1 - k)) * 100),
      m: Math.round(((1 - g - k) / (1 - k)) * 100),
      y: Math.round(((1 - b - k) / (1 - k)) * 100),
      k: Math.round(k * 100),
    };

  const oklab = rgbToOklab(rgb);
  const C = Number(Math.hypot(oklab.a, oklab.b).toFixed(4));
  const hRad = Math.atan2(oklab.b, oklab.a);
  const hDeg = Number((((hRad * 180) / Math.PI + 360) % 360).toFixed(1));
  return {
    hex: norm,
    rgb,
    hsl,
    hsv: { h: hsl.h, s: sHsv, v: vHsv },
    oklab,
    oklch: { L: oklab.L, C, h: C < 1e-4 ? 0 : hDeg },
    cmyk,
  };
}

export function relativeLuminance(rgb: RgbColor): number {
  return 0.2126 * srgbToLinear(rgb.r) + 0.7152 * srgbToLinear(rgb.g) + 0.0722 * srgbToLinear(rgb.b);
}

export function computeContrast(fgHex: string, bgHex: string): {
  wcagRatio: number;
  aaNormal: boolean;
  aaaNormal: boolean;
  aaLarge: boolean;
  apcaLc: number;
} {
  const fg = hexToRgb(fgHex);
  const bg = hexToRgb(bgHex);
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const ratio = Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2));

  // Simplified APCA-W3 Lc approximation
  const txtY = Math.pow(fg.r / 255, 2.4) * 0.2126729 + Math.pow(fg.g / 255, 2.4) * 0.7151522 + Math.pow(fg.b / 255, 2.4) * 0.072175;
  const bgY = Math.pow(bg.r / 255, 2.4) * 0.2126729 + Math.pow(bg.g / 255, 2.4) * 0.7151522 + Math.pow(bg.b / 255, 2.4) * 0.072175;
  const rawLc = bgY > txtY
    ? (Math.pow(bgY, 0.56) - Math.pow(txtY, 0.57)) * 1.14 * 100
    : (Math.pow(bgY, 0.65) - Math.pow(txtY, 0.62)) * 1.14 * 100;

  return {
    wcagRatio: ratio,
    aaNormal: ratio >= 4.5,
    aaaNormal: ratio >= 7,
    aaLarge: ratio >= 3,
    apcaLc: Number(rawLc.toFixed(1)),
  };
}

export type HarmonyMode = "complementary" | "analogous" | "triadic" | "split-complementary" | "tetradic" | "monochromatic";

export function generateHarmony(hex: string, mode: HarmonyMode): string[] {
  const { h, s, l } = rgbToHsl(hexToRgb(hex));
  const at = (nh: number, ns = s, nl = l) => rgbToHex(hslToRgb(nh, ns, nl));
  switch (mode) {
    case "complementary":
      return [at(h), at(h + 180)];
    case "analogous":
      return [at(h - 30), at(h), at(h + 30)];
    case "triadic":
      return [at(h), at(h + 120), at(h + 240)];
    case "split-complementary":
      return [at(h), at(h + 150), at(h + 210)];
    case "tetradic":
      return [at(h), at(h + 90), at(h + 180), at(h + 270)];
    case "monochromatic":
      return [at(h, s, Math.max(12, l - 28)), at(h, s, Math.max(18, l - 14)), at(h), at(h, s, Math.min(88, l + 14)), at(h, s, Math.min(94, l + 28))];
  }
}

/**
 * Extracts dominant colors from RGBA buffer using histogram-seeded K-means clustering.
 */
export function extractPaletteRgba(
  src: Uint8ClampedArray,
  count = 6,
  maxSamples = 8000,
): PaletteEntry[] {
  const k = Math.max(2, Math.min(32, Math.round(count)));
  const totalPixels = Math.floor(src.length / 4);
  if (totalPixels === 0) return [];

  const stride = Math.max(1, Math.floor(totalPixels / maxSamples));
  const samples: Array<[number, number, number]> = [];
  for (let p = 0; p < totalPixels; p += stride) {
    const i = p * 4;
    if (src[i + 3] < 24) continue;
    samples.push([src[i], src[i + 1], src[i + 2]]);
  }
  if (samples.length === 0) return [{ name: "Transparent", hex: "#000000", rgb: { r: 0, g: 0, b: 0 }, ratio: 1 }];

  // Deterministic farthest-point seeding
  const centroids: Array<[number, number, number]> = [samples[0]];
  while (centroids.length < k && centroids.length < samples.length) {
    let bestIdx = 0;
    let bestDist = -1;
    for (let i = 0; i < samples.length; i++) {
      let minD = Infinity;
      for (const c of centroids) {
        const d = (samples[i][0] - c[0]) ** 2 + (samples[i][1] - c[1]) ** 2 + (samples[i][2] - c[2]) ** 2;
        if (d < minD) minD = d;
      }
      if (minD > bestDist) {
        bestDist = minD;
        bestIdx = i;
      }
    }
    centroids.push(samples[bestIdx]);
  }

  const counts = new Int32Array(centroids.length);
  for (let iter = 0; iter < 8; iter++) {
    const sumsR = new Float64Array(centroids.length);
    const sumsG = new Float64Array(centroids.length);
    const sumsB = new Float64Array(centroids.length);
    counts.fill(0);

    for (const s of samples) {
      let bestC = 0;
      let bestD = Infinity;
      for (let c = 0; c < centroids.length; c++) {
        const d = (s[0] - centroids[c][0]) ** 2 + (s[1] - centroids[c][1]) ** 2 + (s[2] - centroids[c][2]) ** 2;
        if (d < bestD) {
          bestD = d;
          bestC = c;
        }
      }
      sumsR[bestC] += s[0];
      sumsG[bestC] += s[1];
      sumsB[bestC] += s[2];
      counts[bestC]++;
    }

    for (let c = 0; c < centroids.length; c++) {
      if (counts[c] > 0) {
        centroids[c] = [sumsR[c] / counts[c], sumsG[c] / counts[c], sumsB[c] / counts[c]];
      }
    }
  }

  const totalAssigned = counts.reduce((a, b) => a + b, 0) || 1;
  return centroids
    .map((c, idx) => {
      const rgb = { r: clamp255(c[0]), g: clamp255(c[1]), b: clamp255(c[2]) };
      return {
        name: `Swatch ${idx + 1}`,
        hex: rgbToHex(rgb),
        rgb,
        ratio: Number((counts[idx] / totalAssigned).toFixed(3)),
      };
    })
    .filter((e) => (e.ratio ?? 0) > 0)
    .sort((a, b) => (b.ratio ?? 0) - (a.ratio ?? 0));
}

export type PaletteFormatId =
  | "ase" | "aco" | "act" | "gpl" | "hex" | "hex-hash" | "pal-jasc" | "pal-riff"
  | "paintnet-txt" | "krita-kpl" | "aseprite-json" | "sketchpalette" | "corel-xml"
  | "css-vars" | "scss-vars" | "less-vars" | "tailwind-v3" | "tailwind-v4"
  | "json-array" | "json-map" | "csv" | "tsv" | "svg-swatches"
  | "android-xml" | "compose-kt" | "swift-uikit" | "swift-ui" | "flutter-dart"
  | "csharp-color" | "rust-const" | "c-header" | "glsl-vec3" | "python-list"
  | "yaml" | "toml" | "ini" | "markdown-table" | "html-preview"
  | "lospec-json" | "rgb-tuples" | "hsl-tuples" | "oklch-css";

export interface PaletteFormatInfo {
  id: PaletteFormatId;
  label: string;
  ext: string;
  binary: boolean;
}

/**
 * 42 palette export formats covering desktop art apps, Adobe binary formats, web CSS/Tailwind, and mobile SDKs.
 */
export const PALETTE_FORMATS: readonly PaletteFormatInfo[] = [
  { id: "ase", label: "Adobe Swatch Exchange (.ase)", ext: "ase", binary: true },
  { id: "aco", label: "Adobe Photoshop Swatch (.aco)", ext: "aco", binary: true },
  { id: "act", label: "Adobe Color Table 256 (.act)", ext: "act", binary: true },
  { id: "gpl", label: "GIMP / Inkscape Palette (.gpl)", ext: "gpl", binary: false },
  { id: "hex", label: "Plain HEX Lines (.hex)", ext: "hex", binary: false },
  { id: "hex-hash", label: "HEX Lines with # (.txt)", ext: "txt", binary: false },
  { id: "pal-jasc", label: "JASC / PaintShop Palette (.pal)", ext: "pal", binary: false },
  { id: "pal-riff", label: "Microsoft RIFF Palette (.pal)", ext: "pal", binary: true },
  { id: "paintnet-txt", label: "Paint.NET Palette (.txt)", ext: "txt", binary: false },
  { id: "krita-kpl", label: "Krita XML ColorSet (.xml)", ext: "xml", binary: false },
  { id: "aseprite-json", label: "Aseprite JSON Palette (.json)", ext: "json", binary: false },
  { id: "sketchpalette", label: "Sketch Palette (.sketchpalette)", ext: "sketchpalette", binary: false },
  { id: "corel-xml", label: "CorelDRAW XML Palette (.xml)", ext: "xml", binary: false },
  { id: "css-vars", label: "CSS Custom Properties (.css)", ext: "css", binary: false },
  { id: "scss-vars", label: "SCSS Variables (.scss)", ext: "scss", binary: false },
  { id: "less-vars", label: "Less Variables (.less)", ext: "less", binary: false },
  { id: "tailwind-v3", label: "Tailwind v3 Config (.js)", ext: "js", binary: false },
  { id: "tailwind-v4", label: "Tailwind v4 @theme (.css)", ext: "css", binary: false },
  { id: "json-array", label: "JSON Hex Array (.json)", ext: "json", binary: false },
  { id: "json-map", label: "JSON Named Tokens (.json)", ext: "json", binary: false },
  { id: "csv", label: "CSV Table (.csv)", ext: "csv", binary: false },
  { id: "tsv", label: "TSV Table (.tsv)", ext: "tsv", binary: false },
  { id: "svg-swatches", label: "SVG Color Cards (.svg)", ext: "svg", binary: false },
  { id: "android-xml", label: "Android colors.xml (.xml)", ext: "xml", binary: false },
  { id: "compose-kt", label: "Jetpack Compose Color.kt (.kt)", ext: "kt", binary: false },
  { id: "swift-uikit", label: "Swift UIColor (.swift)", ext: "swift", binary: false },
  { id: "swift-ui", label: "SwiftUI Color (.swift)", ext: "swift", binary: false },
  { id: "flutter-dart", label: "Flutter Material Colors (.dart)", ext: "dart", binary: false },
  { id: "csharp-color", label: "C# System.Drawing (.cs)", ext: "cs", binary: false },
  { id: "rust-const", label: "Rust RGBA Constants (.rs)", ext: "rs", binary: false },
  { id: "c-header", label: "C/C++ uint32 Header (.h)", ext: "h", binary: false },
  { id: "glsl-vec3", label: "GLSL vec3 Uniforms (.glsl)", ext: "glsl", binary: false },
  { id: "python-list", label: "Python Tuples (.py)", ext: "py", binary: false },
  { id: "yaml", label: "YAML Design Tokens (.yaml)", ext: "yaml", binary: false },
  { id: "toml", label: "TOML Config (.toml)", ext: "toml", binary: false },
  { id: "ini", label: "INI Color Map (.ini)", ext: "ini", binary: false },
  { id: "markdown-table", label: "Markdown Spec Sheet (.md)", ext: "md", binary: false },
  { id: "html-preview", label: "Standalone HTML Sheet (.html)", ext: "html", binary: false },
  { id: "lospec-json", label: "Lospec Format (.json)", ext: "json", binary: false },
  { id: "rgb-tuples", label: "CSS rgb() List (.txt)", ext: "txt", binary: false },
  { id: "hsl-tuples", label: "CSS hsl() List (.txt)", ext: "txt", binary: false },
  { id: "oklch-css", label: "CSS oklch() Tokens (.css)", ext: "css", binary: false },
];

function encodeUtf16Be(str: string): Uint8Array {
  const buf = new Uint8Array((str.length + 1) * 2);
  const dv = new DataView(buf.buffer);
  for (let i = 0; i < str.length; i++) {
    dv.setUint16(i * 2, str.charCodeAt(i), false);
  }
  dv.setUint16(str.length * 2, 0, false);
  return buf;
}

export function exportPalette(
  colors: readonly PaletteEntry[],
  format: PaletteFormatId,
  paletteName = "CompressZ Palette",
): { data: string | Uint8Array; filename: string; mime: string } {
  const safeName = paletteName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "palette";
  const slug = (s: string, i: number) => (s || `color-${i + 1}`).toLowerCase().replace(/[^a-z0-9]+/g, "_");
  const list = colors.map((c, i) => ({
    ...c,
    hex: normalizeHex(c.hex),
    rgb: hexToRgb(c.hex),
    slug: slug(c.name, i),
  }));

  if (format === "ase") {
    const blocks: Uint8Array[] = [];
    for (const c of list) {
      const nameUtf16 = encodeUtf16Be(c.name);
      const blockLen = 2 + nameUtf16.length + 4 + 12 + 2;
      const b = new Uint8Array(6 + blockLen);
      const dv = new DataView(b.buffer);
      dv.setUint16(0, 0x0001, false); // Color entry
      dv.setUint32(2, blockLen, false);
      dv.setUint16(6, c.name.length + 1, false);
      b.set(nameUtf16, 8);
      const off = 8 + nameUtf16.length;
      b.set([0x52, 0x47, 0x42, 0x20], off); // "RGB "
      dv.setFloat32(off + 4, c.rgb.r / 255, false);
      dv.setFloat32(off + 8, c.rgb.g / 255, false);
      dv.setFloat32(off + 12, c.rgb.b / 255, false);
      dv.setUint16(off + 16, 2, false); // Normal color
      blocks.push(b);
    }
    const totalLen = 12 + blocks.reduce((s, b) => s + b.length, 0);
    const out = new Uint8Array(totalLen);
    out.set([0x41, 0x53, 0x45, 0x46], 0); // "ASEF"
    const dv = new DataView(out.buffer);
    dv.setUint16(4, 1, false);
    dv.setUint16(6, 0, false);
    dv.setUint32(8, list.length, false);
    let pos = 12;
    for (const b of blocks) {
      out.set(b, pos);
      pos += b.length;
    }
    return { data: out, filename: `${safeName}.ase`, mime: "application/octet-stream" };
  }

  if (format === "aco") {
    const out = new Uint8Array(4 + list.length * 10);
    const dv = new DataView(out.buffer);
    dv.setUint16(0, 1, false); // ACO v1
    dv.setUint16(2, list.length, false);
    list.forEach((c, i) => {
      const off = 4 + i * 10;
      dv.setUint16(off, 0, false); // RGB space
      dv.setUint16(off + 2, c.rgb.r * 257, false);
      dv.setUint16(off + 4, c.rgb.g * 257, false);
      dv.setUint16(off + 6, c.rgb.b * 257, false);
      dv.setUint16(off + 8, 0, false);
    });
    return { data: out, filename: `${safeName}.aco`, mime: "application/octet-stream" };
  }

  if (format === "act") {
    const out = new Uint8Array(772);
    list.slice(0, 256).forEach((c, i) => {
      out[i * 3] = c.rgb.r;
      out[i * 3 + 1] = c.rgb.g;
      out[i * 3 + 2] = c.rgb.b;
    });
    const dv = new DataView(out.buffer);
    dv.setUint16(768, Math.min(256, list.length), false);
    dv.setUint16(770, 0xffff, false);
    return { data: out, filename: `${safeName}.act`, mime: "application/octet-stream" };
  }

  if (format === "pal-riff") {
    const chunkLen = 4 + list.length * 4;
    const out = new Uint8Array(16 + chunkLen);
    out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    const dv = new DataView(out.buffer);
    dv.setUint32(4, 8 + chunkLen, true);
    out.set([0x50, 0x41, 0x4c, 0x20, 0x64, 0x61, 0x74, 0x61], 8); // "PAL data"
    dv.setUint32(16, chunkLen, true);
    dv.setUint16(20, 0x0300, true);
    dv.setUint16(22, list.length, true);
    list.forEach((c, i) => {
      const off = 24 + i * 4;
      out[off] = c.rgb.r;
      out[off + 1] = c.rgb.g;
      out[off + 2] = c.rgb.b;
      out[off + 3] = 0;
    });
    return { data: out, filename: `${safeName}.pal`, mime: "application/octet-stream" };
  }

  let text = "";
  let ext = PALETTE_FORMATS.find((f) => f.id === format)?.ext ?? "txt";
  let mime = "text/plain;charset=utf-8";

  switch (format) {
    case "gpl":
      text = `GIMP Palette\nName: ${paletteName}\nColumns: 4\n#\n` +
        list.map((c) => `${String(c.rgb.r).padStart(3)} ${String(c.rgb.g).padStart(3)} ${String(c.rgb.b).padStart(3)}\t${c.name}`).join("\n");
      break;
    case "hex":
      text = list.map((c) => c.hex.slice(1).toLowerCase()).join("\n");
      break;
    case "hex-hash":
      text = list.map((c) => c.hex).join("\n");
      break;
    case "pal-jasc":
      text = `JASC-PAL\n0100\n${list.length}\n` + list.map((c) => `${c.rgb.r} ${c.rgb.g} ${c.rgb.b}`).join("\n");
      break;
    case "paintnet-txt":
      text = `; Paint.NET Palette\n` + list.map((c) => `FF${c.hex.slice(1)}`).join("\n");
      break;
    case "krita-kpl":
      mime = "application/xml";
      text = `<ColorSet name="${paletteName}" version="2.0">\n` +
        list.map((c) => `  <ColorSetEntry name="${c.name}" id="${c.slug}"><sRGB r="${(c.rgb.r / 255).toFixed(4)}" g="${(c.rgb.g / 255).toFixed(4)}" b="${(c.rgb.b / 255).toFixed(4)}"/></ColorSetEntry>`).join("\n") +
        `\n</ColorSet>`;
      break;
    case "aseprite-json":
      mime = "application/json";
      text = JSON.stringify({ name: paletteName, colors: list.map((c) => c.hex) }, null, 2);
      break;
    case "sketchpalette":
      mime = "application/json";
      text = JSON.stringify({
        compatibleVersion: "2.0",
        pluginVersion: "2.22",
        colors: list.map((c) => ({ name: c.name, red: c.rgb.r / 255, green: c.rgb.g / 255, blue: c.rgb.b / 255, alpha: 1 })),
      }, null, 2);
      break;
    case "corel-xml":
      mime = "application/xml";
      text = `<?xml version="1.0"?>\n<palette name="${paletteName}">\n  <colors>\n    <page>\n` +
        list.map((c) => `      <color cs="RGB" name="${c.name}" tints="${(c.rgb.r / 255).toFixed(3)},${(c.rgb.g / 255).toFixed(3)},${(c.rgb.b / 255).toFixed(3)}"/>`).join("\n") +
        `\n    </page>\n  </colors>\n</palette>`;
      break;
    case "css-vars":
      mime = "text/css";
      text = `:root {\n` + list.map((c) => `  --color-${c.slug}: ${c.hex};`).join("\n") + `\n}`;
      break;
    case "scss-vars":
      text = list.map((c) => `$color-${c.slug}: ${c.hex};`).join("\n");
      break;
    case "less-vars":
      text = list.map((c) => `@color-${c.slug}: ${c.hex};`).join("\n");
      break;
    case "tailwind-v3":
      text = `module.exports = {\n  theme: {\n    extend: {\n      colors: {\n` +
        list.map((c) => `        "${c.slug}": "${c.hex}",`).join("\n") +
        `\n      },\n    },\n  },\n};`;
      break;
    case "tailwind-v4":
      mime = "text/css";
      text = `@theme {\n` + list.map((c) => `  --color-${c.slug}: ${c.hex};`).join("\n") + `\n}`;
      break;
    case "json-array":
      mime = "application/json";
      text = JSON.stringify(list.map((c) => c.hex), null, 2);
      break;
    case "json-map":
      mime = "application/json";
      text = JSON.stringify(Object.fromEntries(list.map((c) => [c.name, { hex: c.hex, rgb: c.rgb }])), null, 2);
      break;
    case "csv":
      mime = "text/csv";
      text = `name,hex,r,g,b\n` + list.map((c) => `"${c.name}",${c.hex},${c.rgb.r},${c.rgb.g},${c.rgb.b}`).join("\n");
      break;
    case "tsv":
      text = `name\thex\tr\tg\tb\n` + list.map((c) => `${c.name}\t${c.hex}\t${c.rgb.r}\t${c.rgb.g}\t${c.rgb.b}`).join("\n");
      break;
    case "svg-swatches": {
      mime = "image/svg+xml";
      const w = 110;
      const totalW = Math.max(120, list.length * w + 20);
      const rects = list.map((c, i) => `<g transform="translate(${10 + i * w}, 10)"><rect width="${w - 10}" height="100" rx="8" fill="${c.hex}"/><text x="0" y="120" font-family="monospace" font-size="12" fill="#334155">${c.hex}</text></g>`).join("");
      text = `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="140" viewBox="0 0 ${totalW} 140">${rects}</svg>`;
      break;
    }
    case "android-xml":
      mime = "application/xml";
      text = `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n` + list.map((c) => `  <color name="${c.slug}">${c.hex}</color>`).join("\n") + `\n</resources>`;
      break;
    case "compose-kt":
      text = `import androidx.compose.ui.graphics.Color\n\n` + list.map((c) => `val ${c.slug} = Color(0xFF${c.hex.slice(1)})`).join("\n");
      break;
    case "swift-uikit":
      text = `import UIKit\n\nextension UIColor {\n` + list.map((c) => `  static let ${c.slug} = UIColor(red: ${(c.rgb.r / 255).toFixed(3)}, green: ${(c.rgb.g / 255).toFixed(3)}, blue: ${(c.rgb.b / 255).toFixed(3)}, alpha: 1.0)`).join("\n") + `\n}`;
      break;
    case "swift-ui":
      text = `import SwiftUI\n\nextension Color {\n` + list.map((c) => `  static let ${c.slug} = Color(red: ${(c.rgb.r / 255).toFixed(3)}, green: ${(c.rgb.g / 255).toFixed(3)}, blue: ${(c.rgb.b / 255).toFixed(3)})`).join("\n") + `\n}`;
      break;
    case "flutter-dart":
      text = `import 'package:flutter/material.dart';\n\nclass AppPalette {\n` + list.map((c) => `  static const Color ${c.slug} = Color(0xFF${c.hex.slice(1)});`).join("\n") + `\n}`;
      break;
    case "csharp-color":
      text = `using System.Drawing;\n\npublic static class AppPalette {\n` + list.map((c) => `  public static readonly Color ${c.slug} = Color.FromArgb(${c.rgb.r}, ${c.rgb.g}, ${c.rgb.b});`).join("\n") + `\n}`;
      break;
    case "rust-const":
      text = list.map((c) => `pub const ${c.slug.toUpperCase()}: [u8; 4] = [${c.rgb.r}, ${c.rgb.g}, ${c.rgb.b}, 255];`).join("\n");
      break;
    case "c-header":
      text = `#pragma once\n#include <stdint.h>\n\n` + list.map((c) => `#define COLOR_${c.slug.toUpperCase()} 0xFF${c.hex.slice(1)}u`).join("\n");
      break;
    case "glsl-vec3":
      text = list.map((c) => `const vec3 ${c.slug} = vec3(${(c.rgb.r / 255).toFixed(4)}, ${(c.rgb.g / 255).toFixed(4)}, ${(c.rgb.b / 255).toFixed(4)});`).join("\n");
      break;
    case "python-list":
      text = `PALETTE = [\n` + list.map((c) => `    ("${c.name}", (${c.rgb.r}, ${c.rgb.g}, ${c.rgb.b})),`).join("\n") + `\n]`;
      break;
    case "yaml":
      text = `palette:\n  name: "${paletteName}"\n  colors:\n` + list.map((c) => `    ${c.slug}: "${c.hex}"`).join("\n");
      break;
    case "toml":
      text = `name = "${paletteName}"\n[colors]\n` + list.map((c) => `${c.slug} = "${c.hex}"`).join("\n");
      break;
    case "ini":
      text = `[${paletteName}]\n` + list.map((c) => `${c.slug}=${c.hex}`).join("\n");
      break;
    case "markdown-table":
      text = `| Name | HEX | RGB |\n| --- | --- | --- |\n` + list.map((c) => `| ${c.name} | \`${c.hex}\` | \`rgb(${c.rgb.r}, ${c.rgb.g}, ${c.rgb.b})\` |`).join("\n");
      break;
    case "html-preview":
      mime = "text/html";
      text = `<!doctype html><html><body style="font-family:sans-serif;display:flex;gap:12px;flex-wrap:wrap">` +
        list.map((c) => `<div style="border:1px solid #ddd;border-radius:8px;padding:8px"><div style="width:90px;height:60px;background:${c.hex};border-radius:4px"></div><code>${c.hex}</code></div>`).join("") +
        `</body></html>`;
      break;
    case "lospec-json":
      mime = "application/json";
      text = JSON.stringify({ name: paletteName, author: "CompressZ", colors: list.map((c) => c.hex.slice(1).toLowerCase()) }, null, 2);
      break;
    case "rgb-tuples":
      text = list.map((c) => `rgb(${c.rgb.r}, ${c.rgb.g}, ${c.rgb.b})`).join("\n");
      break;
    case "hsl-tuples":
      text = list.map((c) => {
        const hsl = rgbToHsl(c.rgb);
        return `hsl(${hsl.h}, ${hsl.s}%, ${hsl.l}%)`;
      }).join("\n");
      break;
    case "oklch-css":
      mime = "text/css";
      text = `:root {\n` + list.map((c) => {
        const conv = inspectColor(c.hex).oklch;
        return `  --color-${c.slug}: oklch(${conv.L} ${conv.C} ${conv.h});`;
      }).join("\n") + `\n}`;
      break;
  }

  return { data: text, filename: `${safeName}.${ext}`, mime };
}

export function parsePaletteText(text: string): PaletteEntry[] {
  const hexMatches = text.match(/#[0-9a-fA-F]{6}\b/g);
  if (hexMatches && hexMatches.length > 0) {
    const seen = new Set<string>();
    const out: PaletteEntry[] = [];
    for (const h of hexMatches) {
      const norm = normalizeHex(h);
      if (seen.has(norm)) continue;
      seen.add(norm);
      out.push({ name: `Color ${out.length + 1}`, hex: norm, rgb: hexToRgb(norm) });
    }
    return out;
  }
  const gplRows = text.split(/\r?\n/);
  const out: PaletteEntry[] = [];
  const parseByteToken = (tok: string): number | null => {
    if (tok.length === 0 || tok.length > 3) return null;
    for (let i = 0; i < tok.length; i++) {
      const code = tok.charCodeAt(i);
      if (code < 48 || code > 57) return null;
    }
    return Math.min(255, Number.parseInt(tok, 10));
  };

  for (const row of gplRows) {
    const trimmed = row.trim();
    if (!trimmed) continue;
    let cursor = 0;
    const vals: number[] = [];
    while (vals.length < 3 && cursor < trimmed.length) {
      while (cursor < trimmed.length && trimmed.charCodeAt(cursor) <= 32) cursor++;
      const start = cursor;
      while (cursor < trimmed.length && trimmed.charCodeAt(cursor) > 32) cursor++;
      const parsed = parseByteToken(trimmed.slice(start, cursor));
      if (parsed === null) break;
      vals.push(parsed);
    }
    if (vals.length === 3) {
      const rgb = { r: vals[0], g: vals[1], b: vals[2] };
      const label = trimmed.slice(cursor).trim();
      out.push({ name: label || `Color ${out.length + 1}`, hex: rgbToHex(rgb), rgb });
    }
  }
  return out;
}

export interface ImageScopes {
  histR: Uint32Array;
  histG: Uint32Array;
  histB: Uint32Array;
  histLuma: Uint32Array;
  pixelCount: number;
  meanLuma: number;
}

export function computeImageScopes(src: Uint8ClampedArray): ImageScopes {
  const histR = new Uint32Array(256);
  const histG = new Uint32Array(256);
  const histB = new Uint32Array(256);
  const histLuma = new Uint32Array(256);
  const pixelCount = Math.floor(src.length / 4);
  let sumLuma = 0;

  for (let i = 0; i < src.length; i += 4) {
    const r = src[i];
    const g = src[i + 1];
    const b = src[i + 2];
    const l = Math.min(255, Math.round(0.299 * r + 0.587 * g + 0.114 * b));
    histR[r]++;
    histG[g]++;
    histB[b]++;
    histLuma[l]++;
    sumLuma += l;
  }
  return {
    histR,
    histG,
    histB,
    histLuma,
    pixelCount,
    meanLuma: pixelCount ? Number((sumLuma / pixelCount).toFixed(2)) : 0,
  };
}

/** Async entry point accelerating 256-bin R/G/B/Luma histogram via Rust WASM when available. */
export async function computeImageScopesAsync(src: Uint8ClampedArray): Promise<ImageScopes> {
  const pixelCount = Math.floor(src.length / 4);
  const wasmBins = await histogramRgbaWasm(src);
  if (wasmBins) {
    let sumLuma = 0;
    for (let i = 0; i < 256; i++) sumLuma += i * wasmBins.histLuma[i];
    return {
      ...wasmBins,
      pixelCount,
      meanLuma: pixelCount ? Number((sumLuma / pixelCount).toFixed(2)) : 0,
    };
  }
  return computeImageScopes(src);
}

export type ProceduralKind = "mandelbrot" | "julia" | "burning-ship" | "perlin-fbm" | "voronoi" | "plasma";

export function renderProceduralRgba(
  kind: ProceduralKind,
  width: number,
  height: number,
  opts: { scale?: number; iterations?: number; seed?: number } = {},
): Uint8ClampedArray {
  const w = Math.max(4, Math.round(width));
  const h = Math.max(4, Math.round(height));
  const out = new Uint8ClampedArray(w * h * 4);
  const maxIter = Math.max(8, Math.min(128, Math.round(opts.iterations ?? 48)));
  const scale = opts.scale ?? 1;
  const seed = opts.seed ?? 1;

  const hash2 = (x: number, y: number) => {
    const s = Math.sin(x * 127.1 + y * 311.7 + seed * 19.19) * 43758.5453;
    return s - Math.floor(s);
  };

  const smoothNoise = (x: number, y: number) => {
    const ix = Math.floor(x), iy = Math.floor(y);
    const fx = x - ix, fy = y - iy;
    const ux = fx * fx * (3 - 2 * fx);
    const uy = fy * fy * (3 - 2 * fy);
    const a = hash2(ix, iy);
    const b = hash2(ix + 1, iy);
    const c = hash2(ix, iy + 1);
    const d = hash2(ix + 1, iy + 1);
    return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
  };

  // Precompute Voronoi sites if needed
  const sites = kind === "voronoi"
    ? Array.from({ length: 18 }, (_, idx) => [hash2(idx, 1) * w, hash2(idx, 2) * h] as const)
    : [];

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let t: number;
      if (kind === "mandelbrot" || kind === "julia" || kind === "burning-ship") {
        let zx = kind === "julia" ? ((x / w) - 0.5) * (3.2 / scale) : 0;
        let zy = kind === "julia" ? ((y / h) - 0.5) * (3.2 / scale) : 0;
        const cx = kind === "julia" ? -0.7 : ((x / w) - 0.65) * (3.0 / scale);
        const cy = kind === "julia" ? 0.27015 : ((y / h) - 0.5) * (2.6 / scale);
        let iter = 0;
        while (zx * zx + zy * zy < 4 && iter < maxIter) {
          const ax = kind === "burning-ship" ? Math.abs(zx) : zx;
          const ay = kind === "burning-ship" ? Math.abs(zy) : zy;
          const nx = ax * ax - ay * ay + cx;
          zy = 2 * ax * ay + cy;
          zx = nx;
          iter++;
        }
        t = iter === maxIter ? 0 : iter / maxIter;
      } else if (kind === "perlin-fbm") {
        let amp = 0.5, freq = 4 * scale, sum = 0, norm = 0;
        for (let o = 0; o < 4; o++) {
          sum += smoothNoise((x / w) * freq, (y / h) * freq) * amp;
          norm += amp;
          amp *= 0.5;
          freq *= 2;
        }
        t = sum / norm;
      } else if (kind === "voronoi") {
        let minD = Infinity;
        for (const [sx, sy] of sites) {
          const d = Math.hypot(x - sx, y - sy);
          if (d < minD) minD = d;
        }
        t = Math.min(1, minD / (Math.max(w, h) * 0.35));
      } else {
        const u = (x / w) * 6 * scale;
        const v = (y / h) * 6 * scale;
        t = (Math.sin(u + seed) + Math.sin(v) + Math.sin(u + v) + 3) / 6;
      }

      const i = (y * w + x) * 4;
      out[i] = clamp255((0.5 + 0.5 * Math.cos(6.28318 * (t + 0.0))) * 255);
      out[i + 1] = clamp255((0.5 + 0.5 * Math.cos(6.28318 * (t + 0.33))) * 255);
      out[i + 2] = clamp255((0.5 + 0.5 * Math.cos(6.28318 * (t + 0.67))) * 255);
      out[i + 3] = 255;
    }
  }
  return out;
}

/** Async Rust/WASM procedural fractal & noise renderer with pure-TS fallback. */
export async function renderProceduralRgbaAsync(
  kind: ProceduralKind,
  width: number,
  height: number,
  opts: { scale?: number; iterations?: number; seed?: number } = {},
): Promise<Uint8ClampedArray> {
  const w = Math.max(4, Math.round(width));
  const h = Math.max(4, Math.round(height));
  const maxIter = Math.max(8, Math.min(128, Math.round(opts.iterations ?? 48)));
  const scale = opts.scale ?? 1;
  const seed = opts.seed ?? 1;
  const wasmOut = await renderProceduralWasm(kind, w, h, scale, maxIter, seed);
  if (wasmOut) return wasmOut;
  return renderProceduralRgba(kind, width, height, opts);
}
