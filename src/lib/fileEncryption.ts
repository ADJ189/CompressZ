/**
 * fileEncryption.ts — Future-proof client-side authenticated file encryption.
 *
 * Implements:
 *  - CZ26 (v1): Argon2id (RFC 9106) memory-hard key derivation, HKDF-SHA512 per-chunk
 *    subkeys, AES-256-GCM (WebCrypto) or XChaCha20-Poly1305 (@noble/ciphers),
 *    encrypted filename metadata, and optional striped GF(2^8) Reed-Solomon FEC.
 *  - Legacy CZ25 / CZ25S decryption compatibility (AES-256-GCM + PBKDF2-SHA256).
 */

import { argon2idAsync } from "@noble/hashes/argon2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { resolveExecutionProfile } from "./settings";
import { concatUint8Arrays } from "./bytes";
import { computeCrc32 } from "./wasmMath";
import { rsEncodeGf8, rsDecodeGf8 } from "./reedSolomon";
import { getCoreWasm } from "./wasm/coreWasm";
import { argon2idWasm } from "./wasm/cryptoWasm";
import { deriveArgon2idOffThread } from "./argon2Worker";
import { EngineError } from "./engineError";

export type VaultCipher = "aes-256-gcm" | "xchacha20-poly1305";
export type VaultFecRedundancy = 0 | 5 | 10 | 20;

export interface VaultArgon2Params {
  t: number;
  mKiB: number;
  p: number;
}

export interface VaultEncryptOptions {
  cipher?: VaultCipher;
  chunkSize?: number;
  originalName?: string;
  originalMime?: string;
  anonymizeFilename?: boolean;
  fecRedundancyPct?: VaultFecRedundancy;
  argon2Params?: VaultArgon2Params;
  allowHighKdfCost?: boolean;
  signal?: AbortSignal;
  onProgress?: (ratio: number, status?: string) => void;
  sink?: (chunk: Uint8Array) => Promise<void>;
}

export interface VaultDecryptMetadata {
  format: "cz26" | "cz25s" | "cz25";
  cipher: VaultCipher;
  restoredName?: string;
  restoredMime?: string;
  anonymizedFilename: boolean;
  argon2Params?: VaultArgon2Params;
  fecEnabled: boolean;
  fecRepairedBytes: number;
  fecRepairedStripes: number;
}

export interface EncryptedVaultPayload {
  magic: string; // 'CZ25'
  salt: Uint8Array;
  iv: Uint8Array;
  ciphertext: Uint8Array;
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

// ── Legacy CZ25 / CZ25S support (decrypt & backwards-compatible exports) ────

/**
 * Legacy CZ25 single-buffer AES-256-GCM encryption (PBKDF2-SHA256 100k).
 * Retained for backwards-compatibility tests; new Vault encryptions use `encryptVaultV2` (CZ26).
 */
export async function encryptFileAesGcm(
  bytes: Uint8Array,
  passphrase: string,
): Promise<Uint8Array> {
  if (!passphrase) {
    throw new Error("Password cannot be empty.");
  }

  const salt = crypto.getRandomValues(new Uint8Array(16));
  while (salt[0] === 0x53) {
    crypto.getRandomValues(salt.subarray(0, 1));
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));

  const key = await deriveLegacyAes256Key(passphrase, salt, "encrypt");
  const plainBytes = bytes.slice();
  const cipherBuffer = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    key,
    plainBytes as BufferSource,
  );

  const magic = TEXT_ENCODER.encode("CZ25");
  const result = new Uint8Array(4 + 16 + 12 + cipherBuffer.byteLength);
  result.set(magic, 0);
  result.set(salt, 4);
  result.set(iv, 20);
  result.set(new Uint8Array(cipherBuffer), 32);

  return result;
}

/**
 * Decrypt a legacy CZ25 AES-256-GCM payload.
 */
export async function decryptFileAesGcm(
  encryptedBytes: Uint8Array,
  passphrase: string,
): Promise<Uint8Array> {
  if (encryptedBytes.length < 4 + 16 + 12 + 16) {
    throw new Error("Invalid encrypted payload: file is too small or truncated.");
  }

  const magic = TEXT_DECODER.decode(encryptedBytes.subarray(0, 4));
  if (magic !== "CZ25") {
    throw new Error("Invalid file header: not a CompressZ encrypted payload.");
  }

  const salt = new Uint8Array(encryptedBytes.subarray(4, 20));
  const iv = new Uint8Array(encryptedBytes.subarray(20, 32));
  const ciphertext = new Uint8Array(encryptedBytes.subarray(32));
  const key = await deriveLegacyAes256Key(passphrase, salt, "decrypt");

  try {
    const plainBuffer = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      ciphertext as BufferSource,
    );
    return new Uint8Array(plainBuffer);
  } catch {
    throw new Error("Decryption failed: incorrect password or corrupted ciphertext.");
  }
}

const STREAM_MAGIC = TEXT_ENCODER.encode("CZ25S");
const STREAM_HEADER_BYTES = 5 + 1 + 2 + 16 + 12; // 36 bytes
const GCM_TAG_BYTES = 16;
const MIN_VAULT_CHUNK_BYTES = 16;
const MAX_STREAM_CIPHER_FRAME_BYTES = 64 * 1024 * 1024;
const MAX_VAULT_CHUNK_BYTES = MAX_STREAM_CIPHER_FRAME_BYTES - GCM_TAG_BYTES;
const MAX_STREAM_FRAME_COUNT = 0xffffffff;
export const DEFAULT_VAULT_CHUNK_BYTES = 4 * 1024 * 1024;

function deriveChunkIv(baseIv: Uint8Array, chunkIndex: number): Uint8Array {
  const iv = new Uint8Array(baseIv);
  const dv = new DataView(iv.buffer, iv.byteOffset, iv.byteLength);
  const tail = dv.getUint32(8, false);
  dv.setUint32(8, (tail ^ (chunkIndex >>> 0)) >>> 0, false);
  return iv;
}

function buildChunkAad(chunkIndex: number, isFinal: boolean): Uint8Array {
  const aad = new Uint8Array(5);
  const dv = new DataView(aad.buffer);
  dv.setUint32(0, chunkIndex >>> 0, false);
  aad[4] = isFinal ? 1 : 0;
  return aad;
}

async function deriveLegacyAes256Key(
  passphrase: string,
  salt: Uint8Array,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    TEXT_ENCODER.encode(passphrase),
    { name: "PBKDF2" },
    false,
    ["deriveKey"],
  );
  return await crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: salt as BufferSource,
      iterations: 100000,
      hash: "SHA-256",
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

function resolveStreamChunkSize(
  requestedChunkSize: number | undefined,
  total: number,
  formatLabel: "CZ25S" | "CZ26",
): number {
  const rawChunkSize = requestedChunkSize ?? DEFAULT_VAULT_CHUNK_BYTES;
  if (typeof rawChunkSize !== "number" || !Number.isFinite(rawChunkSize)) {
    throw new Error("Invalid vault chunk size: must be a finite number.");
  }
  const chunkSize = Math.min(
    MAX_VAULT_CHUNK_BYTES,
    Math.max(MIN_VAULT_CHUNK_BYTES, Math.floor(rawChunkSize)),
  );
  const frameCount = total === 0 ? 1 : Math.ceil(total / chunkSize);
  if (frameCount > MAX_STREAM_FRAME_COUNT) {
    throw new Error(`Input exceeds maximum ${formatLabel} stream frame count.`);
  }
  return chunkSize;
}

function buildVaultFrameHead(plainLen: number, isFinal: boolean, cipherLen: number): Uint8Array {
  const frameHead = new Uint8Array(9);
  const dv = new DataView(frameHead.buffer);
  dv.setUint32(0, plainLen >>> 0, false);
  frameHead[4] = isFinal ? 1 : 0;
  dv.setUint32(5, cipherLen >>> 0, false);
  return frameHead;
}

/**
 * Legacy CZ25S stream-encrypt helper (retained for backwards-compatibility tests).
 */
