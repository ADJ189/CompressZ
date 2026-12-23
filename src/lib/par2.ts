/**
 * par2.ts — Cleanroom Apache-2.0 PAR2 (Parity Archive Volume Set 2.0) engine.
 *
 * Implements standard PAR2 packet framing (`PAR2\0PKT`), FileDesc / IFSC / Main /
 * RecvSlic / Creator packets, per-slice MD5 + IEEE CRC-32 verification (reusing
 * `computeCrc32` from wasmMath.ts), and GF(2^16) Reed-Solomon repair.
 *
 * Note: MD5 is used strictly to satisfy the public PAR2 binary specification for
 * packet identifiers and slice matching — never for passwords or security.
 */

import { concatUint8Arrays } from "./bytes";
import { computeCrc32 } from "./wasmMath";
import {
  getCoreWasm,
  md5CoreWasmSync,
  par2AccumulateRecoveryWasm,
} from "./wasm/coreWasm";
import {
  generatePar2Bases,
  gf16MulAddSlice,
  gf16Pow,
  rsRecoverGf16,
  selectIndependentPar2Rows,
} from "./reedSolomon";

const PAR2_MAGIC = new TextEncoder().encode("PAR2\0PKT");
const PKT_TYPE_MAIN = "PAR 2.0\0Main\0\0\0\0";
const PKT_TYPE_FILEDESC = "PAR 2.0\0FileDesc";
const PKT_TYPE_IFSC = "PAR 2.0\0IFSC\0\0\0\0";
const PKT_TYPE_RECVSLIC = "PAR 2.0\0RecvSlic";
const PKT_TYPE_CREATOR = "PAR 2.0\0Creator\0";

export type Par2RedundancyPct = 5 | 10 | 20;

export interface Par2InputFile {
  name: string;
  data: Uint8Array;
}

export interface Par2CreateOptions {
  redundancyPct?: Par2RedundancyPct;
  blockSize?: number;
  onProgress?: (ratio: number, message: string) => void;
  signal?: AbortSignal;
}

export interface Par2CreateResult {
  indexPar2: Uint8Array;
  volumePar2: Uint8Array;
  combinedPar2: Uint8Array;
  sliceSize: number;
  dataSliceCount: number;
  recoverySliceCount: number;
  setIdHex: string;
}

export interface Par2ParsedPacket {
  type: "Main" | "FileDesc" | "IFSC" | "RecvSlic" | "Creator" | "Unknown";
  typeRaw: string;
  setId: Uint8Array;
  body: Uint8Array;
}

export interface Par2FileVerification {
  name: string;
  expectedLength: number;
  actualLength: number;
  status: "intact" | "damaged" | "missing";
  totalSlices: number;
  intactSlices: number;
  damagedSlices: number[];
  needsTruncation?: boolean;
}

export interface Par2VerifyReport {
  setIdHex: string;
  sliceSize: number;
  totalDataSlices: number;
  availableRecoverySlices: number;
  missingOrDamagedSlices: number;
  canRepair: boolean;
  files: Par2FileVerification[];
}

export interface Par2RepairedFile {
  name: string;
  data: Uint8Array;
  repairedSlices: number;
  action?: "intact" | "repaired" | "recreated" | "truncated";
}

const MAX_PAR2_PACKETS = 100_000;
const MAX_PAR2_SLICE_SIZE = 16 * 1024 * 1024;
const MAX_PAR2_SLICES = 32_768;
const MAX_PAR2_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_PAR2_MATRIX_WORKSPACE_BYTES = 64 * 1024 * 1024;

// ── Cleanroom RFC 1321 MD5 (PAR2 packet/slice spec requirement only) ────────

const MD5_SHIFTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K = (() => {
  const k = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    k[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  }
  return k;
})();

