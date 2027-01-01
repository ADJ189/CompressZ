import { test } from "node:test";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import {
  AVIF_DEFAULT_OPTIONS,
  JSQUASH_AVIF_ST_URL,
  avifCqLevelFromUnit,
  avifQualityFromUnit,
  encodeAvifWasm,
  setAvifEncoderForTesting,
  setAvifMainThreadEncoderForTesting,
} from "../src/lib/avifEncode.ts";
import { deduplicateBatchNames } from "../src/lib/batchDownload.ts";

test("avifEncode: targets single-threaded codec/enc/avif_enc.js (never avif_enc_mt)", async () => {
  assert.deepStrictEqual(JSQUASH_AVIF_ST_URL, "https://esm.sh/@jsquash/avif@1.3.0/codec/enc/avif_enc.js");
  assert.ok(!JSQUASH_AVIF_ST_URL.includes("avif_enc_mt"));
  assert.deepStrictEqual(AVIF_DEFAULT_OPTIONS.speed, 6);

  const workerSrc = await readFile(new URL("../src/lib/avifWorker.ts", import.meta.url), "utf-8");
  const codeOnly = workerSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.ok(codeOnly.includes("avif_enc.js"));
  assert.ok(!codeOnly.includes("avif_enc_mt"));
});

test("avifEncode: falls back cleanly to main-thread encoder when global Worker is undefined", async () => {
  const globalObj = globalThis as unknown as { Worker?: unknown };
  const origWorker = globalObj.Worker;
  globalObj.Worker = undefined;
  const fakeImage = { width: 2, height: 2, data: new Uint8ClampedArray(2 * 2 * 4) } as ImageData;
  let mainThreadCalled = false;

  setAvifMainThreadEncoderForTesting(async () => {
    mainThreadCalled = true;
    return new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70]).buffer;
  });

  try {
    const blob = await encodeAvifWasm(fakeImage, 0.7);
    assert.ok(mainThreadCalled, "Expected main-thread fallback encoder to run when Worker is undefined");
    assert.deepStrictEqual(blob.type, "image/avif");
    assert.deepStrictEqual(blob.size, 8);
  } finally {
    setAvifMainThreadEncoderForTesting(null);
    globalObj.Worker = origWorker;
  }
});

test("avifEncode: setAvifEncoderForTesting passes speed 6 and cqLevel 19", async () => {
  const fakeImage = { width: 2, height: 2, data: new Uint8ClampedArray(2 * 2 * 4) } as ImageData;

  setAvifEncoderForTesting(async (_data, options = {}) => {
    assert.deepStrictEqual(options.speed, 6);
    assert.deepStrictEqual(options.cqLevel, 19);
    return new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70]).buffer;
  });

  try {
    const blob = await encodeAvifWasm(fakeImage, 0.7);
    assert.deepStrictEqual(blob.type, "image/avif");
    assert.deepStrictEqual(blob.size, 8);
  } finally {
    setAvifEncoderForTesting(null);
  }
});

test("avifEncode: avifQualityFromUnit maps 0.01..0.99 to 1..100", () => {
  assert.deepStrictEqual(avifQualityFromUnit(0.01), 1);
  assert.deepStrictEqual(avifQualityFromUnit(0.7), 70);
  assert.deepStrictEqual(avifQualityFromUnit(0.82), 82);
  assert.deepStrictEqual(avifQualityFromUnit(0.99), 99);
  assert.deepStrictEqual(avifQualityFromUnit(2), 99);
  assert.deepStrictEqual(avifQualityFromUnit(-1), 1);
  assert.deepStrictEqual(avifQualityFromUnit(Number.NaN), 70);
});

test("avifEncode: encodeAvifWasm maps quality to inverted cqLevel with speed 6 and produces distinct outputs", async () => {
  assert.deepStrictEqual(avifCqLevelFromUnit(0.99), 1);
  assert.deepStrictEqual(avifCqLevelFromUnit(0.7), 19);
  assert.deepStrictEqual(avifCqLevelFromUnit(0.01), 62);
  assert.deepStrictEqual(avifCqLevelFromUnit(Number.NaN), 19);

  const seenOptions: Array<{ cqLevel?: number; speed?: number }> = [];
  const fakeImage = { width: 4, height: 4, data: new Uint8ClampedArray(4 * 4 * 4) } as ImageData;

  setAvifEncoderForTesting(async (_data, options = {}) => {
    seenOptions.push(options);
    // Simulate higher cqLevel (lower visual quality) producing a smaller byte payload
    const byteCount = Math.max(8, 96 - (options.cqLevel ?? 33));
    const bytes = new Uint8Array(byteCount).fill(options.cqLevel ?? 33);
    return bytes.buffer;
  });

  try {
    const lowBlob = await encodeAvifWasm(fakeImage, 0.2);
    const highBlob = await encodeAvifWasm(fakeImage, 0.9);

    assert.deepStrictEqual(seenOptions.length, 2);
    assert.deepStrictEqual(seenOptions[0].speed, 6);
    assert.deepStrictEqual(seenOptions[1].speed, 6);
    assert.ok((seenOptions[0].cqLevel ?? 0) > (seenOptions[1].cqLevel ?? 0), "Higher quality must produce a lower cqLevel");
    assert.deepStrictEqual(lowBlob.type, "image/avif");
    assert.deepStrictEqual(highBlob.type, "image/avif");

    const lowBytes = new Uint8Array(await lowBlob.arrayBuffer());
    const highBytes = new Uint8Array(await highBlob.arrayBuffer());
    assert.ok(lowBytes.length !== highBytes.length || lowBytes[0] !== highBytes[0], "Low and high quality outputs must differ");
  } finally {
    setAvifEncoderForTesting(null);
  }
});

test("batchDownload: deduplicateBatchNames renames colliding output filenames", () => {
  const b1 = new Blob(["a"]);
  const b2 = new Blob(["b"]);
  const b3 = new Blob(["c"]);
  const b4 = new Blob(["d"]);

  const out = deduplicateBatchNames([
    { name: "photo.avif", blob: b1 },
    { name: "Photo.avif", blob: b2 },
    { name: "photo.avif", blob: b3 },
    { name: "other.avif", blob: b4 },
  ]);

  assert.deepStrictEqual(out.map((i) => i.name), ["photo.avif", "Photo (2).avif", "photo (3).avif", "other.avif"]);
});
