/**
 * imageCodecPool.ts — Pooled Web Worker dispatcher for CPU/WASM image codecs
 * and separable pixel resampling (`mozjpeg`, `oxipng`, `imagequant`, `tiff`, `qoi`, `resample`).
 */

import { createWorkerBridge } from "./workerBridge";

let _runner: ReturnType<typeof createWorkerBridge> | null = null;

export function canUseImageCodecWorker(): boolean {
  return (
    typeof Worker !== "undefined" &&
    typeof document !== "undefined"
  );
}

export function getImageCodecPool() {
  if (!_runner) {
    _runner = createWorkerBridge(
      () =>
        new Worker(new URL("./imageCodecWorker.ts", import.meta.url), {
          type: "module",
        }),
      "ImageCodec",
    );
  }
  return _runner;
}

export function resetImageCodecPoolForTesting(): void {
  if (_runner) {
    _runner.terminateAll();
    _runner = null;
  }
}
