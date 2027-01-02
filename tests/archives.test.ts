/**
 * archives.test.ts — Unit tests for TAR, GZIP, and multi-file archive packing.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { writeTar, readTar, streamTar, sanitizeTarPath } from "../src/lib/tar.ts";
import {
  createArchive,
  extractArchive,
  buildSha256Manifest,
  buildSha256ManifestFromBlobs,
  streamCreateArchive,
  streamCompressBytes,
  streamDecompressBytes,
  gzipUncompressedSize,
  MAX_DECOMPRESSED_BYTES,
} from "../src/lib/archives.ts";

test("tar: writeTar and readTar round-trip multiple files with exact data", () => {
  const enc = new TextEncoder();
  const entries = [
    { name: "document.txt", data: enc.encode("Hello World, CompressZ TAR archive!") },
    { name: "nested/data.json", data: enc.encode(JSON.stringify({ hello: "world", count: 42 })) },
    { name: "empty.bin", data: new Uint8Array(0) },
  ];

  const tarBytes = writeTar(entries);
  assert.deepStrictEqual(tarBytes.length > 512 * 3, true);

  const restored = readTar(tarBytes);
  assert.deepStrictEqual(restored.length, 3);
  assert.deepStrictEqual(restored[0].name, "document.txt");
  assert.deepStrictEqual(new TextDecoder().decode(restored[0].data), "Hello World, CompressZ TAR archive!");
  assert.deepStrictEqual(restored[1].name, "nested/data.json");
  assert.deepStrictEqual(new TextDecoder().decode(restored[1].data), JSON.stringify({ hello: "world", count: 42 }));
  assert.deepStrictEqual(restored[2].name, "empty.bin");
  assert.deepStrictEqual(restored[2].data.length, 0);
});

test("archives: createArchive and extractArchive round-trip ZIP", async () => {
  const enc = new TextEncoder();
  const files = [
    { name: "a.txt", data: enc.encode("Alpha content") },
    { name: "b.txt", data: enc.encode("Beta content") },
  ];

  const archive = await createArchive(files, "zip", "test-bundle");
  assert.deepStrictEqual(archive.filename, "test-bundle.zip");
  assert.deepStrictEqual(archive.mimeType, "application/zip");
  assert.deepStrictEqual(archive.compressedBytes > 0, true);

  const extracted = await extractArchive(archive.data, archive.filename);
  assert.deepStrictEqual(extracted.length, 2);
  assert.deepStrictEqual(extracted.some((f) => f.name === "a.txt" && new TextDecoder().decode(f.data) === "Alpha content"), true);
  assert.deepStrictEqual(extracted.some((f) => f.name === "b.txt" && new TextDecoder().decode(f.data) === "Beta content"), true);
});

test("tar: readTar resets pendingName when followed by non-regular or symlink entries", () => {
  const enc = new TextEncoder();

  // 1. Create a GNU long name header ('L') for a symlink
  const longName = "skipped-symlink-long-target.txt";
  const longNameData = enc.encode(`${longName}\0`);
  const lHeader = new Uint8Array(512);
  lHeader.set(enc.encode("././@LongLink"), 0);
  // size octal at 124..135
  const lSizeOct = longNameData.length.toString(8).padStart(11, "0");
  lHeader.set(enc.encode(lSizeOct), 124);
  lHeader[156] = 0x4c; // 'L'
  lHeader.set(enc.encode("ustar\0"), 257);
  // Checksum
  lHeader.fill(0x20, 148, 156);
  let lSum = 0;
  for (let i = 0; i < 512; i++) lSum += lHeader[i];
  lHeader.set(enc.encode(lSum.toString(8).padStart(6, "0") + "\0 "), 148);

  const lPadding = new Uint8Array((512 - (longNameData.length % 512)) % 512);

  // 2. Create symlink entry (typeflag '2')
  const sHeader = new Uint8Array(512);
  sHeader.set(enc.encode("symlink-entry"), 0);
  sHeader.set(enc.encode("00000000000"), 124); // size 0
  sHeader[156] = 0x32; // '2' = symlink
  sHeader.set(enc.encode("ustar\0"), 257);
  sHeader.fill(0x20, 148, 156);
  let sSum = 0;
  for (let i = 0; i < 512; i++) sSum += sHeader[i];
  sHeader.set(enc.encode(sSum.toString(8).padStart(6, "0") + "\0 "), 148);

  // 3. Create regular file entry (typeflag '0')
  const rData = enc.encode("Real regular file content");
  const rHeader = new Uint8Array(512);
  rHeader.set(enc.encode("actual-regular-file.txt"), 0);
  const rSizeOct = rData.length.toString(8).padStart(11, "0");
  rHeader.set(enc.encode(rSizeOct), 124);
  rHeader[156] = 0x30; // '0' = regular file
  rHeader.set(enc.encode("ustar\0"), 257);
  rHeader.fill(0x20, 148, 156);
  let rSum = 0;
  for (let i = 0; i < 512; i++) rSum += rHeader[i];
  rHeader.set(enc.encode(rSum.toString(8).padStart(6, "0") + "\0 "), 148);

  const rPadding = new Uint8Array((512 - (rData.length % 512)) % 512);
  const terminator = new Uint8Array(1024);

  // Concatenate all chunks
  const totalLen =
    lHeader.length + longNameData.length + lPadding.length +
    sHeader.length +
    rHeader.length + rData.length + rPadding.length +
    terminator.length;
  const tarBytes = new Uint8Array(totalLen);
  let pos = 0;
  for (const chunk of [lHeader, longNameData, lPadding, sHeader, rHeader, rData, rPadding, terminator]) {
    tarBytes.set(chunk, pos);
    pos += chunk.length;
  }

  const entries = readTar(tarBytes);
  assert.deepStrictEqual(entries.length, 1);
  assert.deepStrictEqual(entries[0].name, "actual-regular-file.txt", "Regular file must NOT inherit the long name of a skipped entry");
});


test("archives: createArchive and extractArchive round-trip TAR", async () => {
  const enc = new TextEncoder();
  const files = [
    { name: "log1.txt", data: enc.encode("Log entry 1") },
    { name: "log2.txt", data: enc.encode("Log entry 2") },
  ];

  const archive = await createArchive(files, "tar", "logs");
  assert.deepStrictEqual(archive.filename, "logs.tar");
  assert.deepStrictEqual(archive.mimeType, "application/x-tar");

  const extracted = await extractArchive(archive.data, archive.filename);
  assert.deepStrictEqual(extracted.length, 2);
  assert.deepStrictEqual(extracted[0].name, "log1.txt");
  assert.deepStrictEqual(new TextDecoder().decode(extracted[0].data), "Log entry 1");
});

test("tar: readTar skips directories and respects typeflag", () => {
  const enc = new TextEncoder();
  // Build a synthetic TAR with a directory entry (typeflag '5') and a file entry (typeflag '0')
  const dirBlock = new Uint8Array(512);
  const fileBlock = new Uint8Array(512);
  const fileData = enc.encode("Hello from file");
  const dataBlock = new Uint8Array(512);
  dataBlock.set(fileData, 0);

  // Directory header
  dirBlock.set(enc.encode("mydir/"), 0);
  dirBlock[156] = "5".charCodeAt(0);

  // File header
  fileBlock.set(enc.encode("mydir/file.txt"), 0);
  fileBlock[156] = "0".charCodeAt(0);
  // size octal
  fileBlock.set(enc.encode(fileData.length.toString(8).padStart(11, "0") + " "), 124);

  const eof = new Uint8Array(1024);
  const tar = new Uint8Array(512 + 512 + 512 + 1024);
  tar.set(dirBlock, 0);
  tar.set(fileBlock, 512);
  tar.set(dataBlock, 1024);
  tar.set(eof, 1536);

  const parsed = readTar(tar);
  // Directory should be skipped, only regular file returned
  assert.deepStrictEqual(parsed.length, 1);
  assert.deepStrictEqual(parsed[0].name, "mydir/file.txt");
  assert.deepStrictEqual(new TextDecoder().decode(parsed[0].data), "Hello from file");
});

// ── Hardening: H1/H2 (malformed headers, caps) ────────────────

test("tar: negative size field throws instead of looping forever", () => {
  const enc = new TextEncoder();
  const block = new Uint8Array(512);
  block.set(enc.encode("bomb.txt"), 0);
  block[156] = 0x30; // regular file
  block.set(enc.encode("-00000001000"), 124); // -512 in octal, no terminator

  const started = Date.now();
  let message = "";
  try {
    readTar(block);
  } catch (err) {
    message = String((err as Error).message);
  }
  // A regression here would hang the process rather than fail, so assert the
  // throw *and* that it happened immediately.
  assert.deepStrictEqual(/not a nonnegative octal integer/.test(message), true);
  assert.deepStrictEqual(Date.now() - started < 1000, true);
});

test("tar: entry size pointing outside the archive is rejected", () => {
  const enc = new TextEncoder();
  const header = new Uint8Array(512);
  header.set(enc.encode("huge.bin"), 0);
  header[156] = 0x30;
  header.set(enc.encode("00000007777 "), 124); // 4095 bytes, only 512 present

  let message = "";
  try {
    readTar(header);
  } catch (err) {
    message = String((err as Error).message);
  }
  assert.deepStrictEqual(/outside the archive/.test(message), true);
});

test("tar: readTar enforces the entry-count safety cap", () => {
  const enc = new TextEncoder();
  const entries = Array.from({ length: 4 }, (_, i) => ({
    name: `f${i}.txt`,
    data: enc.encode("x"),
  }));
  const tar = writeTar(entries);

  let message = "";
  try {
    readTar(tar, { maxEntries: 2 });
  } catch (err) {
    message = String((err as Error).message);
  }
  assert.deepStrictEqual(/safety limit/.test(message), true);
});

test("tar: readTar enforces the total-size safety cap", () => {
  const enc = new TextEncoder();
  const tar = writeTar([
    { name: "a.bin", data: enc.encode("aa") },
    { name: "b.bin", data: enc.encode("bb") },
  ]);

  let message = "";
  try {
    readTar(tar, { maxTotalBytes: 1 });
  } catch (err) {
    message = String((err as Error).message);
  }
  assert.deepStrictEqual(/Decompressed data exceeds/.test(message), true);
});

test("tar: entry names are sanitized on write and on read", () => {
  const enc = new TextEncoder();

  // Write side: this is what writeTar actually puts in the header.
  const written = readTar(writeTar([{ name: "../../etc/passwd", data: enc.encode("x") }]));
  assert.deepStrictEqual(written[0].name, "etc/passwd");

  assert.deepStrictEqual(sanitizeTarPath("C:\\Windows\\system32\\evil.dll"), "Windows/system32/evil.dll");
  assert.deepStrictEqual(sanitizeTarPath("/abs/../x.txt"), "abs/x.txt");
  assert.deepStrictEqual(sanitizeTarPath(""), "file");

  // Read side: hand-build a header so writeTar's own sanitising cannot mask a
  // missing sanitise in readTar.
  const header = new Uint8Array(512);
  header.set(enc.encode("../../escape.txt"), 0);
  header[156] = 0x30;
  header.set(enc.encode("00000000001 "), 124);
  const tar = new Uint8Array(1024);
  tar.set(header, 0);
  tar[512] = 0x41;
  assert.deepStrictEqual(readTar(tar)[0].name, "escape.txt");
});

test("tar: readTar preserves leading and trailing spaces in name and prefix fields while stripping NULs", () => {
  const enc = new TextEncoder();
  const buildEntry = (name: string, prefix: string, payload: string): Uint8Array => {
    const data = enc.encode(payload);
    const header = new Uint8Array(512);
    header.set(enc.encode(name), 0);
    header.set(enc.encode("0000644\0"), 100);
    header.set(enc.encode(data.length.toString(8).padStart(11, "0") + "\0"), 124);
    header.fill(0x20, 148, 156);
    header[156] = 0x30; // regular file
    header.set(enc.encode("ustar\0"), 257);
    header[263] = 0x30;
    header[264] = 0x30;
    if (prefix) header.set(enc.encode(prefix), 345);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    header.set(enc.encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);
    const pad = new Uint8Array((512 - (data.length % 512)) % 512);
    const out = new Uint8Array(512 + data.length + pad.length);
    out.set(header, 0);
    out.set(data, 512);
    return out;
  };

  // Standard entry exercises WASM fast path; trailing PAX record exercises pure-JS fallback
  const entryA = buildEntry(" padded name.txt ", " dir ", "alpha");
  const paxPayload = enc.encode("14 path=pax.txt\n");
  const paxHeader = new Uint8Array(512);
  paxHeader.set(enc.encode("PaxHeaders/entry"), 0);
  paxHeader.set(enc.encode(paxPayload.length.toString(8).padStart(11, "0") + "\0"), 124);
  paxHeader.fill(0x20, 148, 156);
  paxHeader[156] = 0x78; // 'x' = PAX extended header forces JS fallback
  paxHeader.set(enc.encode("ustar\0"), 257);
  paxHeader[263] = 0x30;
  paxHeader[264] = 0x30;
  let paxSum = 0;
  for (let i = 0; i < 512; i++) paxSum += paxHeader[i];
  paxHeader.set(enc.encode(paxSum.toString(8).padStart(6, "0") + "\0 "), 148);
  const paxPad = new Uint8Array(512 - (paxPayload.length % 512));
  const entryB = buildEntry("tail.txt", "", "beta");
  const eof = new Uint8Array(1024);

  const tarWasm = new Uint8Array(entryA.length + eof.length);
  tarWasm.set(entryA, 0);
  const parsedWasm = readTar(tarWasm);
  assert.deepStrictEqual(parsedWasm.length, 1);
  assert.deepStrictEqual(parsedWasm[0].name, " dir / padded name.txt ");

  const tarJs = new Uint8Array(entryA.length + paxHeader.length + 512 + entryB.length + eof.length);
  let pos = 0;
  for (const part of [entryA, paxHeader, paxPayload, paxPad, entryB]) {
    tarJs.set(part, pos);
    pos += part.length;
  }
  const parsedJs = readTar(tarJs);
  assert.deepStrictEqual(parsedJs.length, 2);
  assert.deepStrictEqual(parsedJs[0].name, " dir / padded name.txt ");
  assert.deepStrictEqual(parsedJs[1].name, "pax.txt");
});

// ── Hardening: H3 (gzip bomb) ─────────────────────────────────

test("archives: decompression cancels once the output limit is exceeded", async () => {
  const big = new Uint8Array(2 * 1024 * 1024); // zero-filled → tiny gzip payload
  const gz = await streamCompressBytes(big, "gzip");
  assert.deepStrictEqual(gz.length < big.length, true);

  let message = "";
  try {
    await streamDecompressBytes(gz, "gzip", 64 * 1024);
  } catch (err) {
    message = String((err as Error).message);
  }
  assert.deepStrictEqual(/exceeds/.test(message), true);
});

test("archives: gzip pre-check rejects a declared size above the limit", async () => {
  const gz = await streamCompressBytes(new TextEncoder().encode("tiny"), "gzip");
  assert.deepStrictEqual(gzipUncompressedSize(gz), 4);

  const dv = new DataView(gz.buffer, gz.byteOffset, gz.byteLength);
  dv.setUint32(gz.length - 4, 0x7fffffff, true); // lie about ISIZE

  let message = "";
  try {
    await extractArchive(gz, "bomb.gz");
  } catch (err) {
    message = String((err as Error).message);
  }
  assert.deepStrictEqual(/exceeds/.test(message), true);
});

test("archives: extractArchive detects magic signature when filename extension is unrecognized", async () => {
  const created = await createArchive(
    [{ name: "sig.txt", data: new TextEncoder().encode("Detected by magic") }],
    "zip",
    "renamed",
  );
  const extracted = await extractArchive(created.data, "backup.dat");
  assert.deepStrictEqual(extracted.length, 1);
  assert.deepStrictEqual(extracted[0].name, "sig.txt");
  assert.deepStrictEqual(new TextDecoder().decode(extracted[0].data), "Detected by magic");
});

test("archives: plain tar extraction enforces MAX_DECOMPRESSED_BYTES limit", async () => {
  const fakeTar = new Uint8Array(MAX_DECOMPRESSED_BYTES + 1024);
  let message = "";
  try {
    await extractArchive(fakeTar, "huge.tar");
  } catch (err) {
    message = String((err as Error).message);
  }
  assert.deepStrictEqual(/exceeds 256 MB limit/.test(message), true);
});

test("archives: streamCompressBytes propagates writer errors when stream aborts", async () => {
  const origCS = globalThis.CompressionStream;
  try {
    (globalThis as any).CompressionStream = class MockFailingCompressionStream {
      writable = {
        getWriter: () => ({
          write: () => Promise.reject(new Error("Writer stream disk failure")),
          close: () => Promise.resolve(),
          abort: () => Promise.resolve(),
        }),
      };
      readable = {
        getReader: () => ({
          read: () => Promise.resolve({ done: true, value: undefined }),
        }),
      };
    };

    let caughtError = false;
    try {
      await streamCompressBytes(new Uint8Array([1, 2, 3, 4]));
    } catch (err: any) {
      caughtError = true;
      assert.deepStrictEqual(err.message, "Writer stream disk failure");
    }
    assert.deepStrictEqual(caughtError, true);
  } finally {
    globalThis.CompressionStream = origCS;
  }
});

test("tar & archives: streamTar and streamCreateArchive round-trip tar and tar.gz", async () => {
  const tarChunks: Uint8Array[] = [];
  await streamTar(
    [
      { name: "a.txt", file: new Blob(["Streaming TAR alpha"]) },
      { name: "nested/b.txt", file: new Blob(["Streaming TAR beta"]) },
    ],
    async (c) => { tarChunks.push(new Uint8Array(c)); },
    { chunkSize: 8 },
  );

  const rawTar = new Uint8Array(tarChunks.reduce((s, c) => s + c.length, 0));
  let pos = 0;
  for (const c of tarChunks) {
    rawTar.set(c, pos);
    pos += c.length;
  }
  const tarEntries = readTar(rawTar);
  assert.deepStrictEqual(tarEntries.length, 2);
  assert.deepStrictEqual(new TextDecoder().decode(tarEntries[0].data), "Streaming TAR alpha");

  const tgzChunks: Uint8Array[] = [];
  await streamCreateArchive(
    [{ name: "x.txt", file: new Blob(["Streaming TGZ payload"]) }],
    "tar.gz",
    async (c) => { tgzChunks.push(new Uint8Array(c)); },
  );
  const tgzBytes = new Uint8Array(tgzChunks.reduce((s, c) => s + c.length, 0));
  let tPos = 0;
  for (const c of tgzChunks) {
    tgzBytes.set(c, tPos);
    tPos += c.length;
  }
  const unpacked = await extractArchive(tgzBytes, "bundle.tar.gz");
  assert.deepStrictEqual(unpacked.length, 1);
  assert.deepStrictEqual(new TextDecoder().decode(unpacked[0].data), "Streaming TGZ payload");
});

test("tar & archives: streamTar rejects invalid chunkSize before emitting and streamCreateArchive cleans up on sink error", async () => {
  for (const badSize of [0, -1, 1.5, NaN, Infinity]) {
    let sinkInvoked = false;
    let errMsg = "";
    try {
      await streamTar(
        [{ name: "a.txt", file: new Blob(["abc"]) }],
        async () => {
          sinkInvoked = true;
        },
        { chunkSize: badSize },
      );
    } catch (err) {
      errMsg = String((err as Error).message);
    }
    assert.deepStrictEqual(sinkInvoked, false, `Must reject chunkSize=${String(badSize)} before invoking sink`);
    assert.deepStrictEqual(/Invalid TAR stream chunkSize/i.test(errMsg), true);
  }

  let calls = 0;
  let sinkErr: unknown = null;
  try {
    await streamCreateArchive(
      [{ name: "big.bin", file: new Blob([new Uint8Array(2 * 1024 * 1024)]) }],
      "tar.gz",
      async () => {
        calls++;
        if (calls >= 1) {
          throw new Error("Simulated tar.gz sink abort");
        }
      },
    );
  } catch (err) {
    sinkErr = err;
  }
  assert.deepStrictEqual((sinkErr as Error)?.message, "Simulated tar.gz sink abort");
});

test("archives: includeChecksums embeds verifiable CHECKSUMS.sha256 manifest in ZIP and TAR archives", async () => {
  const enc = new TextEncoder();
  const alphaBytes = enc.encode("Alpha payload");
  const files = [
    { name: "alpha.txt", data: alphaBytes },
    { name: "nested/beta.bin", data: new Uint8Array([1, 2, 3, 4, 5]) },
  ];

  // Independent SHA-256 digest of "Alpha payload" computed directly via WebCrypto
  const alphaDigest = await crypto.subtle.digest("SHA-256", alphaBytes as BufferSource);
  const expectedAlphaHex = Array.from(new Uint8Array(alphaDigest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

  const manifestBytes = await buildSha256Manifest(files);
  const manifestText = new TextDecoder().decode(manifestBytes);
  assert.deepStrictEqual(manifestText.includes(`${expectedAlphaHex}  alpha.txt`), true);
  assert.deepStrictEqual(/^[0-9a-f]{64} {2}nested\/beta\.bin$/m.test(manifestText), true);

  const zipArchive = await createArchive(files, "zip", "bundle", undefined, {
    includeChecksums: true,
  });
  const unpackedZip = await extractArchive(zipArchive.data, zipArchive.filename);
  const zipChecksum = unpackedZip.find((e) => e.name === "CHECKSUMS.sha256");
  assert.deepStrictEqual(zipChecksum !== undefined, true);
  assert.deepStrictEqual(new TextDecoder().decode(zipChecksum!.data), manifestText);

  const tarArchive = await createArchive(files, "tar", "bundle", undefined, {
    includeChecksums: true,
  });
  const unpackedTar = await extractArchive(tarArchive.data, tarArchive.filename);
  const tarChecksum = unpackedTar.find((e) => e.name === "CHECKSUMS.sha256");
  assert.deepStrictEqual(tarChecksum !== undefined, true);
  assert.deepStrictEqual(new TextDecoder().decode(tarChecksum!.data), manifestText);
  assert.deepStrictEqual(unpackedTar.some(
      (e) => e.name === "alpha.txt" && new TextDecoder().decode(e.data) === "Alpha payload",
    ), true);
});

test("archives: TAR path planning aligns collisions and 100-byte limits with manifests and streaming", async () => {
  const enc = new TextEncoder();
  const longA = `${"a".repeat(98)}_one.txt`;
  const longB = `${"a".repeat(98)}_two.txt`;
  const files = [
    { name: longA, data: enc.encode("first long") },
    { name: longB, data: enc.encode("second long") },
    { name: "CHECKSUMS.sha256", data: enc.encode("user checksum 1") },
    { name: "CHECKSUMS.sha256", data: enc.encode("user checksum 2") },
  ];

  const tarArchive = await createArchive(files, "tar", "longs", undefined, {
    includeChecksums: true,
  });
  const unpacked = await extractArchive(tarArchive.data, tarArchive.filename);
  assert.deepStrictEqual(unpacked.length, 5);
  const manifestEntry = unpacked.find((e) => e.name === "CHECKSUMS (3).sha256");
  assert.deepStrictEqual(manifestEntry !== undefined, true);
  const manifestLines = new TextDecoder().decode(manifestEntry!.data).trim().split("\n");
  assert.deepStrictEqual(manifestLines.length, 4);
  const entryNames = unpacked.filter((e) => e.name !== "CHECKSUMS (3).sha256").map((e) => e.name);
  for (let i = 0; i < 4; i++) {
    assert.deepStrictEqual(manifestLines[i].endsWith(`  ${entryNames[i]}`), true);
  }

  // Streaming TAR applies the exact same path plan and GNU checksum escaping
  const specialFiles = [
    { name: "line\nbreak.txt", file: new Blob(["newline payload"]) },
    { name: "line\rreturn.txt", file: new Blob(["cr payload"]) },
    { name: "CHECKSUMS.sha256", file: new Blob(["user manifest"]) },
  ];
  const { manifestData, entryPaths, manifestPath } = await buildSha256ManifestFromBlobs(
    specialFiles,
    { format: "tar.gz" },
  );
  assert.deepStrictEqual(manifestPath, "CHECKSUMS (2).sha256");
  const streamedText = new TextDecoder().decode(manifestData);
  assert.deepStrictEqual(/^\\[0-9a-f]{64} {2}line\\nbreak\.txt$/m.test(streamedText), true);
  assert.deepStrictEqual(/^\\[0-9a-f]{64} {2}line\\rreturn\.txt$/m.test(streamedText), true);
  assert.deepStrictEqual(/^[0-9a-f]{64} {2}CHECKSUMS\.sha256$/m.test(streamedText), true);

  const tgzChunks: Uint8Array[] = [];
  await streamCreateArchive(
    [
      ...specialFiles.map((f, i) => ({ name: entryPaths[i], file: f.file })),
      { name: manifestPath, file: new Blob([manifestData as unknown as BlobPart]) },
    ],
    "tar.gz",
    async (c) => {
      tgzChunks.push(new Uint8Array(c));
    },
  );
  const tgzBytes = new Uint8Array(tgzChunks.reduce((s, c) => s + c.length, 0));
  let pos = 0;
  for (const c of tgzChunks) {
    tgzBytes.set(c, pos);
    pos += c.length;
  }
  const unpackedStream = await extractArchive(tgzBytes, "stream.tar.gz");
  assert.deepStrictEqual(unpackedStream.length, 4);
  for (let i = 0; i < specialFiles.length; i++) {
    const extracted = unpackedStream.find((e) => e.name === entryPaths[i]);
    assert.deepStrictEqual(extracted !== undefined, true, `Missing payload entry ${entryPaths[i]}`);
    assert.deepStrictEqual(extracted!.data, new Uint8Array(await specialFiles[i].file.arrayBuffer()));
  }
  const unpackedManifest = unpackedStream.find((e) => e.name === manifestPath);
  assert.deepStrictEqual(unpackedManifest !== undefined, true);
  assert.deepStrictEqual(unpackedManifest!.data, manifestData);

  // Idempotent canonicalization: "../C:/nested.txt" and "nested.txt" must collide cleanly
  assert.deepStrictEqual(sanitizeTarPath("../C:/nested.txt"), "nested.txt");
  const driveTar = await createArchive(
    [
      { name: "../C:/nested.txt", data: enc.encode("first") },
      { name: "nested.txt", data: enc.encode("second") },
    ],
    "tar",
    "drive",
    undefined,
    { includeChecksums: true },
  );
  const unpackedDrive = await extractArchive(driveTar.data, driveTar.filename);
  assert.deepStrictEqual(unpackedDrive.map((e) => e.name), ["nested.txt", "nested (2).txt", "CHECKSUMS.sha256"]);
});

test("archives: extractArchive handles >1000 ZIP entries created by the app", async () => {
  const enc = new TextEncoder();
  const files = Array.from({ length: 1001 }, (_, i) => ({
    name: `item-${String(i).padStart(4, "0")}.txt`,
    data: enc.encode(`payload-${i}`),
  }));
  const zip = await createArchive(files, "zip", "many-files");
  const extracted = await extractArchive(zip.data, zip.filename);
  assert.deepStrictEqual(extracted.length, 1001);
  assert.deepStrictEqual(new TextDecoder().decode(extracted[1000].data), "payload-1000");
});

test("tar: preserves >100-byte paths via UStar prefix and GNU longname without losing extensions", () => {
  const enc = new TextEncoder();
  const deepPath = `${"folder/".repeat(20)}final-report-document.pdf`;
  assert.ok(deepPath.length > 140 && deepPath.length < 255);

  const singleLong = `${"very_long_filename_segment_".repeat(5)}report.docx`;
  assert.ok(singleLong.length > 120);

  const tarBytes = writeTar([
    { name: deepPath, data: enc.encode("deep") },
    { name: singleLong, data: enc.encode("single") },
  ]);
  const extracted = readTar(tarBytes);
  assert.deepStrictEqual(extracted.length, 2);
  assert.deepStrictEqual(extracted[0].name, deepPath);
  assert.deepStrictEqual(extracted[1].name, singleLong);
  assert.deepStrictEqual(new TextDecoder().decode(extracted[0].data), "deep");
  assert.deepStrictEqual(new TextDecoder().decode(extracted[1].data), "single");
});

test("archives: Workbench ZIP with >1 MiB zero-filled file round-trips through extractArchive", async () => {
  const zeros = new Uint8Array(2 * 1024 * 1024);
  const archive = await createArchive([{ name: "zeros.bin", data: zeros }], "zip", "zeros");
  const extracted = await extractArchive(archive.data, archive.filename);
  assert.deepStrictEqual(extracted.length, 1);
  assert.deepStrictEqual(extracted[0].name, "zeros.bin");
  assert.deepStrictEqual(extracted[0].data.length, zeros.length);
});

test("archives: streamCreateArchive ZIP with >1 MiB zero-filled file falls back to STORE and extracts", async () => {
  const zeros = new Uint8Array(2 * 1024 * 1024);
  const chunks: Uint8Array[] = [];
  await streamCreateArchive(
    [{ name: "zeros.bin", file: new Blob([zeros]) }],
    "zip",
    async (c) => { chunks.push(new Uint8Array(c)); },
  );
  const combined = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
  let off = 0;
  for (const c of chunks) {
    combined.set(c, off);
    off += c.length;
  }
  const dv = new DataView(combined.buffer, combined.byteOffset, combined.byteLength);
  const nameLen = dv.getUint16(26, true);
  const extraLen = dv.getUint16(28, true);
  assert.deepStrictEqual(dv.getUint16(6, true), 0x0800, "STORE entries must clear bit 3 (data descriptor) for ZipInputStream compatibility");
  assert.deepStrictEqual(dv.getUint16(8, true), 0, "Expected STORE (method 0) in local header for >200:1 entry");
  assert.notDeepStrictEqual(dv.getUint32(14, true), 0, "Expected non-zero CRC-32 in local header for STORE entry");
  assert.deepStrictEqual(dv.getUint32(18, true), zeros.length, "Expected exact compressed size in local header for STORE entry");
  assert.deepStrictEqual(dv.getUint32(22, true), zeros.length, "Expected exact uncompressed size in local header for STORE entry");
  // Next record immediately after stored payload must be the central directory header (no data descriptor).
  const afterData = 30 + nameLen + extraLen + zeros.length;
  assert.deepStrictEqual(dv.getUint32(afterData, true), 0x02014b50, "Expected central directory immediately after STORE payload (no data descriptor)");
  assert.deepStrictEqual(dv.getUint16(afterData + 8, true), 0x0800, "Expected central directory flags to match local header (bit 3 cleared)");
  const extracted = await extractArchive(combined, "streamed-zeros.zip");
  assert.deepStrictEqual(extracted.length, 1);
  assert.deepStrictEqual(extracted[0].name, "zeros.bin");
  assert.deepStrictEqual(extracted[0].data.length, zeros.length);
});
