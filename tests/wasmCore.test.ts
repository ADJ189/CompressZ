import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { argon2idAsync } from "@noble/hashes/argon2.js";
import { assert, assertEquals } from "./assert.ts";
import {
  initCoreWasmFromBytes,
  crc32CoreWasmSync,
  md5CoreWasmSync,
  salvagePdfObjectsWasm,
} from "../src/lib/wasm/coreWasm.ts";
import { initCryptoWasmFromBytes, argon2idWasm } from "../src/lib/wasm/cryptoWasm.ts";
import { initCodecsWasmFromBytes } from "../src/lib/wasm/codecsWasm.ts";
import { createOfficeWasmImports } from "../src/lib/conversions/officeWorker.ts";
import { fetchAndInstantiateTrusted, gunzipBytes } from "../src/lib/wasm/verifiedWasm.ts";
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

Deno.test("wasmCore: compressz_core (baseline + SIMD) CRC-32, MD5, GF(2^8)/GF(2^16) RS, and PDF salvage", async () => {
  for (const filename of ["compressz_core.wasm", "compressz_core_simd.wasm"]) {
    const wasmBytes = await readFile(join(process.cwd(), "public", "wasm", filename));
    const exp = await initCoreWasmFromBytes(wasmBytes);
    assert(exp !== null, `Expected ${filename} to instantiate`);

    // 1. CRC-32 vector
    const check = new TextEncoder().encode("123456789");
    assertEquals(crc32CoreWasmSync(check), 0xcbf43926);
    assertEquals(computeCrc32(check), 0xcbf43926);

    // 2. MD5 vector
    const abc = new TextEncoder().encode("abc");
    const md5Hex = Array.from(md5CoreWasmSync(abc) ?? [])
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    assertEquals(md5Hex, "900150983cd24fb0d6963f7d28e17f72");
    assertEquals(Array.from(md5(abc)), Array.from(md5CoreWasmSync(abc)!));

    // 3. GF(2^8) Reed-Solomon FEC round-trip
    const s0 = new Uint8Array(64).fill(0xaa);
    const s1 = new Uint8Array(64).fill(0x55);
    const parity = rsEncodeGf8([s0, s1], 2);
    const recovered8 = rsDecodeGf8([new Uint8Array(64), s1, parity[0], parity[1]], [false, true, true, true], 2);
    assertEquals(Array.from(recovered8[0]), Array.from(s0));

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
    assert(report.canRepair && report.missingOrDamagedSlices === 1);
    const repaired = await repairWithPar2([par.combinedPar2], [{ name: "test.bin", data: damaged }]);
    assertEquals(Array.from(repaired[0].data), Array.from(payload));

    // 5. PDF XRef Salvage parity
    const pdfBytes = new TextEncoder().encode(
      "%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n2 0 obj\n<< /Length 12 >>\nstream\n99 0 obj\nendstream\nendobj\n%%EOF",
    );
    const wasmSalvage = await salvagePdfObjectsWasm(pdfBytes, MAX_RECOVERABLE_OBJECTS);
    const tsSalvage = salvagePdfObjects(pdfBytes);
    assert(wasmSalvage !== null);
    assertEquals(wasmSalvage.hasHeader, tsSalvage.hasHeader);
    assertEquals(wasmSalvage.hasEof, tsSalvage.hasEof);
    assertEquals(wasmSalvage.rootObject, tsSalvage.rootObject);
    assertEquals(wasmSalvage.objectOffsets.get(1), tsSalvage.objectOffsets.get(1));
    assertEquals(wasmSalvage.objectOffsets.get(2), tsSalvage.objectOffsets.get(2));
    assertEquals(wasmSalvage.objectOffsets.has(99), false);
  }
});

