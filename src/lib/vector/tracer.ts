import { traceRgbaToSvgWasm } from "../wasm/imagingWasm.ts";

export interface TraceOptions {
  colors?: number; // target color layers (2..16)
  alphaThreshold?: number; // ignore pixels with alpha < threshold
  simplifyEpsilon?: number; // Ramer-Douglas-Peucker simplification tolerance
  smoothPasses?: number; // Chaikin corner-cutting iterations (0..2)
  background?: string | null;
}

export interface TraceResult {
  svg: string;
  pathCount: number;
  palette: string[];
  width: number;
  height: number;
}

interface Pt {
  x: number;
  y: number;
}

function perpDistance(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
  const projX = a.x + t * dx;
  const projY = a.y + t * dy;
  return Math.hypot(p.x - projX, p.y - projY);
}

function simplifyClosedRing(pts: Pt[], epsilon: number): Pt[] {
  if (pts.length <= 4 || epsilon <= 0) return pts;
  const rdp = (slice: Pt[]): Pt[] => {
    if (slice.length <= 2) return slice;
    let maxD = 0;
    let idx = 0;
    const end = slice.length - 1;
    for (let i = 1; i < end; i++) {
      const d = perpDistance(slice[i], slice[0], slice[end]);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (maxD > epsilon) {
      const left = rdp(slice.slice(0, idx + 1));
      const right = rdp(slice.slice(idx));
      return [...left.slice(0, -1), ...right];
    }
    return [slice[0], slice[end]];
  };

  // Break closed loop into two halves at farthest point from pts[0]
  let farIdx = 1;
  let farD = -1;
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i].x - pts[0].x, pts[i].y - pts[0].y);
    if (d > farD) {
      farD = d;
      farIdx = i;
    }
  }
  const h1 = rdp(pts.slice(0, farIdx + 1));
  const h2 = rdp([...pts.slice(farIdx), pts[0]]);
  return [...h1.slice(0, -1), ...h2.slice(0, -1)];
}

function chaikinSmoothClosed(pts: Pt[]): Pt[] {
  if (pts.length < 3) return pts;
  const out: Pt[] = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    out.push({ x: 0.75 * a.x + 0.25 * b.x, y: 0.75 * a.y + 0.25 * b.y });
    out.push({ x: 0.25 * a.x + 0.75 * b.x, y: 0.25 * a.y + 0.75 * b.y });
  }
  return out;
}

function ringToPath(pts: Pt[]): string {
  if (pts.length < 3) return "";
  const segs = pts.map((p, i) => `${i === 0 ? "M" : "L"}${Number(p.x.toFixed(2))},${Number(p.y.toFixed(2))}`);
  return `${segs.join(" ")} Z`;
}

/**
 * Cleanroom Apache-2.0 color-quantized Raster -> SVG vector tracer.
 * Groups foreground pixels into up to `colors` quantized layers, extracts boundary edge loops
 * on the discrete pixel lattice, stitches closed contours, simplifies with Ramer-Douglas-Peucker,
 * and optionally smooths corners via Chaikin subdivision.
 */
