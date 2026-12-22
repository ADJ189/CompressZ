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
  disposeWebGpuCompute as disposeWebGpuKernels,
  gaussianBlurViaWebGpu,
  hasWebGpuNavigator,
  importVideoFrameExternalTexture,
  isCachedWebGpuFallbackAdapter,
  preprocessOcrViaWebGpu,
  resampleRgbaViaWebGpu,
  sobelEdgeViaWebGpu,
} from "../gpu/computeKernels";