Deno.test("wasmCrypto: compressz_crypto Argon2id matches @noble/hashes RFC 9106", async () => {
  for (const filename of ["compressz_crypto.wasm", "compressz_crypto_simd.wasm"]) {
    const wasmBytes = await readFile(join(process.cwd(), "public", "wasm", filename));
    const exp = await initCryptoWasmFromBytes(wasmBytes);
    assert(exp !== null, `Expected ${filename} to instantiate`);

    const pwd = new TextEncoder().encode("correct-horse-battery-staple");
    const salt = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
    const wasmKey = await argon2idWasm(pwd, salt, 2, 1024, 1, 32);
    const jsKey = await argon2idAsync(pwd, salt, { t: 2, m: 1024, p: 1, dkLen: 32 });
    assert(wasmKey !== null);
    assertEquals(Array.from(wasmKey), Array.from(jsKey));
  }
});

Deno.test("wasmCodecs: compressz_codecs PNG optimizer, quantized PNG/APNG, and TIFF round-trip", async () => {
  for (const filename of ["compressz_codecs.wasm", "compressz_codecs_simd.wasm"]) {
    const wasmBytes = await readFile(join(process.cwd(), "public", "wasm", filename));
    const exp = await initCodecsWasmFromBytes(wasmBytes);
    assert(exp !== null, `Expected ${filename} to instantiate`);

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
    assert(qPng.length > 8 && qPng[0] === 0x89 && qPng[1] === 0x50);
    const optPng = await optimizePngWasm(qPng, 3);
    assert(optPng.length <= qPng.length && optPng[0] === 0x89);

    const apng = await encodeApngFrames([rgba, rgba], w, h, [40, 40], 64);
    const split = await splitApngFrames(apng);
    assertEquals(split.width, w);
    assertEquals(split.height, h);
    assertEquals(split.frames.length, 2);

    const tif = await encodeTiffBytes(rgba, w, h);
    const decTif = decodeTiffBytes(tif);
    assertEquals((await decTif).width, w);
    assertEquals((await decTif).height, h);
    assertEquals(Array.from((await decTif).data), Array.from(rgba));
  }
});

Deno.test("verifiedWasm: rejects tampered or untrusted WASM bytes before instantiation", async () => {
  const validBytes = await readFile(join(process.cwd(), "public", "wasm", "compressz_core.wasm"));
  const tampered = new Uint8Array(validBytes);
  tampered[tampered.length - 1] ^= 0xff;
  const res = await initCoreWasmFromBytes(tampered);
  assertEquals(res, null);

  const garbage = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff]);
  assertEquals(await initCoreWasmFromBytes(garbage), null);
});

Deno.test("verifiedWasm: handles both gzipped and HTTP-decompressed .wasm.gz streams securely", async () => {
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
    assert(expGz !== null, "Expected gzipped compressz_office.wasm.gz to instantiate");

    // 2. HTTP-decompressed response (server sent Content-Encoding: gzip so fetch returns 0x00 0x61 0x73 0x6d)
    globalThis.fetch = (async () => new Response(new Uint8Array(rawWasm), { status: 200 })) as typeof fetch;
    const expRaw = await fetchAndInstantiateTrusted("/wasm/compressz_office.wasm.gz", {
      gzip: true,
      maxBytes: 64 * 1024 * 1024,
      imports: createOfficeWasmImports,
    });
    assert(expRaw !== null, "Expected transparently decompressed compressz_office.wasm.gz to instantiate");

    // 3. Tampered decompressed payload must still fail raw SHA-256 verification
    const tampered = new Uint8Array(rawWasm);
    tampered[tampered.length - 1] ^= 0xff;
    globalThis.fetch = (async () => new Response(tampered, { status: 200 })) as typeof fetch;
    const expBad = await fetchAndInstantiateTrusted("/wasm/compressz_office.wasm.gz", {
      gzip: true,
      maxBytes: 64 * 1024 * 1024,
      imports: createOfficeWasmImports,
    });
    assertEquals(expBad, null);
  } finally {
    globalThis.fetch = origFetch;
  }
});