export async function encryptStreamAesGcm(
  input: Blob,
  passphrase: string,
  opts: {
    chunkSize?: number;
    onProgress?: (ratio: number) => void;
    sink?: (chunk: Uint8Array) => Promise<void>;
  } = {},
): Promise<Blob> {
  if (!passphrase) {
    throw new Error("Password cannot be empty.");
  }
  const total = input.size;
  const chunkSize = resolveStreamChunkSize(opts.chunkSize, total, "CZ25S");

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const baseIv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveLegacyAes256Key(passphrase, salt, "encrypt");

  const header = new Uint8Array(STREAM_HEADER_BYTES);
  header.set(STREAM_MAGIC, 0);
  header[5] = 1;
  header.set(salt, 8);
  header.set(baseIv, 24);

  const collected: BlobPart[] = [];
  const emit = async (chunk: Uint8Array) => {
    if (opts.sink) await opts.sink(chunk);
    else collected.push(new Uint8Array(chunk));
  };

  await emit(header);

  let offset = 0;
  let chunkIndex = 0;

  do {
    const end = Math.min(total, offset + chunkSize);
    const isFinal = end >= total;
    const plain = new Uint8Array(await input.slice(offset, end).arrayBuffer());
    const iv = deriveChunkIv(baseIv, chunkIndex);
    const aad = buildChunkAad(chunkIndex, isFinal);
    const cipherBuf = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv as BufferSource, additionalData: aad as BufferSource },
      key,
      plain as BufferSource,
    );
    const cipherBytes = new Uint8Array(cipherBuf);
    const frameHead = buildVaultFrameHead(plain.byteLength, isFinal, cipherBytes.byteLength);

    await emit(frameHead);
    await emit(cipherBytes);

    offset = end;
    chunkIndex++;
    if (total > 0) opts.onProgress?.(offset / total);
  } while (offset < total);

  opts.onProgress?.(1);
  return new Blob(collected, { type: "application/octet-stream" });
}

export const CZ25_STREAM_MIN_BYTES = STREAM_HEADER_BYTES + 9 + 16;
export const MAX_AUTO_LEGACY_COLLISION_BYTES = 16 * 1024 * 1024;

export function isCz25StreamHeader(headerBytes: Uint8Array, totalSize?: number): boolean {
  if (headerBytes.length < 8) return false;
  if (
    headerBytes[0] !== 0x43 ||
    headerBytes[1] !== 0x5a ||
    headerBytes[2] !== 0x32 ||
    headerBytes[3] !== 0x35 ||
    headerBytes[4] !== 0x53
  ) {
    return false;
  }
  const matchesReserved = headerBytes[5] === 1 && headerBytes[6] === 0 && headerBytes[7] === 0;
  if (!matchesReserved) return false;
  if (totalSize !== undefined && totalSize < CZ25_STREAM_MIN_BYTES) return false;
  return true;
}

function throwIfVaultAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Vault operation aborted", "AbortError");
  }
}

async function decryptLegacyBlob(
  input: Blob,
  passphrase: string,
  opts: {
    onProgress?: (ratio: number) => void;
    sink?: (chunk: Uint8Array) => Promise<void>;
    onFormatResolved?: (format: "cz25s" | "cz25") => void;
    signal?: AbortSignal;
  },
  allowSinkWrite = true,
): Promise<Blob> {
  throwIfVaultAborted(opts.signal);
  const full = new Uint8Array(await input.arrayBuffer());
  throwIfVaultAborted(opts.signal);
  const plain = await decryptFileAesGcm(full, passphrase);
  throwIfVaultAborted(opts.signal);
  if (opts.sink && allowSinkWrite) {
    await opts.sink(new Uint8Array(plain));
    throwIfVaultAborted(opts.signal);
    opts.onProgress?.(1);
    throwIfVaultAborted(opts.signal);
    opts.onFormatResolved?.("cz25");
    return new Blob([], { type: "application/octet-stream" });
  }
  opts.onProgress?.(1);
  throwIfVaultAborted(opts.signal);
  opts.onFormatResolved?.("cz25");
  return new Blob([new Uint8Array(plain)], { type: "application/octet-stream" });
}

export async function decryptStreamAesGcm(
  input: Blob,
  passphrase: string,
  opts: {
    onProgress?: (ratio: number) => void;
    sink?: (chunk: Uint8Array) => Promise<void>;
    forceLegacy?: boolean;
    onFormatResolved?: (format: "cz25s" | "cz25") => void;
    signal?: AbortSignal;
  } = {},
): Promise<Blob> {
  throwIfVaultAborted(opts.signal);
  if (!passphrase) {
    throw new Error("Password cannot be empty.");
  }
  if (input.size < 4) {
    throw new Error("Invalid encrypted payload: file is too small or truncated.");
  }

  const headBytes = new Uint8Array(await input.slice(0, Math.min(8, input.size)).arrayBuffer());
  throwIfVaultAborted(opts.signal);
  const headMagic = TEXT_DECODER.decode(headBytes.subarray(0, 4));
  const provisionalStream = isCz25StreamHeader(headBytes, input.size);
  if (headMagic === "CZ25" && (opts.forceLegacy || !provisionalStream)) {
    return await decryptLegacyBlob(input, passphrase, opts);
  }

  if (
    headBytes.length < 5 ||
    TEXT_DECODER.decode(headBytes.subarray(0, 5)) !== "CZ25S" ||
    input.size < STREAM_HEADER_BYTES + 9
  ) {
    throw new Error("Invalid file header: not a CompressZ encrypted payload.");
  }

  let streamWroteToSink = false;
  let authenticatedFrameCount = 0;
  let outputCallbackFailed = false;
  try {
    const header = new Uint8Array(await input.slice(0, STREAM_HEADER_BYTES).arrayBuffer());
    throwIfVaultAborted(opts.signal);
    const version = header[5];
    if (version !== 1) {
      throw new Error(`Unsupported CZ25S stream version ${version}.`);
    }
    const salt = header.subarray(8, 24);
    const baseIv = header.subarray(24, 36);
    const key = await deriveLegacyAes256Key(passphrase, salt, "decrypt");
    throwIfVaultAborted(opts.signal);

    const collected: BlobPart[] = [];
    const emit = async (chunk: Uint8Array) => {
      throwIfVaultAborted(opts.signal);
      try {
        if (opts.sink) {
          streamWroteToSink = true;
          await opts.sink(chunk);
        } else {
          collected.push(new Uint8Array(chunk));
        }
      } catch (err) {
        outputCallbackFailed = true;
        throw err;
      }
    };

    let offset = STREAM_HEADER_BYTES;
    let chunkIndex = 0;
    let sawFinal = false;

    while (offset < input.size) {
      throwIfVaultAborted(opts.signal);
      if (chunkIndex >= MAX_STREAM_FRAME_COUNT) {
        throw new Error("Decryption failed: encrypted stream exceeds maximum frame count.");
      }
      if (offset + 9 > input.size) {
        throw new Error("Decryption failed: truncated encrypted chunk header.");
      }
      const frameHead = new Uint8Array(await input.slice(offset, offset + 9).arrayBuffer());
      throwIfVaultAborted(opts.signal);
      const dv = new DataView(frameHead.buffer);
      const plainLen = dv.getUint32(0, false);
      const isFinalFlag = frameHead[4];
      if (isFinalFlag !== 0 && isFinalFlag !== 1) {
        throw new Error("Decryption failed: invalid encrypted chunk flag.");
      }
      const cipherLen = dv.getUint32(5, false);
      offset += 9;

      if (
        cipherLen < GCM_TAG_BYTES ||
        offset + cipherLen > input.size ||
        cipherLen > MAX_STREAM_CIPHER_FRAME_BYTES
      ) {
        throw new Error("Decryption failed: corrupted encrypted chunk length.");
      }
      const cipherBytes = new Uint8Array(
        await input.slice(offset, offset + cipherLen).arrayBuffer(),
      );
      throwIfVaultAborted(opts.signal);
      offset += cipherLen;

      const isFinal = isFinalFlag === 1;
      const iv = deriveChunkIv(baseIv, chunkIndex);
      const aad = buildChunkAad(chunkIndex, isFinal);
      let plainBuf: ArrayBuffer;
      try {
        plainBuf = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: iv as BufferSource, additionalData: aad as BufferSource },
          key,
          cipherBytes as BufferSource,
        );
      } catch {
        throw new Error("Decryption failed: incorrect password or corrupted ciphertext.");
      }
      throwIfVaultAborted(opts.signal);

      if (plainBuf.byteLength !== plainLen) {
        throw new Error("Decryption failed: chunk length mismatch.");
      }

      authenticatedFrameCount++;
      await emit(new Uint8Array(plainBuf));
      chunkIndex++;
      try {
        opts.onProgress?.(offset / input.size);
      } catch (err) {
        outputCallbackFailed = true;
        throw err;
      }

      if (isFinal) {
        sawFinal = true;
        if (offset !== input.size) {
          throw new Error("Decryption failed: unexpected trailing data after final chunk.");
        }
        break;
      }
    }

    if (!sawFinal) {
      throw new Error("Decryption failed: encrypted stream was truncated before the final chunk.");
    }

    throwIfVaultAborted(opts.signal);
    try {
      opts.onProgress?.(1);
    } catch (err) {
      outputCallbackFailed = true;
      throw err;
    }
    throwIfVaultAborted(opts.signal);
    opts.onFormatResolved?.("cz25s");
    return new Blob(collected, { type: "application/octet-stream" });
  } catch (streamErr) {
    const isAborted =
      opts.signal?.aborted || (streamErr as { name?: string })?.name === "AbortError";
    const canAutoFallbackLegacy =
      !isAborted &&
      provisionalStream &&
      headMagic === "CZ25" &&
      input.size <= MAX_AUTO_LEGACY_COLLISION_BYTES &&
      authenticatedFrameCount === 0 &&
      !streamWroteToSink &&
      !outputCallbackFailed;
    if (canAutoFallbackLegacy) {
      try {
        return await decryptLegacyBlob(input, passphrase, opts, true);
      } catch (fallbackErr) {
        if (
          opts.signal?.aborted ||
          (fallbackErr as { name?: string })?.name === "AbortError"
        ) {
          throw fallbackErr;
        }
        throw streamErr;
      }
    }
    throw streamErr;
  }
}

