/**
 * webgpuKernels.ts — Backwards-compatible re-export of shared WebGPU WGSL compute kernels.
 *
 * All kernels now live in `src/lib/gpu/computeKernels.ts` so Images, Image Studio,
 * Vision Lab, PDF, OCR, and Mediabunny VideoFrame pipelines share one GPUDevice.
 */
export {
  acquireWebGpuDevice,
  applyAlphaMaskViaWebGpu,
  applyCubeLutAndHistogramViaWebGpu,
  depthBokehViaWebGpu,
  disposeWebGpuCompute,
  gaussianBlurViaWebGpu,
  hasWebGpuNavigator,
  importVideoFrameExternalTexture,
  isCachedWebGpuFallbackAdapter,
  preprocessOcrViaWebGpu,
  resampleRgbaViaWebGpu,
  sobelEdgeViaWebGpu,
} from "../gpu/computeKernels";

/**
 * Legacy AI cache cleanup hook. Kept separate from `disposeWebGpuCompute()` so
 * unloading AI models does not tear down the shared GPUDevice used by Images,
 * Image Studio, OCR, and Vision post-processing.
 */
export function disposeWebGpuKernels(): void {
  // No-op: shared WebGPU compute device is managed at the app level.
}
