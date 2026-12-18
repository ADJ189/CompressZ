/**
 * oxipngCodec.ts — Lazy-loaded single-threaded OxiPNG lossless PNG optimizer (`@jsquash/oxipng`).
 */

import { isAbortError, throwIfAborted } from "../types";
import { canUseImageCodecWorker, getImageCodecPool } from "./imageCodecPool";
import { createCdnModuleLoader } from "./workerBridge";
import { optimizePngRustWasm } from "../wasm/codecsWasm";

export const JSQUASH_OXIPNG_URL = "https://esm.sh/@jsquash/oxipng@2.3.0/optimise.js";

interface OxipngModule {
  default: (
    data: ArrayBuffer | Uint8Array,
    options?: { level?: number; interlace?: boolean; optimiseAlpha?: boolean },
  ) => Promise<ArrayBuffer>;
}

const getOxipngModule = createCdnModuleLoader<OxipngModule>(JSQUASH_OXIPNG_URL);

export async function optimizePngDirect(
  pngBytes: Uint8Array,
  level = 3,
): Promise<Uint8Array> {
  const rustOut = await optimizePngRustWasm(pngBytes, level);
  if (rustOut && rustOut.length > 0) return rustOut;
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

/** Losslessly optimize PNG bytes via pooled worker + Rust WASM (with `@jsquash/oxipng` fallback). */
export async function optimizePngWasm(
  pngBytes: Uint8Array,
  level = 3,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  throwIfAborted(signal);
  if (canUseImageCodecWorker()) {
    try {
      const copy = new Uint8Array(pngBytes.byteLength);
      copy.set(pngBytes);
      const res = await getImageCodecPool()(
        { op: "oxipng", data: copy.buffer, level },
        [copy.buffer],
        signal,
      );
      return new Uint8Array(res.buffer);
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err;
    }
  }
  throwIfAborted(signal);
  return optimizePngDirect(pngBytes, level);
}