export function traceRgbaToSvg(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  options: TraceOptions = {},
): TraceResult {
  const k = Math.max(2, Math.min(16, Math.round(options.colors ?? 6)));
  const alphaMin = options.alphaThreshold ?? 32;
  const epsilon = options.simplifyEpsilon ?? 0.75;
  const smoothPasses = Math.max(0, Math.min(2, Math.round(options.smoothPasses ?? 1)));

  const total = width * height;
  const labels = new Int16Array(total).fill(-1);

  // Uniform palette seeding from visible pixels
  const seeds: Array<[number, number, number]> = [];
  const sampleStep = Math.max(1, Math.floor(total / 3000));
  const samples: Array<[number, number, number]> = [];
  for (let p = 0; p < total; p += sampleStep) {
    const i = p * 4;
    if (src[i + 3] >= alphaMin) samples.push([src[i], src[i + 1], src[i + 2]]);
  }

  if (samples.length === 0) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"></svg>`;
    return { svg, pathCount: 0, palette: [], width, height };
  }

  seeds.push(samples[0]);
  while (seeds.length < k && seeds.length < samples.length) {
    let bestIdx = 0;
    let bestD = -1;
    for (let i = 0; i < samples.length; i++) {
      let minD = Infinity;
      for (const c of seeds) {
        const d = (samples[i][0] - c[0]) ** 2 + (samples[i][1] - c[1]) ** 2 + (samples[i][2] - c[2]) ** 2;
        if (d < minD) minD = d;
      }
      if (minD > bestD) {
        bestD = minD;
        bestIdx = i;
      }
    }
    seeds.push(samples[bestIdx]);
  }

  // Refine centroids quickly on sampled pixels (4 iterations)
  for (let it = 0; it < 4; it++) {
    const sr = new Float64Array(seeds.length);
    const sg = new Float64Array(seeds.length);
    const sb = new Float64Array(seeds.length);
    const cnt = new Int32Array(seeds.length);
    for (const s of samples) {
      let bi = 0, bd = Infinity;
      for (let c = 0; c < seeds.length; c++) {
        const d = (s[0] - seeds[c][0]) ** 2 + (s[1] - seeds[c][1]) ** 2 + (s[2] - seeds[c][2]) ** 2;
        if (d < bd) { bd = d; bi = c; }
      }
      sr[bi] += s[0]; sg[bi] += s[1]; sb[bi] += s[2]; cnt[bi]++;
    }
    for (let c = 0; c < seeds.length; c++) {
      if (cnt[c] > 0) seeds[c] = [sr[c] / cnt[c], sg[c] / cnt[c], sb[c] / cnt[c]];
    }
  }

  const layerCounts = new Int32Array(seeds.length);
  for (let p = 0; p < total; p++) {
    const i = p * 4;
    if (src[i + 3] < alphaMin) continue;
    let bi = 0, bd = Infinity;
    for (let c = 0; c < seeds.length; c++) {
      const d = (src[i] - seeds[c][0]) ** 2 + (src[i + 1] - seeds[c][1]) ** 2 + (src[i + 2] - seeds[c][2]) ** 2;
      if (d < bd) { bd = d; bi = c; }
    }
    labels[p] = bi;
    layerCounts[bi]++;
  }

  const key = (x: number, y: number) => `${x},${y}`;
  const hexOf = (rgb: [number, number, number]) =>
    `#${[rgb[0], rgb[1], rgb[2]].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")}`;

  // Sort layers largest-first so large background shapes render beneath small details
  const layerOrder = Array.from({ length: seeds.length }, (_, idx) => idx).sort((a, b) => layerCounts[b] - layerCounts[a]);

  const pathElements: string[] = [];
  const palette: string[] = [];

  for (const layerIdx of layerOrder) {
    if (layerCounts[layerIdx] === 0) continue;
    const fillHex = hexOf(seeds[layerIdx]);
    palette.push(fillHex);

    // Directed boundary edges around pixels with labels[p] === layerIdx
    const adj = new Map<string, Pt[]>();
    const addEdge = (x0: number, y0: number, x1: number, y1: number) => {
      const k0 = key(x0, y0);
      const arr = adj.get(k0);
      if (arr) arr.push({ x: x1, y: y1 });
      else adj.set(k0, [{ x: x1, y: y1 }]);
    };

    const isSet = (x: number, y: number) =>
      x >= 0 && y >= 0 && x < width && y < height && labels[y * width + x] === layerIdx;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (!isSet(x, y)) continue;
        if (!isSet(x, y - 1)) addEdge(x, y, x + 1, y);         // top -> right
        if (!isSet(x + 1, y)) addEdge(x + 1, y, x + 1, y + 1); // right -> down
        if (!isSet(x, y + 1)) addEdge(x + 1, y + 1, x, y + 1); // bottom -> left
        if (!isSet(x - 1, y)) addEdge(x, y + 1, x, y);         // left -> up
      }
    }

    const dChunks: string[] = [];
    for (const [startKey, nexts] of adj) {
      while (nexts.length > 0) {
        const [sx, sy] = startKey.split(",").map(Number);
        const ring: Pt[] = [{ x: sx, y: sy }];
        let curr = nexts.pop()!;
        let guard = width * height * 2 + 16;
        while ((curr.x !== sx || curr.y !== sy) && guard-- > 0) {
          ring.push(curr);
          const cKey = key(curr.x, curr.y);
          const list = adj.get(cKey);
          if (!list || list.length === 0) break;
          curr = list.pop()!;
        }
        if (ring.length >= 3) {
          let processed = simplifyClosedRing(ring, epsilon);
          for (let s = 0; s < smoothPasses; s++) {
            processed = chaikinSmoothClosed(processed);
          }
          const d = ringToPath(processed);
          if (d) dChunks.push(d);
        }
      }
    }

    if (dChunks.length > 0) {
      pathElements.push(`<path fill="${fillHex}" fill-rule="evenodd" d="${dChunks.join(" ")}"/>`);
    }
  }

  const safeBg = escapeSvgAttr(options.background);
  const bgRect = safeBg
    ? `<rect width="${width}" height="${height}" fill="${safeBg}"/>`
    : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">\n  ${bgRect}\n  ${pathElements.join("\n  ")}\n</svg>`;
  return {
    svg,
    pathCount: pathElements.length,
    palette,
    width,
    height,
  };
}

function escapeSvgAttr(value?: string | null): string {
  if (!value) return "";
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Async Rust/WASM raster-to-SVG tracer with zero-GC packed edge lattice and TS fallback. */
export async function traceRgbaToSvgAsync(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  options: TraceOptions = {},
): Promise<TraceResult> {
  const k = Math.max(2, Math.min(16, Math.round(options.colors ?? 6)));
  const alphaMin = options.alphaThreshold ?? 32;
  const epsilon = options.simplifyEpsilon ?? 0.75;
  const smoothPasses = Math.max(0, Math.min(2, Math.round(options.smoothPasses ?? 1)));
  const safeBackground = options.background ? escapeSvgAttr(options.background) : undefined;
  const wasmRes = await traceRgbaToSvgWasm(
    src,
    width,
    height,
    k,
    alphaMin,
    epsilon,
    smoothPasses,
    safeBackground,
  );
  if (wasmRes) return wasmRes;
  return traceRgbaToSvg(src, width, height, { ...options, background: safeBackground });
}
