import { warpPerspectiveWasm } from "../wasm/imagingWasm.ts";

export interface Point2D {
  x: number;
  y: number;
}

export type ShapeMaskId =
  | "rectangle"
  | "rounded-rect"
  | "squircle"
  | "circle"
  | "oval"
  | "pill"
  | "triangle"
  | "diamond"
  | "pentagon"
  | "hexagon"
  | "heptagon"
  | "octagon"
  | "star-4"
  | "star-5"
  | "star-6"
  | "star-8"
  | "burst-12"
  | "heart"
  | "shield"
  | "arch"
  | "cross"
  | "arrow-right"
  | "chevron"
  | "parallelogram"
  | "trapezoid"
  | "clover";

export const SHAPE_MASKS: ReadonlyArray<{ id: ShapeMaskId; label: string }> = [
  { id: "rectangle", label: "Rectangle" },
  { id: "rounded-rect", label: "Rounded Rect" },
  { id: "squircle", label: "Squircle" },
  { id: "circle", label: "Circle" },
  { id: "oval", label: "Oval" },
  { id: "pill", label: "Pill" },
  { id: "triangle", label: "Triangle" },
  { id: "diamond", label: "Diamond" },
  { id: "pentagon", label: "Pentagon" },
  { id: "hexagon", label: "Hexagon" },
  { id: "heptagon", label: "Heptagon" },
  { id: "octagon", label: "Octagon" },
  { id: "star-4", label: "4-Point Star" },
  { id: "star-5", label: "5-Point Star" },
  { id: "star-6", label: "6-Point Star" },
  { id: "star-8", label: "8-Point Star" },
  { id: "burst-12", label: "12-Point Burst" },
  { id: "heart", label: "Heart" },
  { id: "shield", label: "Shield" },
  { id: "arch", label: "Arch" },
  { id: "cross", label: "Plus Cross" },
  { id: "arrow-right", label: "Right Arrow" },
  { id: "chevron", label: "Chevron" },
  { id: "parallelogram", label: "Parallelogram" },
  { id: "trapezoid", label: "Trapezoid" },
  { id: "clover", label: "4-Leaf Clover" },
];

function regularPolygonPath(sides: number, w: number, h: number, rotDeg = -90): string {
  const cx = w * 0.5;
  const cy = h * 0.5;
  const rx = w * 0.48;
  const ry = h * 0.48;
  const pts: string[] = [];
  for (let i = 0; i < sides; i++) {
    const a = ((rotDeg + (i * 360) / sides) * Math.PI) / 180;
    pts.push(`${(cx + rx * Math.cos(a)).toFixed(2)},${(cy + ry * Math.sin(a)).toFixed(2)}`);
  }
  return `M ${pts.join(" L ")} Z`;
}

function starPath(points: number, w: number, h: number, innerRatio: number): string {
  const cx = w * 0.5;
  const cy = h * 0.5;
  const rx = w * 0.48;
  const ry = h * 0.48;
  const pts: string[] = [];
  for (let i = 0; i < points * 2; i++) {
    const rMul = i % 2 === 0 ? 1 : innerRatio;
    const a = ((-90 + (i * 180) / points) * Math.PI) / 180;
    pts.push(`${(cx + rx * rMul * Math.cos(a)).toFixed(2)},${(cy + ry * rMul * Math.sin(a)).toFixed(2)}`);
  }
  return `M ${pts.join(" L ")} Z`;
}

/**
 * Generates an SVG path string inside [0, width] x [0, height] for crisp shape masking.
 */
