/**
 * oxipngCodec.ts — Lazy-loaded single-threaded OxiPNG lossless PNG optimizer (`@jsquash/oxipng`).
 */

export const JSQUASH_OXIPNG_URL = "https://esm.sh/@jsquash/oxipng@2.3.0/optimise.js";

interface OxipngModule {
  default: (
    data: ArrayBuffer | Uint8Array,
    options?: { level?: number; interlace?: boolean; optimiseAlpha?: boolean },
  ) => Promise<ArrayBuffer>;
}

let _modPromise: Promise<OxipngModule> | null = null;
let _retryCount = 0;

async function getOxipngModule(): Promise<OxipngModule> {
  if (!_modPromise) {
    const url = _retryCount === 0 ? JSQUASH_OXIPNG_URL : `${JSQUASH_OXIPNG_URL}?retry=${_retryCount}`;
    _modPromise = (import(/* @vite-ignore */ url) as Promise<OxipngModule>).catch((err) => {
      _modPromise = null;
      _retryCount += 1;
      throw err;
    });
  }
  return _modPromise;
}

/** Losslessly optimize PNG bytes with OxiPNG (level 1..4, default 3). */
export async function optimizePngWasm(
  pngBytes: Uint8Array,
  level = 3,
): Promise<Uint8Array> {
  const mod = await getOxipngModule();
  const fn = mod.default ?? (mod as unknown as { optimise?: OxipngModule["default"] }).optimise;
  if (typeof fn !== "function") {
    throw new Error("@jsquash/oxipng did not export an optimise function");
  }
  const inputBuf = pngBytes.slice().buffer;
  const outBuf = await fn(inputBuf, {
    level: Math.max(1, Math.min(4, Math.round(level))),
    interlace: false,
    optimiseAlpha: true,
  });
  return new Uint8Array(outBuf);
}
