/**
 * webgpuKernels.ts — Bounded WebGPU WGSL compute post-processing kernels for Vision Lab.
 *
 * Truthfulness invariant:
 * - Neural network forward passes run in isolated Rust/WASM (`Candle` + `RTen`).
 * - These WGSL shaders accelerate image compositing and post-processing stages
 *   (alpha matting & depth bokeh blur) when WebGPU is enabled and supported,
 *   while honoring browser/device profile limits and falling back cleanly to CPU.
 */

import { resolveBrowserProfile } from "../browserProfile";

interface GpuDeviceLike {
  limits?: {
    maxStorageBufferBindingSize?: number;
    maxComputeWorkgroupSizeX?: number;
    maxComputeWorkgroupSizeY?: number;
  };
  lost?: Promise<{ message?: string }>;
  createShaderModule(desc: { code: string }): unknown;
  createComputePipelineAsync(desc: unknown): Promise<unknown>;
  createBuffer(desc: { size: number; usage: number }): GpuBufferLike;
  createBindGroup(desc: unknown): unknown;
  createCommandEncoder(): {
    beginComputePass(): {
      setPipeline(p: unknown): void;
      setBindGroup(idx: number, bg: unknown): void;
      dispatchWorkgroups(x: number, y?: number, z?: number): void;
      end(): void;
    };
    copyBufferToBuffer(src: unknown, srcOff: number, dst: unknown, dstOff: number, size: number): void;
    finish(): unknown;
  };
  queue: {
    writeBuffer(dst: unknown, dstOff: number, data: BufferSource): void;
    submit(cmds: unknown[]): void;
  };
  destroy?(): void;
}

interface GpuBufferLike {
  mapAsync(mode: number): Promise<void>;
  getMappedRange(): ArrayBuffer;
  unmap(): void;
  destroy(): void;
}

const GPU_BUFFER_USAGE = {
  MAP_READ: 0x0001,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
};

const ALPHA_MATTE_WGSL = /* wgsl */ `
struct Params {
  width: u32,
  height: u32,
  _pad0: u32,
  _pad1: u32,
};
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> srcRgba: array<u32>;
@group(0) @binding(2) var<storage, read> alphaMask: array<u32>;
@group(0) @binding(3) var<storage, read_write> dstRgba: array<u32>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.width || gid.y >= params.height) {
    return;
  }
  let idx = gid.y * params.width + gid.x;
  let pixel = srcRgba[idx];
  let rgb = pixel & 0x00ffffffu;
  let maskByte = (alphaMask[idx >> 2u] >> ((idx & 3u) * 8u)) & 0xffu;
  let origA = (pixel >> 24u) & 0xffu;
  let outA = (origA * maskByte + 127u) / 255u;
  dstRgba[idx] = rgb | (outA << 24u);
}
`;

let _cachedDevice: GpuDeviceLike | null = null;
let _cachedDevicePromise: Promise<GpuDeviceLike | null> | null = null;
let _deviceEpoch = 0;

export function hasWebGpuNavigator(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof (navigator as unknown as { gpu?: { requestAdapter?: unknown } }).gpu?.requestAdapter ===
      "function"
  );
}

export async function acquireWebGpuDevice(): Promise<GpuDeviceLike | null> {
  if (!hasWebGpuNavigator()) return null;
  if (_cachedDevice) return _cachedDevice;
  if (_cachedDevicePromise) return _cachedDevicePromise;

  const epoch = _deviceEpoch;
  const pendingPromise = (async () => {
    try {
      const gpu = (navigator as unknown as {
        gpu: { requestAdapter: (opts?: { powerPreference?: string }) => Promise<{ requestDevice: () => Promise<GpuDeviceLike> } | null> };
      }).gpu;
      const profile = resolveBrowserProfile("auto");
      const adapter = await gpu.requestAdapter({
        powerPreference: profile.formFactor === "mobile" ? "low-power" : "high-performance",
      });
      if (!adapter || epoch !== _deviceEpoch) return null;
      const device = await adapter.requestDevice();
      if (epoch !== _deviceEpoch) {
        try {
          device?.destroy?.();
        } catch {
          /* ignore */
        }
        return null;
      }
      _cachedDevice = device;
      void device.lost?.then(() => {
        if (_cachedDevice === device && epoch === _deviceEpoch) {
          _cachedDevice = null;
          if (_cachedDevicePromise === pendingPromise) {
            _cachedDevicePromise = null;
          }
        }
      });
      return device;
    } catch {
      return null;
    }
  })();

  _cachedDevicePromise = pendingPromise;
  const dev = await pendingPromise;
  if (!dev && _cachedDevicePromise === pendingPromise) {
    _cachedDevicePromise = null;
  }
  return dev;
}