// ── CZ26 v1: Argon2id + HKDF-SHA512 + AES-256-GCM / XChaCha20-Poly1305 + Optional FEC ──

const CZ26_MAGIC = TEXT_ENCODER.encode("CZ26");
const CZ26_VERSION = 1;
const CZ26_CIPHER_AES_GCM = 1;
const CZ26_CIPHER_XCHACHA20 = 2;
const CZ26_KDF_ARGON2ID = 1;
const CZ26_FLAG_ANONYMIZE = 0x01;
const CZ26_FLAG_FEC = 0x02;
const CZ26_FLAG_FEC_SHIFT = 2;
const CZ26_FLAG_FEC_MASK = 0x0c;
const CZ26_FLAG_TRAILING_HEADER = 0x10;
const CZ26_KNOWN_FLAGS_MASK = 0x1f;
const CZ26_FIXED_HEADER_BYTES = 84;
export const CZ26_HEADER_SLOT_BYTES = CZ26_FIXED_HEADER_BYTES + 4; // 88 bytes (header + CRC32)
const CZ26_HEADER_COPIES = 3;
const CZ26_FEC_HEADER_TOTAL_BYTES = CZ26_HEADER_SLOT_BYTES * CZ26_HEADER_COPIES; // 264 bytes

const CZ26_FEC_DATA_SHARDS = 20;
const CZ26_STRIPE_META_BYTES = 12; // uint32 rawLen + uint32 shardLen + uint32 crc32
const CZ26_STRIPE_HEADER_TOTAL_BYTES = CZ26_STRIPE_META_BYTES * 3; // 36 bytes

const MAX_ARGON2_T = 32;
const MIN_ARGON2_M_KIB = 256;
const MAX_ARGON2_M_KIB = 262_144; // 256 MiB DoS cap
const MAX_ARGON2_P = 8;
/** Default safe Argon2id work ceiling: 4x desktop default (t=3 * m=65536 KiB = 196608 -> 786432). */
export const DEFAULT_ARGON2_WORK_BUDGET = 3 * 65_536 * 4;
const MAX_META_CIPHER_BYTES = 65_536;

export class KdfBudgetExceededError extends EngineError {
  readonly params: VaultArgon2Params;
  readonly budget: number;

  constructor(params: VaultArgon2Params, budget: number = DEFAULT_ARGON2_WORK_BUDGET) {
    const requested = params.t * params.mKiB;
    const requestedMiB = Math.round(params.mKiB / 1024);
    super(
      `This vault requests high Argon2id parameters (t=${params.t}, m=${requestedMiB} MiB, p=${params.p}; cost ${requested.toLocaleString()} KiB-passes exceeds the ${budget.toLocaleString()} ceiling). Confirm to proceed.`,
      "vault",
    );
    this.name = "KdfBudgetExceededError";
    this.params = params;
    this.budget = budget;
    Object.setPrototypeOf(this, KdfBudgetExceededError.prototype);
  }
}

export function isCz26Header(headerBytes: Uint8Array): boolean {
  return (
    headerBytes.length >= 4 &&
    headerBytes[0] === 0x43 &&
    headerBytes[1] === 0x5a &&
    headerBytes[2] === 0x32 &&
    headerBytes[3] === 0x36
  );
}

export function resolveDefaultVaultArgon2Params(): VaultArgon2Params {
  try {
    const profile = resolveExecutionProfile();
    if (
      profile.browserProfile.formFactor === "mobile" ||
      profile.mode === "efficient"
    ) {
      // OWASP memory-constrained Argon2id profile (~19 MiB)
      return { t: 4, mKiB: 19456, p: 1 };
    }
  } catch {
    // Headless fallback
  }
  // OWASP high-security Argon2id profile (64 MiB)
  return { t: 3, mKiB: 65536, p: 1 };
}

function fecLevelFromPct(pct: VaultFecRedundancy): number {
  if (pct === 5) return 1;
  if (pct === 10) return 2;
  if (pct === 20) return 3;
  return 0;
}

function parityCountFromFecLevel(level: number): number {
  if (level === 1) return 1; // 5% of 20 shards
  if (level === 2) return 2; // 10% of 20 shards
  if (level === 3) return 4; // 20% of 20 shards
  return 0;
}

