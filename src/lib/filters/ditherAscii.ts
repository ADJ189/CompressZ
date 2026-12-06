import { ditherFloydSteinbergWasm } from "../wasm/imagingWasm.ts";

export type DitherAlgorithm =
  | "bayer-2x2"
  | "bayer-4x4"
  | "bayer-8x8"
  | "bayer-16x16"
  | "clustered-dot-4x4"
  | "ign"
  | "floyd-steinberg"
  | "atkinson"
  | "jarvis-judice-ninke"
  | "stucki"
  | "burkes"
  | "sierra"
  | "sierra-lite"
  | "ostromoukhov";

export interface DitherOptions {
  algorithm: DitherAlgorithm;
  levels?: number; // per-channel palette levels (default 2 = 1-bit per channel)
  grayscale?: boolean;
  serpentine?: boolean;
}

const BAYER_2 = [
  [0, 2],
  [3, 1],
];

const CLUSTERED_DOT_4 = [
  [12, 5, 6, 13],
  [4, 0, 1, 7],
  [11, 3, 2, 8],
  [15, 10, 9, 14],
];

function buildBayerMatrix(n: number): number[][] {
  let m = BAYER_2.map((r) => [...r]);
  let size = 2;
  while (size < n) {
    const nextSize = size * 2;
    const next: number[][] = Array.from({ length: nextSize }, () => new Array<number>(nextSize));
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const v = m[y][x] * 4;
        next[y][x] = v;
        next[y][x + size] = v + 2;
        next[y + size][x] = v + 3;
        next[y + size][x + size] = v + 1;
      }
    }
    m = next;
    size = nextSize;
  }
  return m;
}

const BAYER_CACHE: Record<number, number[][]> = {
  2: BAYER_2,
  4: buildBayerMatrix(4),
  8: buildBayerMatrix(8),
  16: buildBayerMatrix(16),
};

interface DiffusionTap {
  dx: number;
  dy: number;
  w: number;
}

const DIFFUSION_KERNELS: Record<string, { div: number; taps: DiffusionTap[] }> = {
  "floyd-steinberg": {
    div: 16,
    taps: [
      { dx: 1, dy: 0, w: 7 },
      { dx: -1, dy: 1, w: 3 },
      { dx: 0, dy: 1, w: 5 },
      { dx: 1, dy: 1, w: 1 },
    ],
  },
  atkinson: {
    div: 8,
    taps: [
      { dx: 1, dy: 0, w: 1 },
      { dx: 2, dy: 0, w: 1 },
      { dx: -1, dy: 1, w: 1 },
      { dx: 0, dy: 1, w: 1 },
      { dx: 1, dy: 1, w: 1 },
      { dx: 0, dy: 2, w: 1 },
    ],
  },
  "jarvis-judice-ninke": {
    div: 48,
    taps: [
      { dx: 1, dy: 0, w: 7 }, { dx: 2, dy: 0, w: 5 },
      { dx: -2, dy: 1, w: 3 }, { dx: -1, dy: 1, w: 5 }, { dx: 0, dy: 1, w: 7 }, { dx: 1, dy: 1, w: 5 }, { dx: 2, dy: 1, w: 3 },
      { dx: -2, dy: 2, w: 1 }, { dx: -1, dy: 2, w: 3 }, { dx: 0, dy: 2, w: 5 }, { dx: 1, dy: 2, w: 3 }, { dx: 2, dy: 2, w: 1 },
    ],
  },
  stucki: {
    div: 42,
    taps: [
      { dx: 1, dy: 0, w: 8 }, { dx: 2, dy: 0, w: 4 },
      { dx: -2, dy: 1, w: 2 }, { dx: -1, dy: 1, w: 4 }, { dx: 0, dy: 1, w: 8 }, { dx: 1, dy: 1, w: 4 }, { dx: 2, dy: 1, w: 2 },
      { dx: -2, dy: 2, w: 1 }, { dx: -1, dy: 2, w: 2 }, { dx: 0, dy: 2, w: 4 }, { dx: 1, dy: 2, w: 2 }, { dx: 2, dy: 2, w: 1 },
    ],
  },
  burkes: {
    div: 32,
    taps: [
      { dx: 1, dy: 0, w: 8 }, { dx: 2, dy: 0, w: 4 },
      { dx: -2, dy: 1, w: 2 }, { dx: -1, dy: 1, w: 4 }, { dx: 0, dy: 1, w: 8 }, { dx: 1, dy: 1, w: 4 }, { dx: 2, dy: 1, w: 2 },
    ],
  },
  sierra: {
    div: 32,
    taps: [
      { dx: 1, dy: 0, w: 5 }, { dx: 2, dy: 0, w: 3 },
      { dx: -2, dy: 1, w: 2 }, { dx: -1, dy: 1, w: 4 }, { dx: 0, dy: 1, w: 5 }, { dx: 1, dy: 1, w: 4 }, { dx: 2, dy: 1, w: 2 },
      { dx: -1, dy: 2, w: 2 }, { dx: 0, dy: 2, w: 3 }, { dx: 1, dy: 2, w: 2 },
    ],
  },
  "sierra-lite": {
    div: 4,
    taps: [
      { dx: 1, dy: 0, w: 2 },
      { dx: -1, dy: 1, w: 1 }, { dx: 0, dy: 1, w: 1 },
    ],
  },
};

