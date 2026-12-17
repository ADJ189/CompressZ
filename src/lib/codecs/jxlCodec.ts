/**
 * jxlCodec.ts — Worker-isolated JPEG XL (JXL) WASM encoder & decoder bridge.
 */

import {
  JSQUASH_JXL_DEC_URL,
  JSQUASH_JXL_ENC_URL,
  decodeJxlBuffer,
  encodeJxlBuffer,
} from "./jxlWorker";
import { createWorkerBridge } from "./workerBridge";
import { isAbortError, throwIfAborted } from "../types";

export { JSQUASH_JXL_DEC_URL, JSQUASH_JXL_ENC_URL };

const runJxlWorkerJob = createWorkerBridge(
  () => new Worker(new URL("./jxlWorker.ts", import.meta.url), { type: "module" }),
  "JXL",
);

/** Encode RGBA ImageData to an `image/jxl` Blob via `@jsquash/jxl`. */
export async function encodeJxlWasm(
  imageData: ImageData,
  qualityUnit: number,
  options: { effort?: number; lossless?: boolean; signal?: AbortSignal } = {},
): Promise<Blob> {
  throwIfAborted(options.signal);
  const quality = Math.max(1, Math.min(100, Math.round(qualityUnit * 100)));
  const effort = options.effort ?? 7;

  if (typeof Worker !== "undefined") {
    try {
      const pixels = new Uint8ClampedArray(imageData.data.byteLength);
      pixels.set(imageData.data);
      const res = await runJxlWorkerJob(
        {
          op: "encode",
          data: pixels.buffer,
          width: imageData.width,
          height: imageData.height,
          quality,
          effort,
          lossless: Boolean(options.lossless),
        },
        [pixels.buffer],
        options.signal,
      );
      return new Blob([res.buffer], { type: "image/jxl" });
    } catch (err) {
      if (isAbortError(err) || options.signal?.aborted) throw err;
      /* fall through to main-thread WASM */
    }
  }

  throwIfAborted(options.signal);
  const buffer = await encodeJxlBuffer(imageData.data, imageData.width, imageData.height, {
    quality,
    effort,
    lossless: options.lossless,
  });
  return new Blob([buffer], { type: "image/jxl" });
}

/** Decode `.jxl` bytes to RGBA pixels + dimensions. */
export async function decodeJxlWasm(
  bytes: Uint8Array,
): Promise<{ data: Uint8ClampedArray; width: number; height: number }> {
  if (typeof Worker !== "undefined") {
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const res = await runJxlWorkerJob({ op: "decode", data: copy.buffer }, [copy.buffer]);
      if (res.width && res.height) {
        return {
          data: new Uint8ClampedArray(res.buffer),
          width: res.width,
          height: res.height,
        };
      }
    } catch {
      /* fall through */
    }
  }

  const res = await decodeJxlBuffer(bytes);
  return {
    data: new Uint8ClampedArray(res.data),
    width: res.width,
    height: res.height,
  };
}