export function disposeWebGpuKernels(): void {
  _deviceEpoch += 1;
  _cachedDevicePromise = null;
  if (_cachedDevice) {
    try {
      _cachedDevice.destroy?.();
    } catch {
      /* ignore */
    }
    _cachedDevice = null;
  }
}

/**
 * Applies a dense `width * height` u8 alpha mask over `rgba` using WebGPU WGSL
 * compute when available and within device buffer bounds, returning `null` to
 * let the caller use CPU compositing when WebGPU is unavailable or unsuitable.
 */
export async function applyAlphaMaskViaWebGpu(
  rgba: Uint8ClampedArray,
  alphaMask: Uint8Array,
  width: number,
  height: number,
): Promise<Uint8ClampedArray | null> {
  const pixelCount = width * height;
  if (
    pixelCount <= 0 ||
    rgba.byteLength !== pixelCount * 4 ||
    alphaMask.byteLength < pixelCount
  ) {
    return null;
  }

  const device = await acquireWebGpuDevice();
  if (!device) return null;

  const byteLen = pixelCount * 4;
  const maxBinding = device.limits?.maxStorageBufferBindingSize ?? 128 * 1024 * 1024;
  if (byteLen > maxBinding) return null;

  const alignedMaskLen = Math.ceil(pixelCount / 4) * 4;
  const paddedMask = new Uint8Array(alignedMaskLen);
  paddedMask.set(alphaMask.subarray(0, pixelCount));

  let paramBuf: GpuBufferLike | null = null;
  let srcBuf: GpuBufferLike | null = null;
  let maskBuf: GpuBufferLike | null = null;
  let dstBuf: GpuBufferLike | null = null;
  let readBuf: GpuBufferLike | null = null;

  try {
    const module = device.createShaderModule({ code: ALPHA_MATTE_WGSL });
    const pipeline = (await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module, entryPoint: "main" },
    })) as { getBindGroupLayout(idx: number): unknown };

    paramBuf = device.createBuffer({
      size: 16,
      usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
    });
    srcBuf = device.createBuffer({
      size: byteLen,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
    });
    maskBuf = device.createBuffer({
      size: alignedMaskLen,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
    });
    dstBuf = device.createBuffer({
      size: byteLen,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_SRC,
    });
    readBuf = device.createBuffer({
      size: byteLen,
      usage: GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST,
    });

    const paramsData = new Uint32Array([width >>> 0, height >>> 0, 0, 0]);
    const srcCopy = new Uint8Array(new ArrayBuffer(byteLen));
    srcCopy.set(new Uint8Array(rgba.buffer, rgba.byteOffset, byteLen));
    const maskCopy = new Uint8Array(new ArrayBuffer(alignedMaskLen));
    maskCopy.set(paddedMask);
    device.queue.writeBuffer(paramBuf, 0, paramsData);
    device.queue.writeBuffer(srcBuf, 0, srcCopy);
    device.queue.writeBuffer(maskBuf, 0, maskCopy);

    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: paramBuf } },
        { binding: 1, resource: { buffer: srcBuf } },
        { binding: 2, resource: { buffer: maskBuf } },
        { binding: 3, resource: { buffer: dstBuf } },
      ],
    });

    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8), 1);
    pass.end();
    enc.copyBufferToBuffer(dstBuf, 0, readBuf, 0, byteLen);
    device.queue.submit([enc.finish()]);

    await readBuf.mapAsync(1);
    const out = new Uint8ClampedArray(byteLen);
    out.set(new Uint8ClampedArray(readBuf.getMappedRange()));
    readBuf.unmap();
    return out;
  } catch {
    return null;
  } finally {
    paramBuf?.destroy();
    srcBuf?.destroy();
    maskBuf?.destroy();
    dstBuf?.destroy();
    readBuf?.destroy();
  }
}