export function getShapeMaskPath(id: ShapeMaskId, width: number, height: number, cornerRadiusPct = 18): string {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const m = Math.min(w, h);
  const r = (m * Math.max(0, Math.min(50, cornerRadiusPct))) / 100;

  switch (id) {
    case "rectangle":
      return `M 0,0 L ${w},0 L ${w},${h} L 0,${h} Z`;
    case "rounded-rect":
      return `M ${r},0 L ${w - r},0 Q ${w},0 ${w},${r} L ${w},${h - r} Q ${w},${h} ${w - r},${h} L ${r},${h} Q 0,${h} 0,${h - r} L 0,${r} Q 0,0 ${r},0 Z`;
    case "squircle": {
      const k = m * 0.34;
      return `M ${k},0 L ${w - k},0 C ${w},0 ${w},0 ${w},${k} L ${w},${h - k} C ${w},${h} ${w},${h} ${w - k},${h} L ${k},${h} C 0,${h} 0,${h} 0,${h - k} L 0,${k} C 0,0 0,0 ${k},0 Z`;
    }
    case "circle": {
      const rad = m * 0.48;
      const cx = w * 0.5;
      const cy = h * 0.5;
      return `M ${cx - rad},${cy} A ${rad},${rad} 0 1,0 ${cx + rad},${cy} A ${rad},${rad} 0 1,0 ${cx - rad},${cy} Z`;
    }
    case "oval": {
      const rx = w * 0.48;
      const ry = h * 0.48;
      const cx = w * 0.5;
      const cy = h * 0.5;
      return `M ${cx - rx},${cy} A ${rx},${ry} 0 1,0 ${cx + rx},${cy} A ${rx},${ry} 0 1,0 ${cx - rx},${cy} Z`;
    }
    case "pill": {
      const pr = Math.min(w, h) * 0.48;
      return `M ${pr},0 L ${w - pr},0 A ${pr},${pr} 0 0,1 ${w - pr},${h} L ${pr},${h} A ${pr},${pr} 0 0,1 ${pr},0 Z`;
    }
    case "triangle":
      return regularPolygonPath(3, w, h);
    case "diamond":
      return `M ${w * 0.5},${h * 0.04} L ${w * 0.96},${h * 0.5} L ${w * 0.5},${h * 0.96} L ${w * 0.04},${h * 0.5} Z`;
    case "pentagon":
      return regularPolygonPath(5, w, h);
    case "hexagon":
      return regularPolygonPath(6, w, h, 0);
    case "heptagon":
      return regularPolygonPath(7, w, h);
    case "octagon":
      return regularPolygonPath(8, w, h, -67.5);
    case "star-4":
      return starPath(4, w, h, 0.42);
    case "star-5":
      return starPath(5, w, h, 0.382);
    case "star-6":
      return starPath(6, w, h, 0.5);
    case "star-8":
      return starPath(8, w, h, 0.45);
    case "burst-12":
      return starPath(12, w, h, 0.72);
    case "heart":
      return `M ${w * 0.5},${h * 0.88} C ${w * 0.1},${h * 0.62} ${w * 0.02},${h * 0.28} ${w * 0.25},${h * 0.14} C ${w * 0.4},${h * 0.05} ${w * 0.5},${h * 0.18} ${w * 0.5},${h * 0.28} C ${w * 0.5},${h * 0.18} ${w * 0.6},${h * 0.05} ${w * 0.75},${h * 0.14} C ${w * 0.98},${h * 0.28} ${w * 0.9},${h * 0.62} ${w * 0.5},${h * 0.88} Z`;
    case "shield":
      return `M ${w * 0.15},${h * 0.08} L ${w * 0.85},${h * 0.08} L ${w * 0.85},${h * 0.52} Q ${w * 0.85},${h * 0.8} ${w * 0.5},${h * 0.94} Q ${w * 0.15},${h * 0.8} ${w * 0.15},${h * 0.52} Z`;
    case "arch":
      return `M ${w * 0.12},${h * 0.95} L ${w * 0.12},${h * 0.45} A ${w * 0.38},${h * 0.4} 0 0,1 ${w * 0.88},${h * 0.45} L ${w * 0.88},${h * 0.95} Z`;
    case "cross":
      return `M ${w * 0.34},${h * 0.06} L ${w * 0.66},${h * 0.06} L ${w * 0.66},${h * 0.34} L ${w * 0.94},${h * 0.34} L ${w * 0.94},${h * 0.66} L ${w * 0.66},${h * 0.66} L ${w * 0.66},${h * 0.94} L ${w * 0.34},${h * 0.94} L ${w * 0.34},${h * 0.66} L ${w * 0.06},${h * 0.66} L ${w * 0.06},${h * 0.34} L ${w * 0.34},${h * 0.34} Z`;
    case "arrow-right":
      return `M ${w * 0.05},${h * 0.3} L ${w * 0.55},${h * 0.3} L ${w * 0.55},${h * 0.1} L ${w * 0.95},${h * 0.5} L ${w * 0.55},${h * 0.9} L ${w * 0.55},${h * 0.7} L ${w * 0.05},${h * 0.7} Z`;
    case "chevron":
      return `M ${w * 0.1},${h * 0.1} L ${w * 0.55},${h * 0.1} L ${w * 0.9},${h * 0.5} L ${w * 0.55},${h * 0.9} L ${w * 0.1},${h * 0.9} L ${w * 0.45},${h * 0.5} Z`;
    case "parallelogram":
      return `M ${w * 0.22},${h * 0.1} L ${w * 0.95},${h * 0.1} L ${w * 0.78},${h * 0.9} L ${w * 0.05},${h * 0.9} Z`;
    case "trapezoid":
      return `M ${w * 0.22},${h * 0.12} L ${w * 0.78},${h * 0.12} L ${w * 0.95},${h * 0.88} L ${w * 0.05},${h * 0.88} Z`;
    case "clover":
      return `M ${w * 0.5},${h * 0.5} C ${w * 0.25},${h * 0.05} ${w * 0.75},${h * 0.05} ${w * 0.5},${h * 0.5} C ${w * 0.95},${h * 0.25} ${w * 0.95},${h * 0.75} ${w * 0.5},${h * 0.5} C ${w * 0.75},${h * 0.95} ${w * 0.25},${h * 0.95} ${w * 0.5},${h * 0.5} C ${w * 0.05},${h * 0.75} ${w * 0.05},${h * 0.25} ${w * 0.5},${h * 0.5} Z`;
  }
}