export function md5(input: Uint8Array): Uint8Array {
  // Enforce safe bit-length bound and process blocks incrementally to avoid
  // signed 32-bit shift overflow and full-input padding copies near 2 GiB.
  if (input.length > Math.floor(Number.MAX_SAFE_INTEGER / 8)) {
    throw new Error("Input exceeds maximum safe MD5 byte length.");
  }
  const wasmDigest = md5CoreWasmSync(input);
  if (wasmDigest) return wasmDigest;

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const m = new Uint32Array(16);

  const processBlock = (dv: DataView, offset: number) => {
    for (let j = 0; j < 16; j++) {
      m[j] = dv.getUint32(offset + j * 4, true);
    }

    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) & 15;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) & 15;
      }

      const temp = d;
      d = c;
      c = b;
      const sum = (a + f + MD5_K[i] + m[g]) >>> 0;
      const s = MD5_SHIFTS[i];
      const rot = ((sum << s) | (sum >>> (32 - s))) >>> 0;
      b = (b + rot) >>> 0;
      a = temp;
    }

    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  };

  const len = input.length;
  const fullBlocksEnd = len - (len % 64);
  if (fullBlocksEnd > 0) {
    const inputDv = new DataView(input.buffer, input.byteOffset, fullBlocksEnd);
    for (let offset = 0; offset < fullBlocksEnd; offset += 64) {
      processBlock(inputDv, offset);
    }
  }

  const rem = len - fullBlocksEnd;
  const tail = new Uint8Array(rem < 56 ? 64 : 128);
  tail.set(input.subarray(fullBlocksEnd), 0);
  tail[rem] = 0x80;
  const bitLen = len * 8;
  const tailDv = new DataView(tail.buffer);
  tailDv.setUint32(tail.length - 8, bitLen >>> 0, true);
  tailDv.setUint32(tail.length - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);
  for (let offset = 0; offset < tail.length; offset += 64) {
    processBlock(tailDv, offset);
  }

  const out = new Uint8Array(16);
  const outDv = new DataView(out.buffer);
  outDv.setUint32(0, a0, true);
  outDv.setUint32(4, b0, true);
  outDv.setUint32(8, c0, true);
  outDv.setUint32(12, d0, true);
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function padTo4(len: number): number {
  return (len + 3) & ~3;
}

function readUint64LE(dv: DataView, offset: number): number {
  const lo = dv.getUint32(offset, true);
  const hi = dv.getUint32(offset + 4, true);
  if (hi > 0x1fffff) {
    throw new Error("PAR2 field exceeds safe 53-bit integer range.");
  }
  return hi * 0x100000000 + lo;
}

function writeUint64LE(dv: DataView, offset: number, val: number): void {
  const hi = Math.floor(val / 0x100000000);
  const lo = val >>> 0;
  dv.setUint32(offset, lo, true);
  dv.setUint32(offset + 4, hi >>> 0, true);
}

function buildPacket(typeStr: string, setId: Uint8Array, body: Uint8Array): Uint8Array {
  const paddedBodyLen = padTo4(body.length);
  const totalLen = 64 + paddedBodyLen;
  const pkt = new Uint8Array(totalLen);
  const dv = new DataView(pkt.buffer);

  pkt.set(PAR2_MAGIC, 0);
  writeUint64LE(dv, 8, totalLen);
  pkt.set(setId, 32);
  pkt.set(new TextEncoder().encode(typeStr).subarray(0, 16), 48);
  pkt.set(body, 64);

  // Packet Hash = MD5 of bytes [32 .. totalLen)
  const hash = md5(pkt.subarray(32));
  pkt.set(hash, 16);
  return pkt;
}

function concatArrays(parts: Uint8Array[]): Uint8Array {
  return concatUint8Arrays(parts);
}

function sanitizePar2Filename(raw: string): string {
  let prev = raw;
  for (;;) {
    let next = prev.replace(/^[a-zA-Z]:[\\/]/, "").replace(/^[\\/]+/, "");
    next = next
      .split(/[\\/]/)
      .filter((p) => p !== ".." && p !== "." && p.length > 0)
      .join("/");
    if (next === prev) {
      return next || "file";
    }
    prev = next;
  }
}

function chooseSliceSize(totalBytes: number, requestedBlockSize?: number): number {
  if (requestedBlockSize !== undefined) {
    if (
      !Number.isFinite(requestedBlockSize) ||
      requestedBlockSize < 64 ||
      requestedBlockSize > MAX_PAR2_SLICE_SIZE ||
      requestedBlockSize % 4 !== 0
    ) {
      throw new Error("PAR2 block size must be a multiple of 4 between 64 B and 16 MiB.");
    }
    return requestedBlockSize;
  }
  // Target ~64..512 slices across the payload, always a multiple of 4 bytes (minimum 256 B)
  const raw = Math.max(256, Math.ceil(totalBytes / 64));
  const aligned = padTo4(raw);
  return Math.min(MAX_PAR2_SLICE_SIZE, aligned);
}

function sliceFile(data: Uint8Array, sliceSize: number): Uint8Array[] {
  if (data.length === 0) return [];
  const count = Math.ceil(data.length / sliceSize);
  const slices: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const start = i * sliceSize;
    const end = Math.min(data.length, start + sliceSize);
    const slice = new Uint8Array(sliceSize);
    slice.set(data.subarray(start, end), 0);
    slices.push(slice);
  }
  return slices;
}

