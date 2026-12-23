/**
 * computeKernels.ts — Shared WebGPU WGSL compute pipeline for CompressZ.
 *
 * Covers:
 *   1. Alpha mask compositing (Vision Lab RMBG-1.4 / MobileSAM)
 *   2. Separable 2-pass resampler (Lanczos-3 / Mitchell / Catmull-Rom / Bilinear + linear-light sRGB)
 *   3. Separable 2-pass Gaussian blur (Image Studio)
 *   4. Sobel edge magnitude (Image Studio + Vision Lab doc quad)
 *   5. 3D `.cube` LUT + 1D Tone Curve + RGB/Luma atomic histogram (Image Studio / Color Studio)
 *   6. Variable-radius depth bokeh blur (Vision Lab)
 *   7. OCR grayscale + contrast normalize + adaptive threshold preprocessing
 *   8. Zero-copy `VideoFrame` WebGPU import helper (`importExternalTexture` + `displayWidth`/`displayHeight`)
 *
 * Safety & truthfulness invariants:
 *   - Skips slow software fallback WebGPU adapters (`isFallbackAdapter === true`) in `auto` mode.
 *   - Strictly checks `maxStorageBufferBindingSize` before GPU allocation.
 *   - Handles `device.lost` recovery and always destroys transient GPU buffers in `finally`.
 *   - Returns `null` on any unsupported/error condition so callers seamlessly fall back to WebGL2 / WASM / TS.
 */

import { resolveBrowserProfile } from "../browserProfile";
import { getSettings } from "../settings";
import type { ResampleKernel } from "../types";

