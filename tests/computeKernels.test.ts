import { test } from "node:test";
import assert from "node:assert/strict";
import {
  acquireWebGpuDevice,
  applyAlphaMaskViaWebGpu,
  applyCubeLutAndHistogramViaWebGpu,
  depthBokehViaWebGpu,
  disposeWebGpuCompute,
  gaussianBlurViaWebGpu,
  resampleRgbaViaWebGpu,
  sobelEdgeViaWebGpu,
} from "../src/lib/gpu/computeKernels.ts";
import { applyAlphaMaskRgbaAsync } from "../src/lib/aiVision.ts";

function withStubbedNavigator<T>(value: unknown, fn: () => Promise<T>): Promise<T> {
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value,
  });
  return fn().finally(() => {
    disposeWebGpuCompute();
    if (origNavDesc) {
      Object.defineProperty(globalThis, "navigator", origNavDesc);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
  });
}

test("computeKernels: all WGSL helpers return null cleanly without WebGPU", async () => {
  await withStubbedNavigator({}, async () => {
    disposeWebGpuCompute();
    const rgba = new Uint8ClampedArray(16 * 16 * 4);
    const mask = new Uint8Array(16 * 16).fill(128);
    assert.deepStrictEqual(await applyAlphaMaskViaWebGpu(rgba, mask, 16, 16), null);
    assert.deepStrictEqual(await resampleRgbaViaWebGpu(rgba, 16, 16, 8, 8, "lanczos3", true), null);
    assert.deepStrictEqual(await gaussianBlurViaWebGpu(rgba, 16, 16, 2), null);
    assert.deepStrictEqual(await sobelEdgeViaWebGpu(rgba, 16, 16, 1), null);
    assert.deepStrictEqual(await applyCubeLutAndHistogramViaWebGpu(rgba, 16, 16), null);
    assert.deepStrictEqual(await depthBokehViaWebGpu(rgba, mask, 16, 16, 180, 4), null);
  });
});

test("computeKernels: rejects software fallback adapters by default and allows explicit opt-in", async () => {
  await withStubbedNavigator(
    {
      gpu: {
        requestAdapter: async () => ({
          isFallbackAdapter: true,
          requestDevice: async () => ({
            limits: { maxStorageBufferBindingSize: 64 * 1024 * 1024 },
            createShaderModule: () => ({}),
            createComputePipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
            createBuffer: () => ({ mapAsync: async () => {}, getMappedRange: () => new ArrayBuffer(0), unmap: () => {}, destroy: () => {} }),
            createBindGroup: () => ({}),
            createCommandEncoder: () => ({
              beginComputePass: () => ({ setPipeline: () => {}, setBindGroup: () => {}, dispatchWorkgroups: () => {}, end: () => {} }),
              copyBufferToBuffer: () => {},
              finish: () => ({}),
            }),
            queue: { writeBuffer: () => {}, submit: () => {} },
            destroy: () => {},
          }),
        }),
      },
    },
    async () => {
      disposeWebGpuCompute();
      const devDefault = await acquireWebGpuDevice();
      assert.deepStrictEqual(devDefault, null);
      const dev = await acquireWebGpuDevice({ allowFallbackAdapter: false });
      assert.deepStrictEqual(dev, null);
      const devAllowed = await acquireWebGpuDevice({ allowFallbackAdapter: true });
      assert.deepStrictEqual(devAllowed !== null, true);
    },
  );
});

test("aiVision: applyAlphaMaskRgbaAsync falls back to accurate CPU alpha compositing", async () => {
  await withStubbedNavigator({}, async () => {
    disposeWebGpuCompute();
    const src = new Uint8ClampedArray([255, 100, 50, 200, 0, 20, 30, 255]);
    const mask = new Uint8Array([128, 0]);
    const res = await applyAlphaMaskRgbaAsync(src, mask, 2, 1);
    assert.deepStrictEqual(res.postProcessBackend, "cpu");
    assert.deepStrictEqual(res.rgba[0], 255);
    assert.deepStrictEqual(res.rgba[3], Math.round((200 * 128) / 255));
    assert.deepStrictEqual(res.rgba[7], 0);
  });
});
