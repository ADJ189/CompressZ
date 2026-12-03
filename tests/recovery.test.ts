/**
 * recovery.test.ts — Unit tests for GF(2^8) / GF(2^16) Reed-Solomon FEC
 * and PAR2 (Parity Archive 2.0) create, verify, and repair engines.
 */

import { assertEquals } from "./assert.ts";
import {
  rsEncodeGf8,
  rsDecodeGf8,
  gf16Mul,
  gf16Inv,
  rsRecoverGf16,
} from "../src/lib/reedSolomon.ts";
import {
  createPar2,
  verifyPar2,
  repairWithPar2,
  parsePar2Packets,
} from "../src/lib/par2.ts";

Deno.test("reedSolomon: GF(2^8) encode and decode recovers missing data and parity shards", () => {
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
  assertEquals(parityShards.length, parityCount);

  // Drop 3 data shards (maximum recoverable for parityCount=3)
  const allShards = [...dataShards.map((s) => new Uint8Array(s)), ...parityShards.map((p) => new Uint8Array(p))];
  const present = allShards.map(() => true);
  for (const dropIdx of [0, 4, 9]) {
    allShards[dropIdx] = new Uint8Array(shardLen); // zeroed out
    present[dropIdx] = false;
  }

  const recovered = rsDecodeGf8(allShards, present, dataCount);
  assertEquals(recovered.length, dataCount);
  for (let i = 0; i < dataCount; i++) {
    assertEquals(recovered[i], dataShards[i]);
  }
});

Deno.test("reedSolomon: GF(2^8) throws when fewer than dataCount shards remain", () => {
  const dataShards = [new Uint8Array([1, 2, 3, 4]), new Uint8Array([5, 6, 7, 8])];
  const parityShards = rsEncodeGf8(dataShards, 1);
  const all = [...dataShards, ...parityShards];
  let threw = false;
  try {
    rsDecodeGf8(all, [false, true, false], 2);
  } catch (err) {
    threw = /insufficient|cannot recover/i.test(String((err as Error).message));
  }
  assertEquals(threw, true);
});

Deno.test("reedSolomon: GF(2^16) field arithmetic and erasure recovery over 0x1100B", () => {
  assertEquals(gf16Mul(0, 12345), 0);
  assertEquals(gf16Mul(1, 54321), 54321);
  const a = 0xabcd;
  const invA = gf16Inv(a);
  assertEquals(gf16Mul(a, invA), 1);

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
  assertEquals(repaired[1], dataSlices[1]);
  assertEquals(repaired[4], dataSlices[4]);
});

Deno.test("par2: createPar2, verifyPar2, and repairWithPar2 restore multi-slice file corruption", async () => {
  const original = new Uint8Array(12_345);
  for (let i = 0; i < original.length; i++) {
    original[i] = (i * 29 + (i >>> 5) * 11) & 0xff;
  }

  const created = await createPar2(
    [{ name: "payload.bin", data: original }],
    { redundancyPct: 20 },
  );

  assertEquals(new TextDecoder().decode(created.combinedPar2.subarray(0, 8)), "PAR2\0PKT");
  assertEquals(created.dataSliceCount >= 4, true);
  assertEquals(created.recoverySliceCount >= 1, true);

  const packets = parsePar2Packets(created.combinedPar2);
  assertEquals(packets.some((p) => p.type === "Main"), true);
  assertEquals(packets.some((p) => p.type === "FileDesc"), true);
  assertEquals(packets.some((p) => p.type === "IFSC"), true);
  assertEquals(packets.some((p) => p.type === "RecvSlic"), true);

  const cleanReport = await verifyPar2([created.combinedPar2], [{ name: "payload.bin", data: original }]);
  assertEquals(cleanReport.files.length, 1);
  assertEquals(cleanReport.files[0].status, "intact");
  assertEquals(cleanReport.canRepair, true);

  // Flip bytes in slice 0 and slice 2
  const damaged = new Uint8Array(original);
  damaged[10] ^= 0xff;
  damaged[11] ^= 0x55;
  if (damaged.length > created.sliceSize * 2 + 5) {
    damaged[created.sliceSize * 2 + 4] ^= 0xaa;
  }

  const damagedReport = await verifyPar2([created.combinedPar2], [{ name: "payload.bin", data: damaged }]);
  assertEquals(damagedReport.files[0].status, "damaged");
  assertEquals(damagedReport.files[0].damagedSlices.length >= 1, true);
  assertEquals(damagedReport.canRepair, true);

  const repaired = await repairWithPar2([created.combinedPar2], [{ name: "payload.bin", data: damaged }]);
  assertEquals(repaired.length, 1);
  assertEquals(repaired[0].data, original);
  assertEquals(repaired[0].repairedSlices >= 1, true);
});

Deno.test("par2: rejects corrupt/oversized packets and unrecoverable excessive damage", async () => {
  const original = new Uint8Array(4096).fill(0x42);
  const created = await createPar2([{ name: "small.bin", data: original }], { redundancyPct: 10 });

  // Corrupt every byte of the file so damaged slices exceed recovery slice count
  const destroyed = new Uint8Array(4096).fill(0x99);
  const report = await verifyPar2([created.combinedPar2], [{ name: "small.bin", data: destroyed }]);
  assertEquals(report.canRepair, false);

  let repairFailed = false;
  try {
    await repairWithPar2([created.combinedPar2], [{ name: "small.bin", data: destroyed }]);
  } catch (err) {
    repairFailed = /insufficient|cannot repair|recovery slices/i.test(String((err as Error).message));
  }
  assertEquals(repairFailed, true);

  // Malformed magic/length packet must throw cleanly, never RangeError
  let parseFailed = false;
  try {
    parsePar2Packets(new Uint8Array([0x50, 0x41, 0x52, 0x32, 0x00, 0x50, 0x4b, 0x54, 0xff, 0xff]));
  } catch {
    parseFailed = true;
  }
  assertEquals(parseFailed, true);
});
