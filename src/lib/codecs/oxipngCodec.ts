/**
 * oxipngCodec.ts — Lazy-loaded single-threaded OxiPNG lossless PNG optimizer (`@jsquash/oxipng`).
 */

import { createCdnModuleLoader } from "./workerBridge";

export const JSQUASH_OXIPNG_URL = "https://esm.sh/@jsquash/oxipng@2.3.0/optimise.js";

interface OxipngModule {
  default: (
    data: ArrayBuffer | Uint8Array,
    options?: { level?: number; interlace?: boolean; optimiseAlpha?: boolean },
  ) => Promise<ArrayBuffer>;
}

const getOxipngModule = createCdnModuleLoader<OxipngModule>(JSQUASH_OXIPNG_URL);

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