/**
 * Solves an 8x8 linear system to find a 3x3 homography matrix mapping `srcPts` (4 corners)
 * onto `dstPts` (4 corners). Used to warp a quadrilateral back to a flat rectangle.
 */
export function computeHomography(
  srcPts: readonly [Point2D, Point2D, Point2D, Point2D],
  dstPts: readonly [Point2D, Point2D, Point2D, Point2D],
): Float64Array {
  const A: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i++) {
    const sx = srcPts[i].x;
    const sy = srcPts[i].y;
    const dx = dstPts[i].x;
    const dy = dstPts[i].y;
    A.push([sx, sy, 1, 0, 0, 0, -dx * sx, -dx * sy]);
    b.push(dx);
    A.push([0, 0, 0, sx, sy, 1, -dy * sx, -dy * sy]);
    b.push(dy);
  }

  // Gaussian elimination with partial pivoting
  const n = 8;
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(A[row][col]) > Math.abs(A[pivot][col])) pivot = row;
    }
    if (Math.abs(A[pivot][col]) < 1e-12) {
      throw new Error("Degenerate quad corners cannot form a valid homography.");
    }
    [A[col], A[pivot]] = [A[pivot], A[col]];
    [b[col], b[pivot]] = [b[pivot], b[col]];

    const div = A[col][col];
    for (let j = col; j < n; j++) A[col][j] /= div;
    b[col] /= div;

    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = A[row][col];
      for (let j = col; j < n; j++) A[row][j] -= factor * A[col][j];
      b[row] -= factor * b[col];
    }
  }

  return new Float64Array([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], 1]);
}

/**
 * Warps a 4-corner quadrilateral region in `src` (srcW x srcH) into an axis-aligned
 * destination RGBA buffer of size `dstW x dstH` via bilinear inverse homography sampling.
 */
export function warpPerspectiveRgba(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  srcQuad: readonly [Point2D, Point2D, Point2D, Point2D],
  dstW: number,
  dstH: number,
): Uint8ClampedArray {
  const dstRect: [Point2D, Point2D, Point2D, Point2D] = [
    { x: 0, y: 0 },
    { x: dstW - 1, y: 0 },
    { x: dstW - 1, y: dstH - 1 },
    { x: 0, y: dstH - 1 },
  ];
  // Compute inverse homography: dstRect -> srcQuad
  const H = computeHomography(dstRect, srcQuad);
  const out = new Uint8ClampedArray(dstW * dstH * 4);

  for (let y = 0; y < dstH; y++) {
    for (let x = 0; x < dstW; x++) {
      const denom = H[6] * x + H[7] * y + H[8];
      if (Math.abs(denom) < 1e-9) continue;
      const sx = (H[0] * x + H[1] * y + H[2]) / denom;
      const sy = (H[3] * x + H[4] * y + H[5]) / denom;
      if (sx < 0 || sy < 0 || sx > srcW - 1 || sy > srcH - 1) continue;

      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const x1 = Math.min(srcW - 1, x0 + 1);
      const y1 = Math.min(srcH - 1, y0 + 1);
      const fx = sx - x0;
      const fy = sy - y0;

      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;
      const di = (y * dstW + x) * 4;

      for (let c = 0; c < 4; c++) {
        const top = src[i00 + c] + (src[i10 + c] - src[i00 + c]) * fx;
        const bot = src[i01 + c] + (src[i11 + c] - src[i01 + c]) * fx;
        out[di + c] = Math.round(top + (bot - top) * fy);
      }
    }
  }
  return out;
}