function validateArgon2Params(params: VaultArgon2Params, allowHighKdfCost = false): void {
  if (
    !Number.isInteger(params.t) ||
    params.t < 1 ||
    params.t > MAX_ARGON2_T ||
    !Number.isInteger(params.mKiB) ||
    params.mKiB < MIN_ARGON2_M_KIB ||
    params.mKiB > MAX_ARGON2_M_KIB ||
    !Number.isInteger(params.p) ||
    params.p < 1 ||
    params.p > MAX_ARGON2_P
  ) {
    throw new EngineError(
      `Unsupported or unsafe Argon2id parameters (t=${params.t}, m=${params.mKiB} KiB, p=${params.p}).`,
      "vault",
    );
  }
  if (!allowHighKdfCost && params.t * params.mKiB > DEFAULT_ARGON2_WORK_BUDGET) {
    throw new KdfBudgetExceededError(params, DEFAULT_ARGON2_WORK_BUDGET);
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sanitizeRestoredFilename(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const cleaned = raw
    .replace(/^[a-zA-Z]:[\\/]/, "")
    .replace(/^[\\/]+/, "")
    .split(/[\\/]/)
    .filter((part) => part !== ".." && part !== "." && part.length > 0)
    .join("_")
    .trim();
  return cleaned || undefined;
}

function buildUint32BE(n: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, n >>> 0, false);
  return buf;
}

function concatU8(...parts: Uint8Array[]): Uint8Array {
  return concatUint8Arrays(parts);
}

type Argon2idTestOverride = (
  pwdBytes: Uint8Array,
  salt: Uint8Array,
  params: VaultArgon2Params,
  signal?: AbortSignal,
) => Promise<Uint8Array>;

let _argon2idOverrideForTesting: Argon2idTestOverride | null = null;

/** Test-only hook to observe KDF invocations after work-budget validation. */
export function setArgon2idForTesting(fn: Argon2idTestOverride | null): void {
  _argon2idOverrideForTesting = fn;
}

async function deriveMasterKeyArgon2id(
  passphrase: string,
  salt: Uint8Array,
  params: VaultArgon2Params,
  allowHighKdfCost = false,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  validateArgon2Params(params, allowHighKdfCost);
  throwIfVaultAborted(signal);
  const pwdBytes = TEXT_ENCODER.encode(passphrase);
  try {
    if (_argon2idOverrideForTesting) {
      const testKey = await _argon2idOverrideForTesting(pwdBytes, salt, params, signal);
      if (signal?.aborted) {
        testKey.fill(0);
        throw new DOMException("Vault operation aborted", "AbortError");
      }
      return testKey;
    }
    try {
      const workerKey = await deriveArgon2idOffThread(pwdBytes, salt, params, signal);
      if (workerKey) {
        if (signal?.aborted) {
          workerKey.fill(0);
          throw new DOMException("Vault operation aborted", "AbortError");
        }
        return workerKey;
      }
    } catch (workerErr) {
      if ((workerErr as { name?: string })?.name === "AbortError") throw workerErr;
      if ((workerErr as Error)?.message !== "ARGON2_WORKER_UNAVAILABLE") {
        throw workerErr;
      }
    }
    throwIfVaultAborted(signal);
    const wasmKey = await argon2idWasm(pwdBytes, salt, params.t, params.mKiB, params.p, 32);
    if (signal?.aborted) {
      wasmKey?.fill(0);
      throw new DOMException("Vault operation aborted", "AbortError");
    }
    if (wasmKey) return wasmKey;
    throwIfVaultAborted(signal);
    const jsKey = await argon2idAsync(pwdBytes, salt, {
      t: params.t,
      m: params.mKiB,
      p: params.p,
      dkLen: 32,
      asyncTick: 10,
    });
    if (signal?.aborted) {
      jsKey.fill(0);
      throw new DOMException("Vault operation aborted", "AbortError");
    }
    return jsKey;
  } finally {
    pwdBytes.fill(0);
  }
}

function deriveSubkeyAndNonce(
  masterKey: Uint8Array,
  hkdfSalt: Uint8Array,
  info: Uint8Array,
  nonceBytes: number,
): { key: Uint8Array; nonce: Uint8Array } {
  const okm = hkdf(sha512, masterKey, hkdfSalt, info, 32 + nonceBytes);
  return {
    key: okm.subarray(0, 32),
    nonce: okm.subarray(32, 32 + nonceBytes),
  };
}

async function aeadCrypt(
  mode: "encrypt" | "decrypt",
  cipher: VaultCipher,
  keyBytes: Uint8Array,
  nonce: Uint8Array,
  payload: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  if (cipher === "xchacha20-poly1305") {
    const instance = xchacha20poly1305(keyBytes, nonce, aad);
    return mode === "encrypt" ? instance.encrypt(payload) : instance.decrypt(payload);
  }
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes as BufferSource,
    { name: "AES-GCM" },
    false,
    [mode],
  );
  const params: AesGcmParams = {
    name: "AES-GCM",
    iv: nonce as BufferSource,
    additionalData: aad as BufferSource,
  };
  const buf =
    mode === "encrypt"
      ? await crypto.subtle.encrypt(params, cryptoKey, payload as BufferSource)
      : await crypto.subtle.decrypt(params, cryptoKey, payload as BufferSource);
  return new Uint8Array(buf);
}

async function aeadEncrypt(
  cipher: VaultCipher,
  keyBytes: Uint8Array,
  nonce: Uint8Array,
  plain: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  return await aeadCrypt("encrypt", cipher, keyBytes, nonce, plain, aad);
}

async function aeadDecrypt(
  cipher: VaultCipher,
  keyBytes: Uint8Array,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  return await aeadCrypt("decrypt", cipher, keyBytes, nonce, ciphertext, aad);
}

function wrapWithCrc32Slot(payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(payload.length + 4);
  out.set(payload, 0);
  new DataView(out.buffer).setUint32(payload.length, computeCrc32(payload), false);
  return out;
}

function recoverTripleSlot(
  buf: Uint8Array,
  payloadLen: number,
): { payload: Uint8Array; repairedBytes: number } | null {
  const slotLen = payloadLen + 4;
  if (buf.length < slotLen * 3) return null;

  const slots = [
    buf.subarray(0, slotLen),
    buf.subarray(slotLen, slotLen * 2),
    buf.subarray(slotLen * 2, slotLen * 3),
  ];

  const validSlots: Uint8Array[] = [];
  for (const s of slots) {
    const body = s.subarray(0, payloadLen);
    const storedCrc = new DataView(s.buffer, s.byteOffset + payloadLen, 4).getUint32(0, false);
    if (computeCrc32(body) === storedCrc) {
      validSlots.push(body);
    }
  }

  let recovered: Uint8Array | null = null;
  if (validSlots.length > 0) {
    recovered = new Uint8Array(validSlots[0]);
  } else {
    // Bytewise majority vote across the 3 copies if every slot suffered isolated flips
    const voted = new Uint8Array(slotLen);
    for (let i = 0; i < slotLen; i++) {
      const a = slots[0][i];
      const b = slots[1][i];
      const c = slots[2][i];
      voted[i] = a === b || a === c ? a : b === c ? b : a;
    }
    const body = voted.subarray(0, payloadLen);
    const crc = new DataView(voted.buffer, payloadLen, 4).getUint32(0, false);
    if (computeCrc32(body) === crc) {
      recovered = new Uint8Array(body);
    }
  }

  if (!recovered) return null;
  let repairedBytes = 0;
  const primary = slots[0].subarray(0, payloadLen);
  for (let i = 0; i < payloadLen; i++) {
    if (primary[i] !== recovered[i]) repairedBytes++;
  }
  return { payload: recovered, repairedBytes };
}

function encodeFecStripe(rawFrame: Uint8Array, parityShardsCount: number): Uint8Array {
  const rawLen = rawFrame.length;
  const shardLen = Math.max(1, Math.ceil(rawLen / CZ26_FEC_DATA_SHARDS));
  const dataShards: Uint8Array[] = [];
  for (let i = 0; i < CZ26_FEC_DATA_SHARDS; i++) {
    const shard = new Uint8Array(shardLen);
    const start = i * shardLen;
    if (start < rawLen) {
      shard.set(rawFrame.subarray(start, Math.min(rawLen, start + shardLen)), 0);
    }
    dataShards.push(shard);
  }
  const parityShards = rsEncodeGf8(dataShards, parityShardsCount);
  const allShards = [...dataShards, ...parityShards];

  const meta = new Uint8Array(8);
  const mdv = new DataView(meta.buffer);
  mdv.setUint32(0, rawLen >>> 0, false);
  mdv.setUint32(4, shardLen >>> 0, false);
  const metaSlot = wrapWithCrc32Slot(meta);

  const digests = allShards.map((s) => sha256(s));
  return concatU8(metaSlot, metaSlot, metaSlot, ...allShards, ...digests);
}

function decodeFecStripePrefix(
  tripleSlotBytes: Uint8Array,
): { rawLen: number; shardLen: number; repairedBytes: number } {
  const recovered = recoverTripleSlot(tripleSlotBytes, 8);
  if (!recovered) {
    throw new Error("Decryption failed: corrupted FEC stripe descriptor.");
  }
  const dv = new DataView(recovered.payload.buffer, recovered.payload.byteOffset, 8);
  const rawLen = dv.getUint32(0, false);
  const shardLen = dv.getUint32(4, false);
  if (
    rawLen === 0 ||
    shardLen === 0 ||
    rawLen > MAX_STREAM_CIPHER_FRAME_BYTES + 16 ||
    shardLen > Math.ceil((MAX_STREAM_CIPHER_FRAME_BYTES + 16) / CZ26_FEC_DATA_SHARDS) + 16 ||
    rawLen > shardLen * CZ26_FEC_DATA_SHARDS
  ) {
    throw new Error("Decryption failed: invalid FEC stripe dimensions.");
  }
  return { rawLen, shardLen, repairedBytes: recovered.repairedBytes };
}

function assembleDataShards(shards: Uint8Array[], shardLen: number, rawLen: number): Uint8Array {
  const assembled = new Uint8Array(rawLen);
  let pos = 0;
  for (let i = 0; i < CZ26_FEC_DATA_SHARDS && pos < rawLen; i++) {
    const take = Math.min(shardLen, rawLen - pos);
    assembled.set(shards[i].subarray(0, take), pos);
    pos += take;
  }
  return assembled;
}

