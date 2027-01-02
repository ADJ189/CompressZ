import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { argon2idAsync } from "@noble/hashes/argon2.js";
import assert from "node:assert/strict";
import {
  initCoreWasmFromBytes,
  crc32CoreWasmSync,
  md5CoreWasmSync,
  salvagePdfObjectsWasm,
  optimizeSvgCoreWasm,
  inspectPdfSummaryWasm,
  diffLinesCoreWasm,
  stripContainerMetadataCoreWasmSync,
  detectMagicCategoryCoreWasmSync,
  scanTarEntriesCoreWasmSync,
} from "../src/lib/wasm/coreWasm.ts";
import { initCryptoWasmFromBytes, argon2idWasm } from "../src/lib/wasm/cryptoWasm.ts";
import {
  decodeGifFirstFrameRustWasm,
  decodeGifRustWasm,
  decodeJpegRustWasm,
  decodeWebpRustWasm,
  encodeWebpLosslessRustWasm,
  getCodecsWasm,
  initCodecsWasmFromBytes,
  resetCodecsWasmForTesting,
} from "../src/lib/wasm/codecsWasm.ts";
import {
  convertWithOfficeWasmDetailed,
  initOfficeWasmFromBytes,
} from "../src/lib/conversions/officeWasm.ts";
import { createOfficeWasmImports } from "../src/lib/conversions/officeWorker.ts";
import { encodeOdtFromBlocks, encodeOdsFromSheets, encodeOdpFromSlides } from "../src/lib/conversions/odf.ts";
import { encodeRtfFromPages } from "../src/lib/conversions/rtf.ts";
import { encodeEpubFromPages } from "../src/lib/conversions/epub.ts";
import { fetchAndInstantiateTrusted, gunzipBytes } from "../src/lib/wasm/verifiedWasm.ts";
import { WASM_SHA256 } from "../src/lib/wasm/wasmChecksums.ts";
import { computeCrc32 } from "../src/lib/wasmMath.ts";
import { createPar2, md5, repairWithPar2, verifyPar2 } from "../src/lib/par2.ts";
import { rsDecodeGf8, rsEncodeGf8 } from "../src/lib/reedSolomon.ts";
import { MAX_RECOVERABLE_OBJECTS, salvagePdfObjects } from "../src/lib/pdfTools/repairPdf.ts";
import { optimizePngWasm } from "../src/lib/codecs/oxipngCodec.ts";
import {
  decodeTiffBytes,
  encodeApngFrames,
  encodeQuantizedPng,
  encodeTiffBytes,
  splitApngFrames,
} from "../src/lib/codecs/tiffApngCodec.ts";

