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
import { computeCrc32 } from "./wasmMath";
import { rsEncodeGf8, rsDecodeGf8 } from "./reedSolomon";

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
  const rawChunkSize = opts.chunkSize ?? DEFAULT_VAULT_CHUNK_BYTES;
  if (typeof rawChunkSize !== "number" || !Number.isFinite(rawChunkSize)) {
    throw new Error("Invalid vault chunk size: must be a finite number.");
  }
  const chunkSize = Math.min(
    MAX_VAULT_CHUNK_BYTES,
    Math.max(MIN_VAULT_CHUNK_BYTES, Math.floor(rawChunkSize)),
  );
  const total = input.size;
  const frameCount = total === 0 ? 1 : Math.ceil(total / chunkSize);
  if (frameCount > MAX_STREAM_FRAME_COUNT) {
    throw new Error("Input exceeds maximum CZ25S stream frame count.");
  }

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
    const frameHead = new Uint8Array(9);
    const dv = new DataView(frameHead.buffer);
    dv.setUint32(0, plain.byteLength >>> 0, false);
    frameHead[4] = isFinal ? 1 : 0;
    dv.setUint32(5, cipherBytes.byteLength >>> 0, false);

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

async function decryptLegacyBlob(
  input: Blob,
  passphrase: string,
  opts: {
    onProgress?: (ratio: number) => void;
    sink?: (chunk: Uint8Array) => Promise<void>;
    onFormatResolved?: (format: "cz25s" | "cz25") => void;
  },
  allowSinkWrite = true,
): Promise<Blob> {
  const full = new Uint8Array(await input.arrayBuffer());
  const plain = await decryptFileAesGcm(full, passphrase);
  if (opts.sink && allowSinkWrite) {
    await opts.sink(plain);
    opts.onProgress?.(1);
    opts.onFormatResolved?.("cz25");
    return new Blob([], { type: "application/octet-stream" });
  }
  opts.onProgress?.(1);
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
  } = {},
): Promise<Blob> {
  if (!passphrase) {
    throw new Error("Password cannot be empty.");
  }
  if (input.size < 4) {
    throw new Error("Invalid encrypted payload: file is too small or truncated.");
  }

  const headBytes = new Uint8Array(await input.slice(0, Math.min(8, input.size)).arrayBuffer());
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
    const version = header[5];
    if (version !== 1) {
      throw new Error(`Unsupported CZ25S stream version ${version}.`);
    }
    const salt = header.subarray(8, 24);
    const baseIv = header.subarray(24, 36);
    const key = await deriveLegacyAes256Key(passphrase, salt, "decrypt");

    const collected: BlobPart[] = [];
    const emit = async (chunk: Uint8Array) => {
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
      if (chunkIndex >= MAX_STREAM_FRAME_COUNT) {
        throw new Error("Decryption failed: encrypted stream exceeds maximum frame count.");
      }
      if (offset + 9 > input.size) {
        throw new Error("Decryption failed: truncated encrypted chunk header.");
      }
      const frameHead = new Uint8Array(await input.slice(offset, offset + 9).arrayBuffer());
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

    try {
      opts.onProgress?.(1);
    } catch (err) {
      outputCallbackFailed = true;
      throw err;
    }
    opts.onFormatResolved?.("cz25s");
    return new Blob(collected, { type: "application/octet-stream" });
  } catch (streamErr) {
    const canAutoFallbackLegacy =
      provisionalStream &&
      headMagic === "CZ25" &&
      input.size <= MAX_AUTO_LEGACY_COLLISION_BYTES &&
      authenticatedFrameCount === 0 &&
      !streamWroteToSink &&
      !outputCallbackFailed;
    if (canAutoFallbackLegacy) {
      try {
        return await decryptLegacyBlob(input, passphrase, opts, true);
      } catch {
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
const CZ26_FIXED_HEADER_BYTES = 84;
const CZ26_HEADER_SLOT_BYTES = CZ26_FIXED_HEADER_BYTES + 4; // 88 bytes (header + CRC32)
const CZ26_HEADER_COPIES = 3;
const CZ26_FEC_HEADER_TOTAL_BYTES = CZ26_HEADER_SLOT_BYTES * CZ26_HEADER_COPIES; // 264 bytes

const CZ26_FEC_DATA_SHARDS = 20;
const CZ26_STRIPE_META_BYTES = 12; // uint32 rawLen + uint32 shardLen + uint32 crc32
const CZ26_STRIPE_HEADER_TOTAL_BYTES = CZ26_STRIPE_META_BYTES * 3; // 36 bytes

const MAX_ARGON2_T = 32;
const MIN_ARGON2_M_KIB = 256;
const MAX_ARGON2_M_KIB = 262_144; // 256 MiB DoS cap
const MAX_ARGON2_P = 8;
const MAX_META_CIPHER_BYTES = 65_536;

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

function validateArgon2Params(params: VaultArgon2Params): void {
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
    throw new Error(
      `Unsupported or unsafe Argon2id parameters (t=${params.t}, m=${params.mKiB} KiB, p=${params.p}).`,
    );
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
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

async function deriveMasterKeyArgon2id(
  passphrase: string,
  salt: Uint8Array,
  params: VaultArgon2Params,
): Promise<Uint8Array> {
  validateArgon2Params(params);
  return await argon2idAsync(TEXT_ENCODER.encode(passphrase), salt, {
    t: params.t,
    m: params.mKiB,
    p: params.p,
    dkLen: 32,
    asyncTick: 10,
  });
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

async function aeadEncrypt(
  cipher: VaultCipher,
  keyBytes: Uint8Array,
  nonce: Uint8Array,
  plain: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  if (cipher === "xchacha20-poly1305") {
    return xchacha20poly1305(keyBytes, nonce, aad).encrypt(plain);
  }
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes as BufferSource,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const buf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce as BufferSource, additionalData: aad as BufferSource },
    cryptoKey,
    plain as BufferSource,
  );
  return new Uint8Array(buf);
}

async function aeadDecrypt(
  cipher: VaultCipher,
  keyBytes: Uint8Array,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  if (cipher === "xchacha20-poly1305") {
    return xchacha20poly1305(keyBytes, nonce, aad).decrypt(ciphertext);
  }
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes as BufferSource,
    { name: "AES-GCM" },
    false,
    ["decrypt"],
  );
  const buf = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: nonce as BufferSource, additionalData: aad as BufferSource },
    cryptoKey,
    ciphertext as BufferSource,
  );
  return new Uint8Array(buf);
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
    const assembled = new Uint8Array(rawLen);
    let pos = 0;
    for (let i = 0; i < CZ26_FEC_DATA_SHARDS && pos < rawLen; i++) {
      const take = Math.min(shardLen, rawLen - pos);
      assembled.set(shards[i].subarray(0, take), pos);
      pos += take;
    }
    return { frameBytes: assembled, repairedBytes: 0, repairedStripes: 0 };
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

  const assembled = new Uint8Array(rawLen);
  let pos = 0;
  for (let i = 0; i < CZ26_FEC_DATA_SHARDS && pos < rawLen; i++) {
    const take = Math.min(shardLen, rawLen - pos);
    assembled.set(recoveredShards[i].subarray(0, take), pos);
    pos += take;
  }

  return {
    frameBytes: assembled,
    repairedBytes: Math.max(1, repairedBytes),
    repairedStripes: 1,
  };
}

/**
 * Encrypt a file/Blob into the CZ26 v1 format using Argon2id + HKDF-SHA512 +
 * AES-256-GCM or XChaCha20-Poly1305, optional anonymized filename metadata, and
 * optional embedded Reed-Solomon GF(2^8) Forward Error Correction.
 */
export async function encryptVaultV2(
  input: Blob,
  passphrase: string,
  opts: VaultEncryptOptions = {},
): Promise<Blob> {
  if (!passphrase) {
    throw new Error("Password cannot be empty.");
  }

  const cipher: VaultCipher = opts.cipher ?? "aes-256-gcm";
  const cipherId = cipher === "xchacha20-poly1305" ? CZ26_CIPHER_XCHACHA20 : CZ26_CIPHER_AES_GCM;
  const nonceLen = cipher === "xchacha20-poly1305" ? 24 : 12;

  const rawChunkSize = opts.chunkSize ?? DEFAULT_VAULT_CHUNK_BYTES;
  if (typeof rawChunkSize !== "number" || !Number.isFinite(rawChunkSize)) {
    throw new Error("Invalid vault chunk size: must be a finite number.");
  }
  const chunkSize = Math.min(
    MAX_VAULT_CHUNK_BYTES,
    Math.max(MIN_VAULT_CHUNK_BYTES, Math.floor(rawChunkSize)),
  );

  const total = input.size;
  const frameCount = total === 0 ? 1 : Math.ceil(total / chunkSize);
  if (frameCount > MAX_STREAM_FRAME_COUNT) {
    throw new Error("Input exceeds maximum CZ26 stream frame count.");
  }

  const argon2Params = opts.argon2Params ?? resolveDefaultVaultArgon2Params();
  validateArgon2Params(argon2Params);

  const fecRedundancyPct: VaultFecRedundancy = opts.fecRedundancyPct ?? 0;
  const fecLevel = fecLevelFromPct(fecRedundancyPct);
  const parityShardsCount = parityCountFromFecLevel(fecLevel);
  const fecEnabled = parityShardsCount > 0;

  let flags = 0;
  if (opts.anonymizeFilename) flags |= CZ26_FLAG_ANONYMIZE;
  if (fecEnabled) flags |= CZ26_FLAG_FEC | (fecLevel << CZ26_FLAG_FEC_SHIFT);

  const salt = crypto.getRandomValues(new Uint8Array(32));
  const baseNonce = crypto.getRandomValues(new Uint8Array(24));

  opts.onProgress?.(0.05, `Deriving 256-bit key (Argon2id ${Math.round(argon2Params.mKiB / 1024)} MiB)...`);
  const masterKey = await deriveMasterKeyArgon2id(passphrase, salt, argon2Params);

  const metaJson = JSON.stringify({
    name: sanitizeRestoredFilename(opts.originalName),
    type: typeof opts.originalMime === "string" && opts.originalMime ? opts.originalMime : undefined,
    anonymized: Boolean(opts.anonymizeFilename),
  });
  const metaPlain = TEXT_ENCODER.encode(metaJson);

  // Build 84-byte fixed header; fill metaCipherLen after encrypting metadata with header[0..80] or fixed length
  const metaCipherLen = metaPlain.length + 16;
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

  const { key: metaKey, nonce: metaNonce } = deriveSubkeyAndNonce(
    masterKey,
    baseNonce,
    TEXT_ENCODER.encode("compressz-cz26-meta-v1"),
    nonceLen,
  );
  const metaCiphertext = await aeadEncrypt(cipher, metaKey, metaNonce, metaPlain, header);

  const collected: BlobPart[] = [];
  const emit = async (chunk: Uint8Array) => {
    if (opts.sink) await opts.sink(chunk);
    else collected.push(new Uint8Array(chunk));
  };

  if (fecEnabled) {
    const headerSlot = wrapWithCrc32Slot(header);
    await emit(headerSlot);
    await emit(headerSlot);
    await emit(headerSlot);
    await emit(encodeFecStripe(metaCiphertext, parityShardsCount));
  } else {
    await emit(header);
    await emit(metaCiphertext);
  }

  let offset = 0;
  let chunkIndex = 0;

  do {
    const end = Math.min(total, offset + chunkSize);
    const isFinal = end >= total;
    const plain = new Uint8Array(await input.slice(offset, end).arrayBuffer());
    const info = concatU8(TEXT_ENCODER.encode("compressz-cz26-chunk-v1:"), buildUint32BE(chunkIndex));
    const { key: chunkKey, nonce: chunkNonce } = deriveSubkeyAndNonce(
      masterKey,
      baseNonce,
      info,
      nonceLen,
    );
    const aad = concatU8(header, buildUint32BE(chunkIndex), new Uint8Array([isFinal ? 1 : 0]));
    const cipherBytes = await aeadEncrypt(cipher, chunkKey, chunkNonce, plain, aad);

    const frameHead = new Uint8Array(9);
    const fdv = new DataView(frameHead.buffer);
    fdv.setUint32(0, plain.byteLength >>> 0, false);
    frameHead[4] = isFinal ? 1 : 0;
    fdv.setUint32(5, cipherBytes.byteLength >>> 0, false);

    if (fecEnabled) {
      const fullFrame = concatU8(frameHead, cipherBytes);
      await emit(encodeFecStripe(fullFrame, parityShardsCount));
    } else {
      await emit(frameHead);
      await emit(cipherBytes);
    }

    offset = end;
    chunkIndex++;
    if (total > 0) {
      opts.onProgress?.(0.15 + (offset / total) * 0.85, `Encrypting chunks (${Math.round((offset / total) * 100)}%)...`);
    }
  } while (offset < total);

  masterKey.fill(0);
  opts.onProgress?.(1, "Vault encrypted.");
  return new Blob(collected, { type: "application/octet-stream" });
}

async function tryRecoverCz26Header(
  input: Blob,
): Promise<{ header: Uint8Array; headerEndOffset: number; fecRepairedBytes: number }> {
  const probeSize = Math.min(input.size, CZ26_FEC_HEADER_TOTAL_BYTES);
  const probe = new Uint8Array(await input.slice(0, probeSize).arrayBuffer());

  if (probe.length >= CZ26_FEC_HEADER_TOTAL_BYTES) {
    const recovered = recoverTripleSlot(probe, CZ26_FIXED_HEADER_BYTES);
    if (
      recovered &&
      isCz26Header(recovered.payload) &&
      recovered.payload[4] === CZ26_VERSION &&
      (recovered.payload[7] & CZ26_FLAG_FEC) !== 0
    ) {
      return {
        header: recovered.payload,
        headerEndOffset: CZ26_FEC_HEADER_TOTAL_BYTES,
        fecRepairedBytes: recovered.repairedBytes,
      };
    }
  }

  if (probe.length < CZ26_FIXED_HEADER_BYTES || !isCz26Header(probe)) {
    throw new Error("Invalid file header: not a CompressZ CZ26 vault.");
  }

  const header = probe.subarray(0, CZ26_FIXED_HEADER_BYTES);
  return {
    header: new Uint8Array(header),
    headerEndOffset: CZ26_FIXED_HEADER_BYTES,
    fecRepairedBytes: 0,
  };
}

async function decryptCz26Vault(
  input: Blob,
  passphrase: string,
  opts: {
    onProgress?: (ratio: number, status?: string) => void;
    sink?: (chunk: Uint8Array) => Promise<void>;
    onMetadataResolved?: (meta: VaultDecryptMetadata) => void;
  } = {},
): Promise<Blob> {
  if (input.size < CZ26_FIXED_HEADER_BYTES + 16 + 9 + 16) {
    throw new Error("Invalid CZ26 vault: file is too small or truncated.");
  }

  const { header, headerEndOffset, fecRepairedBytes: headerRepaired } =
    await tryRecoverCz26Header(input);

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
  if ((flags & ~0x0f) !== 0) {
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
  validateArgon2Params(argon2Params);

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
  const masterKey = await deriveMasterKeyArgon2id(passphrase, salt, argon2Params);

  let fecRepairedBytes = headerRepaired;
  let fecRepairedStripes = headerRepaired > 0 ? 1 : 0;
  let offset = headerEndOffset;

  try {
    let metaCipherBytes: Uint8Array;
    if (fecEnabled) {
      if (offset + CZ26_STRIPE_HEADER_TOTAL_BYTES > input.size) {
        throw new Error("Decryption failed: truncated CZ26 FEC metadata descriptor.");
      }
      const descBytes = new Uint8Array(
        await input.slice(offset, offset + CZ26_STRIPE_HEADER_TOTAL_BYTES).arrayBuffer(),
      );
      offset += CZ26_STRIPE_HEADER_TOTAL_BYTES;
      const desc = decodeFecStripePrefix(descBytes);
      fecRepairedBytes += desc.repairedBytes;
      if (desc.repairedBytes > 0) fecRepairedStripes++;

      const totalShards = CZ26_FEC_DATA_SHARDS + parityShardsCount;
      const bodyLen = totalShards * desc.shardLen + totalShards * 32;
      if (offset + bodyLen > input.size) {
        throw new Error("Decryption failed: truncated CZ26 FEC metadata stripe.");
      }
      const bodyBytes = new Uint8Array(
        await input.slice(offset, offset + bodyLen).arrayBuffer(),
      );
      offset += bodyLen;
      const stripeRes = decodeFecStripeBody(bodyBytes, desc.rawLen, desc.shardLen, parityShardsCount);
      metaCipherBytes = stripeRes.frameBytes;
      fecRepairedBytes += stripeRes.repairedBytes;
      fecRepairedStripes += stripeRes.repairedStripes;
    } else {
      if (offset + metaCipherLen > input.size) {
        throw new Error("Decryption failed: truncated CZ26 metadata envelope.");
      }
      metaCipherBytes = new Uint8Array(
        await input.slice(offset, offset + metaCipherLen).arrayBuffer(),
      );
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
    }

    const collected: BlobPart[] = [];
    const emit = async (chunk: Uint8Array) => {
      if (opts.sink) await opts.sink(chunk);
      else collected.push(new Uint8Array(chunk));
    };

    let chunkIndex = 0;
    let sawFinal = false;

    while (offset < input.size) {
      if (chunkIndex >= MAX_STREAM_FRAME_COUNT) {
        throw new Error("Decryption failed: vault stream exceeds maximum frame count.");
      }

      let frameHead: Uint8Array;
      let cipherBytes: Uint8Array;

      if (fecEnabled) {
        if (offset + CZ26_STRIPE_HEADER_TOTAL_BYTES > input.size) {
          throw new Error("Decryption failed: truncated FEC chunk descriptor.");
        }
        const descBytes = new Uint8Array(
          await input.slice(offset, offset + CZ26_STRIPE_HEADER_TOTAL_BYTES).arrayBuffer(),
        );
        offset += CZ26_STRIPE_HEADER_TOTAL_BYTES;
        const desc = decodeFecStripePrefix(descBytes);
        fecRepairedBytes += desc.repairedBytes;
        if (desc.repairedBytes > 0) fecRepairedStripes++;

        const totalShards = CZ26_FEC_DATA_SHARDS + parityShardsCount;
        const bodyLen = totalShards * desc.shardLen + totalShards * 32;
        if (offset + bodyLen > input.size) {
          throw new Error("Decryption failed: truncated FEC chunk stripe.");
        }
        const bodyBytes = new Uint8Array(
          await input.slice(offset, offset + bodyLen).arrayBuffer(),
        );
        offset += bodyLen;
        const stripeRes = decodeFecStripeBody(
          bodyBytes,
          desc.rawLen,
          desc.shardLen,
          parityShardsCount,
        );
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
      const info = concatU8(TEXT_ENCODER.encode("compressz-cz26-chunk-v1:"), buildUint32BE(chunkIndex));
      const { key: chunkKey, nonce: chunkNonce } = deriveSubkeyAndNonce(
        masterKey,
        baseNonce,
        info,
        nonceLen,
      );
      const aad = concatU8(header, buildUint32BE(chunkIndex), new Uint8Array([isFinal ? 1 : 0]));

      let plain: Uint8Array;
      try {
        plain = await aeadDecrypt(cipher, chunkKey, chunkNonce, cipherBytes, aad);
      } catch {
        throw new Error("Decryption failed: incorrect password or corrupted ciphertext.");
      }

      if (plain.byteLength !== plainLen) {
        throw new Error("Decryption failed: chunk length mismatch.");
      }

      await emit(plain);
      chunkIndex++;
      opts.onProgress?.(0.15 + (offset / input.size) * 0.85, `Decrypting & verifying (${Math.round((offset / input.size) * 100)}%)...`);

      if (isFinal) {
        sawFinal = true;
        if (offset !== input.size) {
          throw new Error("Decryption failed: unexpected trailing data after final chunk.");
        }
        break;
      }
    }

    if (!sawFinal) {
      throw new Error("Decryption failed: encrypted vault was truncated before the final chunk.");
    }

    opts.onProgress?.(1, "Decryption verified.");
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
  } = {},
): Promise<Blob> {
  if (!passphrase) {
    throw new Error("Password cannot be empty.");
  }
  if (input.size < 4) {
    throw new Error("Invalid encrypted payload: file is too small or truncated.");
  }

  const probeLen = Math.min(input.size, CZ26_FEC_HEADER_TOTAL_BYTES);
  const head = new Uint8Array(await input.slice(0, probeLen).arrayBuffer());

  // Check if CZ26 (including damaged slot 0 where backup slot 1 or 2 carries CZ26 magic)
  const isCz26Backup =
    head.length >= CZ26_FEC_HEADER_TOTAL_BYTES &&
    (isCz26Header(head.subarray(CZ26_HEADER_SLOT_BYTES, CZ26_HEADER_SLOT_BYTES + 4)) ||
      isCz26Header(head.subarray(CZ26_HEADER_SLOT_BYTES * 2, CZ26_HEADER_SLOT_BYTES * 2 + 4)));

  if (!opts.forceLegacy && (isCz26Header(head) || isCz26Backup)) {
    return await decryptCz26Vault(input, passphrase, opts);
  }

  let legacyFmt: "cz25s" | "cz25" = "cz25";
  const out = await decryptStreamAesGcm(input, passphrase, {
    forceLegacy: opts.forceLegacy,
    sink: opts.sink,
    onProgress: (r) => opts.onProgress?.(r),
    onFormatResolved: (fmt) => {
      legacyFmt = fmt;
    },
  });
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