function decodeFecStripeBody(
  bodyBytes: Uint8Array,
  rawLen: number,
  shardLen: number,
  parityShardsCount: number,
): { frameBytes: Uint8Array; repairedBytes: number; repairedStripes: number } {
  const totalShards = CZ26_FEC_DATA_SHARDS + parityShardsCount;
  const expectedBodyLen = totalShards * shardLen + totalShards * 32;
  if (bodyBytes.length !== expectedBodyLen) {
    throw new Error("Decryption failed: truncated FEC stripe body.");
  }

  const shards: Uint8Array[] = [];
  const present: boolean[] = [];
  const digestBase = totalShards * shardLen;
  let corruptedDataShards = 0;

  for (let i = 0; i < totalShards; i++) {
    const shard = bodyBytes.subarray(i * shardLen, (i + 1) * shardLen);
    const expectedDigest = bodyBytes.subarray(digestBase + i * 32, digestBase + (i + 1) * 32);
    const ok = bytesEqual(sha256(shard), expectedDigest);
    shards.push(shard);
    present.push(ok);
    if (!ok && i < CZ26_FEC_DATA_SHARDS) {
      corruptedDataShards++;
    }
  }

  if (corruptedDataShards === 0) {
    return {
      frameBytes: assembleDataShards(shards, shardLen, rawLen),
      repairedBytes: 0,
      repairedStripes: 0,
    };
  }

  const recoveredShards = rsDecodeGf8(shards, present, CZ26_FEC_DATA_SHARDS);
  let repairedBytes = 0;
  for (let i = 0; i < CZ26_FEC_DATA_SHARDS; i++) {
    if (!present[i]) {
      for (let b = 0; b < shardLen; b++) {
        if (shards[i][b] !== recoveredShards[i][b]) repairedBytes++;
      }
    }
  }

  return {
    frameBytes: assembleDataShards(recoveredShards, shardLen, rawLen),
    repairedBytes: Math.max(1, repairedBytes),
    repairedStripes: 1,
  };
}

function deriveCz26ChunkParams(
  header: Uint8Array,
  masterKey: Uint8Array,
  baseNonce: Uint8Array,
  nonceLen: number,
  chunkIndex: number,
  isFinal: boolean,
): { key: Uint8Array; nonce: Uint8Array; aad: Uint8Array } {
  const chunkIndexBytes = buildUint32BE(chunkIndex);
  const info = concatU8(TEXT_ENCODER.encode("compressz-cz26-chunk-v1:"), chunkIndexBytes);
  const { key, nonce } = deriveSubkeyAndNonce(masterKey, baseNonce, info, nonceLen);
  const aad = concatU8(header, chunkIndexBytes, new Uint8Array([isFinal ? 1 : 0]));
  return { key, nonce, aad };
}

async function readAndDecodeFecStripe(
  input: Blob,
  offset: number,
  parityShardsCount: number,
  label: string,
): Promise<{
  frameBytes: Uint8Array;
  nextOffset: number;
  repairedBytes: number;
  repairedStripes: number;
}> {
  if (offset + CZ26_STRIPE_HEADER_TOTAL_BYTES > input.size) {
    throw new Error(`Decryption failed: truncated ${label} descriptor.`);
  }
  const descBytes = new Uint8Array(
    await input.slice(offset, offset + CZ26_STRIPE_HEADER_TOTAL_BYTES).arrayBuffer(),
  );
  let nextOffset = offset + CZ26_STRIPE_HEADER_TOTAL_BYTES;
  const desc = decodeFecStripePrefix(descBytes);
  let repairedBytes = desc.repairedBytes;
  let repairedStripes = desc.repairedBytes > 0 ? 1 : 0;

  const totalShards = CZ26_FEC_DATA_SHARDS + parityShardsCount;
  const bodyLen = totalShards * desc.shardLen + totalShards * 32;
  if (nextOffset + bodyLen > input.size) {
    throw new Error(`Decryption failed: truncated ${label} stripe.`);
  }
  const bodyBytes = new Uint8Array(
    await input.slice(nextOffset, nextOffset + bodyLen).arrayBuffer(),
  );
  nextOffset += bodyLen;
  const stripeRes = decodeFecStripeBody(bodyBytes, desc.rawLen, desc.shardLen, parityShardsCount);
  repairedBytes += stripeRes.repairedBytes;
  repairedStripes = Math.max(repairedStripes, stripeRes.repairedStripes);

  return {
    frameBytes: stripeRes.frameBytes,
    nextOffset,
    repairedBytes,
    repairedStripes,
  };
}