/** Async Rust/WASM accelerated perspective warp with TS fallback. */
export async function warpPerspectiveRgbaAsync(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  srcQuad: readonly [Point2D, Point2D, Point2D, Point2D],
  dstW: number,
  dstH: number,
): Promise<Uint8ClampedArray> {
  const dstRect: [Point2D, Point2D, Point2D, Point2D] = [
    { x: 0, y: 0 },
    { x: dstW - 1, y: 0 },
    { x: dstW - 1, y: dstH - 1 },
    { x: 0, y: dstH - 1 },
  ];
  const H = computeHomography(dstRect, srcQuad);
  const wasmOut = await warpPerspectiveWasm(src, srcW, srcH, dstW, dstH, H);
  if (wasmOut) return wasmOut;
  return warpPerspectiveRgba(src, srcW, srcH, srcQuad, dstW, dstH);
}

export interface GridTileSpec {
  row: number;
  col: number;
  x: number;
  y: number;
  width: number;
  height: number;
  filename: string;
}

/**
 * Plans pixel rectangles for splitting an image into `rows x cols` tiles (e.g., Instagram carousel or sprite sheet).
 */
export function planImageGridSplit(
  width: number,
  height: number,
  rows: number,
  cols: number,
  baseName = "tile",
): GridTileSpec[] {
  const rCount = Math.max(1, Math.min(20, Math.round(rows)));
  const cCount = Math.max(1, Math.min(20, Math.round(cols)));
  const tiles: GridTileSpec[] = [];

  for (let r = 0; r < rCount; r++) {
    const y0 = Math.floor((r * height) / rCount);
    const y1 = Math.floor(((r + 1) * height) / rCount);
    for (let c = 0; c < cCount; c++) {
      const x0 = Math.floor((c * width) / cCount);
      const x1 = Math.floor(((c + 1) * width) / cCount);
      tiles.push({
        row: r + 1,
        col: c + 1,
        x: x0,
        y: y0,
        width: Math.max(1, x1 - x0),
        height: Math.max(1, y1 - y0),
        filename: `${baseName}_r${r + 1}_c${c + 1}.png`,
      });
    }
  }
  return tiles;
}

export function cropRgba(
  src: Uint8ClampedArray,
  srcW: number,
  x: number,
  y: number,
  cropW: number,
  cropH: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(cropW * cropH * 4);
  for (let row = 0; row < cropH; row++) {
    const srcStart = ((y + row) * srcW + x) * 4;
    out.set(src.subarray(srcStart, srcStart + cropW * 4), row * cropW * 4);
  }
  return out;
}

export function rotateFlipRgba(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  rotate90Steps: 0 | 1 | 2 | 3,
  flipH = false,
  flipV = false,
): { rgba: Uint8ClampedArray; width: number; height: number } {
  const outW = rotate90Steps % 2 === 1 ? h : w;
  const outH = rotate90Steps % 2 === 1 ? w : h;
  const out = new Uint8ClampedArray(outW * outH * 4);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sx = flipH ? w - 1 - x : x;
      const sy = flipV ? h - 1 - y : y;
      let dx = sx;
      let dy = sy;
      if (rotate90Steps === 1) {
        dx = h - 1 - sy;
        dy = sx;
      } else if (rotate90Steps === 2) {
        dx = w - 1 - sx;
        dy = h - 1 - sy;
      } else if (rotate90Steps === 3) {
        dx = sy;
        dy = w - 1 - sx;
      }
      const si = (y * w + x) * 4;
      const di = (dy * outW + dx) * 4;
      out[di] = src[si];
      out[di + 1] = src[si + 1];
      out[di + 2] = src[si + 2];
      out[di + 3] = src[si + 3];
    }
  }
  return { rgba: out, width: outW, height: outH };
}
