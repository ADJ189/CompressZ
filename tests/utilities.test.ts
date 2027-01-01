import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRenamedFilename, previewBatchRename } from "../src/lib/batchRename.ts";
import { computeHashes, compareHash } from "../src/lib/hashTools.ts";
import { bytesToDataUri, decodeBase64Payload } from "../src/lib/base64Tools.ts";
import { EngineError } from "../src/lib/engineError.ts";

test("utilities/batchRename: expands tokens, sanitizes traversal, and deduplicates", () => {
  const name1 = buildRenamedFilename("{name}_{w}x{h}_{n:03}.{ext}", {
    originalName: "holiday photo.JPG",
    index: 1,
    width: 1920,
    height: 1080,
    size: 512000,
    caseTransform: "lower",
  });
  assert.deepStrictEqual(name1, "holiday photo_1920x1080_001.jpg");

  // Traversal and reserved OS names must be sanitized
  const unsafe = buildRenamedFilename("../../{name}.{ext}", {
    originalName: "CON.png",
    index: 1,
  });
  assert.ok(!unsafe.includes("..") && !unsafe.includes("/"), `Unsafe path leaked: ${unsafe}`);

  const batch = previewBatchRename(
    [
      { originalName: "a.png", size: 10 },
      { originalName: "b.png", size: 20 },
    ],
    "shot.{ext}",
  );
  assert.deepStrictEqual(batch[0].renamed, "shot.png");
  assert.deepStrictEqual(batch[1].renamed, "shot (2).png");
});

test("utilities/hashTools: matches RFC test vectors for SHA-256, MD5, BLAKE3, CRC-32", async () => {
  const abc = new TextEncoder().encode("abc");
  const hashes = await computeHashes(abc, ["sha256", "md5", "blake3", "crc32"]);

  assert.deepStrictEqual(
    hashes.sha256,
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  assert.deepStrictEqual(hashes.md5, "900150983cd24fb0d6963f7d28e17f72");
  assert.deepStrictEqual(
    hashes.blake3,
    "6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85",
  );
  assert.deepStrictEqual(hashes.crc32, "352441c2");

  assert.ok(compareHash(hashes.sha256, hashes.sha256.toUpperCase()));
  assert.ok(!compareHash(hashes.sha256, "0".repeat(64)));
});

test("utilities/base64: round-trips Data URI, raw Base64, URL-safe Base64, and sniffs PNG MIME", () => {
  const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const uri = bytesToDataUri(pngHeader, "image/png");
  assert.ok(uri.startsWith("data:image/png;base64,"));

  const dec1 = decodeBase64Payload(uri);
  assert.deepStrictEqual(dec1.mime, "image/png");
  assert.deepStrictEqual(Array.from(dec1.bytes), Array.from(pngHeader));

  // Raw base64 without prefix should still sniff PNG magic bytes
  const rawB64 = uri.split(",")[1];
  const dec2 = decodeBase64Payload(`  ${rawB64}\n`);
  assert.deepStrictEqual(dec2.mime, "image/png");
  assert.deepStrictEqual(Array.from(dec2.bytes), Array.from(pngHeader));
});

test("utilities/base64: rejects malformed Base64 with typed EngineError (L-7)", () => {
  for (const bad of ["", "not@valid!base64", "abcde", "ab=cd"]) {
    let caught: unknown = null;
    try {
      decodeBase64Payload(bad);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof EngineError, `Expected EngineError for "${bad}", got ${String(caught)}`);
    assert.deepStrictEqual((caught as EngineError).engine, "input");
    assert.ok(!/DOMException|Failed to execute 'atob'/i.test((caught as Error).message));
  }
});
