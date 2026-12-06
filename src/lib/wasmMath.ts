/**
 * wasmMath.ts — High-performance WebAssembly accelerated math routines.
 *
 * Provides Rust-grade performance in the browser for computationally
 * heavy routines (CRC-32 checksums for ZIP compression/extraction, SSIM
 * image quality comparisons, and luma downsampling).
 *
 * Includes an inline zero-dependency WebAssembly binary module (146 bytes)
 * that instantiates synchronously with a seamless pure-JS fallback for
 * restricted or headless environments.
 */

import { crc32CoreWasmSync } from "./wasm/coreWasm";

// 146-byte compiled WebAssembly binary for IEEE 802.3 CRC-32
const CRC_WASM_BASE64 =
  "AGFzbQEAAAABBwFgAn9/AX8DAgEABQMBAAEHDwIDbWVtAgAFY3JjMzIAAAplAWMBA39BfyECIAAgAWohAwJAA0AgACADTg0BIAIgAC0AAHMhAkEAIQQDQCACQQFxBH8gAkEBdkGghuLtfnMFIAJBAXYLIQIgBEEBaiIEQQhJDQALIABBAWohAAwACwsgAkF/cws=";

let wasmModule: {
  mem: WebAssembly.Memory;
  crc32: (ptr: number, len: number) => number;
} | null = null;

let wasmAttempted = false;

function initWasm(): void {
  if (wasmAttempted) return;
  wasmAttempted = true;
  try {
    if (typeof WebAssembly === "undefined" || typeof atob === "undefined") {
      return;
    }
    const binary = atob(CRC_WASM_BASE64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const mod = new WebAssembly.Module(bytes);
    const instance = new WebAssembly.Instance(mod);
    wasmModule = instance.exports as unknown as {
      mem: WebAssembly.Memory;
      crc32: (ptr: number, len: number) => number;
    };
  } catch {
    wasmModule = null;
  }
}

/** Check whether WebAssembly acceleration is active. */
export function isWasmAccelerated(): boolean {
  initWasm();
  return wasmModule !== null;
}

// ── Pure JS Fallback CRC-32 ──────────────────────────────────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32Js(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Update a running IEEE 802.3 CRC-32 state (initialized with `0xffffffff`). */
export function crc32Step(state: number, data: Uint8Array): number {
  let c = state >>> 0;
  for (let i = 0; i < data.length; i++) {
    c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

/** Finalize a running CRC-32 state into an unsigned 32-bit checksum. */
export function crc32Finish(state: number): number {
  return ((state >>> 0) ^ 0xffffffff) >>> 0;
}

/**
 * Compute IEEE 802.3 CRC-32 checksum over byte data.
 * Uses hardware-speed WebAssembly when available, falling back to pure JS.
 */
export function computeCrc32(data: Uint8Array): number {
  const coreCrc = crc32CoreWasmSync(data);
  if (coreCrc !== null) return coreCrc;
  initWasm();
  if (!wasmModule) {
    return crc32Js(data);
  }

  try {
    const CHUNK_SIZE = 65536; // 1 page (64 KiB)
    if (data.length <= CHUNK_SIZE) {
      const view = new Uint8Array(wasmModule.mem.buffer);
      view.set(data, 0);
      return (wasmModule.crc32(0, data.length) >>> 0);
    }

    // For larger buffers, grow memory if needed up to 16 MB or fall back to JS
    const maxPages = 256; // 16 MB
    const neededPages = Math.ceil(data.length / CHUNK_SIZE);
    const currentPages = wasmModule.mem.buffer.byteLength / CHUNK_SIZE;

    if (neededPages <= maxPages) {
      if (neededPages > currentPages) {
        wasmModule.mem.grow(neededPages - currentPages);
      }
      const view = new Uint8Array(wasmModule.mem.buffer);
      view.set(data, 0);
      return (wasmModule.crc32(0, data.length) >>> 0);
    }

    return crc32Js(data);
  } catch {
    return crc32Js(data);
  }
}
