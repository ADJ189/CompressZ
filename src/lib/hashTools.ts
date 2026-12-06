/**
 * hashTools.ts — Multi-algorithm client-side checksum & hash calculator/verifier.
 *
 * Uses WebCrypto (`crypto.subtle`) where available, `wasmMath.ts` for IEEE CRC-32,
 * and `@noble/hashes` (already installed in package.json) for SHA-3, BLAKE2/3,
 * Keccak-256, MD5, and RIPEMD-160.
 */

import { blake2b } from "@noble/hashes/blake2.js";
import { blake3 } from "@noble/hashes/blake3.js";
import { md5, ripemd160, sha1 } from "@noble/hashes/legacy.js";
import { sha256, sha384, sha512 } from "@noble/hashes/sha2.js";
import { keccak_256, sha3_256, sha3_512 } from "@noble/hashes/sha3.js";
import { computeCrc32 } from "./wasmMath";

export type HashAlgoId =
  | "crc32"
  | "md5"
  | "sha1"
  | "sha256"
  | "sha384"
  | "sha512"
  | "sha3_256"
  | "sha3_512"
  | "keccak256"
  | "blake2b"
  | "blake3"
  | "ripemd160";

export const HASH_ALGO_LABELS: Record<HashAlgoId, string> = {
  crc32: "CRC-32",
  md5: "MD5 (Legacy)",
  sha1: "SHA-1 (Legacy)",
  sha256: "SHA-256",
  sha384: "SHA-384",
  sha512: "SHA-512",
  sha3_256: "SHA3-256",
  sha3_512: "SHA3-512",
  keccak256: "Keccak-256",
  blake2b: "BLAKE2b-512",
  blake3: "BLAKE3",
  ripemd160: "RIPEMD-160",
};

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

async function subtleOrFallback(
  webCryptoName: "SHA-1" | "SHA-256" | "SHA-384" | "SHA-512",
  bytes: Uint8Array,
  fallback: (b: Uint8Array) => Uint8Array,
): Promise<string> {
  try {
    if (typeof crypto !== "undefined" && crypto.subtle?.digest) {
      const buf = await crypto.subtle.digest(webCryptoName, bytes as BufferSource);
      return toHex(new Uint8Array(buf));
    }
  } catch {
    /* fall through to pure-JS @noble/hashes */
  }
  return toHex(fallback(bytes));
}

/** Compute selected hashes over a byte buffer. */
export async function computeHashes<T extends HashAlgoId>(
  bytes: Uint8Array,
  algos: readonly T[],
): Promise<Record<T, string>> {
  const result = {} as Record<T, string>;
  for (const algo of algos) {
    switch (algo) {
      case "crc32":
        result[algo] = computeCrc32(bytes).toString(16).padStart(8, "0");
        break;
      case "md5":
        result[algo] = toHex(md5(bytes));
        break;
      case "sha1":
        result[algo] = await subtleOrFallback("SHA-1", bytes, sha1);
        break;
      case "sha256":
        result[algo] = await subtleOrFallback("SHA-256", bytes, sha256);
        break;
      case "sha384":
        result[algo] = await subtleOrFallback("SHA-384", bytes, sha384);
        break;
      case "sha512":
        result[algo] = await subtleOrFallback("SHA-512", bytes, sha512);
        break;
      case "sha3_256":
        result[algo] = toHex(sha3_256(bytes));
        break;
      case "sha3_512":
        result[algo] = toHex(sha3_512(bytes));
        break;
      case "keccak256":
        result[algo] = toHex(keccak_256(bytes));
        break;
      case "blake2b":
        result[algo] = toHex(blake2b(bytes));
        break;
      case "blake3":
        result[algo] = toHex(blake3(bytes));
        break;
      case "ripemd160":
        result[algo] = toHex(ripemd160(bytes));
        break;
    }
  }
  return result;
}

/** Normalize and compare two hex hash strings. */
export function compareHash(actual: string, expected: string): boolean {
  const a = actual.trim().toLowerCase().replace(/\s+/g, "");
  const b = expected.trim().toLowerCase().replace(/\s+/g, "");
  if (!a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}