test("wasmCore: compressz_core (baseline + SIMD) CRC-32, MD5, GF(2^8)/GF(2^16) RS, and PDF salvage", async () => {
  for (const filename of ["compressz_core.wasm", "compressz_core_simd.wasm"]) {
    const wasmBytes = await readFile(join(process.cwd(), "public", "wasm", filename));
    const exp = await initCoreWasmFromBytes(wasmBytes);
    assert.ok(exp !== null, `Expected ${filename} to instantiate`);

    // 1. CRC-32 vector
    const check = new TextEncoder().encode("123456789");
    assert.deepStrictEqual(crc32CoreWasmSync(check), 0xcbf43926);
    assert.deepStrictEqual(computeCrc32(check), 0xcbf43926);

    // 2. MD5 vector
    const abc = new TextEncoder().encode("abc");
    const md5Hex = Array.from(md5CoreWasmSync(abc) ?? [])
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    assert.deepStrictEqual(md5Hex, "900150983cd24fb0d6963f7d28e17f72");
    assert.deepStrictEqual(Array.from(md5(abc)), Array.from(md5CoreWasmSync(abc)!));

    // 3. GF(2^8) Reed-Solomon FEC round-trip
    const s0 = new Uint8Array(64).fill(0xaa);
    const s1 = new Uint8Array(64).fill(0x55);
    const parity = rsEncodeGf8([s0, s1], 2);
    const recovered8 = rsDecodeGf8([new Uint8Array(64), s1, parity[0], parity[1]], [false, true, true, true], 2);
    assert.deepStrictEqual(Array.from(recovered8[0]), Array.from(s0));

    // 4. PAR2 GF(2^16) create -> damage -> verify -> repair
    const payload = new Uint8Array(2048);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 19) & 255;
    const par = await createPar2([{ name: "test.bin", data: payload }], {
      redundancyPct: 20,
      blockSize: 512,
    });
    const damaged = new Uint8Array(payload);
    damaged.fill(0, 512, 1024);
    const report = await verifyPar2([par.combinedPar2], [{ name: "test.bin", data: damaged }]);
    assert.ok(report.canRepair && report.missingOrDamagedSlices === 1);
    const repaired = await repairWithPar2([par.combinedPar2], [{ name: "test.bin", data: damaged }]);
    assert.deepStrictEqual(Array.from(repaired[0].data), Array.from(payload));

    // 5. PDF XRef Salvage parity
    const pdfBytes = new TextEncoder().encode(
      "%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n2 0 obj\n<< /Length 12 >>\nstream\n99 0 obj\nendstream\nendobj\n%%EOF",
    );
    const wasmSalvage = await salvagePdfObjectsWasm(pdfBytes, MAX_RECOVERABLE_OBJECTS);
    const tsSalvage = salvagePdfObjects(pdfBytes);
    assert.ok(wasmSalvage !== null);
    assert.deepStrictEqual(wasmSalvage.hasHeader, tsSalvage.hasHeader);
    assert.deepStrictEqual(wasmSalvage.hasEof, tsSalvage.hasEof);
    assert.deepStrictEqual(wasmSalvage.rootObject, tsSalvage.rootObject);
    assert.deepStrictEqual(wasmSalvage.objectOffsets.get(1), tsSalvage.objectOffsets.get(1));
    assert.deepStrictEqual(wasmSalvage.objectOffsets.get(2), tsSalvage.objectOffsets.get(2));
    assert.deepStrictEqual(wasmSalvage.objectOffsets.has(99), false);

    // 6. SVG compaction, PDF pre-scanner, and Myers/LCS line diff
    const compactedSvg = await optimizeSvgCoreWasm(
      `<svg width="10" height="10"><!-- strip --><g> </g><path d="M 10.0001 20.3004 L 30.2501 40.0000"/></svg>`,
    );
    assert.ok(compactedSvg !== null && compactedSvg.includes('d="M10 20.3L30.25 40"'));
    assert.ok(!compactedSvg.includes("<!-- strip -->"));

    const summary = await inspectPdfSummaryWasm(pdfBytes);
    assert.ok(summary !== null && summary.version === "1.7");

    const ops = await diffLinesCoreWasm("alpha\nbeta\ngamma", "alpha\nBETA\ngamma\ndelta");
    assert.ok(ops !== null && ops.some((o) => o.op === "del") && ops.some((o) => o.op === "add"));

    // 7. Magic sniffer, lossless JPEG strip (including MPF, trailing GPS & Orientation), and TAR scanner parity
    assert.deepStrictEqual(detectMagicCategoryCoreWasmSync(pdfBytes), "pdf");
    const jpegProbe = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x08, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]);
    const stripped = stripContainerMetadataCoreWasmSync(jpegProbe, false);
    assert.ok(stripped !== null && stripped.strippedSegments.includes("APP1 (EXIF)") && stripped.bytes.length === 8);

    const tiffOrient = new Uint8Array(26);
    tiffOrient[0] = 0x49;
    tiffOrient[1] = 0x49;
    new DataView(tiffOrient.buffer).setUint16(2, 42, true);
    new DataView(tiffOrient.buffer).setUint32(4, 8, true);
    new DataView(tiffOrient.buffer).setUint16(8, 1, true);
    new DataView(tiffOrient.buffer).setUint16(10, 0x0112, true);
    new DataView(tiffOrient.buffer).setUint16(12, 3, true);
    new DataView(tiffOrient.buffer).setUint32(14, 1, true);
    new DataView(tiffOrient.buffer).setUint16(18, 6, true);
    const app1Len = 2 + 6 + tiffOrient.length;
    const scanTail = new Uint8Array([
      0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
      0x11, 0xff, 0x00, 0x22, 0xff, 0xd0, 0x33, 0xff, 0xd9,
    ]);
    const trailingGps = new TextEncoder().encode("Exif\0\0GPS_TRAIL!");
    const mpfPayload = new Uint8Array([0x4d, 0x50, 0x46, 0x00, 0x01, 0x02]);
    const richJpeg = new Uint8Array([
      0xff, 0xd8,
      0xff, 0xe1, (app1Len >> 8) & 0xff, app1Len & 0xff, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, ...tiffOrient,
      0xff, 0xe2, 0x00, 2 + mpfPayload.length, ...mpfPayload,
      ...scanTail,
      0xff, 0xd8, 0xff, 0xe1, 0x00, 2 + trailingGps.length, ...trailingGps, 0xff, 0xd9,
    ]);
    const richKeep = stripContainerMetadataCoreWasmSync(richJpeg, false, true);
    assert.ok(richKeep !== null);
    assert.ok(richKeep.strippedSegments.includes("APP1 (EXIF)"));
    assert.ok(richKeep.strippedSegments.includes("APP2 (MPF)"));
    assert.ok(richKeep.strippedSegments.includes("Trailing data"));
    assert.ok(!new TextDecoder("latin1").decode(richKeep.bytes).includes("GPS_TRAIL!"));
    assert.deepStrictEqual(richKeep.bytes.length, 2 + 36 + scanTail.length);
    assert.deepStrictEqual(new DataView(richKeep.bytes.buffer, richKeep.bytes.byteOffset).getUint16(2 + 28, true), 6);

    const richDrop = stripContainerMetadataCoreWasmSync(richJpeg, false, false);
    assert.ok(richDrop !== null);
    assert.deepStrictEqual(richDrop.bytes.length, 2 + scanTail.length);

    // Primary JPEG lacking EOI before appended secondary JPEG SOI must still drop secondary image & GPS
    const scanNoEoi = scanTail.subarray(0, scanTail.length - 2);
    const noEoiJpeg = new Uint8Array([
      0xff, 0xd8,
      ...scanNoEoi,
      0xff, 0xd8, 0xff, 0xe1, 0x00, 2 + trailingGps.length, ...trailingGps, 0xff, 0xd9,
    ]);
    const noEoiStripped = stripContainerMetadataCoreWasmSync(noEoiJpeg, false, false);
    assert.ok(noEoiStripped !== null, `${filename} failed missing-EOI strip`);
    assert.ok(noEoiStripped.strippedSegments.includes("Trailing data"), `${filename} did not report trailing data`);
    assert.ok(!new TextDecoder("latin1").decode(noEoiStripped.bytes).includes("GPS_TRAIL!"), `${filename} leaked GPS_TRAIL!`);
    assert.deepStrictEqual(noEoiStripped.bytes.length, 2 + scanNoEoi.length);

    const badTar = new Uint8Array(1024);
    badTar[0] = 0x61;
    badTar[148] = 0x39;
    const tarScan = scanTarEntriesCoreWasmSync(badTar, 100, 1024 * 1024);
    assert.ok(tarScan !== null && !tarScan.ok);
  }
});