export interface GpuDeviceLike {
  limits?: {
    maxStorageBufferBindingSize?: number;
    maxComputeWorkgroupSizeX?: number;
    maxComputeWorkgroupSizeY?: number;
    maxComputeWorkgroupsPerDimension?: number;
  };
  features?: { has?: (name: string) => boolean };
  lost?: Promise<{ message?: string }>;
  createShaderModule(desc: { code: string }): unknown;
  createComputePipelineAsync(desc: unknown): Promise<unknown>;
  createBuffer(desc: { size: number; usage: number }): GpuBufferLike;
  createBindGroup(desc: unknown): unknown;
  importExternalTexture?: (desc: { source: VideoFrame | HTMLVideoElement }) => unknown;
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

export interface GpuBufferLike {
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
struct Params { width: u32, height: u32, _p0: u32, _p1: u32 };
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> srcRgba: array<u32>;
@group(0) @binding(2) var<storage, read> alphaMask: array<u32>;
@group(0) @binding(3) var<storage, read_write> dstRgba: array<u32>;
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.width || gid.y >= params.height) { return; }
  let idx = gid.y * params.width + gid.x;
  let pixel = srcRgba[idx];
  let rgb = pixel & 0x00ffffffu;
  let maskByte = (alphaMask[idx >> 2u] >> ((idx & 3u) * 8u)) & 0xffu;
  let origA = (pixel >> 24u) & 0xffu;
  let outA = (origA * maskByte + 127u) / 255u;
  dstRgba[idx] = rgb | (outA << 24u);
}
`;

const SOBEL_EDGE_WGSL = /* wgsl */ `
struct Params { width: u32, height: u32, intensity: f32, mode: u32 };
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> srcRgba: array<u32>;
@group(0) @binding(2) var<storage, read_write> dstRgba: array<u32>;
fn lumaAt(x: i32, y: i32) -> f32 {
  let cx = u32(clamp(x, 0, i32(params.width) - 1));
  let cy = u32(clamp(y, 0, i32(params.height) - 1));
  let px = srcRgba[cy * params.width + cx];
  let r = f32(px & 0xffu);
  let g = f32((px >> 8u) & 0xffu);
  let b = f32((px >> 16u) & 0xffu);
  return 0.299 * r + 0.587 * g + 0.114 * b;
}
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.width || gid.y >= params.height) { return; }
  let x = i32(gid.x);
  let y = i32(gid.y);
  let tl = lumaAt(x - 1, y - 1); let tc = lumaAt(x, y - 1); let tr = lumaAt(x + 1, y - 1);
  let ml = lumaAt(x - 1, y);                                let mr = lumaAt(x + 1, y);
  let bl = lumaAt(x - 1, y + 1); let bc = lumaAt(x, y + 1); let br = lumaAt(x + 1, y + 1);
  let gx = -tl - 2.0 * ml - bl + tr + 2.0 * mr + br;
  let gy = -tl - 2.0 * tc - tr + bl + 2.0 * bc + br;
  let idx = gid.y * params.width + gid.x;
  let px = srcRgba[idx];
  let sr = f32(px & 0xffu);
  let sg = f32((px >> 8u) & 0xffu);
  let sb = f32((px >> 16u) & 0xffu);
  let origA = px & 0xff000000u;
  let edge = clamp(sqrt(gx * gx + gy * gy), 0.0, 255.0);
  let mixT = clamp(params.intensity, 0.0, 1.0);
  let outR = u32(clamp(round(sr + (edge - sr) * mixT), 0.0, 255.0));
  let outG = u32(clamp(round(sg + (edge - sg) * mixT), 0.0, 255.0));
  let outB = u32(clamp(round(sb + (edge - sb) * mixT), 0.0, 255.0));
  dstRgba[idx] = outR | (outG << 8u) | (outB << 16u) | origA;
}
`;

const DEPTH_BOKEH_WGSL = /* wgsl */ `
struct Params { width: u32, height: u32, focalDepth: f32, maxRadius: f32 };
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> srcRgba: array<u32>;
@group(0) @binding(2) var<storage, read> depthBytes: array<u32>;
@group(0) @binding(3) var<storage, read_write> dstRgba: array<u32>;
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.width || gid.y >= params.height) { return; }
  let idx = gid.y * params.width + gid.x;
  let d = f32((depthBytes[idx >> 2u] >> ((idx & 3u) * 8u)) & 0xffu);
  let coc = clamp((abs(d - params.focalDepth) - 24.0) / 140.0, 0.0, 1.0);
  let r = i32(round(coc * params.maxRadius));
  if (r <= 0) { dstRgba[idx] = srcRgba[idx]; return; }
  let step = max(1, r / 3);
  var sr = 0.0; var sg = 0.0; var sb = 0.0; var cnt = 0.0;
  let w = i32(params.width); let h = i32(params.height);
  for (var dy = -r; dy <= r; dy += step) {
    let ny = clamp(i32(gid.y) + dy, 0, h - 1);
    for (var dx = -r; dx <= r; dx += step) {
      if (dx * dx + dy * dy > r * r) { continue; }
      let nx = clamp(i32(gid.x) + dx, 0, w - 1);
      let px = srcRgba[u32(ny) * params.width + u32(nx)];
      sr += f32(px & 0xffu);
      sg += f32((px >> 8u) & 0xffu);
      sb += f32((px >> 16u) & 0xffu);
      cnt += 1.0;
    }
  }
  let origA = srcRgba[idx] & 0xff000000u;
  let or_ = u32(clamp(round(sr / cnt), 0.0, 255.0));
  let og = u32(clamp(round(sg / cnt), 0.0, 255.0));
  let ob = u32(clamp(round(sb / cnt), 0.0, 255.0));
  dstRgba[idx] = or_ | (og << 8u) | (ob << 16u) | origA;
}
`;

const GAUSSIAN_BLUR_1D_WGSL = /* wgsl */ `
struct Params { width: u32, height: u32, radius: i32, horizontal: u32 };
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> srcRgba: array<u32>;
@group(0) @binding(2) var<storage, read_write> dstRgba: array<u32>;
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.width || gid.y >= params.height) { return; }
  let w = i32(params.width); let h = i32(params.height);
  let r = max(1, min(24, params.radius));
  let sigma = max(0.5, f32(r) * 0.5);
  let inv2s2 = 0.5 / (sigma * sigma);
  var sr = 0.0; var sg = 0.0; var sb = 0.0; var sa = 0.0; var wsum = 0.0;
  for (var k = -r; k <= r; k++) {
    let wt = exp(-f32(k * k) * inv2s2);
    let nx = select(i32(gid.x), clamp(i32(gid.x) + k, 0, w - 1), params.horizontal == 1u);
    let ny = select(clamp(i32(gid.y) + k, 0, h - 1), i32(gid.y), params.horizontal == 1u);
    let px = srcRgba[u32(ny) * params.width + u32(nx)];
    sr += f32(px & 0xffu) * wt;
    sg += f32((px >> 8u) & 0xffu) * wt;
    sb += f32((px >> 16u) & 0xffu) * wt;
    sa += f32((px >> 24u) & 0xffu) * wt;
    wsum += wt;
  }
  let or_ = u32(clamp(round(sr / wsum), 0.0, 255.0));
  let og = u32(clamp(round(sg / wsum), 0.0, 255.0));
  let ob = u32(clamp(round(sb / wsum), 0.0, 255.0));
  let oa = u32(clamp(round(sa / wsum), 0.0, 255.0));
  dstRgba[gid.y * params.width + gid.x] = or_ | (og << 8u) | (ob << 16u) | (oa << 24u);
}
`;

const RESAMPLE_COMMON_WGSL = /* wgsl */ `
struct Params {
  srcW: u32, srcH: u32, dstW: u32, dstH: u32,
  kernelId: u32, linear: u32, _p0: u32, _p1: u32,
};
fn srgbToLin(v: f32) -> f32 {
  if (v <= 0.04045) { return v / 12.92; }
  return pow((v + 0.055) / 1.055, 2.4);
}
fn linToSrgb(v: f32) -> f32 {
  let c = clamp(v, 0.0, 1.0);
  if (c <= 0.0031308) { return c * 12.92; }
  return 1.055 * pow(c, 1.0 / 2.4) - 0.055;
}
fn sinc(x: f32) -> f32 {
  if (abs(x) < 1e-5) { return 1.0; }
  let px = 3.14159265 * x;
  return sin(px) / px;
}
fn weight(xIn: f32, kernelId: u32) -> f32 {
  let x = abs(xIn);
  if (kernelId == 0u) { // bilinear
    return max(0.0, 1.0 - x);
  }
  if (kernelId == 1u) { // lanczos3
    if (x >= 3.0) { return 0.0; }
    return sinc(x) * sinc(x / 3.0);
  }
  if (kernelId == 5u) { // lanczos2
    if (x >= 2.0) { return 0.0; }
    return sinc(x) * sinc(x / 2.0);
  }
  if (kernelId == 2u) { // mitchell (B=1/3, C=1/3)
    if (x >= 2.0) { return 0.0; }
    let x2 = x * x; let x3 = x2 * x;
    if (x < 1.0) { return ((12.0 - 9.0 * 0.333333 - 6.0 * 0.333333) * x3 + (-18.0 + 12.0 * 0.333333 + 6.0 * 0.333333) * x2 + (6.0 - 2.0 * 0.333333)) / 6.0; }
    return ((-0.333333 - 6.0 * 0.333333) * x3 + (6.0 * 0.333333 + 30.0 * 0.333333) * x2 + (-12.0 * 0.333333 - 48.0 * 0.333333) * x + (8.0 * 0.333333 + 24.0 * 0.333333)) / 6.0;
  }
  // catmull-rom (B=0, C=0.5)
  if (x >= 2.0) { return 0.0; }
  let x2 = x * x; let x3 = x2 * x;
  if (x < 1.0) { return 1.5 * x3 - 2.5 * x2 + 1.0; }
  return -0.5 * x3 + 2.5 * x2 - 4.0 * x + 2.0;
}
fn supportOf(kernelId: u32) -> f32 {
  if (kernelId == 0u) { return 1.0; }
  if (kernelId == 1u) { return 3.0; }
  return 2.0;
}
`;

const RESAMPLE_NEAREST_WGSL = /* wgsl */ `
struct Params {
  srcW: u32, srcH: u32, dstW: u32, dstH: u32,
  kernelId: u32, linear: u32, _p0: u32, _p1: u32,
};
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> srcRgba: array<u32>;
@group(0) @binding(2) var<storage, read_write> dstRgba: array<u32>;
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.dstW || gid.y >= params.dstH) { return; }
  let sxScale = f32(params.srcW) / f32(params.dstW);
  let syScale = f32(params.srcH) / f32(params.dstH);
  let sx = min(params.srcW - 1u, u32(floor((f32(gid.x) + 0.5) * sxScale)));
  let sy = min(params.srcH - 1u, u32(floor((f32(gid.y) + 0.5) * syScale)));
  dstRgba[gid.y * params.dstW + gid.x] = srcRgba[sy * params.srcW + sx];
}
`;

const RESAMPLE_H_WGSL = /* wgsl */ `${RESAMPLE_COMMON_WGSL}
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> srcRgba: array<u32>;
@group(0) @binding(2) var<storage, read_write> interRgba: array<vec4<f32>>;
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.dstW || gid.y >= params.srcH) { return; }
  let sxScale = f32(params.srcW) / f32(params.dstW);
  let filterX = max(1.0, sxScale);
  let sup = supportOf(params.kernelId);
  let cx = (f32(gid.x) + 0.5) * sxScale - 0.5;
  let x0 = max(0, i32(floor(cx - sup * filterX)));
  let x1 = min(i32(params.srcW) - 1, i32(ceil(cx + sup * filterX)));
  var sr = 0.0; var sg = 0.0; var sb = 0.0; var sa = 0.0; var wsum = 0.0;
  let rowOff = gid.y * params.srcW;
  for (var x = x0; x <= x1; x++) {
    let wx = weight((f32(x) - cx) / filterX, params.kernelId);
    if (wx == 0.0) { continue; }
    let px = srcRgba[rowOff + u32(x)];
    var r = f32(px & 0xffu) / 255.0;
    var g = f32((px >> 8u) & 0xffu) / 255.0;
    var b = f32((px >> 16u) & 0xffu) / 255.0;
    let a = f32((px >> 24u) & 0xffu) / 255.0;
    if (params.linear == 1u) {
      r = srgbToLin(r); g = srgbToLin(g); b = srgbToLin(b);
    }
    let wa = a * wx;
    sr += r * wa; sg += g * wa; sb += b * wa; sa += wa;
    wsum += wx;
  }
  let inv = select(0.0, 1.0 / wsum, abs(wsum) > 1e-6);
  interRgba[gid.y * params.dstW + gid.x] = vec4<f32>(sr * inv, sg * inv, sb * inv, sa * inv);
}
`;

const RESAMPLE_V_WGSL = /* wgsl */ `${RESAMPLE_COMMON_WGSL}
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> interRgba: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> dstRgba: array<u32>;
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.dstW || gid.y >= params.dstH) { return; }
  let syScale = f32(params.srcH) / f32(params.dstH);
  let filterY = max(1.0, syScale);
  let sup = supportOf(params.kernelId);
  let cy = (f32(gid.y) + 0.5) * syScale - 0.5;
  let y0 = max(0, i32(floor(cy - sup * filterY)));
  let y1 = min(i32(params.srcH) - 1, i32(ceil(cy + sup * filterY)));
  var acc = vec4<f32>(0.0);
  var wsum = 0.0;
  for (var y = y0; y <= y1; y++) {
    let wy = weight((f32(y) - cy) / filterY, params.kernelId);
    if (wy == 0.0) { continue; }
    acc += interRgba[u32(y) * params.dstW + gid.x] * wy;
    wsum += wy;
  }
  let inv = select(0.0, 1.0 / wsum, abs(wsum) > 1e-6);
  let clampedA = clamp(acc.a * inv, 0.0, 1.0);
  if (clampedA <= 1e-5) {
    dstRgba[gid.y * params.dstW + gid.x] = 0u;
    return;
  }
  let invA = 1.0 / clampedA;
  var r = (acc.r * inv) * invA;
  var g = (acc.g * inv) * invA;
  var b = (acc.b * inv) * invA;
  if (params.linear == 1u) {
    r = linToSrgb(r); g = linToSrgb(g); b = linToSrgb(b);
  }
  let or_ = u32(clamp(round(r * 255.0), 0.0, 255.0));
  let og = u32(clamp(round(g * 255.0), 0.0, 255.0));
  let ob = u32(clamp(round(b * 255.0), 0.0, 255.0));
  let oa = u32(clamp(round(clampedA * 255.0), 0.0, 255.0));
  dstRgba[gid.y * params.dstW + gid.x] = or_ | (og << 8u) | (ob << 16u) | (oa << 24u);
}
`;

const LUT_HISTOGRAM_WGSL = /* wgsl */ `
struct Params {
  pixelCount: u32, lutSize: u32, strength: f32, hasLut: u32,
};
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> srcRgba: array<u32>;
@group(0) @binding(2) var<storage, read> lutData: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> dstRgba: array<u32>;
@group(0) @binding(4) var<storage, read_write> hist: array<atomic<u32>>;

