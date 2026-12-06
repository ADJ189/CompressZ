/**
 * verifiedWasm.ts — Integrity-verified loader for self-hosted CompressZ WASM modules.
 *
 * Every `.wasm` binary (whether fetched from `'self'` `/wasm/*` or injected in Node tests)
 * is validated for the WebAssembly magic/version header and verified against the compile-time
 * SHA-256 allowlist (`wasmChecksums.ts`) before `WebAssembly.instantiate` is invoked.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { supportsWasmSimd } from "../browserProfile";
import { WASM_SHA256, type TrustedWasmUrl } from "./wasmChecksums";

const MAX_SELF_HOSTED_WASM_BYTES = 4 * 1024 * 1024;
const TRUSTED_WASM_DIGESTS = new Set<string>(Object.values(WASM_SHA256));

function toUint8Array(bytes: BufferSource): Uint8Array {
  if (bytes instanceof ArrayBuffer) {
    return new Uint8Array(bytes);
  }
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function hasWasmHeader(view: Uint8Array): boolean {
  return (
    view.byteLength >= 8 &&
    view.byteLength <= MAX_SELF_HOSTED_WASM_BYTES &&
    view[0] === 0x00 &&
    view[1] === 0x61 &&
    view[2] === 0x73 &&
    view[3] === 0x6d &&
    view[4] === 0x01 &&
    view[5] === 0x00 &&
    view[6] === 0x00 &&
    view[7] === 0x00
  );
}

function bytesToHex(digest: Uint8Array): string {
  let out = "";
  for (let i = 0; i < digest.length; i++) {
    out += digest[i].toString(16).padStart(2, "0");
  }
  return out;
}

function verifyWasmBytes(
  bytes: BufferSource,
  expectedSha256?: string,
): Uint8Array<ArrayBuffer> | null {
  const view = toUint8Array(bytes);
  if (!hasWasmHeader(view)) return null;

  const actualHex = bytesToHex(sha256(view));
  if (expectedSha256) {
    if (actualHex !== expectedSha256) return null;
  } else if (!TRUSTED_WASM_DIGESTS.has(actualHex)) {
    return null;
  }

  // Copy verified bytes into an owned, isolated buffer before instantiation.
  const verified = new Uint8Array(new ArrayBuffer(view.byteLength));
  verified.set(view);
  return verified;
}

export async function instantiateVerifiedWasm<T extends { cz_alloc: unknown; memory: unknown }>(
  bytes: BufferSource,
  expectedSha256?: string,
): Promise<T | null> {
  if (typeof WebAssembly === "undefined") return null;
  const verified = verifyWasmBytes(bytes, expectedSha256);
  if (!verified) return null;
  try {
    const mod = await WebAssembly.instantiate(verified, {});
    const exp = mod.instance.exports as unknown as T;
    if (typeof exp.cz_alloc === "function" && exp.memory instanceof WebAssembly.Memory) {
      return exp;
    }
  } catch {
    /* ignore */
  }
  return null;
}

async function fetchAndInstantiateTrusted<T extends { cz_alloc: unknown; memory: unknown }>(
  url: TrustedWasmUrl,
): Promise<T | null> {
  const expectedSha256 = WASM_SHA256[url];
  if (!expectedSha256) return null;
  try {
    const resp = await fetch(url, { credentials: "same-origin" });
    if (!resp.ok) return null;
    const buf = await resp.arrayBuffer();
    return await instantiateVerifiedWasm<T>(buf, expectedSha256);
  } catch {
    return null;
  }
}

export async function loadTrustedWasmPair<T extends { cz_alloc: unknown; memory: unknown }>(
  simdUrl: TrustedWasmUrl,
  baselineUrl: TrustedWasmUrl,
): Promise<T | null> {
  if (typeof WebAssembly === "undefined" || typeof fetch !== "function") {
    return null;
  }
  if (supportsWasmSimd()) {
    const simd = await fetchAndInstantiateTrusted<T>(simdUrl);
    if (simd) return simd;
  }
  return await fetchAndInstantiateTrusted<T>(baselineUrl);
}