async function awaitCoreWasmWithAbort(signal?: AbortSignal): Promise<void> {
  throwIfVaultAborted(signal);
  const wasmPromise = getCoreWasm();
  if (!signal) {
    await wasmPromise;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Vault operation aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      reject(new DOMException("Vault operation aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    wasmPromise.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Encrypt a file/Blob into the CZ26 v1 format using Argon2id + HKDF-SHA512 +
 * AES-256-GCM or XChaCha20-Poly1305, optional anonymized filename metadata, and
 * optional embedded Reed-Solomon GF(2^8) Forward Error Correction.
 */
export const MIN_VAULT_PASSPHRASE_LENGTH = 8;

export async function encryptVaultV2(
  input: Blob,
  passphrase: string,
  opts: VaultEncryptOptions = {},
): Promise<Blob> {
  if (!passphrase) {
    throw new Error("Password cannot be empty.");
  }
  if (passphrase.length < MIN_VAULT_PASSPHRASE_LENGTH) {
    throw new Error(
      `Use a passphrase of at least ${MIN_VAULT_PASSPHRASE_LENGTH} characters (12+ recommended) to encrypt a new vault.`,
    );
  }
  await awaitCoreWasmWithAbort(opts.signal);

  const cipher: VaultCipher = opts.cipher ?? "aes-256-gcm";
  const cipherId = cipher === "xchacha20-poly1305" ? CZ26_CIPHER_XCHACHA20 : CZ26_CIPHER_AES_GCM;
  const nonceLen = cipher === "xchacha20-poly1305" ? 24 : 12;

  const total = input.size;
  const chunkSize = resolveStreamChunkSize(opts.chunkSize, total, "CZ26");

  const rawArgon2Params = opts.argon2Params ?? resolveDefaultVaultArgon2Params();
  const argon2Params: VaultArgon2Params = {
    t: rawArgon2Params.t,
    mKiB: rawArgon2Params.mKiB,
    p: rawArgon2Params.p,
  };
  validateArgon2Params(argon2Params, Boolean(opts.allowHighKdfCost));

  const metaJson = JSON.stringify({
    name: sanitizeRestoredFilename(opts.originalName),
    type: typeof opts.originalMime === "string" && opts.originalMime ? opts.originalMime : undefined,
    anonymized: Boolean(opts.anonymizeFilename),
  });
  const metaPlain = TEXT_ENCODER.encode(metaJson);
  try {
    const metaCipherLen = metaPlain.length + 16;
    if (metaCipherLen < 16 || metaCipherLen > MAX_META_CIPHER_BYTES) {
      throw new Error("Invalid CZ26 metadata envelope length.");
    }

    const fecRedundancyPct: VaultFecRedundancy = opts.fecRedundancyPct ?? 0;
    const fecLevel = fecLevelFromPct(fecRedundancyPct);
    const parityShardsCount = parityCountFromFecLevel(fecLevel);
    const fecEnabled = parityShardsCount > 0;

    let flags = 0;
    if (opts.anonymizeFilename) flags |= CZ26_FLAG_ANONYMIZE;
    if (fecEnabled) {
      flags |= CZ26_FLAG_FEC | (fecLevel << CZ26_FLAG_FEC_SHIFT) | CZ26_FLAG_TRAILING_HEADER;
    }

    const salt = crypto.getRandomValues(new Uint8Array(32));
    const baseNonce = crypto.getRandomValues(new Uint8Array(24));

    opts.onProgress?.(0.05, `Deriving 256-bit key (Argon2id ${Math.round(argon2Params.mKiB / 1024)} MiB)...`);
    const masterKey = await deriveMasterKeyArgon2id(
      passphrase,
      salt,
      argon2Params,
      Boolean(opts.allowHighKdfCost),
      opts.signal,
    );

    // Build 84-byte fixed header; fill metaCipherLen after encrypting metadata with header[0..80] or fixed length
    const header = new Uint8Array(CZ26_FIXED_HEADER_BYTES);
    const hdv = new DataView(header.buffer);
    header.set(CZ26_MAGIC, 0);
    header[4] = CZ26_VERSION;
    header[5] = cipherId;
    header[6] = CZ26_KDF_ARGON2ID;
    header[7] = flags;
    hdv.setUint32(8, argon2Params.t >>> 0, false);
    hdv.setUint32(12, argon2Params.mKiB >>> 0, false);
    hdv.setUint32(16, argon2Params.p >>> 0, false);
    hdv.setUint32(20, chunkSize >>> 0, false);
    header.set(salt, 24);
    header.set(baseNonce, 56);
    hdv.setUint32(80, metaCipherLen >>> 0, false);

    const collected: BlobPart[] = [];
    const emit = async (chunk: Uint8Array) => {
      throwIfVaultAborted(opts.signal);
      if (opts.sink) await opts.sink(chunk);
      else collected.push(new Uint8Array(chunk));
    };

    try {
      throwIfVaultAborted(opts.signal);
      const { key: metaKey, nonce: metaNonce } = deriveSubkeyAndNonce(
        masterKey,
        baseNonce,
        TEXT_ENCODER.encode("compressz-cz26-meta-v1"),
        nonceLen,
      );
      let metaCiphertext: Uint8Array;
      try {
        metaCiphertext = await aeadEncrypt(cipher, metaKey, metaNonce, metaPlain, header);
      } finally {
        metaKey.fill(0);
        metaNonce.fill(0);
        metaPlain.fill(0);
      }

      const fecHeaderSlot = fecEnabled ? wrapWithCrc32Slot(header) : null;
      if (fecHeaderSlot) {
        // Place copies 1 & 2 at the start, an 88-byte reserved guard pad at [176..264)
        // so wiping the first 264 bytes leaves the metadata stripe intact, and copy 3
        // at EOF (`size - 88`) for spatial separation against head-of-file damage.
        await emit(fecHeaderSlot);
        await emit(fecHeaderSlot);
        await emit(new Uint8Array(CZ26_HEADER_SLOT_BYTES));
        await emit(encodeFecStripe(metaCiphertext, parityShardsCount));
      } else {
        await emit(header);
        await emit(metaCiphertext);
      }

      let offset = 0;
      let chunkIndex = 0;

      do {
        throwIfVaultAborted(opts.signal);
        const end = Math.min(total, offset + chunkSize);
        const isFinal = end >= total;
        const plain = new Uint8Array(await input.slice(offset, end).arrayBuffer());
        let chunkKey: Uint8Array | null = null;
        let chunkNonce: Uint8Array | null = null;
        let cipherBytes: Uint8Array;
        let plainLen: number;
        try {
          throwIfVaultAborted(opts.signal);
          const derived = deriveCz26ChunkParams(
            header,
            masterKey,
            baseNonce,
            nonceLen,
            chunkIndex,
            isFinal,
          );
          chunkKey = derived.key;
          chunkNonce = derived.nonce;
          plainLen = plain.byteLength;
          cipherBytes = await aeadEncrypt(cipher, chunkKey, chunkNonce, plain, derived.aad);
        } finally {
          chunkKey?.fill(0);
          chunkNonce?.fill(0);
          plain.fill(0);
        }

        const frameHead = buildVaultFrameHead(plainLen, isFinal, cipherBytes.byteLength);

        if (fecEnabled) {
          const fullFrame = concatU8(frameHead, cipherBytes);
          const encodedStripe = encodeFecStripe(fullFrame, parityShardsCount);
          throwIfVaultAborted(opts.signal);
          await emit(encodedStripe);
        } else {
          await emit(frameHead);
          await emit(cipherBytes);
        }
        throwIfVaultAborted(opts.signal);

        offset = end;
        chunkIndex++;
        if (total > 0) {
          opts.onProgress?.(0.15 + (offset / total) * 0.85, `Encrypting chunks (${Math.round((offset / total) * 100)}%)...`);
        }
      } while (offset < total);

      if (fecHeaderSlot) {
        await emit(fecHeaderSlot);
      }
    } finally {
      masterKey.fill(0);
    }
    throwIfVaultAborted(opts.signal);
    opts.onProgress?.(1, "Vault encrypted.");
    throwIfVaultAborted(opts.signal);
    return new Blob(collected, { type: "application/octet-stream" });
  } finally {
    metaPlain.fill(0);
  }
}

interface ResolvedCz26Header {
  header: Uint8Array;
  headerEndOffset: number;
  expectedEndOffset?: number;
  hasTrailingHeader: boolean;
  fecRepairedBytes: number;
}

function isValidCz26FecHeaderBytes(h: Uint8Array): boolean {
  const flags = h[7];
  const fecEnabled = (flags & CZ26_FLAG_FEC) !== 0;
  const fecLevel = (flags & CZ26_FLAG_FEC_MASK) >>> CZ26_FLAG_FEC_SHIFT;
  return (
    isCz26Header(h) &&
    h[4] === CZ26_VERSION &&
    (h[5] === CZ26_CIPHER_AES_GCM || h[5] === CZ26_CIPHER_XCHACHA20) &&
    h[6] === CZ26_KDF_ARGON2ID &&
    (flags & ~CZ26_KNOWN_FLAGS_MASK) === 0 &&
    fecEnabled &&
    parityCountFromFecLevel(fecLevel) > 0
  );
}

function resolveCz26FecHeader(
  probe: Uint8Array,
  tailSlot?: Uint8Array,
): ResolvedCz26Header | null {
  if (probe.length < CZ26_FEC_HEADER_TOTAL_BYTES) return null;

  // Prefer trailing-header 3-copy layout when copy 1, copy 2, or tail carries a valid slot with CZ26_FLAG_TRAILING_HEADER.
  if (tailSlot && tailSlot.length === CZ26_HEADER_SLOT_BYTES) {
    const combined = new Uint8Array(CZ26_FEC_HEADER_TOTAL_BYTES);
    combined.set(probe.subarray(0, CZ26_HEADER_SLOT_BYTES * 2), 0);
    combined.set(tailSlot, CZ26_HEADER_SLOT_BYTES * 2);
    const recoveredTail = recoverTripleSlot(combined, CZ26_FIXED_HEADER_BYTES);
    if (
      recoveredTail &&
      isValidCz26FecHeaderBytes(recoveredTail.payload) &&
      (recoveredTail.payload[7] & CZ26_FLAG_TRAILING_HEADER) !== 0
    ) {
      return {
        header: recoveredTail.payload,
        headerEndOffset: CZ26_FEC_HEADER_TOTAL_BYTES,
        hasTrailingHeader: true,
        fecRepairedBytes: recoveredTail.repairedBytes,
      };
    }
  }

  // Fallback to front slots (handles both legacy contiguous 3-copy headers and
  // trailing-layout vaults whose EOF tail slot is missing or corrupted while the
  // two front copies remain intact).
  const recovered = recoverTripleSlot(probe, CZ26_FIXED_HEADER_BYTES);
  if (!recovered) return null;
  const h = recovered.payload;
  if (!isValidCz26FecHeaderBytes(h)) {
    return null;
  }
  return {
    header: h,
    headerEndOffset: CZ26_FEC_HEADER_TOTAL_BYTES,
    hasTrailingHeader: (h[7] & CZ26_FLAG_TRAILING_HEADER) !== 0,
    fecRepairedBytes: recovered.repairedBytes,
  };
}

function probeIndicatesCz26FecHeader(probe: Uint8Array, tailSlot?: Uint8Array): boolean {
  if (probe.length >= CZ26_FEC_HEADER_TOTAL_BYTES) {
    for (let copy = 0; copy < CZ26_HEADER_COPIES; copy++) {
      const start = copy * CZ26_HEADER_SLOT_BYTES;
      const slot = probe.subarray(start, start + CZ26_FIXED_HEADER_BYTES);
      if (isCz26Header(slot) && slot[4] === CZ26_VERSION && (slot[7] & CZ26_FLAG_FEC) !== 0) {
        return true;
      }
    }
  }
  if (tailSlot && tailSlot.length === CZ26_HEADER_SLOT_BYTES) {
    const slot = tailSlot.subarray(0, CZ26_FIXED_HEADER_BYTES);
    if (
      isCz26Header(slot) &&
      slot[4] === CZ26_VERSION &&
      (slot[7] & CZ26_FLAG_FEC) !== 0 &&
      (slot[7] & CZ26_FLAG_TRAILING_HEADER) !== 0
    ) {
      return true;
    }
  }
  return false;
}

function isLegacyCz25Prefix(probe: Uint8Array, totalSize?: number): boolean {
  if (isCz25StreamHeader(probe, totalSize)) return true;
  return probe.length >= 4 && TEXT_DECODER.decode(probe.subarray(0, 4)) === "CZ25";
}

function resolveCz26HeaderFromProbe(
  probe: Uint8Array,
  totalSize?: number,
  tailSlot?: Uint8Array,
): ResolvedCz26Header | null {
  const fecHeader = resolveCz26FecHeader(probe, tailSlot);
  if (fecHeader) {
    if (fecHeader.hasTrailingHeader && totalSize !== undefined) {
      fecHeader.expectedEndOffset = totalSize - CZ26_HEADER_SLOT_BYTES;
    }
    return fecHeader;
  }
  if (isLegacyCz25Prefix(probe, totalSize)) {
    return null;
  }
  if (probeIndicatesCz26FecHeader(probe, tailSlot)) {
    throw new EngineError(
      "CZ26 vault header is corrupted and Reed-Solomon FEC triple-slot recovery failed.",
      "vault",
    );
  }
  if (probe.length >= CZ26_FIXED_HEADER_BYTES && isCz26Header(probe)) {
    const flags = probe[7];
    const isFec = (flags & CZ26_FLAG_FEC) !== 0;
    if (!isFec) {
      return {
        header: new Uint8Array(probe.subarray(0, CZ26_FIXED_HEADER_BYTES)),
        headerEndOffset: CZ26_FIXED_HEADER_BYTES,
        hasTrailingHeader: false,
        fecRepairedBytes: 0,
      };
    }
  }
  return null;
}

export function isCz26OrRecoverableHeader(
  probe: Uint8Array,
  totalSize?: number,
  tailSlot?: Uint8Array,
): boolean {
  if (resolveCz26FecHeader(probe, tailSlot) !== null) return true;
  if (isCz26Header(probe)) return true;
  if (isLegacyCz25Prefix(probe, totalSize)) return false;
  return probeIndicatesCz26FecHeader(probe, tailSlot);
}

async function readTailHeaderSlot(input: Blob): Promise<Uint8Array | undefined> {
  if (input.size < CZ26_FEC_HEADER_TOTAL_BYTES + CZ26_HEADER_SLOT_BYTES) return undefined;
  return new Uint8Array(
    await input.slice(input.size - CZ26_HEADER_SLOT_BYTES, input.size).arrayBuffer(),
  );
}

async function tryRecoverCz26Header(
  input: Blob,
): Promise<ResolvedCz26Header> {
  const probeSize = Math.min(input.size, CZ26_FEC_HEADER_TOTAL_BYTES);
  const probe = new Uint8Array(await input.slice(0, probeSize).arrayBuffer());
  const tailSlot = await readTailHeaderSlot(input);
  const resolved = resolveCz26HeaderFromProbe(probe, input.size, tailSlot);
  if (!resolved) {
    throw new EngineError("Invalid file header: not a CompressZ CZ26 vault.", "vault");
  }
  return resolved;
}

async function decryptCz26Vault(
  input: Blob,
  passphrase: string,
  opts: {
    onProgress?: (ratio: number, status?: string) => void;
    sink?: (chunk: Uint8Array) => Promise<void>;
    onMetadataResolved?: (meta: VaultDecryptMetadata) => void;
    allowHighKdfCost?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<Blob> {
  throwIfVaultAborted(opts.signal);
  if (input.size < CZ26_FIXED_HEADER_BYTES + 16 + 9 + 16) {
    throw new Error("Invalid CZ26 vault: file is too small or truncated.");
  }
  await awaitCoreWasmWithAbort(opts.signal);
  throwIfVaultAborted(opts.signal);

  const { header, headerEndOffset, expectedEndOffset, fecRepairedBytes: headerRepaired } =
    await tryRecoverCz26Header(input);
  const bodyEndOffset = expectedEndOffset ?? input.size;
  throwIfVaultAborted(opts.signal);

  const version = header[4];
  if (version !== CZ26_VERSION) {
    throw new Error(`Unsupported CZ26 vault version ${version}.`);
  }

  const cipherByte = header[5];
  if (cipherByte !== CZ26_CIPHER_AES_GCM && cipherByte !== CZ26_CIPHER_XCHACHA20) {
    throw new Error(`Unsupported CZ26 cipher id ${cipherByte}.`);
  }
  const cipher: VaultCipher =
    cipherByte === CZ26_CIPHER_XCHACHA20 ? "xchacha20-poly1305" : "aes-256-gcm";
  const nonceLen = cipher === "xchacha20-poly1305" ? 24 : 12;

  const kdfId = header[6];
  if (kdfId !== CZ26_KDF_ARGON2ID) {
    throw new Error(`Unsupported CZ26 KDF id ${kdfId}.`);
  }

  const flags = header[7];
  if ((flags & ~CZ26_KNOWN_FLAGS_MASK) !== 0) {
    throw new Error("Unsupported CZ26 header flags.");
  }
  const anonymizedFilename = (flags & CZ26_FLAG_ANONYMIZE) !== 0;
  const fecEnabled = (flags & CZ26_FLAG_FEC) !== 0;
  const fecLevel = (flags & CZ26_FLAG_FEC_MASK) >>> CZ26_FLAG_FEC_SHIFT;
  const parityShardsCount = fecEnabled ? parityCountFromFecLevel(fecLevel) : 0;
  if (fecEnabled && parityShardsCount === 0) {
    throw new Error("Invalid CZ26 FEC configuration flags.");
  }

  const hdv = new DataView(header.buffer, header.byteOffset, CZ26_FIXED_HEADER_BYTES);
  const argon2Params: VaultArgon2Params = {
    t: hdv.getUint32(8, false),
    mKiB: hdv.getUint32(12, false),
    p: hdv.getUint32(16, false),
  };
  validateArgon2Params(argon2Params, Boolean(opts.allowHighKdfCost));

  const chunkSize = hdv.getUint32(20, false);
  if (chunkSize < MIN_VAULT_CHUNK_BYTES || chunkSize > MAX_VAULT_CHUNK_BYTES) {
    throw new Error("Invalid CZ26 chunk size.");
  }
  const salt = header.subarray(24, 56);
  const baseNonce = header.subarray(56, 80);
  const metaCipherLen = hdv.getUint32(80, false);
  if (metaCipherLen < 16 || metaCipherLen > MAX_META_CIPHER_BYTES) {
    throw new Error("Invalid CZ26 metadata envelope length.");
  }

  opts.onProgress?.(0.05, `Deriving 256-bit key (Argon2id ${Math.round(argon2Params.mKiB / 1024)} MiB)...`);
  const masterKey = await deriveMasterKeyArgon2id(
    passphrase,
    salt,
    argon2Params,
    Boolean(opts.allowHighKdfCost),
    opts.signal,
  );

  let fecRepairedBytes = headerRepaired;
  let fecRepairedStripes = headerRepaired > 0 ? 1 : 0;
  let offset = headerEndOffset;

  try {
    throwIfVaultAborted(opts.signal);
    let metaCipherBytes: Uint8Array;
    if (fecEnabled) {
      const stripeRes = await readAndDecodeFecStripe(
        input,
        offset,
        parityShardsCount,
        "CZ26 FEC metadata",
      );
      throwIfVaultAborted(opts.signal);
      metaCipherBytes = stripeRes.frameBytes;
      offset = stripeRes.nextOffset;
      fecRepairedBytes += stripeRes.repairedBytes;
      fecRepairedStripes += stripeRes.repairedStripes;
    } else {
      if (offset + metaCipherLen > input.size) {
        throw new Error("Decryption failed: truncated CZ26 metadata envelope.");
      }
      metaCipherBytes = new Uint8Array(
        await input.slice(offset, offset + metaCipherLen).arrayBuffer(),
      );
      throwIfVaultAborted(opts.signal);
      offset += metaCipherLen;
    }

    const { key: metaKey, nonce: metaNonce } = deriveSubkeyAndNonce(
      masterKey,
      baseNonce,
      TEXT_ENCODER.encode("compressz-cz26-meta-v1"),
      nonceLen,
    );
    let metaPlain: Uint8Array;
    try {
      metaPlain = await aeadDecrypt(cipher, metaKey, metaNonce, metaCipherBytes, header);
    } catch {
      throw new Error("Decryption failed: incorrect password or corrupted header/metadata.");
    } finally {
      metaKey.fill(0);
      metaNonce.fill(0);
    }

    let restoredName: string | undefined;
    let restoredMime: string | undefined;
    try {
      const parsed = JSON.parse(TEXT_DECODER.decode(metaPlain)) as {
        name?: unknown;
        type?: unknown;
      };
      restoredName = sanitizeRestoredFilename(parsed.name);
      if (typeof parsed.type === "string" && parsed.type) {
        restoredMime = parsed.type;
      }
    } catch {
      throw new Error("Decryption failed: corrupted vault metadata.");
    } finally {
      metaPlain.fill(0);
    }

    const collected: BlobPart[] = [];
    const emit = async (chunk: Uint8Array) => {
      throwIfVaultAborted(opts.signal);
      if (opts.sink) await opts.sink(new Uint8Array(chunk));
      else collected.push(new Uint8Array(chunk));
    };

    let chunkIndex = 0;
    let sawFinal = false;

    while (offset < bodyEndOffset) {
      throwIfVaultAborted(opts.signal);
      if (chunkIndex >= MAX_STREAM_FRAME_COUNT) {
        throw new Error("Decryption failed: vault stream exceeds maximum frame count.");
      }

      let frameHead: Uint8Array;
      let cipherBytes: Uint8Array;

      if (fecEnabled) {
        const stripeRes = await readAndDecodeFecStripe(
          input,
          offset,
          parityShardsCount,
          "FEC chunk",
        );
        throwIfVaultAborted(opts.signal);
        if (stripeRes.nextOffset > bodyEndOffset) {
          throw new Error("Decryption failed: truncated FEC chunk stripe.");
        }
        offset = stripeRes.nextOffset;
        fecRepairedBytes += stripeRes.repairedBytes;
        fecRepairedStripes += stripeRes.repairedStripes;

        if (stripeRes.frameBytes.length < 9 + 16) {
          throw new Error("Decryption failed: truncated FEC frame payload.");
        }
        frameHead = stripeRes.frameBytes.subarray(0, 9);
        cipherBytes = stripeRes.frameBytes.subarray(9);
      } else {
        if (offset + 9 > input.size) {
          throw new Error("Decryption failed: truncated encrypted chunk header.");
        }
        frameHead = new Uint8Array(await input.slice(offset, offset + 9).arrayBuffer());
        throwIfVaultAborted(opts.signal);
        offset += 9;
        const fdv = new DataView(frameHead.buffer);
        const cipherLen = fdv.getUint32(5, false);
        if (
          cipherLen < 16 ||
          offset + cipherLen > input.size ||
          cipherLen > MAX_STREAM_CIPHER_FRAME_BYTES
        ) {
          throw new Error("Decryption failed: corrupted encrypted chunk length.");
        }
        cipherBytes = new Uint8Array(
          await input.slice(offset, offset + cipherLen).arrayBuffer(),
        );
        throwIfVaultAborted(opts.signal);
        offset += cipherLen;
      }

      const fdv = new DataView(frameHead.buffer, frameHead.byteOffset, 9);
      const plainLen = fdv.getUint32(0, false);
      const isFinalFlag = frameHead[4];
      if (isFinalFlag !== 0 && isFinalFlag !== 1) {
        throw new Error("Decryption failed: invalid encrypted chunk flag.");
      }
      const cipherLen = fdv.getUint32(5, false);
      if (cipherBytes.length !== cipherLen) {
        throw new Error("Decryption failed: frame ciphertext length mismatch.");
      }

      const isFinal = isFinalFlag === 1;
      const { key: chunkKey, nonce: chunkNonce, aad } = deriveCz26ChunkParams(
        header,
        masterKey,
        baseNonce,
        nonceLen,
        chunkIndex,
        isFinal,
      );

      let plain: Uint8Array | null = null;
      try {
        try {
          plain = await aeadDecrypt(cipher, chunkKey, chunkNonce, cipherBytes, aad);
        } catch {
          throw new Error("Decryption failed: incorrect password or corrupted ciphertext.");
        }
        throwIfVaultAborted(opts.signal);

        if (plain.byteLength !== plainLen) {
          throw new Error("Decryption failed: chunk length mismatch.");
        }

        await emit(plain);
      } finally {
        chunkKey.fill(0);
        chunkNonce.fill(0);
        plain?.fill(0);
      }
      chunkIndex++;
      opts.onProgress?.(0.15 + (offset / input.size) * 0.85, `Decrypting & verifying (${Math.round((offset / input.size) * 100)}%)...`);

      if (isFinal) {
        sawFinal = true;
        if (offset !== bodyEndOffset) {
          throw new Error("Decryption failed: unexpected trailing data after final chunk.");
        }
        break;
      }
    }

    if (!sawFinal) {
      throw new Error("Decryption failed: encrypted vault was truncated before the final chunk.");
    }

    throwIfVaultAborted(opts.signal);
    opts.onProgress?.(1, "Decryption verified.");
    throwIfVaultAborted(opts.signal);
    opts.onMetadataResolved?.({
      format: "cz26",
      cipher,
      restoredName,
      restoredMime,
      anonymizedFilename,
      argon2Params,
      fecEnabled,
      fecRepairedBytes,
      fecRepairedStripes,
    });
    return new Blob(collected, { type: restoredMime || "application/octet-stream" });
  } finally {
    masterKey.fill(0);
  }
}

/**
 * Unified Vault decryption supporting CZ26 (v1) and legacy CZ25 / CZ25S formats.
 */
export async function decryptVault(
  input: Blob,
  passphrase: string,
  opts: {
    onProgress?: (ratio: number, status?: string) => void;
    sink?: (chunk: Uint8Array) => Promise<void>;
    forceLegacy?: boolean;
    onMetadataResolved?: (meta: VaultDecryptMetadata) => void;
    allowHighKdfCost?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<Blob> {
  throwIfVaultAborted(opts.signal);
  if (!passphrase) {
    throw new Error("Password cannot be empty.");
  }
  if (input.size < 4) {
    throw new Error("Invalid encrypted payload: file is too small or truncated.");
  }

  const probeLen = Math.min(input.size, CZ26_FEC_HEADER_TOTAL_BYTES);
  const head = new Uint8Array(await input.slice(0, probeLen).arrayBuffer());
  const tailSlot = await readTailHeaderSlot(input);
  throwIfVaultAborted(opts.signal);

  if (!opts.forceLegacy) {
    const resolvedHeader = resolveCz26HeaderFromProbe(head, input.size, tailSlot);
    if (isCz26Header(head) || resolvedHeader !== null) {
      return await decryptCz26Vault(input, passphrase, opts);
    }
  }

  let legacyFmt: "cz25s" | "cz25" = "cz25";
  const out = await decryptStreamAesGcm(input, passphrase, {
    forceLegacy: opts.forceLegacy,
    sink: opts.sink,
    signal: opts.signal,
    onProgress: (r) => opts.onProgress?.(r),
    onFormatResolved: (fmt) => {
      legacyFmt = fmt;
    },
  });
  throwIfVaultAborted(opts.signal);
  opts.onMetadataResolved?.({
    format: legacyFmt,
    cipher: "aes-256-gcm",
    anonymizedFilename: false,
    fecEnabled: false,
    fecRepairedBytes: 0,
    fecRepairedStripes: 0,
  });
  return out;
}