test("wasmCrypto: compressz_crypto Argon2id matches @noble/hashes RFC 9106", async () => {
  for (const filename of ["compressz_crypto.wasm", "compressz_crypto_simd.wasm"]) {
    const wasmBytes = await readFile(join(process.cwd(), "public", "wasm", filename));
    const exp = await initCryptoWasmFromBytes(wasmBytes);
    assert.ok(exp !== null, `Expected ${filename} to instantiate`);

    const pwd = new TextEncoder().encode("correct-horse-battery-staple");
    const salt = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
    const wasmKey = await argon2idWasm(pwd, salt, 2, 1024, 1, 32);
    const jsKey = await argon2idAsync(pwd, salt, { t: 2, m: 1024, p: 1, dkLen: 32 });
    assert.ok(wasmKey !== null);
    assert.deepStrictEqual(Array.from(wasmKey), Array.from(jsKey));
  }
});

test("wasmCodecs: compressz_codecs PNG optimizer, quantized PNG/APNG, and TIFF round-trip", async () => {
  for (const filename of ["compressz_codecs.wasm", "compressz_codecs_simd.wasm"]) {
    const wasmBytes = await readFile(join(process.cwd(), "public", "wasm", filename));
    const exp = await initCodecsWasmFromBytes(wasmBytes);
    assert.ok(exp !== null, `Expected ${filename} to instantiate`);

    const w = 16;
    const h = 16;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        rgba[i] = (x * 16) & 255;
        rgba[i + 1] = (y * 16) & 255;
        rgba[i + 2] = 128;
        rgba[i + 3] = 255;
      }
    }

    const qPng = await encodeQuantizedPng(rgba, w, h, 0.5);
    assert.ok(qPng.length > 8 && qPng[0] === 0x89 && qPng[1] === 0x50);
    const optPng = await optimizePngWasm(qPng, 3);
    assert.ok(optPng.length <= qPng.length && optPng[0] === 0x89);

    const apng = await encodeApngFrames([rgba, rgba], w, h, [40, 40], 64);
    const split = await splitApngFrames(apng);
    assert.deepStrictEqual(split.width, w);
    assert.deepStrictEqual(split.height, h);
    assert.deepStrictEqual(split.frames.length, 2);

    const tif = await encodeTiffBytes(rgba, w, h);
    const decTif = await decodeTiffBytes(tif);
    assert.deepStrictEqual(decTif.width, w);
    assert.deepStrictEqual(decTif.height, h);
    assert.deepStrictEqual(Array.from(decTif.data), Array.from(rgba));

    // Regression: 17x2 RGB8 TIFF with 16x16 tiles and 1 unspecified extra sample (no right-edge tile bleed)
    const { tifBytes: tiledTif, expectedRgba: tiledExpected } = buildTiledRgb8ExtraSampleTiff17x2();
    const decTiled = await decodeTiffBytes(tiledTif);
    assert.deepStrictEqual(decTiled.width, 17);
    assert.deepStrictEqual(decTiled.height, 2);
    assert.deepStrictEqual(Array.from(decTiled.data), Array.from(tiledExpected));
  }
});