function compareFileIdsLE(a: Uint8Array, b: Uint8Array): number {
  for (let i = 15; i >= 0; i--) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/**
 * Create PAR2 index + recovery parity packets for one or more files.
 */
export async function createPar2(
  files: Par2InputFile[],
  opts: Par2CreateOptions = {},
): Promise<Par2CreateResult> {
  if (files.length === 0) {
    throw new Error("Cannot create PAR2 parity: no input files provided.");
  }
  await getCoreWasm();
  const redundancyPct = opts.redundancyPct ?? 10;
  if (!Number.isFinite(redundancyPct) || redundancyPct <= 0 || redundancyPct > 100) {
    throw new Error(`Invalid PAR2 redundancy percentage: ${redundancyPct}. Must be between 1 and 100.`);
  }
  const totalBytes = files.reduce((sum, f) => sum + f.data.length, 0);
  const sliceSize = chooseSliceSize(totalBytes, opts.blockSize);

  const seenNames = new Set<string>();
  let plannedSliceCount = 0;
  for (const f of files) {
    const cleanName = sanitizePar2Filename(f.name);
    if (seenNames.has(cleanName)) {
      throw new Error(`Duplicate PAR2 protected filename after path sanitization: "${cleanName}".`);
    }
    seenNames.add(cleanName);
    if (f.data.length > 0) {
      plannedSliceCount += Math.ceil(f.data.length / sliceSize);
    }
  }
  if (plannedSliceCount === 0) {
    throw new Error("Cannot create PAR2 parity for empty zero-byte files.");
  }
  if (plannedSliceCount > MAX_PAR2_SLICES) {
    throw new Error(`Input exceeds PAR2 maximum of ${MAX_PAR2_SLICES} slices.`);
  }
  if (plannedSliceCount * sliceSize > MAX_PAR2_TOTAL_BYTES) {
    throw new Error(
      `Input exceeds PAR2 maximum padded allocation of ${Math.round(MAX_PAR2_TOTAL_BYTES / (1024 * 1024))} MiB.`,
    );
  }

  const fileDescriptors: Array<{
    name: string;
    data: Uint8Array;
    fileId: Uint8Array;
    md5Full: Uint8Array;
    md5Head16k: Uint8Array;
    slices: Uint8Array[];
  }> = [];

  let dataSliceCount = 0;
  for (const f of files) {
    const cleanName = sanitizePar2Filename(f.name);
    const md5Full = md5(f.data);
    const md5Head16k = md5(f.data.subarray(0, Math.min(16384, f.data.length)));
    const nameBytes = new TextEncoder().encode(cleanName);

    // FileID = MD5(md5Head16k || uint64LE(length) || nameBytes)
    const idBuf = new Uint8Array(16 + 8 + nameBytes.length);
    idBuf.set(md5Head16k, 0);
    writeUint64LE(new DataView(idBuf.buffer), 16, f.data.length);
    idBuf.set(nameBytes, 24);
    const fileId = md5(idBuf);

    const slices = sliceFile(f.data, sliceSize);
    dataSliceCount += slices.length;
    fileDescriptors.push({
      name: cleanName,
      data: f.data,
      fileId,
      md5Full,
      md5Head16k,
      slices,
    });
  }

  // Sort file descriptors once by FileID (16-byte little-endian integer order per PAR2 Main spec)
  // so Main, FileDesc/IFSC index, allDataSlices, and repair share the exact same sequence.
  fileDescriptors.sort((a, b) => compareFileIdsLE(a.fileId, b.fileId));
  const sortedFileIds = fileDescriptors.map((fd) => fd.fileId);

  // Main body: sliceSize(8) + recoverableFileCount(4) + fileIds(16*N)
  const mainBody = new Uint8Array(12 + sortedFileIds.length * 16);
  const mainDv = new DataView(mainBody.buffer);
  writeUint64LE(mainDv, 0, sliceSize);
  mainDv.setUint32(8, sortedFileIds.length, true);
  for (let i = 0; i < sortedFileIds.length; i++) {
    mainBody.set(sortedFileIds[i], 12 + i * 16);
  }
  const setId = md5(mainBody);

  const mainPkt = buildPacket(PKT_TYPE_MAIN, setId, mainBody);
  const creatorPkt = buildPacket(
    PKT_TYPE_CREATOR,
    setId,
    new TextEncoder().encode("CompressZ PAR2 Engine"),
  );

  const indexParts: Uint8Array[] = [mainPkt];
  const allDataSlices: Uint8Array[] = [];

  for (const fd of fileDescriptors) {
    const nameBytes = new TextEncoder().encode(fd.name);
    const fdBody = new Uint8Array(16 + 16 + 16 + 8 + nameBytes.length);
    fdBody.set(fd.fileId, 0);
    fdBody.set(fd.md5Full, 16);
    fdBody.set(fd.md5Head16k, 32);
    writeUint64LE(new DataView(fdBody.buffer), 48, fd.data.length);
    fdBody.set(nameBytes, 56);
    indexParts.push(buildPacket(PKT_TYPE_FILEDESC, setId, fdBody));

    const ifscBody = new Uint8Array(16 + fd.slices.length * 20);
    ifscBody.set(fd.fileId, 0);
    const ifscDv = new DataView(ifscBody.buffer);
    for (let s = 0; s < fd.slices.length; s++) {
      const slice = fd.slices[s];
      allDataSlices.push(slice);
      const pos = 16 + s * 20;
      ifscBody.set(md5(slice), pos);
      ifscDv.setUint32(pos + 16, computeCrc32(slice), true);
    }
    indexParts.push(buildPacket(PKT_TYPE_IFSC, setId, ifscBody));
  }

  indexParts.push(creatorPkt);
  const indexPar2 = concatArrays(indexParts);

  const recoverySliceCount = Math.max(
    1,
    Math.ceil((dataSliceCount * redundancyPct) / 100),
  );
  const bases = generatePar2Bases(dataSliceCount);
  const volumeParts: Uint8Array[] = [];
  const recExponents = Array.from({ length: recoverySliceCount }, (_, idx) => idx);
  const recSlices = Array.from({ length: recoverySliceCount }, () => new Uint8Array(sliceSize));

  const usedBatchWasm = await par2AccumulateRecoveryWasm(
    allDataSlices,
    bases,
    recSlices,
    recExponents,
    gf16Pow,
    (done, total) => {
      if (done === total || done % Math.max(1, Math.floor(total / 8)) === 0) {
        opts.onProgress?.(
          (done / total) * 0.95,
          `Generating PAR2 recovery parity (${done}/${total} slices)...`,
        );
      }
    },
  );

  for (let exp = 0; exp < recoverySliceCount; exp++) {
    const recSlice = recSlices[exp];
    if (!usedBatchWasm) {
      for (let d = 0; d < dataSliceCount; d++) {
        gf16MulAddSlice(recSlice, allDataSlices[d], gf16Pow(bases[d], exp));
      }
      opts.onProgress?.(
        (exp + 1) / recoverySliceCount,
        `Generating PAR2 recovery slice ${exp + 1}/${recoverySliceCount}...`,
      );
    }
    const recBody = new Uint8Array(4 + sliceSize);
    new DataView(recBody.buffer).setUint32(0, exp, true);
    recBody.set(recSlice, 4);
    volumeParts.push(buildPacket(PKT_TYPE_RECVSLIC, setId, recBody));
  }
  if (usedBatchWasm) {
    opts.onProgress?.(1, `Generated ${recoverySliceCount} PAR2 recovery slices.`);
  }

  // Include full index metadata (Main, FileDesc, IFSC, Creator) in volume file for standalone recovery
  const volumePar2 = concatArrays([...volumeParts, indexPar2]);
  const combinedPar2 = concatArrays([indexPar2, ...volumeParts]);

  return {
    indexPar2,
    volumePar2,
    combinedPar2,
    sliceSize,
    dataSliceCount,
    recoverySliceCount,
    setIdHex: toHex(setId),
  };
}

function classifyPacketType(typeRaw: string): Par2ParsedPacket["type"] {
  if (typeRaw === PKT_TYPE_MAIN) return "Main";
  if (typeRaw === PKT_TYPE_FILEDESC) return "FileDesc";
  if (typeRaw === PKT_TYPE_IFSC) return "IFSC";
  if (typeRaw === PKT_TYPE_RECVSLIC) return "RecvSlic";
  if (typeRaw === PKT_TYPE_CREATOR) return "Creator";
  return "Unknown";
}

/**
 * Parse and integrity-check all PAR2 packets in a `.par2` buffer.
 * Packets with valid framing whose MD5 body check fails are skipped so intact
 * recovery slices in the same volume remain usable.
 */
export function parsePar2Packets(bytes: Uint8Array): Par2ParsedPacket[] {
  if (bytes.length < 64) {
    throw new Error("Invalid PAR2 file: smaller than 64-byte packet header.");
  }
  const packets: Par2ParsedPacket[] = [];
  let scannedPackets = 0;
  let offset = 0;
  const decoder = new TextDecoder("latin1");

  while (offset < bytes.length) {
    if (scannedPackets >= MAX_PAR2_PACKETS) {
      throw new Error("PAR2 archive exceeds maximum packet limit.");
    }
    if (offset + 64 > bytes.length) {
      throw new Error("Truncated PAR2 packet header.");
    }
    if (!bytesEqual(bytes.subarray(offset, offset + 8), PAR2_MAGIC)) {
      throw new Error("Invalid PAR2 packet magic bytes.");
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset + offset, 64);
    const pktLen = readUint64LE(dv, 8);
    if (pktLen < 64 || pktLen % 4 !== 0 || offset + pktLen > bytes.length) {
      throw new Error("Invalid or truncated PAR2 packet length.");
    }
    scannedPackets++;

    const expectedHash = bytes.subarray(offset + 16, offset + 32);
    const actualHash = md5(bytes.subarray(offset + 32, offset + pktLen));
    if (!bytesEqual(expectedHash, actualHash)) {
      offset += pktLen;
      continue;
    }

    const setId = new Uint8Array(bytes.subarray(offset + 32, offset + 48));
    const typeRaw = decoder.decode(bytes.subarray(offset + 48, offset + 64));
    const body = new Uint8Array(bytes.subarray(offset + 64, offset + pktLen));

    packets.push({
      type: classifyPacketType(typeRaw),
      typeRaw,
      setId,
      body,
    });
    offset += pktLen;
  }

  return packets;
}

interface ParsedSet {
  setIdHex: string;
  sliceSize: number;
  recoverableIds: string[];
  fileDescMap: Map<
    string,
    { fileId: Uint8Array; name: string; length: number; md5Full: Uint8Array; md5Head16k: Uint8Array }
  >;
  ifscMap: Map<string, Array<{ md5: Uint8Array; crc32: number }>>;
  recoveryMap: Map<number, Uint8Array>;
}

function parseRecoverySet(par2Buffers: Uint8Array[]): ParsedSet {
  if (par2Buffers.length === 0) {
    throw new Error("No PAR2 parity files provided.");
  }

  let sliceSize = 0;
  let setIdHex = "";
  const recoverableIds: string[] = [];
  const fileDescMap: ParsedSet["fileDescMap"] = new Map();
  const ifscMap: ParsedSet["ifscMap"] = new Map();
  const recoveryMap: ParsedSet["recoveryMap"] = new Map();

  for (const buf of par2Buffers) {
    const pkts = parsePar2Packets(buf);
    for (const pkt of pkts) {
      const pktSetHex = toHex(pkt.setId);
      if (!setIdHex) {
        setIdHex = pktSetHex;
      } else if (pktSetHex !== setIdHex) {
        throw new Error(
          `Mixed PAR2 recovery sets detected (${setIdHex.slice(0, 12)} vs ${pktSetHex.slice(0, 12)}). Provide .par2 files from a single recovery set.`,
        );
      }

      if (pkt.type === "Main") {
        if (pkt.body.length < 12) throw new Error("Malformed PAR2 Main packet.");
        const dv = new DataView(pkt.body.buffer, pkt.body.byteOffset, pkt.body.byteLength);
        const sSize = readUint64LE(dv, 0);
        if (sSize < 4 || sSize > MAX_PAR2_SLICE_SIZE || sSize % 4 !== 0) {
          throw new Error("Unsupported PAR2 slice size.");
        }
        sliceSize = sSize;
        const count = dv.getUint32(8, true);
        if (12 + count * 16 > pkt.body.length) {
          throw new Error("Malformed PAR2 Main file list.");
        }
        if (recoverableIds.length === 0) {
          for (let i = 0; i < count; i++) {
            recoverableIds.push(toHex(pkt.body.subarray(12 + i * 16, 28 + i * 16)));
          }
        }
      } else if (pkt.type === "FileDesc") {
        if (pkt.body.length < 56) throw new Error("Malformed PAR2 FileDesc packet.");
        const fileId = new Uint8Array(pkt.body.subarray(0, 16));
        const md5Full = new Uint8Array(pkt.body.subarray(16, 32));
        const md5Head16k = new Uint8Array(pkt.body.subarray(32, 48));
        const dv = new DataView(pkt.body.buffer, pkt.body.byteOffset, pkt.body.byteLength);
        const length = readUint64LE(dv, 48);
        const nameBytes = pkt.body.subarray(56);
        let nameEnd = nameBytes.length;
        while (nameEnd > 0 && nameBytes[nameEnd - 1] === 0) {
          nameEnd--;
        }
        const rawName = new TextDecoder().decode(nameBytes.subarray(0, nameEnd));
        fileDescMap.set(toHex(fileId), {
          fileId,
          name: sanitizePar2Filename(rawName),
          length,
          md5Full,
          md5Head16k,
        });
      } else if (pkt.type === "IFSC") {
        if (pkt.body.length < 16 || (pkt.body.length - 16) % 20 !== 0) {
          throw new Error("Malformed PAR2 IFSC packet.");
        }
        const fileKey = toHex(pkt.body.subarray(0, 16));
        const entries: Array<{ md5: Uint8Array; crc32: number }> = [];
        const dv = new DataView(pkt.body.buffer, pkt.body.byteOffset, pkt.body.byteLength);
        for (let pos = 16; pos < pkt.body.length; pos += 20) {
          entries.push({
            md5: new Uint8Array(pkt.body.subarray(pos, pos + 16)),
            crc32: dv.getUint32(pos + 16, true),
          });
        }
        ifscMap.set(fileKey, entries);
      } else if (pkt.type === "RecvSlic") {
        if (pkt.body.length < 8) throw new Error("Malformed PAR2 RecvSlic packet.");
        const dv = new DataView(pkt.body.buffer, pkt.body.byteOffset, pkt.body.byteLength);
        const exp = dv.getUint32(0, true);
        recoveryMap.set(exp, new Uint8Array(pkt.body.subarray(4)));
      }
    }
  }

  if (!sliceSize || recoverableIds.length === 0) {
    throw new Error("PAR2 archive is missing a valid Main packet.");
  }

  // Validate recovery slice row lengths against Main's sliceSize after gathering all packets
  for (const [exp, row] of recoveryMap.entries()) {
    if (row.length !== sliceSize) {
      recoveryMap.delete(exp);
    }
  }

  return {
    setIdHex,
    sliceSize,
    recoverableIds,
    fileDescMap,
    ifscMap,
    recoveryMap,
  };
}

function assignTargetFiles(
  recoverableIds: readonly string[],
  fileDescMap: ParsedSet["fileDescMap"],
  targets: readonly Par2InputFile[],
): Map<string, Par2InputFile> {
  const assignments = new Map<string, Par2InputFile>();
  const assignedTargetIndices = new Set<number>();

  const sanitizedTargets = targets.map((t, idx) => {
    const sanitized = sanitizePar2Filename(t.name);
    const base = sanitized.split("/").pop() ?? sanitized;
    return {
      idx,
      file: t,
      sanitized,
      sanitizedLower: sanitized.toLowerCase(),
      base,
      baseLower: base.toLowerCase(),
    };
  });

  // Pass 1: exact sanitized path match
  for (const id of recoverableIds) {
    const desc = fileDescMap.get(id)!;
    const exact = sanitizedTargets.find(
      (t) => !assignedTargetIndices.has(t.idx) && t.sanitized === desc.name,
    );
    if (exact) {
      assignments.set(id, exact.file);
      assignedTargetIndices.add(exact.idx);
    }
  }

  // Unique fallback passes (only assign when both descriptor and target map uniquely)
  const runUniqueFallback = (
    descKey: (name: string) => string,
    targetKey: (t: (typeof sanitizedTargets)[number]) => string,
  ) => {
    const unassignedIds = recoverableIds.filter((id) => !assignments.has(id));
    const descKeyCounts = new Map<string, number>();
    for (const id of unassignedIds) {
      const k = descKey(fileDescMap.get(id)!.name);
      descKeyCounts.set(k, (descKeyCounts.get(k) ?? 0) + 1);
    }
    for (const id of unassignedIds) {
      const k = descKey(fileDescMap.get(id)!.name);
      if (descKeyCounts.get(k) !== 1) continue;
      const matches = sanitizedTargets.filter(
        (t) => !assignedTargetIndices.has(t.idx) && targetKey(t) === k,
      );
      if (matches.length === 1) {
        assignments.set(id, matches[0].file);
        assignedTargetIndices.add(matches[0].idx);
      }
    }
  };

  runUniqueFallback(
    (name) => name.toLowerCase(),
    (t) => t.sanitizedLower,
  );
  runUniqueFallback(
    (name) => name.split("/").pop() ?? name,
    (t) => t.base,
  );
  runUniqueFallback(
    (name) => (name.split("/").pop() ?? name).toLowerCase(),
    (t) => t.baseLower,
  );

  if (recoverableIds.length === 1 && targets.length === 1 && assignments.size === 0) {
    assignments.set(recoverableIds[0], targets[0]);
  }

  return assignments;
}

function verifyParsedSet(
  set: ParsedSet,
  targetFiles: Par2InputFile[],
): {
  report: Par2VerifyReport;
  assignments: Map<string, Par2InputFile>;
} {
  let totalDataSlices = 0;
  let totalExpectedBytes = 0;
  const emptyMd5 = md5(new Uint8Array(0));

  for (const fileIdHex of set.recoverableIds) {
    const desc = set.fileDescMap.get(fileIdHex);
    const ifsc = set.ifscMap.get(fileIdHex);
    if (!desc || !ifsc) {
      throw new Error("PAR2 set is missing FileDesc or IFSC metadata for a protected file.");
    }
    if (desc.length === 0 && !bytesEqual(desc.md5Full, emptyMd5)) {
      throw new Error(
        `PAR2 FileDesc has invalid MD5 checksum for empty file "${desc.name}".`,
      );
    }
    const expectedSlices = desc.length === 0 ? 0 : Math.ceil(desc.length / set.sliceSize);
    if (ifsc.length !== expectedSlices) {
      throw new Error(
        `PAR2 IFSC slice count (${ifsc.length}) does not match FileDesc length (${desc.length}) and slice size (${set.sliceSize}) for "${desc.name}".`,
      );
    }
    totalDataSlices += expectedSlices;
    totalExpectedBytes += desc.length;
    if (totalDataSlices > MAX_PAR2_SLICES) {
      throw new Error(`PAR2 set exceeds maximum of ${MAX_PAR2_SLICES} slices.`);
    }
    if (
      totalExpectedBytes > MAX_PAR2_TOTAL_BYTES ||
      totalDataSlices * set.sliceSize > MAX_PAR2_TOTAL_BYTES
    ) {
      throw new Error(
        `PAR2 protected payload exceeds ${Math.round(MAX_PAR2_TOTAL_BYTES / (1024 * 1024))} MiB browser memory budget.`,
      );
    }
  }

  const assignments = assignTargetFiles(set.recoverableIds, set.fileDescMap, targetFiles);
  const files: Par2FileVerification[] = [];
  const missingCols: number[] = [];
  let sliceOffset = 0;

  for (const fileIdHex of set.recoverableIds) {
    const desc = set.fileDescMap.get(fileIdHex)!;
    const ifsc = set.ifscMap.get(fileIdHex)!;
    const totalSlices = ifsc.length;
    const match = assignments.get(fileIdHex);

    if (!match) {
      const damagedSlices = Array.from({ length: totalSlices }, (_, i) => i);
      for (let s = 0; s < totalSlices; s++) {
        missingCols.push(sliceOffset + s);
      }
      sliceOffset += totalSlices;
      files.push({
        name: desc.name,
        expectedLength: desc.length,
        actualLength: 0,
        status: "missing",
        totalSlices,
        intactSlices: 0,
        damagedSlices,
      });
      continue;
    }

    const slices = sliceFile(
      match.data.length > desc.length ? match.data.subarray(0, desc.length) : match.data,
      set.sliceSize,
    );
    const damagedSlices: number[] = [];
    for (let s = 0; s < totalSlices; s++) {
      const candidate = slices[s];
      if (!candidate) {
        damagedSlices.push(s);
        continue;
      }
      const expected = ifsc[s];
      const crcOk = computeCrc32(candidate) === expected.crc32;
      const md5Ok = crcOk && bytesEqual(md5(candidate), expected.md5);
      if (!md5Ok) {
        damagedSlices.push(s);
      }
    }

    const lengthMatches = match.data.length === desc.length;
    const prefixMatches =
      match.data.length >= desc.length &&
      damagedSlices.length === 0 &&
      bytesEqual(md5(match.data.subarray(0, desc.length)), desc.md5Full);
    const fullHashMatches = lengthMatches && prefixMatches;
    const needsTruncation = !lengthMatches && prefixMatches;

    if (!fullHashMatches && !needsTruncation && damagedSlices.length === 0 && totalSlices > 0) {
      damagedSlices.push(totalSlices - 1);
    }

    for (const s of damagedSlices) {
      missingCols.push(sliceOffset + s);
    }
    sliceOffset += totalSlices;

    files.push({
      name: desc.name,
      expectedLength: desc.length,
      actualLength: match.data.length,
      status: fullHashMatches ? "intact" : "damaged",
      totalSlices,
      intactSlices: totalSlices - damagedSlices.length,
      damagedSlices,
      ...(needsTruncation ? { needsTruncation: true } : {}),
    });
  }

  const missingOrDamagedSlices = missingCols.length;
  let canRepair = true;
  if (missingOrDamagedSlices > set.recoveryMap.size) {
    canRepair = false;
  } else if (missingOrDamagedSlices > 0) {
    const missingCount = missingOrDamagedSlices;
    const recoveryCount = set.recoveryMap.size;
    const estimatedWorkspaceBytes =
      missingCount * missingCount * 10 +
      missingCount * 2 +
      missingCount * set.sliceSize +
      recoveryCount * 8;
    if (estimatedWorkspaceBytes > MAX_PAR2_MATRIX_WORKSPACE_BYTES) {
      throw new Error(
        `PAR2 recovery matrix workspace (${Math.round(estimatedWorkspaceBytes / (1024 * 1024))} MiB) exceeds ${Math.round(MAX_PAR2_MATRIX_WORKSPACE_BYTES / (1024 * 1024))} MiB limit for ${missingCount} missing slices.`,
      );
    }
    const bases = generatePar2Bases(totalDataSlices);
    const recExponents = [...set.recoveryMap.keys()].sort((a, b) => a - b);
    canRepair = selectIndependentPar2Rows(bases, missingCols, recExponents) !== null;
  }

  return {
    report: {
      setIdHex: set.setIdHex,
      sliceSize: set.sliceSize,
      totalDataSlices,
      availableRecoverySlices: set.recoveryMap.size,
      missingOrDamagedSlices,
      canRepair,
      files,
    },
    assignments,
  };
}

/**
 * Verify target files against PAR2 index & IFSC slice hashes.
 */
export async function verifyPar2(
  par2Buffers: Uint8Array[],
  targetFiles: Par2InputFile[],
): Promise<Par2VerifyReport> {
  await getCoreWasm();
  const set = parseRecoverySet(par2Buffers);
  return verifyParsedSet(set, targetFiles).report;
}

/**
 * Repair damaged or truncated target files using PAR2 GF(2^16) recovery slices.
 */
export async function repairWithPar2(
  par2Buffers: Uint8Array[],
  targetFiles: Par2InputFile[],
  opts: { onProgress?: (ratio: number, message: string) => void } = {},
): Promise<Par2RepairedFile[]> {
  await getCoreWasm();
  const set = parseRecoverySet(par2Buffers);
  const { report, assignments } = verifyParsedSet(set, targetFiles);

  if (!report.canRepair) {
    if (report.missingOrDamagedSlices > report.availableRecoverySlices) {
      throw new Error(
        `Cannot repair: ${report.missingOrDamagedSlices} damaged/missing slices exceed ${report.availableRecoverySlices} available PAR2 recovery slices.`,
      );
    }
    throw new Error(
      "Cannot repair: available PAR2 recovery slices do not form a linearly independent recovery matrix.",
    );
  }

  const allSlices: Uint8Array[] = [];
  const present: boolean[] = [];
  const fileSlicesRanges: Array<{
    name: string;
    expectedLength: number;
    md5Full: Uint8Array;
    startIdx: number;
    count: number;
    damagedCount: number;
    action: NonNullable<Par2RepairedFile["action"]>;
  }> = [];

  for (let i = 0; i < set.recoverableIds.length; i++) {
    const fileIdHex = set.recoverableIds[i];
    const desc = set.fileDescMap.get(fileIdHex)!;
    const fReport = report.files[i];
    const match = assignments.get(fileIdHex);
    const existingSlices = match
      ? sliceFile(
          match.data.length > desc.length ? match.data.subarray(0, desc.length) : match.data,
          set.sliceSize,
        )
      : [];
    const damagedSet = new Set(fReport.damagedSlices);
    const startIdx = allSlices.length;

    for (let s = 0; s < fReport.totalSlices; s++) {
      const ok = !damagedSet.has(s) && s < existingSlices.length;
      present.push(ok);
      allSlices.push(ok ? existingSlices[s] : new Uint8Array(set.sliceSize));
    }

    const action: NonNullable<Par2RepairedFile["action"]> =
      fReport.status === "missing"
        ? "recreated"
        : fReport.needsTruncation
          ? "truncated"
          : fReport.damagedSlices.length > 0
            ? "repaired"
            : "intact";

    fileSlicesRanges.push({
      name: desc.name,
      expectedLength: desc.length,
      md5Full: desc.md5Full,
      startIdx,
      count: fReport.totalSlices,
      damagedCount: fReport.damagedSlices.length,
      action,
    });
  }

  opts.onProgress?.(0.35, "Inverting PAR2 GF(2^16) recovery matrix...");

  let recoveredAll = allSlices;
  if (report.missingOrDamagedSlices > 0) {
    const bases = generatePar2Bases(allSlices.length);
    const recEntries = [...set.recoveryMap.entries()].sort((a, b) => a[0] - b[0]);
    const recExponents = recEntries.map(([exp]) => exp);
    const recSlices = recEntries.map(([, buf]) => buf);

    recoveredAll = rsRecoverGf16(allSlices, present, bases, recSlices, recExponents);
  }

  opts.onProgress?.(0.85, "Verifying repaired file checksums...");

  const out: Par2RepairedFile[] = [];
  for (const range of fileSlicesRanges) {
    const rebuilt = new Uint8Array(range.expectedLength);
    let offset = 0;
    for (let s = 0; s < range.count; s++) {
      const slice = recoveredAll[range.startIdx + s];
      const take = Math.min(set.sliceSize, range.expectedLength - offset);
      if (take > 0) {
        rebuilt.set(slice.subarray(0, take), offset);
        offset += take;
      }
    }
    if (!bytesEqual(md5(rebuilt), range.md5Full)) {
      throw new Error(`PAR2 repair verification failed for "${range.name}".`);
    }
    out.push({
      name: range.name,
      data: rebuilt,
      repairedSlices: range.damagedCount,
      action: range.action,
    });
  }

  opts.onProgress?.(1, "PAR2 repair verified.");
  return out;
}
