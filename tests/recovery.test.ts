/**
 * recovery.test.ts — Unit tests for GF(2^8) / GF(2^16) Reed-Solomon FEC
 * and PAR2 (Parity Archive 2.0) create, verify, and repair engines.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  rsEncodeGf8,
  rsDecodeGf8,
  gf16Mul,
  gf16Inv,
  gf16Pow,
  rsRecoverGf16,
} from "../src/lib/reedSolomon.ts";
import {
  createPar2,
  verifyPar2,
  repairWithPar2,
  parsePar2Packets,
  md5,
} from "../src/lib/par2.ts";
import { createPar2Async, verifyPar2Async } from "../src/lib/recoveryWorker.ts";

test("reedSolomon: GF(2^8) encode and decode recovers missing data and parity shards", () => {
  const dataCount = 10;
  const parityCount = 3;
  const shardLen = 128;

  const dataShards: Uint8Array[] = [];
  for (let i = 0; i < dataCount; i++) {
    const s = new Uint8Array(shardLen);
    for (let j = 0; j < shardLen; j++) {
      s[j] = (i * 37 + j * 13 + 7) & 0xff;
    }
    dataShards.push(s);
  }

  const parityShards = rsEncodeGf8(dataShards, parityCount);
  assert.deepStrictEqual(parityShards.length, parityCount);

  // Drop 3 data shards (maximum recoverable for parityCount=3)
  const allShards = [...dataShards.map((s) => new Uint8Array(s)), ...parityShards.map((p) => new Uint8Array(p))];
  const present = allShards.map(() => true);
  for (const dropIdx of [0, 4, 9]) {
    allShards[dropIdx] = new Uint8Array(shardLen); // zeroed out
    present[dropIdx] = false;
  }

  const recovered = rsDecodeGf8(allShards, present, dataCount);
  assert.deepStrictEqual(recovered.length, dataCount);
  for (let i = 0; i < dataCount; i++) {
    assert.deepStrictEqual(recovered[i], dataShards[i]);
  }
});

test("reedSolomon: GF(2^8) throws when fewer than dataCount shards remain", () => {
  const dataShards = [new Uint8Array([1, 2, 3, 4]), new Uint8Array([5, 6, 7, 8])];
  const parityShards = rsEncodeGf8(dataShards, 1);
  const all = [...dataShards, ...parityShards];
  let threw = false;
  try {
    rsDecodeGf8(all, [false, true, false], 2);
  } catch (err) {
    threw = /insufficient|cannot recover/i.test(String((err as Error).message));
  }
  assert.deepStrictEqual(threw, true);
});

test("reedSolomon: GF(2^16) field arithmetic and erasure recovery over 0x1100B", () => {
  assert.deepStrictEqual(gf16Mul(0, 12345), 0);
  assert.deepStrictEqual(gf16Mul(1, 54321), 54321);
  const a = 0xabcd;
  const invA = gf16Inv(a);
  assert.deepStrictEqual(gf16Mul(a, invA), 1);

  const dataCount = 6;
  const sliceLen = 64; // multiple of 2 bytes
  const dataSlices: Uint8Array[] = [];
  for (let i = 0; i < dataCount; i++) {
    const buf = new Uint8Array(sliceLen);
    for (let j = 0; j < sliceLen; j++) {
      buf[j] = (i * 53 + j * 19 + 3) & 0xff;
    }
    dataSlices.push(buf);
  }

  // Generate 2 recovery slices via PAR2 exponents 0 and 1
  const exponents = [0, 1];
  const rec0 = new Uint8Array(sliceLen);
  const rec1 = new Uint8Array(sliceLen);
  const bases = [2, 4, 16, 128, 256, 2048]; // valid GF(2^16) PAR2 bases (powers of 2 with valid exponents)
  for (let i = 0; i < dataCount; i++) {
    const b = bases[i];
    const b0 = 1; // b^0
    const b1 = b; // b^1
    for (let j = 0; j < sliceLen; j += 2) {
      const word = dataSlices[i][j] | (dataSlices[i][j + 1] << 8);
      const r0 = (rec0[j] | (rec0[j + 1] << 8)) ^ gf16Mul(word, b0);
      rec0[j] = r0 & 0xff;
      rec0[j + 1] = (r0 >>> 8) & 0xff;
      const r1 = (rec1[j] | (rec1[j + 1] << 8)) ^ gf16Mul(word, b1);
      rec1[j] = r1 & 0xff;
      rec1[j + 1] = (r1 >>> 8) & 0xff;
    }
  }

  const corrupted = dataSlices.map((s) => new Uint8Array(s));
  corrupted[1] = new Uint8Array(sliceLen);
  corrupted[4] = new Uint8Array(sliceLen);
  const present = [true, false, true, true, false, true];

  const repaired = rsRecoverGf16(
    corrupted,
    present,
    bases,
    [rec0, rec1],
    exponents,
  );
  assert.deepStrictEqual(repaired[1], dataSlices[1]);
  assert.deepStrictEqual(repaired[4], dataSlices[4]);
});

test("par2: createPar2, verifyPar2, and repairWithPar2 restore multi-slice file corruption", async () => {
  const original = new Uint8Array(12_345);
  for (let i = 0; i < original.length; i++) {
    original[i] = (i * 29 + (i >>> 5) * 11) & 0xff;
  }

  const created = await createPar2(
    [{ name: "payload.bin", data: original }],
    { redundancyPct: 20 },
  );

  assert.deepStrictEqual(new TextDecoder().decode(created.combinedPar2.subarray(0, 8)), "PAR2\0PKT");
  assert.deepStrictEqual(created.dataSliceCount >= 4, true);
  assert.deepStrictEqual(created.recoverySliceCount >= 1, true);

  const packets = parsePar2Packets(created.combinedPar2);
  assert.deepStrictEqual(packets.some((p) => p.type === "Main"), true);
  assert.deepStrictEqual(packets.some((p) => p.type === "FileDesc"), true);
  assert.deepStrictEqual(packets.some((p) => p.type === "IFSC"), true);
  assert.deepStrictEqual(packets.some((p) => p.type === "RecvSlic"), true);

  const cleanReport = await verifyPar2([created.combinedPar2], [{ name: "payload.bin", data: original }]);
  assert.deepStrictEqual(cleanReport.files.length, 1);
  assert.deepStrictEqual(cleanReport.files[0].status, "intact");
  assert.deepStrictEqual(cleanReport.canRepair, true);

  // Flip bytes in slice 0 and slice 2
  const damaged = new Uint8Array(original);
  damaged[10] ^= 0xff;
  damaged[11] ^= 0x55;
  if (damaged.length > created.sliceSize * 2 + 5) {
    damaged[created.sliceSize * 2 + 4] ^= 0xaa;
  }

  const damagedReport = await verifyPar2([created.combinedPar2], [{ name: "payload.bin", data: damaged }]);
  assert.deepStrictEqual(damagedReport.files[0].status, "damaged");
  assert.deepStrictEqual(damagedReport.files[0].damagedSlices.length >= 1, true);
  assert.deepStrictEqual(damagedReport.canRepair, true);

  const repaired = await repairWithPar2([created.combinedPar2], [{ name: "payload.bin", data: damaged }]);
  assert.deepStrictEqual(repaired.length, 1);
  assert.deepStrictEqual(repaired[0].data, original);
  assert.deepStrictEqual(repaired[0].repairedSlices >= 1, true);
});

test("par2: rejects corrupt/oversized packets and unrecoverable excessive damage", async () => {
  const original = new Uint8Array(4096).fill(0x42);
  const created = await createPar2([{ name: "small.bin", data: original }], { redundancyPct: 10 });

  // Corrupt every byte of the file so damaged slices exceed recovery slice count
  const destroyed = new Uint8Array(4096).fill(0x99);
  const report = await verifyPar2([created.combinedPar2], [{ name: "small.bin", data: destroyed }]);
  assert.deepStrictEqual(report.canRepair, false);

  let repairFailed = false;
  try {
    await repairWithPar2([created.combinedPar2], [{ name: "small.bin", data: destroyed }]);
  } catch (err) {
    repairFailed = /insufficient|cannot repair|recovery slices/i.test(String((err as Error).message));
  }
  assert.deepStrictEqual(repairFailed, true);

  // 10-byte truncated input must fail with header-size error, never RangeError
  let truncErr: unknown = null;
  try {
    parsePar2Packets(new Uint8Array([0x50, 0x41, 0x52, 0x32, 0x00, 0x50, 0x4b, 0x54, 0xff, 0xff]));
  } catch (err) {
    truncErr = err;
  }
  assert.deepStrictEqual(truncErr instanceof RangeError, false);
  assert.deepStrictEqual(
    /smaller than 64-byte packet header/i.test(String((truncErr as Error)?.message)),
    true,
  );

  // Full 64-byte header with invalid magic must report magic error
  const badMagic = new Uint8Array(64);
  badMagic.set(new TextEncoder().encode("NOTAPAR2"), 0);
  new DataView(badMagic.buffer).setUint32(8, 64, true);
  let magicErr: unknown = null;
  try {
    parsePar2Packets(badMagic);
  } catch (err) {
    magicErr = err;
  }
  assert.deepStrictEqual(magicErr instanceof RangeError, false);
  assert.deepStrictEqual(
    /Invalid PAR2 packet magic bytes/i.test(String((magicErr as Error)?.message)),
    true,
  );

  // Full 64-byte header with valid magic and invalid length must report length error
  const badLen = new Uint8Array(64);
  badLen.set(new TextEncoder().encode("PAR2\0PKT"), 0);
  new DataView(badLen.buffer).setUint32(8, 128, true); // exceeds 64-byte buffer
  let lenErr: unknown = null;
  try {
    parsePar2Packets(badLen);
  } catch (err) {
    lenErr = err;
  }
  assert.deepStrictEqual(lenErr instanceof RangeError, false);
  assert.deepStrictEqual(
    /Invalid or truncated PAR2 packet length/i.test(String((lenErr as Error)?.message)),
    true,
  );
});

test("reedSolomon: rsRecoverGf16 selects multiple spare rows when initial rows are dependent", () => {
  const dataCount = 4;
  const sliceLen = 32;
  const dataSlices: Uint8Array[] = [];
  for (let i = 0; i < dataCount; i++) {
    const buf = new Uint8Array(sliceLen);
    for (let j = 0; j < sliceLen; j++) buf[j] = (i * 43 + j * 17 + 5) & 0xff;
    dataSlices.push(buf);
  }

  // Exponents 0, 65535, 131070 all evaluate to base^0 = 1 in GF(2^16), so rows 0..2 are rank-1.
  // Recovering 3 missing slices requires picking row 0 plus BOTH spare rows at indices 3 and 4.
  const bases = [2, 4, 16, 128];
  const exponents = [0, 65535, 131070, 1, 2];
  const recSlices = exponents.map((exp) => {
    const rec = new Uint8Array(sliceLen);
    for (let i = 0; i < dataCount; i++) {
      const coeff = gf16Pow(bases[i], exp);
      for (let j = 0; j < sliceLen; j += 2) {
        const w = dataSlices[i][j] | (dataSlices[i][j + 1] << 8);
        const cur = (rec[j] | (rec[j + 1] << 8)) ^ gf16Mul(w, coeff);
        rec[j] = cur & 0xff;
        rec[j + 1] = (cur >>> 8) & 0xff;
      }
    }
    return rec;
  });

  const corrupted = dataSlices.map((s) => new Uint8Array(s));
  corrupted[0] = new Uint8Array(sliceLen);
  corrupted[2] = new Uint8Array(sliceLen);
  corrupted[3] = new Uint8Array(sliceLen);
  const repaired = rsRecoverGf16(
    corrupted,
    [false, true, false, false],
    bases,
    recSlices,
    exponents,
  );
  assert.deepStrictEqual(repaired[0], dataSlices[0]);
  assert.deepStrictEqual(repaired[2], dataSlices[2]);
  assert.deepStrictEqual(repaired[3], dataSlices[3]);
});

test("par2: multi-file order, standalone volumePar2, mixed-set rejection, and damaged-packet skipping", async () => {
  const fileA = new Uint8Array(3000).map((_, i) => (i * 13 + 1) & 0xff);
  const fileB = new Uint8Array(2500).map((_, i) => (i * 29 + 7) & 0xff);
  const fileC = new Uint8Array(1800).map((_, i) => (i * 7 + 3) & 0xff);
  const inputs = [
    { name: "zeta.bin", data: fileA },
    { name: "alpha.bin", data: fileB },
    { name: "mid.bin", data: fileC },
  ];

  const created = await createPar2(inputs, { redundancyPct: 20 });

  // Verify Main packet's FileDesc order differs from input order so non-trivial sorting is exercised
  const mainPkt = parsePar2Packets(created.indexPar2).find((p) => p.type === "Main")!;
  const fileDescs = parsePar2Packets(created.indexPar2).filter((p) => p.type === "FileDesc");
  const mainIdOrder = Array.from({ length: 3 }, (_, idx) =>
    Array.from(mainPkt.body.subarray(12 + idx * 16, 28 + idx * 16), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join(""),
  );
  const descNamesInMainOrder = mainIdOrder.map((idHex) => {
    const fd = fileDescs.find(
      (p) =>
        Array.from(p.body.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("") ===
        idHex,
    )!;
    return new TextDecoder().decode(fd.body.subarray(56));
  });
  assert.deepStrictEqual(
    descNamesInMainOrder.join(",") !== inputs.map((f) => f.name).join(","),
    true,
    "Test fixture should have Main order differing from input order",
  );

  // Standalone volumePar2 must contain FileDesc/IFSC and repair damage across two different files (requiring nonzero exponent)
  const damagedA = new Uint8Array(fileA);
  damagedA[120] ^= 0xff;
  const damagedB = new Uint8Array(fileB);
  damagedB[400] ^= 0x5a;
  const volRepaired = await repairWithPar2(
    [created.volumePar2],
    [
      { name: "zeta.bin", data: damagedA },
      { name: "alpha.bin", data: damagedB },
      { name: "mid.bin", data: fileC },
    ],
  );
  assert.deepStrictEqual(volRepaired.find((f) => f.name === "zeta.bin")?.data, fileA);
  assert.deepStrictEqual(volRepaired.find((f) => f.name === "alpha.bin")?.data, fileB);
  assert.deepStrictEqual(volRepaired.find((f) => f.name === "mid.bin")?.data, fileC);

  // Mixed set IDs must reject cleanly
  const otherSet = await createPar2([{ name: "other.bin", data: new Uint8Array(1024).fill(3) }], {
    redundancyPct: 10,
  });
  let mixedErr = "";
  try {
    await verifyPar2([created.indexPar2, otherSet.volumePar2], inputs);
  } catch (err) {
    mixedErr = String((err as Error).message);
  }
  assert.deepStrictEqual(/Mixed PAR2 recovery sets/i.test(mixedErr), true);

  // Corrupting 1 RecvSlic packet's body MD5 must skip that packet while keeping remaining recovery slices
  const volCopy = new Uint8Array(created.volumePar2);
  // Flip last byte of the first RecvSlic packet body (first packet starts at 0; read its length)
  const firstLen = Number(new DataView(volCopy.buffer).getUint32(8, true));
  volCopy[firstLen - 1] ^= 0xff;
  const parsedAfterCorrupt = parsePar2Packets(volCopy);
  const intactRecvCount = parsedAfterCorrupt.filter((p) => p.type === "RecvSlic").length;
  assert.deepStrictEqual(intactRecvCount, created.recoverySliceCount - 1);
  const rep = await verifyPar2([created.indexPar2, volCopy], [
    { name: "zeta.bin", data: damagedA },
    { name: "alpha.bin", data: damagedB },
    { name: "mid.bin", data: fileC },
  ]);
  assert.deepStrictEqual(rep.availableRecoverySlices, created.recoverySliceCount - 1);
});

test("par2: duplicate name rejection, trailing-byte truncation, empty-file hash check, and matrix workspace limit", async () => {
  // Duplicate sanitized protected filenames (case-sensitive) must be rejected before packet creation
  let dupErr = "";
  try {
    await createPar2([
      { name: "./dup.bin", data: new Uint8Array([1, 2, 3, 4]) },
      { name: "dup.bin", data: new Uint8Array([5, 6, 7, 8]) },
    ]);
  } catch (err) {
    dupErr = String((err as Error).message);
  }
  assert.deepStrictEqual(/Duplicate PAR2 protected filename/i.test(dupErr), true);

  // Oversized target whose prefix matches md5Full must repair by truncating without needing parity
  const orig = new Uint8Array(600).map((_, i) => (i * 19 + 3) & 0xff);
  const par2 = await createPar2([{ name: "prefix.bin", data: orig }], { redundancyPct: 5 });
  const extended = new Uint8Array(orig.length + 77);
  extended.set(orig, 0);
  extended.fill(0xee, orig.length);

  const truncReport = await verifyPar2([par2.indexPar2], [{ name: "prefix.bin", data: extended }]);
  assert.deepStrictEqual(truncReport.missingOrDamagedSlices, 0);
  assert.deepStrictEqual(truncReport.availableRecoverySlices, 0);
  assert.deepStrictEqual(truncReport.canRepair, true);
  assert.deepStrictEqual(truncReport.files[0].needsTruncation, true);

  const truncated = await repairWithPar2([par2.indexPar2], [{ name: "prefix.bin", data: extended }]);
  assert.deepStrictEqual(truncated[0].data, orig);
  assert.deepStrictEqual(truncated[0].action, "truncated");

  // Empty-file FileDesc with invalid md5Full must be rejected cleanly
  const mix = await createPar2(
    [
      { name: "nonempty.bin", data: new Uint8Array(512).fill(0x2a) },
      { name: "empty.bin", data: new Uint8Array(0) },
    ],
    { redundancyPct: 10 },
  );
  const cleanEmptyRep = await verifyPar2(
    [mix.combinedPar2],
    [
      { name: "nonempty.bin", data: new Uint8Array(512).fill(0x2a) },
      { name: "empty.bin", data: new Uint8Array([1, 2, 3]) },
    ],
  );
  assert.deepStrictEqual(cleanEmptyRep.files.find((f) => f.name === "empty.bin")?.needsTruncation, true);
  assert.deepStrictEqual(cleanEmptyRep.missingOrDamagedSlices, 0);

  // Corrupting empty.bin FileDesc md5Full (with recomputed packet MD5) must reject inconsistent empty metadata
  const mixPackets = parsePar2Packets(mix.indexPar2);
  const rebuiltMix = mixPackets.map((pkt) => {
    const body = new Uint8Array(pkt.body);
    if (pkt.type === "FileDesc") {
      const name = new TextDecoder().decode(body.subarray(56)).replace(/\0+$/, "");
      if (name === "empty.bin") {
        body[16] ^= 0xff; // corrupt md5Full
      }
    }
    const padded = (body.length + 3) & ~3;
    const outPkt = new Uint8Array(64 + padded);
    outPkt.set(new TextEncoder().encode("PAR2\0PKT"), 0);
    new DataView(outPkt.buffer).setUint32(8, outPkt.length, true);
    outPkt.set(pkt.setId, 32);
    outPkt.set(new TextEncoder().encode(pkt.typeRaw), 48);
    outPkt.set(body, 64);
    outPkt.set(md5(outPkt.subarray(32)), 16);
    return outPkt;
  });
  const badEmptyBuf = new Uint8Array(rebuiltMix.reduce((s, p) => s + p.length, 0));
  let bOff = 0;
  for (const p of rebuiltMix) {
    badEmptyBuf.set(p, bOff);
    bOff += p.length;
  }
  let emptyHashErr = "";
  try {
    await verifyPar2([badEmptyBuf], [
      { name: "nonempty.bin", data: new Uint8Array(512).fill(0x2a) },
      { name: "empty.bin", data: new Uint8Array(0) },
    ]);
  } catch (err) {
    emptyHashErr = String((err as Error).message);
  }
  assert.deepStrictEqual(/invalid MD5 checksum for empty file/i.test(emptyHashErr), true);

  // Matrix workspace limit check runs before row selection when missingCount <= recoveryCount exceeds 64 MiB
  const missingSliceCount = 2600; // 2600^2 * 10 = 67.6 MB > 64 MiB
  const sliceSize = 4;
  const wsFileId = new Uint8Array(16).fill(0x11);
  const wsMainBody = new Uint8Array(28);
  new DataView(wsMainBody.buffer).setUint32(0, sliceSize, true);
  new DataView(wsMainBody.buffer).setUint32(8, 1, true);
  wsMainBody.set(wsFileId, 12);
  const wsSetId = md5(wsMainBody);

  const makeWsPkt = (typeStr: string, body: Uint8Array) => {
    const padded = (body.length + 3) & ~3;
    const p = new Uint8Array(64 + padded);
    p.set(new TextEncoder().encode("PAR2\0PKT"), 0);
    new DataView(p.buffer).setUint32(8, p.length, true);
    p.set(wsSetId, 32);
    p.set(new TextEncoder().encode(typeStr), 48);
    p.set(body, 64);
    p.set(md5(p.subarray(32)), 16);
    return p;
  };

  const wsFdName = new TextEncoder().encode("ws.bin");
  const wsFdBody = new Uint8Array(56 + wsFdName.length);
  wsFdBody.set(wsFileId, 0);
  new DataView(wsFdBody.buffer).setUint32(48, missingSliceCount * sliceSize, true);
  wsFdBody.set(wsFdName, 56);

  const wsIfscBody = new Uint8Array(16 + missingSliceCount * 20);
  wsIfscBody.set(wsFileId, 0);

  const wsPackets: Uint8Array[] = [
    makeWsPkt("PAR 2.0\0Main\0\0\0\0", wsMainBody),
    makeWsPkt("PAR 2.0\0FileDesc", wsFdBody),
    makeWsPkt("PAR 2.0\0IFSC\0\0\0\0", wsIfscBody),
  ];
  for (let exp = 0; exp < missingSliceCount; exp++) {
    const recBody = new Uint8Array(4 + sliceSize);
    new DataView(recBody.buffer).setUint32(0, exp, true);
    wsPackets.push(makeWsPkt("PAR 2.0\0RecvSlic", recBody));
  }
  const wsPar2 = new Uint8Array(wsPackets.reduce((s, p) => s + p.length, 0));
  let wsOff = 0;
  for (const p of wsPackets) {
    wsPar2.set(p, wsOff);
    wsOff += p.length;
  }

  let wsErr = "";
  try {
    await verifyPar2([wsPar2], []);
  } catch (err) {
    wsErr = String((err as Error).message);
  }
  assert.deepStrictEqual(/matrix workspace.*exceeds/i.test(wsErr), true);
});

test("par2: pre-allocation budget limits and case-distinct target matching", async () => {
  // 17 tiny files * 16 MiB explicit blockSize = 272 MiB > 256 MiB budget -> rejected before sliceFile
  const manyTiny = Array.from({ length: 17 }, (_, i) => ({
    name: `tiny-${i}.bin`,
    data: new Uint8Array([i + 1]),
  }));
  let budgetErr = "";
  try {
    await createPar2(manyTiny, { blockSize: 16 * 1024 * 1024 });
  } catch (err) {
    budgetErr = String((err as Error).message);
  }
  assert.deepStrictEqual(/padded allocation|exceeds/i.test(budgetErr), true);

  // Case-distinct files: providing only lowercase "file.txt" must not match "File.txt" too
  const upperData = new Uint8Array(512).fill(0x11);
  const lowerData = new Uint8Array(512).fill(0x22);
  const set = await createPar2(
    [
      { name: "File.txt", data: upperData },
      { name: "file.txt", data: lowerData },
    ],
    { redundancyPct: 10 },
  );
  const report = await verifyPar2([set.combinedPar2], [{ name: "file.txt", data: lowerData }]);
  const upperRow = report.files.find((f) => f.name === "File.txt");
  const lowerRow = report.files.find((f) => f.name === "file.txt");
  assert.deepStrictEqual(lowerRow?.status, "intact");
  assert.deepStrictEqual(upperRow?.status, "missing");
});

test("recoveryWorker: aborting a cancellable createPar2Async job does not terminate shared worker jobs", async () => {
  const origWorker = (globalThis as { Worker?: unknown }).Worker;
  const created: Array<{
    terminated: boolean;
    onmessage: ((ev: { data: unknown }) => void) | null;
    onerror: ((ev: { message?: string }) => void) | null;
    postMessage: (msg: { id: number; op: string }) => void;
    terminate: () => void;
  }> = [];

  class MockWorker {
    terminated = false;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: ((ev: { message?: string }) => void) | null = null;
    constructor() {
      created.push(this);
    }
    postMessage(msg: { id: number; op: string }) {
      if (msg.op === "verify") {
        setTimeout(() => {
          if (!this.terminated) {
            this.onmessage?.({
              data: {
                id: msg.id,
                ok: true,
                kind: "verify",
                report: { canRepair: true, files: [], intactCount: 0, damagedCount: 0, missingCount: 0 },
              },
            });
          }
        }, 25);
      }
    }
    terminate() {
      this.terminated = true;
    }
  }

  (globalThis as { Worker?: unknown }).Worker = MockWorker;
  try {
    const verifyPromise = verifyPar2Async([], []);
    const ac = new AbortController();
    const createPromise = createPar2Async([{ name: "a.bin", data: new Uint8Array([1, 2, 3]) }], {
      signal: ac.signal,
    });
    assert.deepStrictEqual(created.length, 2, "cancellable createPar2Async must use an isolated worker");

    ac.abort();
    let aborted = false;
    try {
      await createPromise;
    } catch (err) {
      aborted = err instanceof Error && err.name === "AbortError";
    }
    assert.deepStrictEqual(aborted, true);
    assert.deepStrictEqual(created[0].terminated, false, "shared worker must NOT be terminated");
    assert.deepStrictEqual(created[1].terminated, true, "isolated worker must be terminated on abort");

    const verifyRes = await verifyPromise;
    assert.deepStrictEqual(verifyRes.canRepair, true);
  } finally {
    created[0]?.onerror?.({ message: "teardown" });
    if (origWorker === undefined) {
      delete (globalThis as { Worker?: unknown }).Worker;
    } else {
      (globalThis as { Worker?: unknown }).Worker = origWorker;
    }
  }
});

test("recoveryWorker: cleans up isolated worker and shared pending state when postMessage throws", async () => {
  const origWorker = (globalThis as { Worker?: unknown }).Worker;
  let shouldThrow = true;
  const created: Array<{
    terminated: boolean;
    onmessage: ((ev: { data: unknown }) => void) | null;
    onerror: ((ev: { message?: string }) => void) | null;
    postMessage: (msg: { id: number; op: string }) => void;
    terminate: () => void;
  }> = [];

  class ThrowingMockWorker {
    terminated = false;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: ((ev: { message?: string }) => void) | null = null;
    constructor() {
      created.push(this);
    }
    postMessage(msg: { id: number; op: string }) {
      if (shouldThrow) {
        throw new Error("DataCloneError: synthetic submission failure");
      }
      if (msg.op === "verify") {
        setTimeout(() => {
          this.onmessage?.({
            data: {
              id: msg.id,
              ok: true,
              kind: "verify",
              report: { canRepair: false, files: [], intactCount: 0, damagedCount: 0, missingCount: 0 },
            },
          });
        }, 5);
      }
    }
    terminate() {
      this.terminated = true;
    }
  }

  (globalThis as { Worker?: unknown }).Worker = ThrowingMockWorker;
  try {
    // 1. Isolated cancellable createPar2Async: must terminate worker and remove abort listener.
    const ac = new AbortController();
    let removedAbortListener = false;
    const origRemove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | EventListenerOptions) => {
      if (type === "abort") removedAbortListener = true;
      return origRemove(type, listener, opts);
    }) as typeof ac.signal.removeEventListener;

    let isolatedErr = "";
    try {
      await createPar2Async([{ name: "a.bin", data: new Uint8Array([1, 2, 3]) }], {
        signal: ac.signal,
      });
    } catch (err) {
      isolatedErr = err instanceof Error ? err.message : String(err);
    }
    assert.deepStrictEqual(/DataCloneError/.test(isolatedErr), true);
    assert.deepStrictEqual(created[0].terminated, true, "isolated worker must be terminated on postMessage throw");
    assert.deepStrictEqual(removedAbortListener, true, "abort listener must be removed on postMessage throw");

    // 2. Shared worker verifyPar2Async: must reject cleanly and allow subsequent jobs.
    let sharedErr = "";
    try {
      await verifyPar2Async([], []);
    } catch (err) {
      sharedErr = err instanceof Error ? err.message : String(err);
    }
    assert.deepStrictEqual(/DataCloneError/.test(sharedErr), true);

    shouldThrow = false;
    const retryRes = await verifyPar2Async([], []);
    assert.deepStrictEqual(retryRes.canRepair, false);
  } finally {
    for (const w of created) {
      if (!w.terminated) w.onerror?.({ message: "teardown" });
    }
    if (origWorker === undefined) {
      delete (globalThis as { Worker?: unknown }).Worker;
    } else {
      (globalThis as { Worker?: unknown }).Worker = origWorker;
    }
  }
});

test("recoveryWorker: cancellable createPar2Async does not spawn worker if input copy throws", async () => {
  const origWorker = (globalThis as { Worker?: unknown }).Worker;
  let spawnCount = 0;
  class CountingWorker {
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: ((ev: { message?: string }) => void) | null = null;
    constructor() {
      spawnCount++;
    }
    postMessage() {}
    terminate() {}
  }
  (globalThis as { Worker?: unknown }).Worker = CountingWorker;
  try {
    const badData = new Uint8Array(4);
    Object.defineProperty(badData, "byteLength", {
      get() {
        throw new RangeError("Out of memory during copy");
      },
    });
    let errMsg = "";
    try {
      await createPar2Async([{ name: "oom.bin", data: badData }], {
        signal: new AbortController().signal,
      });
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    assert.deepStrictEqual(/Out of memory/.test(errMsg), true);
    assert.deepStrictEqual(spawnCount, 0, "worker must not be spawned before input copying succeeds");
  } finally {
    if (origWorker === undefined) {
      delete (globalThis as { Worker?: unknown }).Worker;
    } else {
      (globalThis as { Worker?: unknown }).Worker = origWorker;
    }
  }
});