function buildTiledRgb8ExtraSampleTiff17x2(): { tifBytes: Uint8Array; expectedRgba: Uint8Array } {
  const w = 17;
  const h = 2;
  const tileW = 16;
  const tileH = 16;
  const tileBytes = tileW * tileH * 4;
  const expectedRgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      expectedRgba[idx] = 10 + x;
      expectedRgba[idx + 1] = 100 + y * 50;
      expectedRgba[idx + 2] = 200 - x * 3;
      expectedRgba[idx + 3] = 255;
    }
  }
  const tile0 = new Uint8Array(tileBytes).fill(0xde);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < tileW; x++) {
      const dst = (y * tileW + x) * 4;
      const src = (y * w + x) * 4;
      tile0[dst] = expectedRgba[src];
      tile0[dst + 1] = expectedRgba[src + 1];
      tile0[dst + 2] = expectedRgba[src + 2];
      tile0[dst + 3] = 0x55;
    }
  }
  const tile1 = new Uint8Array(tileBytes).fill(0xde);
  for (let y = 0; y < h; y++) {
    const dst0 = y * tileW * 4;
    const src = (y * w + 16) * 4;
    tile1[dst0] = expectedRgba[src];
    tile1[dst0 + 1] = expectedRgba[src + 1];
    tile1[dst0 + 2] = expectedRgba[src + 2];
    tile1[dst0 + 3] = 0x55;
    for (let x = 1; x < tileW; x++) {
      const dst = (y * tileW + x) * 4;
      tile1[dst] = 0xaa;
      tile1[dst + 1] = 0xbb;
      tile1[dst + 2] = 0xcc;
      tile1[dst + 3] = 0xdd;
    }
  }
  const numEntries = 12;
  const ifdStart = 8;
  const bpsOffset = ifdStart + 2 + numEntries * 12 + 4;
  const tileOffsetsOffset = bpsOffset + 8;
  const tileCountsOffset = tileOffsetsOffset + 8;
  const tile0Offset = tileCountsOffset + 8;
  const tile1Offset = tile0Offset + tileBytes;
  const buf = new ArrayBuffer(tile1Offset + tileBytes);
  const bytes = new Uint8Array(buf);
  const dv = new DataView(buf);
  bytes[0] = 0x49;
  bytes[1] = 0x49;
  dv.setUint16(2, 42, true);
  dv.setUint32(4, ifdStart, true);
  dv.setUint16(ifdStart, numEntries, true);
  let pos = ifdStart + 2;
  const pushEntry = (tag: number, ty: number, count: number, val: number) => {
    dv.setUint16(pos, tag, true);
    dv.setUint16(pos + 2, ty, true);
    dv.setUint32(pos + 4, count, true);
    dv.setUint32(pos + 8, val, true);
    pos += 12;
  };
  pushEntry(256, 4, 1, w);
  pushEntry(257, 4, 1, h);
  pushEntry(258, 3, 4, bpsOffset);
  pushEntry(259, 3, 1, 1);
  pushEntry(262, 3, 1, 2);
  pushEntry(277, 3, 1, 4);
  pushEntry(284, 3, 1, 1);
  pushEntry(322, 4, 1, tileW);
  pushEntry(323, 4, 1, tileH);
  pushEntry(324, 4, 2, tileOffsetsOffset);
  pushEntry(325, 4, 2, tileCountsOffset);
  pushEntry(338, 3, 1, 0);
  dv.setUint32(pos, 0, true);
  for (let i = 0; i < 4; i++) dv.setUint16(bpsOffset + i * 2, 8, true);
  dv.setUint32(tileOffsetsOffset, tile0Offset, true);
  dv.setUint32(tileOffsetsOffset + 4, tile1Offset, true);
  dv.setUint32(tileCountsOffset, tileBytes, true);
  dv.setUint32(tileCountsOffset + 4, tileBytes, true);
  bytes.set(tile0, tile0Offset);
  bytes.set(tile1, tile1Offset);
  return { tifBytes: bytes, expectedRgba };
}