function quantizeChannel(val: number, levels: number): number {
  const step = 255 / Math.max(1, levels - 1);
  return Math.max(0, Math.min(255, Math.round(val / step) * step));
}

export function applyDitherRgba(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  options: DitherOptions,
): Uint8ClampedArray {
  const levels = Math.max(2, Math.min(16, Math.round(options.levels ?? 2)));
  const step = 255 / (levels - 1);
  const channels = options.grayscale ? 1 : 3;
  const work = new Float32Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    const si = i * 4;
    if (options.grayscale) {
      const l = 0.299 * src[si] + 0.587 * src[si + 1] + 0.114 * src[si + 2];
      work[i * 3] = l;
      work[i * 3 + 1] = l;
      work[i * 3 + 2] = l;
    } else {
      work[i * 3] = src[si];
      work[i * 3 + 1] = src[si + 1];
      work[i * 3 + 2] = src[si + 2];
    }
  }

  const out = new Uint8ClampedArray(src.length);
  const algo = options.algorithm;

  if (algo.startsWith("bayer-") || algo === "clustered-dot-4x4" || algo === "ign") {
    const matrix =
      algo === "bayer-2x2" ? BAYER_CACHE[2]
        : algo === "bayer-4x4" ? BAYER_CACHE[4]
          : algo === "bayer-8x8" ? BAYER_CACHE[8]
            : algo === "bayer-16x16" ? BAYER_CACHE[16]
              : CLUSTERED_DOT_4;
    const n = matrix.length;
    const denom = n * n;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const threshold = algo === "ign"
          ? ((52.9829189 * ((0.06711056 * x + 0.00583715 * y) % 1)) % 1) - 0.5
          : (matrix[y % n][x % n] + 0.5) / denom - 0.5;
        const i3 = (y * width + x) * 3;
        const i4 = (y * width + x) * 4;
        if (options.grayscale) {
          const q = quantizeChannel(work[i3] + threshold * step, levels);
          out[i4] = q; out[i4 + 1] = q; out[i4 + 2] = q;
        } else {
          out[i4] = quantizeChannel(work[i3] + threshold * step, levels);
          out[i4 + 1] = quantizeChannel(work[i3 + 1] + threshold * step, levels);
          out[i4 + 2] = quantizeChannel(work[i3 + 2] + threshold * step, levels);
        }
        out[i4 + 3] = src[i4 + 3];
      }
    }
    return out;
  }

  const kernel = DIFFUSION_KERNELS[algo] ?? DIFFUSION_KERNELS["floyd-steinberg"];
  const serpentine = options.serpentine !== false;

  for (let y = 0; y < height; y++) {
    const reverse = serpentine && (y % 2 === 1);
    for (let xi = 0; xi < width; xi++) {
      const x = reverse ? width - 1 - xi : xi;
      const dir = reverse ? -1 : 1;
      const i3 = (y * width + x) * 3;
      const i4 = (y * width + x) * 4;

      for (let ch = 0; ch < channels; ch++) {
        const oldVal = Math.max(0, Math.min(255, work[i3 + ch]));
        const newVal = quantizeChannel(oldVal, levels);
        const err = oldVal - newVal;
        work[i3 + ch] = newVal;

        if (algo === "ostromoukhov") {
          // Ostromoukhov variable-coefficient 3-neighbor diffusion modulated by intensity
          const tone = Math.round(oldVal);
          const p = tone < 128 ? tone / 128 : (255 - tone) / 127;
          const wR = 0.45 + 0.25 * (1 - p);
          const wDL = 0.22 - 0.1 * p;
          const wD = 1 - wR - wDL;
          const taps: DiffusionTap[] = [
            { dx: 1, dy: 0, w: wR },
            { dx: -1, dy: 1, w: wDL },
            { dx: 0, dy: 1, w: wD },
          ];
          for (const tap of taps) {
            const nx = x + tap.dx * dir;
            const ny = y + tap.dy;
            if (nx >= 0 && nx < width && ny >= 0 && ny < height) {
              work[(ny * width + nx) * 3 + ch] += err * tap.w;
            }
          }
        } else {
          for (const tap of kernel.taps) {
            const nx = x + tap.dx * dir;
            const ny = y + tap.dy;
            if (nx >= 0 && nx < width && ny >= 0 && ny < height) {
              work[(ny * width + nx) * 3 + ch] += (err * tap.w) / kernel.div;
            }
          }
        }
      }

      if (options.grayscale) {
        const v = Math.round(work[i3]);
        out[i4] = v; out[i4 + 1] = v; out[i4 + 2] = v;
      } else {
        out[i4] = Math.round(work[i3]);
        out[i4 + 1] = Math.round(work[i3 + 1]);
        out[i4 + 2] = Math.round(work[i3 + 2]);
      }
      out[i4 + 3] = src[i4 + 3];
    }
  }
  return out;
}

