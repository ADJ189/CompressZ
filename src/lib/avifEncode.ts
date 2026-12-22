/**
 * avifEncode.ts — Lazy-loaded WebAssembly AVIF encoder fallback.
 *
 * Chromium (Chrome, Edge, Brave) and Safari can decode AVIF images, but their
 * Canvas 2D `toBlob` / `toDataURL` implementations do not support encoding
 * `image/avif`. When native Canvas AVIF encoding is unavailable, we run
 * `@jsquash/avif`'s single-threaded WASM encoder inside a same-origin `'self'`
 * module worker (`avifWorker.ts`), with main-thread fallback if Workers are
 * unavailable.
 */

import {
  AVIF_DEFAULT_OPTIONS,
  JSQUASH_AVIF_ST_URL,
  encodeAvifBuffer,
  type AvifEncodeOptions,
} from "./avifWorker";
import { createWorkerBridge } from "./codecs/workerBridge";
import { encodeAvifRustWasm, isAv1WasmAvailable } from "./wasm/av1Wasm";
import { isAbortError, throwIfAborted } from "./types";

export { AVIF_DEFAULT_OPTIONS, JSQUASH_AVIF_ST_URL };

type AvifEncodeFn = (
  data: ImageData,
  options?: AvifEncodeOptions,
) => Promise<ArrayBuffer>;

let _encoderOverrideForTesting: AvifEncodeFn | null = null;
let _mainThreadEncoderOverrideForTesting: AvifEncodeFn | null = null;

const runRustAvifWorkerJob = createWorkerBridge(
  () => new Worker(new URL("./avifWorker.ts", import.meta.url), { type: "module" }),
  "AVIF Rust",
  { maxWorkers: 1 },
);

const runAvifWorkerJob = createWorkerBridge(
  () => new Worker(new URL("./avifWorker.ts", import.meta.url), { type: "module" }),
  "AVIF",
);

/** Test-only injection hook for offline encodeAvifWasm unit tests. */
export function setAvifEncoderForTesting(fn: AvifEncodeFn | null): void {
  _encoderOverrideForTesting = fn;
}

/** Test-only injection hook for testing the post-Worker main-thread fallback branch. */
export function setAvifMainThreadEncoderForTesting(fn: AvifEncodeFn | null): void {
  _mainThreadEncoderOverrideForTesting = fn;
}

/** Map unit quality (0.01–0.99) to @jsquash/avif's 1–100 integer scale. */
export function avifQualityFromUnit(q: number): number {
  const clamped = Number.isFinite(q) ? Math.max(0.01, Math.min(0.99, q)) : 0.7;
  return Math.max(1, Math.min(100, Math.round(clamped * 100)));
}

/**
 * Map unit quality (0.01–0.99) to libavif's cqLevel quantizer (0–63 range).
 * Lower cqLevel means higher visual quality: 0.99 → 1, 0.70 → 19, 0.01 → 62.
 */
export function avifCqLevelFromUnit(q: number): number {
  const clamped = Number.isFinite(q) ? Math.max(0.01, Math.min(0.99, q)) : 0.7;
  return Math.max(0, Math.min(63, Math.round((1 - clamped) * 63)));
}

async function encodeInWorker(
  imageData: ImageData,
  cqLevel: number,
  speed: number,
  qualityUnit: number,
  preferRust: boolean,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const pixels = new Uint8ClampedArray(imageData.data.byteLength);
  pixels.set(imageData.data);
  const runner = preferRust ? runRustAvifWorkerJob : runAvifWorkerJob;
  const res = await runner(
    {
      data: pixels.buffer,
      width: imageData.width,
      height: imageData.height,
      cqLevel,
      speed,
      qualityUnit,
      preferRust,
    },
    [pixels.buffer],
    signal,
  );
  return res.buffer;
}

/** Encode raw RGBA ImageData into an `image/avif` Blob via WebAssembly. */
export async function encodeAvifWasm(
  imageData: ImageData,
  qualityUnit: number,
  options?: { speed?: number; signal?: AbortSignal },
): Promise<Blob> {
  throwIfAborted(options?.signal);
  const normalizedQuality = Number.isFinite(qualityUnit)
    ? Math.max(0.01, Math.min(0.99, qualityUnit))
    : 0.7;
  const cqLevel = avifCqLevelFromUnit(normalizedQuality);
  const rawSpeed = options?.speed;
  const speed =
    typeof rawSpeed === "number" && Number.isFinite(rawSpeed)
      ? Math.max(0, Math.min(10, Math.round(rawSpeed)))
      : AVIF_DEFAULT_OPTIONS.speed;

  if (_encoderOverrideForTesting) {
    const buffer = await _encoderOverrideForTesting(imageData, { cqLevel, speed });
    throwIfAborted(options?.signal);
    return new Blob([buffer], { type: "image/avif" });
  }

  // Prefer running self-hosted pure-Rust rav1e + avif-serialize inside a single
  // dedicated worker (avoids multiplying AV1 WASM heaps across pool slots),
  // falling back to the @jsquash/avif worker pool if Rust encoding fails.
  const preferRust = isAv1WasmAvailable();
  if (typeof Worker !== "undefined") {
    if (preferRust) {
      try {
        const buffer = await encodeInWorker(
          imageData,
          cqLevel,
          speed,
          normalizedQuality,
          true,
          options?.signal,
        );
        throwIfAborted(options?.signal);
        return new Blob([buffer], { type: "image/avif" });
      } catch (err) {
        if (isAbortError(err) || options?.signal?.aborted) throw err;
      }
    }
    try {
      const buffer = await encodeInWorker(
        imageData,
        cqLevel,
        speed,
        normalizedQuality,
        false,
        options?.signal,
      );
      throwIfAborted(options?.signal);
      return new Blob([buffer], { type: "image/avif" });
    } catch (err) {
      if (isAbortError(err) || options?.signal?.aborted) throw err;
      // Fall through to main-thread fallback when module workers are unsupported
      // or restricted in the current runtime.
    }
  }

  throwIfAborted(options?.signal);
  if (preferRust && !_mainThreadEncoderOverrideForTesting) {
    const rustAvif = await encodeAvifRustWasm(
      imageData.data,
      imageData.width,
      imageData.height,
      normalizedQuality,
      speed,
    );
    throwIfAborted(options?.signal);
    if (rustAvif && rustAvif.byteLength > 0) {
      return new Blob([rustAvif as BlobPart], { type: "image/avif" });
    }
  }

  const buffer = _mainThreadEncoderOverrideForTesting
    ? await _mainThreadEncoderOverrideForTesting(imageData, { cqLevel, speed })
    : await encodeAvifBuffer(imageData.data, imageData.width, imageData.height, {
        cqLevel,
        speed,
      });
  throwIfAborted(options?.signal);
  return new Blob([buffer], { type: "image/avif" });
}