test("verifiedWasm: rejects tampered or untrusted WASM bytes before instantiation", async () => {
  const validBytes = await readFile(join(process.cwd(), "public", "wasm", "compressz_core.wasm"));
  const tampered = new Uint8Array(validBytes);
  tampered[tampered.length - 1] ^= 0xff;
  const res = await initCoreWasmFromBytes(tampered);
  assert.deepStrictEqual(res, null);

  const garbage = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff]);
  assert.deepStrictEqual(await initCoreWasmFromBytes(garbage), null);
});

test("verifiedWasm: handles both gzipped and HTTP-decompressed .wasm.gz streams securely", async () => {
  const gzBytes = await readFile(join(process.cwd(), "public", "wasm", "compressz_office.wasm.gz"));
  const rawWasm = await gunzipBytes(new Uint8Array(gzBytes));
  const origFetch = globalThis.fetch;

  try {
    // 1. Standard raw .wasm.gz response (no Content-Encoding decompression)
    globalThis.fetch = (async () => new Response(new Uint8Array(gzBytes), { status: 200 })) as typeof fetch;
    const expGz = await fetchAndInstantiateTrusted("/wasm/compressz_office.wasm.gz", {
      gzip: true,
      maxBytes: 64 * 1024 * 1024,
      imports: createOfficeWasmImports,
    });
    assert.ok(expGz !== null, "Expected gzipped compressz_office.wasm.gz to instantiate");

    // 2. HTTP-decompressed response (server sent Content-Encoding: gzip so fetch returns 0x00 0x61 0x73 0x6d)
    globalThis.fetch = (async () => new Response(new Uint8Array(rawWasm), { status: 200 })) as typeof fetch;
    const expRaw = await fetchAndInstantiateTrusted("/wasm/compressz_office.wasm.gz", {
      gzip: true,
      maxBytes: 64 * 1024 * 1024,
      imports: createOfficeWasmImports,
    });
    assert.ok(expRaw !== null, "Expected transparently decompressed compressz_office.wasm.gz to instantiate");

    // 3. Tampered decompressed payload must still fail raw SHA-256 verification
    const tampered = new Uint8Array(rawWasm);
    tampered[tampered.length - 1] ^= 0xff;
    globalThis.fetch = (async () => new Response(tampered, { status: 200 })) as typeof fetch;
    const expBad = await fetchAndInstantiateTrusted("/wasm/compressz_office.wasm.gz", {
      gzip: true,
      maxBytes: 64 * 1024 * 1024,
      imports: createOfficeWasmImports,
    });
    assert.deepStrictEqual(expBad, null);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("verifiedWasm: versions fetch URLs with digest and retries mismatches with cache reload", async () => {
  const validBytes = await readFile(join(process.cwd(), "public", "wasm", "compressz_core.wasm"));
  const staleBytes = new Uint8Array(validBytes);
  staleBytes[staleBytes.length - 1] ^= 0xff;
  const expectedPrefix = WASM_SHA256["/wasm/compressz_core.wasm"].slice(0, 16);
  const origFetch = globalThis.fetch;

  try {
    const seen: Array<{ url: string; cache: RequestCache | undefined }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push({ url, cache: init?.cache });
      if (seen.length === 1) {
        return new Response(staleBytes, { status: 200 });
      }
      return new Response(new Uint8Array(validBytes), { status: 200 });
    }) as typeof fetch;

    const exp = await fetchAndInstantiateTrusted("/wasm/compressz_core.wasm");
    assert.ok(exp !== null, "Expected revalidated fetch to instantiate valid WASM");
    assert.deepStrictEqual(seen.length, 2);
    assert.deepStrictEqual(seen[0].url, `/wasm/compressz_core.wasm?v=${expectedPrefix}`);
    assert.deepStrictEqual(seen[0].cache, undefined);
    assert.deepStrictEqual(seen[1].url, `/wasm/compressz_core.wasm?v=${expectedPrefix}`);
    assert.deepStrictEqual(seen[1].cache, "reload");

    // Repeated mismatch after cache reload must still fail closed.
    const failSeen: Array<RequestCache | undefined> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      failSeen.push(init?.cache);
      return new Response(staleBytes, { status: 200 });
    }) as typeof fetch;
    const failed = await fetchAndInstantiateTrusted("/wasm/compressz_core.wasm");
    assert.deepStrictEqual(failed, null);
    assert.deepStrictEqual(failSeen.length, 2);
    assert.deepStrictEqual(failSeen[1], "reload");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("wasmCore: compressz_codecs (baseline + SIMD) WebP lossless roundtrip & GIF/JPEG ABI", async () => {
  for (const filename of ["compressz_codecs.wasm", "compressz_codecs_simd.wasm"]) {
    const wasmBytes = await readFile(join(process.cwd(), "public", "wasm", filename));
    const exp = await initCodecsWasmFromBytes(wasmBytes);
    assert.ok(exp !== null, `Expected ${filename} to instantiate`);

    const rgba = new Uint8ClampedArray([
      255, 0, 0, 255,
      0, 255, 0, 255,
      0, 0, 255, 255,
      255, 255, 0, 255,
    ]);
    const webp = await encodeWebpLosslessRustWasm(rgba, 2, 2);
    assert.ok(webp !== null && webp.length > 12, `${filename} failed WebP lossless encode`);
    assert.deepStrictEqual(String.fromCharCode(...webp.slice(0, 4)), "RIFF");
    assert.deepStrictEqual(String.fromCharCode(...webp.slice(8, 12)), "WEBP");

    const decodedWebp = await decodeWebpRustWasm(webp);
    assert.ok(decodedWebp !== null, `${filename} failed WebP decode`);
    assert.deepStrictEqual(decodedWebp.width, 2);
    assert.deepStrictEqual(decodedWebp.height, 2);
    assert.deepStrictEqual(Array.from(decodedWebp.data), Array.from(rgba));

    // Minimal 1x1 GIF89a (red pixel #ff0000)
    const gif1x1 = new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
      0x01, 0x00, 0x01, 0x00, // 1x1
      0x80, 0x00, 0x00, // GCT 2 colors
      0xff, 0x00, 0x00, // color 0: red
      0x00, 0x00, 0x00, // color 1: black
      0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, // image descriptor
      0x02, 0x02, 0x44, 0x01, 0x00, // LZW min=2, 1 data sub-block, terminator
      0x3b, // trailer
    ]);
    const decodedGif = await decodeGifRustWasm(gif1x1);
    assert.ok(decodedGif !== null && decodedGif.frames.length === 1, `${filename} failed GIF decode`);
    assert.deepStrictEqual(decodedGif.width, 1);
    assert.deepStrictEqual(decodedGif.height, 1);
    assert.deepStrictEqual(Array.from(decodedGif.frames[0]), [255, 0, 0, 255]);

    const firstFrame = await decodeGifFirstFrameRustWasm(gif1x1);
    assert.ok(firstFrame !== null, "Expected first-frame GIF decode to succeed");
    assert.deepStrictEqual(firstFrame.width, 1);
    assert.deepStrictEqual(firstFrame.height, 1);
    assert.deepStrictEqual(Array.from(firstFrame.data), [255, 0, 0, 255]);

    const oversizedGif = new Uint8Array(gif1x1);
    oversizedGif[6] = 5000 & 0xff;
    oversizedGif[7] = (5000 >> 8) & 0xff;
    oversizedGif[8] = 5000 & 0xff;
    oversizedGif[9] = (5000 >> 8) & 0xff;
    assert.deepStrictEqual(await decodeGifRustWasm(oversizedGif), null);
    assert.deepStrictEqual(await decodeGifFirstFrameRustWasm(oversizedGif), null);

    // Minimal valid 1x1 red RGB JPEG fixture (#fe0000 after YCbCr quantization)
    const jpeg1x1Base64 =
      "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD50ooor8MP9Uz/2Q==";
    const jpeg1x1 = Uint8Array.from(atob(jpeg1x1Base64), (c) => c.charCodeAt(0));
    const decodedJpeg = await decodeJpegRustWasm(jpeg1x1);
    assert.ok(decodedJpeg !== null, "Expected valid 1x1 JPEG fixture to decode");
    assert.deepStrictEqual(decodedJpeg.width, 1);
    assert.deepStrictEqual(decodedJpeg.height, 1);
    assert.deepStrictEqual(decodedJpeg.data.length, 4);
    assert.ok(decodedJpeg.data[0] > 200 && decodedJpeg.data[1] < 30 && decodedJpeg.data[2] < 30 && decodedJpeg.data[3] === 255);

    assert.deepStrictEqual(await decodeJpegRustWasm(new Uint8Array([1, 2, 3, 4])), null);
  }
});