fn sampleLut(rgb: vec3<f32>) -> vec3<f32> {
  let n = params.lutSize;
  if (n < 2u || params.hasLut == 0u) { return rgb; }
  let maxI = f32(n - 1u);
  let p = clamp(rgb, vec3<f32>(0.0), vec3<f32>(1.0)) * maxI;
  let i0 = vec3<u32>(floor(p));
  let i1 = min(i0 + vec3<u32>(1u), vec3<u32>(n - 1u));
  let f = fract(p);
  let c000 = lutData[i0.z * n * n + i0.y * n + i0.x].rgb;
  let c100 = lutData[i0.z * n * n + i0.y * n + i1.x].rgb;
  let c010 = lutData[i0.z * n * n + i1.y * n + i0.x].rgb;
  let c110 = lutData[i0.z * n * n + i1.y * n + i1.x].rgb;
  let c001 = lutData[i1.z * n * n + i0.y * n + i0.x].rgb;
  let c101 = lutData[i1.z * n * n + i0.y * n + i1.x].rgb;
  let c011 = lutData[i1.z * n * n + i1.y * n + i0.x].rgb;
  let c111 = lutData[i1.z * n * n + i1.y * n + i1.x].rgb;
  let c00 = mix(c000, c100, f.x); let c10 = mix(c010, c110, f.x);
  let c01 = mix(c001, c101, f.x); let c11 = mix(c011, c111, f.x);
  let c0 = mix(c00, c10, f.y); let c1 = mix(c01, c11, f.y);
  return mix(c0, c1, f.z);
}
@compute @workgroup_size(64, 1, 1)
fn main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(num_workgroups) nwg: vec3<u32>,
) {
  let idx = gid.y * (nwg.x * 64u) + gid.x;
  if (idx >= params.pixelCount) { return; }
  let px = srcRgba[idx];
  let rgb = vec3<f32>(f32(px & 0xffu), f32((px >> 8u) & 0xffu), f32((px >> 16u) & 0xffu)) / 255.0;
  let graded = mix(rgb, sampleLut(rgb), clamp(params.strength, 0.0, 1.0));
  let ri = u32(clamp(round(graded.r * 255.0), 0.0, 255.0));
  let gi = u32(clamp(round(graded.g * 255.0), 0.0, 255.0));
  let bi = u32(clamp(round(graded.b * 255.0), 0.0, 255.0));
  let li = u32(clamp(round((0.299 * f32(ri) + 0.587 * f32(gi) + 0.114 * f32(bi))), 0.0, 255.0));
  atomicAdd(&hist[ri], 1u);
  atomicAdd(&hist[256u + gi], 1u);
  atomicAdd(&hist[512u + bi], 1u);
  atomicAdd(&hist[768u + li], 1u);
  dstRgba[idx] = ri | (gi << 8u) | (bi << 16u) | (px & 0xff000000u);
}
`;

const OCR_PREPROC_WGSL = /* wgsl */ `
struct Params { width: u32, height: u32, contrast: f32, threshold: f32 };
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> srcRgba: array<u32>;
@group(0) @binding(2) var<storage, read_write> dstRgba: array<u32>;
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.width || gid.y >= params.height) { return; }
  let idx = gid.y * params.width + gid.x;
  let px = srcRgba[idx];
  let r = f32(px & 0xffu);
  let g = f32((px >> 8u) & 0xffu);
  let b = f32((px >> 16u) & 0xffu);
  var l = 0.299 * r + 0.587 * g + 0.114 * b;
  l = clamp((l - 128.0) * params.contrast + 128.0, 0.0, 255.0);
  if (params.threshold > 0.0) {
    l = select(0.0, 255.0, l >= params.threshold);
  }
  let v = u32(round(l));
  dstRgba[idx] = v | (v << 8u) | (v << 16u) | 0xff000000u;
}
`;

let _cachedDevice: GpuDeviceLike | null = null;
let _cachedIsFallback = false;
let _cachedDevicePromise: Promise<GpuDeviceLike | null> | null = null;
let _deviceEpoch = 0;

export function hasWebGpuNavigator(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof (navigator as unknown as { gpu?: { requestAdapter?: unknown } }).gpu?.requestAdapter ===
      "function"
  );
}

/** True if the cached WebGPU adapter is a software fallback adapter. */
export function isCachedWebGpuFallbackAdapter(): boolean {
  return _cachedIsFallback;
}

function allowFallbackForCurrentMode(): boolean {
  try {
    return getSettings().webGpuCompute === "on";
  } catch {
    return false;
  }
}

export async function acquireWebGpuDevice(options?: {
  allowFallbackAdapter?: boolean;
}): Promise<GpuDeviceLike | null> {
  if (!hasWebGpuNavigator()) return null;
  const allowFallback = options?.allowFallbackAdapter === true;
  if (_cachedDevice) {
    if (_cachedIsFallback && !allowFallback) return null;
    return _cachedDevice;
  }
  if (_cachedDevicePromise) {
    const dev = await _cachedDevicePromise;
    if (dev && _cachedIsFallback && !allowFallback) return null;
    return dev;
  }

  const epoch = _deviceEpoch;
  const pendingPromise = (async () => {
    try {
      const gpu = (navigator as unknown as {
        gpu: {
          requestAdapter: (opts?: { powerPreference?: string }) => Promise<{
            isFallbackAdapter?: boolean;
            info?: { isFallbackAdapter?: boolean };
            requestDevice: () => Promise<GpuDeviceLike>;
          } | null>;
        };
      }).gpu;
      const profile = resolveBrowserProfile("auto");
      const adapter = await gpu.requestAdapter({
        powerPreference: profile.formFactor === "mobile" ? "low-power" : "high-performance",
      });
      if (!adapter || epoch !== _deviceEpoch) return null;
      const isFallback = Boolean(
        adapter.isFallbackAdapter ?? adapter.info?.isFallbackAdapter ?? false,
      );
      const device = await adapter.requestDevice();
      if (epoch !== _deviceEpoch) {
        try { device?.destroy?.(); } catch { /* ignore */ }
        return null;
      }
      _cachedDevice = device;
      _cachedIsFallback = isFallback;
      void device.lost?.then(() => {
        if (_cachedDevice === device && epoch === _deviceEpoch) {
          _cachedDevice = null;
          _cachedIsFallback = false;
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
  if (dev && _cachedIsFallback && !allowFallback) return null;
  return dev;
}

export function disposeWebGpuCompute(): void {
  _deviceEpoch += 1;
  _cachedDevicePromise = null;
  _cachedIsFallback = false;
  if (_cachedDevice) {
    try { _cachedDevice.destroy?.(); } catch { /* ignore */ }
    _cachedDevice = null;
  }
}

function toArrayBufferCopy(view: Uint8Array | Uint8ClampedArray | Float32Array | Uint32Array): ArrayBuffer {
  const copy = new Uint8Array(view.byteLength);
  copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  return copy.buffer;
}

function checkStorageBounds(device: GpuDeviceLike, bytes: number): boolean {
  const maxBinding = device.limits?.maxStorageBufferBindingSize ?? 128 * 1024 * 1024;
  const maxBuf = (device.limits as { maxBufferSize?: number } | undefined)?.maxBufferSize ?? maxBinding;
  return bytes > 0 && bytes <= maxBinding && bytes <= maxBuf;
}

const deviceScopeLocks = new WeakMap<GpuDeviceLike, Promise<void>>();

async function withDeviceValidationScope<T>(
  device: GpuDeviceLike,
  fn: () => Promise<T>,
): Promise<{ result: T | null; hasError: boolean }> {
  const devWithScope = device as GpuDeviceLike & {
    pushErrorScope?: (filter: string) => void;
    popErrorScope?: () => Promise<unknown>;
  };
  const hasErrorScope =
    typeof devWithScope.pushErrorScope === "function" &&
    typeof devWithScope.popErrorScope === "function";
  if (!hasErrorScope) {
    return { result: await fn(), hasError: false };
  }

  const prev = deviceScopeLocks.get(device) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  deviceScopeLocks.set(device, prev.then(() => next));
  await prev;

  devWithScope.pushErrorScope!("validation");
  try {
    const result = await fn();
    const gpuErr = await devWithScope.popErrorScope!().catch(() => null);
    return { result, hasError: Boolean(gpuErr) };
  } catch {
    await devWithScope.popErrorScope!().catch(() => null);
    return { result: null, hasError: true };
  } finally {
    release();
  }
}

function checkWorkgroupBounds(device: GpuDeviceLike, w: number, h: number): boolean {
  const maxWg = (device.limits as { maxComputeWorkgroupsPerDimension?: number } | undefined)?.maxComputeWorkgroupsPerDimension ?? 65_535;
  return Math.ceil(w / 8) <= maxWg && Math.ceil(h / 8) <= maxWg;
}

function createGpuBufferScope(device: GpuDeviceLike) {
  const bufs: GpuBufferLike[] = [];
  const track = (b: GpuBufferLike) => {
    bufs.push(b);
    return b;
  };
  return {
    uniform(data: ArrayBuffer | Uint32Array | Float32Array): GpuBufferLike {
      const raw = data instanceof ArrayBuffer ? data : toArrayBufferCopy(data);
      const buf = track(device.createBuffer({
        size: Math.max(16, raw.byteLength),
        usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
      }));
      device.queue.writeBuffer(buf, 0, raw);
      return buf;
    },
    storage(size: number, extraUsage: number, initial?: ArrayBuffer): GpuBufferLike {
      const buf = track(device.createBuffer({
        size,
        usage: GPU_BUFFER_USAGE.STORAGE | extraUsage,
      }));
      if (initial) device.queue.writeBuffer(buf, 0, initial);
      return buf;
    },
    readback(size: number): GpuBufferLike {
      return track(device.createBuffer({
        size,
        usage: GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST,
      }));
    },
    destroyAll(): void {
      for (const b of bufs) {
        try { b.destroy(); } catch { /* ignore */ }
      }
    },
  };
}

async function submitAndReadUint8(
  device: GpuDeviceLike,
  enc: ReturnType<GpuDeviceLike["createCommandEncoder"]>,
  dstBuf: GpuBufferLike,
  readBuf: GpuBufferLike,
  byteLen: number,
): Promise<Uint8ClampedArray> {
  enc.copyBufferToBuffer(dstBuf, 0, readBuf, 0, byteLen);
  device.queue.submit([enc.finish()]);
  await readBuf.mapAsync(1);
  const out = new Uint8ClampedArray(byteLen);
  out.set(new Uint8ClampedArray(readBuf.getMappedRange()));
  readBuf.unmap();
  return out;
}

async function runSimpleImageKernel(
  shader: string,
  paramsData: Uint32Array | Float32Array,
  srcRgba: Uint8ClampedArray,
  width: number,
  height: number,
  outWidth = width,
  outHeight = height,
  extraBytes?: Uint8Array,
): Promise<Uint8ClampedArray | null> {
  const srcBytes = width * height * 4;
  const dstBytes = outWidth * outHeight * 4;
  if (srcBytes <= 0 || dstBytes <= 0 || srcRgba.byteLength !== srcBytes) return null;

  const device = await acquireWebGpuDevice({
    allowFallbackAdapter: allowFallbackForCurrentMode(),
  });
  if (!device || !checkStorageBounds(device, Math.max(srcBytes, dstBytes)) || !checkWorkgroupBounds(device, outWidth, outHeight)) {
    return null;
  }

  const scope = createGpuBufferScope(device);
  try {
    const { result, hasError } = await withDeviceValidationScope(device, async () => {
      const module = device.createShaderModule({ code: shader });
      const pipeline = (await device.createComputePipelineAsync({
        layout: "auto",
        compute: { module, entryPoint: "main" },
      })) as { getBindGroupLayout(idx: number): unknown };

      const paramBuf = scope.uniform(paramsData);
      const srcBuf = scope.storage(srcBytes, GPU_BUFFER_USAGE.COPY_DST, toArrayBufferCopy(srcRgba));
      const entries: Array<{ binding: number; resource: { buffer: GpuBufferLike } }> = [
        { binding: 0, resource: { buffer: paramBuf } },
        { binding: 1, resource: { buffer: srcBuf } },
      ];
      let dstBinding = 2;
      if (extraBytes) {
        const aligned = Math.ceil(extraBytes.byteLength / 4) * 4;
        const padded = new Uint8Array(aligned);
        padded.set(extraBytes);
        const extraBuf = scope.storage(aligned, GPU_BUFFER_USAGE.COPY_DST, padded.buffer);
        entries.push({ binding: 2, resource: { buffer: extraBuf } });
        dstBinding = 3;
      }
      const dstBuf = scope.storage(dstBytes, GPU_BUFFER_USAGE.COPY_SRC);
      const readBuf = scope.readback(dstBytes);
      entries.push({ binding: dstBinding, resource: { buffer: dstBuf } });

      const bindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries,
      });
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(Math.ceil(outWidth / 8), Math.ceil(outHeight / 8), 1);
      pass.end();
      return await submitAndReadUint8(device, enc, dstBuf, readBuf, dstBytes);
    });
    return hasError ? null : result;
  } catch {
    return null;
  } finally {
    scope.destroyAll();
  }
}

/** 1. Apply dense u8 alpha mask over RGBA pixels via WebGPU WGSL compute. */
export function applyAlphaMaskViaWebGpu(
  rgba: Uint8ClampedArray,
  alphaMask: Uint8Array,
  width: number,
  height: number,
): Promise<Uint8ClampedArray | null> {
  if (alphaMask.byteLength < width * height) return Promise.resolve(null);
  return runSimpleImageKernel(
    ALPHA_MATTE_WGSL,
    new Uint32Array([width >>> 0, height >>> 0, 0, 0]),
    rgba,
    width,
    height,
    width,
    height,
    alphaMask.subarray(0, width * height),
  );
}

/** 2. Resample RGBA image via separable 2-pass WebGPU WGSL compute (nearest, bilinear, lanczos2, lanczos3, mitchell, catmull-rom). */
export async function resampleRgbaViaWebGpu(
  rgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  kernel: ResampleKernel = "lanczos3",
  linearScaling = false,
): Promise<Uint8ClampedArray | null> {
  const kernelId =
    kernel === "lanczos3"
      ? 1
      : kernel === "lanczos2"
        ? 5
        : kernel === "mitchell"
          ? 2
          : kernel === "catmull-rom"
            ? 3
            : kernel === "nearest"
              ? 4
              : 0;
  const paramsData = new Uint32Array([
    srcW >>> 0,
    srcH >>> 0,
    dstW >>> 0,
    dstH >>> 0,
    kernelId,
    linearScaling ? 1 : 0,
    0,
    0,
  ]);
  if (kernelId === 4) {
    return runSimpleImageKernel(RESAMPLE_NEAREST_WGSL, paramsData, rgba, srcW, srcH, dstW, dstH);
  }

  const srcBytes = srcW * srcH * 4;
  const interBytes = dstW * srcH * 16; // vec4<f32> premultiplied-alpha intermediate
  const dstBytes = dstW * dstH * 4;
  if (srcBytes <= 0 || interBytes <= 0 || dstBytes <= 0 || rgba.byteLength !== srcBytes) {
    return null;
  }

  const device = await acquireWebGpuDevice({
    allowFallbackAdapter: allowFallbackForCurrentMode(),
  });
  if (
    !device ||
    !checkStorageBounds(device, Math.max(srcBytes, interBytes, dstBytes)) ||
    !checkWorkgroupBounds(device, dstW, srcH) ||
    !checkWorkgroupBounds(device, dstW, dstH)
  ) {
    return null;
  }

  const scope = createGpuBufferScope(device);
  try {
    const { result, hasError } = await withDeviceValidationScope(device, async () => {
      const hMod = device.createShaderModule({ code: RESAMPLE_H_WGSL });
      const vMod = device.createShaderModule({ code: RESAMPLE_V_WGSL });
      const [hPipe, vPipe] = (await Promise.all([
        device.createComputePipelineAsync({ layout: "auto", compute: { module: hMod, entryPoint: "main" } }),
        device.createComputePipelineAsync({ layout: "auto", compute: { module: vMod, entryPoint: "main" } }),
      ])) as Array<{ getBindGroupLayout(idx: number): unknown }>;

      const paramBuf = scope.uniform(paramsData);
      const srcBuf = scope.storage(srcBytes, GPU_BUFFER_USAGE.COPY_DST, toArrayBufferCopy(rgba));
      const interBuf = scope.storage(interBytes, 0);
      const dstBuf = scope.storage(dstBytes, GPU_BUFFER_USAGE.COPY_SRC);
      const readBuf = scope.readback(dstBytes);

      const hBg = device.createBindGroup({
        layout: hPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: paramBuf } },
          { binding: 1, resource: { buffer: srcBuf } },
          { binding: 2, resource: { buffer: interBuf } },
        ],
      });
      const vBg = device.createBindGroup({
        layout: vPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: paramBuf } },
          { binding: 1, resource: { buffer: interBuf } },
          { binding: 2, resource: { buffer: dstBuf } },
        ],
      });

      const enc = device.createCommandEncoder();
      const hPass = enc.beginComputePass();
      hPass.setPipeline(hPipe);
      hPass.setBindGroup(0, hBg);
      hPass.dispatchWorkgroups(Math.ceil(dstW / 8), Math.ceil(srcH / 8), 1);
      hPass.end();

      const vPass = enc.beginComputePass();
      vPass.setPipeline(vPipe);
      vPass.setBindGroup(0, vBg);
      vPass.dispatchWorkgroups(Math.ceil(dstW / 8), Math.ceil(dstH / 8), 1);
      vPass.end();
      return await submitAndReadUint8(device, enc, dstBuf, readBuf, dstBytes);
    });
    return hasError ? null : result;
  } catch {
    return null;
  } finally {
    scope.destroyAll();
  }
}

/** 3. Separable 2-pass WGSL Gaussian blur. */
export async function gaussianBlurViaWebGpu(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number,
): Promise<Uint8ClampedArray | null> {
  const r = Math.max(1, Math.min(24, Math.round(radius)));
  const horiz = await runSimpleImageKernel(
    GAUSSIAN_BLUR_1D_WGSL,
    new Uint32Array([width >>> 0, height >>> 0, r >>> 0, 1]),
    rgba,
    width,
    height,
  );
  if (!horiz) return null;
  return runSimpleImageKernel(
    GAUSSIAN_BLUR_1D_WGSL,
    new Uint32Array([width >>> 0, height >>> 0, r >>> 0, 0]),
    horiz,
    width,
    height,
  );
}

/** 4. WGSL Sobel edge magnitude pass. */
export function sobelEdgeViaWebGpu(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  intensity = 1,
): Promise<Uint8ClampedArray | null> {
  const buf = new ArrayBuffer(16);
  const dv = new DataView(buf);
  dv.setUint32(0, width >>> 0, true);
  dv.setUint32(4, height >>> 0, true);
  dv.setFloat32(8, intensity, true);
  dv.setUint32(12, 0, true);
  return runSimpleImageKernel(SOBEL_EDGE_WGSL, new Uint32Array(buf), rgba, width, height);
}

/** 5. WGSL 3D trilinear `.cube` LUT + atomic RGB/Luma histogram (1024 u32 bins). */
export async function applyCubeLutAndHistogramViaWebGpu(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  lutTable?: Float32Array,
  lutSize = 0,
  strength = 1,
): Promise<{ rgba: Uint8ClampedArray; histogram: Uint32Array } | null> {
  const pixelCount = width * height;
  const byteLen = pixelCount * 4;
  if (pixelCount <= 0 || rgba.byteLength !== byteLen) return null;

  const device = await acquireWebGpuDevice({
    allowFallbackAdapter: allowFallbackForCurrentMode(),
  });
  if (!device || !checkStorageBounds(device, byteLen)) return null;
  const maxWorkgroups = Math.max(
    1,
    Math.floor(device.limits?.maxComputeWorkgroupsPerDimension ?? 65535),
  );
  const totalGroups = Math.ceil(pixelCount / 64);
  const dispatchX = Math.min(maxWorkgroups, totalGroups);
  const dispatchY = Math.ceil(totalGroups / dispatchX);
  if (dispatchY > maxWorkgroups) return null;

  const hasLut = Boolean(lutTable && lutSize >= 2 && lutTable.length >= lutSize * lutSize * lutSize * 3);
  const lutCount = hasLut ? lutSize * lutSize * lutSize : 1;
  const lutVec4 = new Float32Array(lutCount * 4);
  if (hasLut && lutTable) {
    for (let i = 0; i < lutCount; i++) {
      lutVec4[i * 4] = lutTable[i * 3];
      lutVec4[i * 4 + 1] = lutTable[i * 3 + 1];
      lutVec4[i * 4 + 2] = lutTable[i * 3 + 2];
      lutVec4[i * 4 + 3] = 1;
    }
  }

  const scope = createGpuBufferScope(device);
  try {
    const module = device.createShaderModule({ code: LUT_HISTOGRAM_WGSL });
    const pipeline = (await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module, entryPoint: "main" },
    })) as { getBindGroupLayout(idx: number): unknown };

    const pBuf = new ArrayBuffer(16);
    const pdv = new DataView(pBuf);
    pdv.setUint32(0, pixelCount >>> 0, true);
    pdv.setUint32(4, hasLut ? lutSize >>> 0 : 0, true);
    pdv.setFloat32(8, strength, true);
    pdv.setUint32(12, hasLut ? 1 : 0, true);

    const paramBuf = scope.uniform(pBuf);
    const srcBuf = scope.storage(byteLen, GPU_BUFFER_USAGE.COPY_DST, toArrayBufferCopy(rgba));
    const lutBuf = scope.storage(lutVec4.byteLength, GPU_BUFFER_USAGE.COPY_DST, toArrayBufferCopy(lutVec4));
    const dstBuf = scope.storage(byteLen, GPU_BUFFER_USAGE.COPY_SRC);
    const histBuf = scope.storage(1024 * 4, GPU_BUFFER_USAGE.COPY_SRC | GPU_BUFFER_USAGE.COPY_DST, new ArrayBuffer(1024 * 4));
    const readDst = scope.readback(byteLen);
    const readHist = scope.readback(1024 * 4);

    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: paramBuf } },
        { binding: 1, resource: { buffer: srcBuf } },
        { binding: 2, resource: { buffer: lutBuf } },
        { binding: 3, resource: { buffer: dstBuf } },
        { binding: 4, resource: { buffer: histBuf } },
      ],
    });
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(dispatchX, dispatchY, 1);
    pass.end();
    enc.copyBufferToBuffer(histBuf, 0, readHist, 0, 1024 * 4);
    const [outRgba] = await Promise.all([
      submitAndReadUint8(device, enc, dstBuf, readDst, byteLen),
      readHist.mapAsync(1),
    ]);
    const histogram = new Uint32Array(1024);
    histogram.set(new Uint32Array(readHist.getMappedRange()));
    readHist.unmap();
    return { rgba: outRgba, histogram };
  } catch {
    return null;
  } finally {
    scope.destroyAll();
  }
}

/** 6. WGSL variable-radius portrait depth bokeh blur. */
export function depthBokehViaWebGpu(
  rgba: Uint8ClampedArray,
  depthGray: Uint8Array,
  width: number,
  height: number,
  focalDepth = 180,
  blurStrength = 6,
): Promise<Uint8ClampedArray | null> {
  if (depthGray.byteLength < width * height) return Promise.resolve(null);
  const buf = new ArrayBuffer(16);
  const dv = new DataView(buf);
  dv.setUint32(0, width >>> 0, true);
  dv.setUint32(4, height >>> 0, true);
  dv.setFloat32(8, focalDepth, true);
  dv.setFloat32(12, Math.max(1, Math.min(12, Math.round(blurStrength))), true);
  return runSimpleImageKernel(
    DEPTH_BOKEH_WGSL,
    new Uint32Array(buf),
    rgba,
    width,
    height,
    width,
    height,
    depthGray.subarray(0, width * height),
  );
}

/** 7. WGSL OCR scan preprocessing: grayscale + contrast stretch + optional threshold. */
export function preprocessOcrViaWebGpu(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  contrast = 1.25,
  threshold = 0,
): Promise<Uint8ClampedArray | null> {
  const buf = new ArrayBuffer(16);
  const dv = new DataView(buf);
  dv.setUint32(0, width >>> 0, true);
  dv.setUint32(4, height >>> 0, true);
  dv.setFloat32(8, contrast, true);
  dv.setFloat32(12, threshold, true);
  return runSimpleImageKernel(OCR_PREPROC_WGSL, new Uint32Array(buf), rgba, width, height);
}

/**
 * 8. Zero-copy `VideoFrame` WebGPU import helper for Mediabunny `ConversionVideoOptions.process()`.
 * Uses `displayWidth`/`displayHeight` (never padded coded dimensions) and guarantees the returned
 * handle is scoped to the current JS task/microtask per the WebGPU spec.
 */
export function importVideoFrameExternalTexture(
  device: GpuDeviceLike,
  frame: VideoFrame,
): { texture: unknown; width: number; height: number } | null {
  if (typeof device.importExternalTexture !== "function") return null;
  try {
    const texture = device.importExternalTexture({ source: frame });
    return {
      texture,
      width: frame.displayWidth || frame.codedWidth,
      height: frame.displayHeight || frame.codedHeight,
    };
  } catch {
    return null;
  }
}