/** Async entry point using Rust WASM acceleration for serpentine Floyd-Steinberg when available. */
export async function applyDitherRgbaAsync(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  options: DitherOptions,
): Promise<Uint8ClampedArray> {
  if (options.algorithm === "floyd-steinberg" && options.serpentine !== false) {
    const wasmOut = await ditherFloydSteinbergWasm(
      src,
      width,
      height,
      options.levels ?? 2,
      Boolean(options.grayscale),
    );
    if (wasmOut) return wasmOut;
  }
  return applyDitherRgba(src, width, height, options);
}

export interface AsciiOptions {
  columns?: number;
  charset?: "dense" | "blocks" | "minimal";
  invert?: boolean;
}

const CHARSETS: Record<NonNullable<AsciiOptions["charset"]>, string> = {
  dense: "$@B%8&WM#*oahkbdpqwmZO0QLCJUYXzcvunxrjft/\\|()1{}[]?-_+~<>i!lI;:,\"^`'. ",
  blocks: "█▓▒░ ",
  minimal: "@%#*+=-:. ",
};

export function rgbaToAscii(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  opts: AsciiOptions = {},
): string {
  const cols = Math.max(8, Math.min(240, Math.round(opts.columns ?? 80)));
  // Characters are ~2x taller than wide in monospace fonts
  const rows = Math.max(4, Math.round((height / Math.max(1, width)) * cols * 0.5));
  const ramp = CHARSETS[opts.charset ?? "minimal"];
  const lines: string[] = [];

  for (let r = 0; r < rows; r++) {
    const sy = Math.min(height - 1, Math.floor((r / rows) * height));
    let line = "";
    for (let c = 0; c < cols; c++) {
      const sx = Math.min(width - 1, Math.floor((c / cols) * width));
      const idx = (sy * width + sx) * 4;
      const lum = (0.299 * src[idx] + 0.587 * src[idx + 1] + 0.114 * src[idx + 2]) / 255;
      const t = opts.invert ? lum : 1 - lum;
      const ci = Math.max(0, Math.min(ramp.length - 1, Math.floor(t * (ramp.length - 1))));
      line += ramp[ci];
    }
    lines.push(line);
  }
  return lines.join("\n");
}