test("wasmCore: getCodecsWasm applies brief retry cooldown after persistent failure", async () => {
  const origFetch = globalThis.fetch;
  let fetchCount = 0;
  try {
    resetCodecsWasmForTesting();
    globalThis.fetch = (async () => {
      fetchCount++;
      return new Response(null, { status: 500 });
    }) as typeof fetch;

    const first = await getCodecsWasm();
    assert.deepStrictEqual(first, null);
    const afterFirstFailure = fetchCount;
    assert.ok(afterFirstFailure >= 1, "Expected initial failed fetch attempt");

    // Subsequent immediate call during cooldown must not repeat fetch requests
    const second = await getCodecsWasm();
    assert.deepStrictEqual(second, null);
    assert.deepStrictEqual(fetchCount, afterFirstFailure);

    // Explicit reset/re-init still recovers cleanly
    const wasmBytes = await readFile(join(process.cwd(), "public", "wasm", "compressz_codecs.wasm"));
    assert.ok((await initCodecsWasmFromBytes(wasmBytes)) !== null);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("wasmCore: compressz_office converts ODT, ODS, ODP, RTF, and EPUB to PDF", async () => {
  const gzBytes = await readFile(join(process.cwd(), "public", "wasm", "compressz_office.wasm.gz"));
  const exp = await initOfficeWasmFromBytes(new Uint8Array(gzBytes), true);
  assert.ok(exp !== null, "Expected compressz_office.wasm.gz to instantiate");

  const odt = await encodeOdtFromBlocks([[
    { type: "heading", level: 1, text: "ODT WASM Test" },
    { type: "paragraph", text: "Pure-Rust OpenDocument text pipeline." },
  ]]);
  const ods = await encodeOdsFromSheets([{ name: "Budget", grid: [["Item", "Cost"], ["Server", "0"]] }]);
  const odp = await encodeOdpFromSlides([[{ type: "heading", level: 1, text: "Impress Slide" }, { type: "paragraph", text: "Deck body" }]]);
  const rtf = encodeRtfFromPages([[{ type: "heading", level: 1, text: "RTF WASM Test" }, { type: "paragraph", text: "Hello from RTF." }]]);
  const epub = await encodeEpubFromPages("WASM Book", [[{ type: "heading", level: 1, text: "Chapter 1" }, { type: "paragraph", text: "EPUB story line." }]]);

  const g = globalThis as { Worker?: unknown };
  const prevWorker = g.Worker;
  g.Worker = undefined;
  try {
    for (const [ext, bytes] of [
      ["odt", odt],
      ["ods", ods],
      ["odp", odp],
      ["rtf", rtf],
      ["epub", epub],
    ] as const) {
      const file = new File([new Uint8Array(bytes)], `sample.${ext}`);
      const out = await convertWithOfficeWasmDetailed(file, ext, "pdf");
      assert.ok(out.pdf.length > 200, `Expected non-empty PDF for .${ext}`);
      assert.deepStrictEqual(String.fromCharCode(...out.pdf.slice(0, 5)), "%PDF-");
    }
  } finally {
    g.Worker = prevWorker;
  }
});
