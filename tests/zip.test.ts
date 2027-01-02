import { test } from "node:test";
import assert from "node:assert/strict";
import { writeZip, writeZip64, streamZip, readZip, sanitizeZipPath, estimateZipArchiveSize } from "../src/lib/zip.ts";

test("zip: sanitizeZipPath strips directory traversal and leading slashes", () => {
  assert.deepStrictEqual(sanitizeZipPath("../secret.txt"), "secret.txt");
  assert.deepStrictEqual(sanitizeZipPath("../../etc/passwd"), "etc/passwd");
  assert.deepStrictEqual(sanitizeZipPath("/root/file.md"), "root/file.md");
  assert.deepStrictEqual(sanitizeZipPath("C:\\Windows\\System32\\calc.exe"), "Windows/System32/calc.exe");
  assert.deepStrictEqual(sanitizeZipPath("safe/path/document.md"), "safe/path/document.md");
});

test("zip: writeZip and readZip round-trip files correctly", async () => {
  const file1 = new TextEncoder().encode("# Hello World\nTesting ZIP export.");
  const file2 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);

  const zipBytes = await writeZip([
    { name: "document.md", data: file1 },
    { name: "assets/data.bin", data: file2 },
  ]);

  assert.ok(zipBytes.length > 0);

  const archive = await readZip(zipBytes.buffer as ArrayBuffer);
  assert.deepStrictEqual(archive.has("document.md"), true);
  assert.deepStrictEqual(archive.has("assets/data.bin"), true);

  const readText = new TextDecoder().decode(archive.get("document.md")!);
  assert.deepStrictEqual(readText, "# Hello World\nTesting ZIP export.");

  const readBin = archive.get("assets/data.bin")!;
  assert.deepStrictEqual(Array.from(readBin), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test("zip: writeZip de-duplicates names that sanitise to the same path", async () => {
  const zipBytes = await writeZip([
    { name: "b.txt", data: new TextEncoder().encode("first") },
    { name: "./b.txt", data: new TextEncoder().encode("second") },
  ]);

  const names = [...(await readZip(zipBytes.buffer as ArrayBuffer)).keys()];
  assert.deepStrictEqual(names.length, 2, `Expected two distinct entries, got ${names.join(", ")}`);
  assert.ok(names.includes("b.txt"), `Missing b.txt in ${names.join(", ")}`);
  assert.ok(names.includes("b (2).txt"), `Missing de-duplicated name in ${names.join(", ")}`);
});

test("zip: readZip sanitises traversal names coming from the archive", async () => {
  // Written normally, then the writer's sanitisation is bypassed by patching the
  // central-directory name bytes — this is the attacker-controlled path.
  const payload = new TextEncoder().encode("pwned");
  const zipBytes = await writeZip([{ name: "placeholder.txt", data: payload }]);

  const hostile = new TextEncoder().encode("../../etc/a.txt");
  const original = new TextEncoder().encode("placeholder.txt");
  assert.deepStrictEqual(hostile.length, original.length, "fixture needs equal-length names");

  const patched = new Uint8Array(zipBytes);
  const haystack = new TextDecoder("latin1").decode(patched);
  let idx = haystack.indexOf("placeholder.txt");
  assert.ok(idx >= 0, "fixture name not found");
  while (idx >= 0) {
    patched.set(hostile, idx);
    idx = haystack.indexOf("placeholder.txt", idx + 1);
  }

  const archive = await readZip(patched.buffer as ArrayBuffer);
  assert.deepStrictEqual(archive.has("etc/a.txt"), true, "Traversal name must be sanitised");
  assert.deepStrictEqual(archive.has("../../etc/a.txt"), false, "Raw traversal name must not survive");
});

test("zip: stored entry exceeding maxEntryBytes is rejected before allocation", async () => {
  const data = new TextEncoder().encode("Hello Stored ZIP Entry");
  const zipBytes = await writeZip([{ name: "test.txt", data }]);

  let message = "";
  try {
    await readZip(zipBytes.buffer as ArrayBuffer, { maxEntryBytes: 5 });
  } catch (err) {
    message = String((err as Error).message);
  }
  assert.deepStrictEqual(/safety limit/.test(message), true);
});

test("zip: estimateZipArchiveSize accurately accounts for deduplicated filename lengths", () => {
  const items = [
    { name: "report.pdf", size: 100 },
    { name: "report.pdf", size: 200 },
    { name: "./report.pdf", size: 300 },
  ];
  // Deduplicated names will be: "report.pdf", "report (2).pdf", "report (3).pdf"
  const estimated = estimateZipArchiveSize(items);
  const baseLen = new TextEncoder().encode("report.pdf").length; // 10
  const dup1Len = new TextEncoder().encode("report (2).pdf").length; // 14
  const dup2Len = new TextEncoder().encode("report (3).pdf").length; // 14
  const expectedTotal =
    22 /* EOCD */ +
    (100 + 76 + 2 * baseLen) +
    (200 + 76 + 2 * dup1Len) +
    (300 + 76 + 2 * dup2Len);
  assert.deepStrictEqual(estimated, expectedTotal);
});

test("zip: writeZip rejects archive with 65535 or more entries to prevent 16-bit truncation", async () => {
  // Array of 65535 entries (0xffff)
  const dummyData = new Uint8Array(0);
  const entries = new Array(0xffff).fill(null).map((_, i) => ({
    name: `f${i}.txt`,
    data: dummyData,
  }));

  let message = "";
  try {
    await writeZip(entries);
  } catch (err) {
    message = String((err as Error)?.message || err);
  }
  assert.ok(/65534 entries/i.test(message) || /65535 entries/i.test(message), `Expected 16-bit limit error, got: "${message}"`);
});

test("zip: writeZip64 and readZip round-trip Zip64 archives cleanly", async () => {
  const payloadA = new TextEncoder().encode("Zip64 payload alpha");
  const payloadB = new Uint8Array([10, 20, 30, 40, 50]);

  const zip64Bytes = await writeZip64(
    [
      { name: "alpha.txt", data: payloadA },
      { name: "dir/beta.bin", data: payloadB },
    ],
    { forceZip64: true },
  );

  // Verify Zip64 EOCD signature (0x06064b50) is present
  const textLatin1 = new TextDecoder("latin1").decode(zip64Bytes);
  assert.ok(textLatin1.includes("PK\x06\x06"), "Missing Zip64 EOCD record");
  assert.ok(textLatin1.includes("PK\x06\x07"), "Missing Zip64 EOCD locator");

  const parsed = await readZip(zip64Bytes.buffer as ArrayBuffer);
  assert.deepStrictEqual(parsed.size, 2);
  assert.deepStrictEqual(new TextDecoder().decode(parsed.get("alpha.txt")!), "Zip64 payload alpha");
  assert.deepStrictEqual(Array.from(parsed.get("dir/beta.bin")!), [10, 20, 30, 40, 50]);
});

test("zip: streamZip emits valid ZIP readable by readZip", async () => {
  const chunks: Uint8Array[] = [];
  const res = await streamZip(
    [
      { name: "one.txt", file: new Blob(["Streamed One"]) },
      { name: "sub/two.txt", file: new Blob(["Streamed Two"]) },
    ],
    async (c) => {
      chunks.push(new Uint8Array(c));
    },
    { forceZip64: true },
  );

  assert.deepStrictEqual(res.entryCount, 2);
  assert.deepStrictEqual(res.isZip64, true);

  const combined = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
  let off = 0;
  for (const c of chunks) {
    combined.set(c, off);
    off += c.length;
  }

  const parsed = await readZip(combined.buffer as ArrayBuffer);
  assert.deepStrictEqual(new TextDecoder().decode(parsed.get("one.txt")!), "Streamed One");
  assert.deepStrictEqual(new TextDecoder().decode(parsed.get("sub/two.txt")!), "Streamed Two");
});

test("zip: streamZip writes consistent Zip64 local headers and 24B data descriptors without relying on central directory", async () => {
  const chunks: Uint8Array[] = [];
  const sampleA = new TextEncoder().encode("Small Zip64 streaming payload A");
  const sampleB = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2, 1]);

  await streamZip(
    [
      { name: "alpha.txt", file: new Blob([sampleA]) },
      { name: "nested/beta.bin", file: new Blob([sampleB]) },
    ],
    async (c) => {
      chunks.push(new Uint8Array(c));
    },
    { forceZip64: true },
  );

  const bytes = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
  let pos = 0;
  for (const c of chunks) {
    bytes.set(c, pos);
    pos += c.length;
  }

  // Independent sequential streaming parser reading ONLY local headers + inline data descriptors
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let cursor = 0;
  const decoded = new Map<string, Uint8Array>();

  while (cursor + 4 <= bytes.length && dv.getUint32(cursor, true) === 0x04034b50) {
    const versionNeeded = dv.getUint16(cursor + 4, true);
    const flags = dv.getUint16(cursor + 6, true);
    const compSize32 = dv.getUint32(cursor + 18, true);
    const uncompSize32 = dv.getUint32(cursor + 22, true);
    const nameLen = dv.getUint16(cursor + 26, true);
    const extraLen = dv.getUint16(cursor + 28, true);

    assert.deepStrictEqual(versionNeeded, 45);
    assert.deepStrictEqual((flags & 0x0008) !== 0, true);
    assert.deepStrictEqual(compSize32, 0xffffffff);
    assert.deepStrictEqual(uncompSize32, 0xffffffff);
    assert.deepStrictEqual(extraLen >= 20, true);

    const name = new TextDecoder().decode(bytes.subarray(cursor + 30, cursor + 30 + nameLen));
    const extraOffset = cursor + 30 + nameLen;
    let foundZip64Extra = false;
    let exPos = 0;
    while (exPos + 4 <= extraLen) {
      const tag = dv.getUint16(extraOffset + exPos, true);
      const sz = dv.getUint16(extraOffset + exPos + 2, true);
      if (tag === 0x0001 && sz >= 16 && exPos + 4 + sz <= extraLen) foundZip64Extra = true;
      exPos += 4 + sz;
    }
    assert.deepStrictEqual(foundZip64Extra, true, `Expected Zip64 extra field in local header for ${name}`);

    const dataStart = extraOffset + extraLen;
    // Locate the 24-byte Zip64 Data Descriptor following the deflate stream
    let ddOffset = -1;
    for (let scan = dataStart; scan + 24 <= bytes.length; scan++) {
      if (dv.getUint32(scan, true) === 0x08074b50) {
        const ddComp = Number(dv.getBigUint64(scan + 8, true));
        if (scan - dataStart === ddComp) {
          ddOffset = scan;
          break;
        }
      }
    }
    assert.ok(ddOffset >= dataStart, `Missing aligned 24-byte Zip64 Data Descriptor for ${name}`);

    const ddCompSize = Number(dv.getBigUint64(ddOffset + 8, true));
    const ddUncompSize = Number(dv.getBigUint64(ddOffset + 16, true));
    const compressedSlice = bytes.subarray(dataStart, ddOffset);

    const ds = new DecompressionStream("deflate-raw");
    const writer = ds.writable.getWriter();
    void writer.write(compressedSlice as unknown as BufferSource).then(() => writer.close());
    const reader = ds.readable.getReader();
    const outChunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) outChunks.push(value);
    }
    const plain = new Uint8Array(outChunks.reduce((s, c) => s + c.length, 0));
    let pOff = 0;
    for (const c of outChunks) {
      plain.set(c, pOff);
      pOff += c.length;
    }
    assert.deepStrictEqual(ddCompSize, compressedSlice.byteLength);
    assert.deepStrictEqual(ddUncompSize, plain.byteLength);

    decoded.set(name, plain);
    cursor = ddOffset + 24;
  }

  assert.deepStrictEqual(decoded.size, 2);
  assert.deepStrictEqual(new TextDecoder().decode(decoded.get("alpha.txt")!), "Small Zip64 streaming payload A");
  assert.deepStrictEqual(Array.from(decoded.get("nested/beta.bin")!), [9, 8, 7, 6, 5, 4, 3, 2, 1]);
  assert.deepStrictEqual(dv.getUint32(cursor, true), 0x02014b50);
});

test("zip: rejects UTF-8 filenames exceeding 65,535 bytes across all writers", async () => {
  const longName = "a".repeat(65536);
  const payload = new Uint8Array([1, 2, 3]);
  for (const [label, run] of [
    ["writeZip", () => writeZip([{ name: longName, data: payload }])],
    ["writeZip64", () => writeZip64([{ name: longName, data: payload }], { forceZip64: true })],
    ["streamZip", () => streamZip([{ name: longName, file: new Blob([payload]) }], async () => {})],
  ] as const) {
    let errMsg = "";
    try {
      await run();
    } catch (err) {
      errMsg = String((err as Error).message);
    }
    assert.ok(/65,535/.test(errMsg), `${label} should reject >65535 byte filename, got: ${errMsg}`);
  }
});

test("zip: streamZip cancels reader and awaits writePromise before rethrowing sink error", async () => {
  const bigChunk = new Uint8Array(2 * 1024 * 1024);
  let sinkCalls = 0;
  let caughtErr: unknown = null;
  try {
    await streamZip(
      [{ name: "big.bin", file: new Blob([bigChunk]) }],
      async () => {
        sinkCalls++;
        if (sinkCalls >= 4) {
          throw new Error("Simulated disk write failure");
        }
      },
    );
  } catch (err) {
    caughtErr = err;
  }
  assert.deepStrictEqual((caughtErr as Error)?.message, "Simulated disk write failure");
});

test("zip: readZip rejects multi-disk Zip64 locator/EOCD64 and handles extra-field presence flags", async () => {
  const zip64 = await writeZip64([{ name: "ok.txt", data: new TextEncoder().encode("hi") }], {
    forceZip64: true,
  });

  // Patch Zip64 locator total disks (last 20+22 bytes: eocdOffset = len - 22, locOffset = len - 42)
  const multiDiskLoc = new Uint8Array(zip64);
  const dvLoc = new DataView(multiDiskLoc.buffer, multiDiskLoc.byteOffset, multiDiskLoc.byteLength);
  const locOffset = multiDiskLoc.length - 22 - 20;
  dvLoc.setUint32(locOffset + 16, 2, true); // total disks = 2
  let locErr = "";
  try {
    await readZip(multiDiskLoc.buffer as ArrayBuffer);
  } catch (err) {
    locErr = String((err as Error).message);
  }
  assert.ok(/Multi-disk/i.test(locErr), `Expected multi-disk locator error, got: ${locErr}`);

  // Patch Zip64 EOCD disk index (eocd64Offset = len - 22 - 20 - 56)
  const multiDiskEocd64 = new Uint8Array(zip64);
  const dv64 = new DataView(
    multiDiskEocd64.buffer,
    multiDiskEocd64.byteOffset,
    multiDiskEocd64.byteLength,
  );
  const eocd64Offset = multiDiskEocd64.length - 22 - 20 - 56;
  dv64.setUint32(eocd64Offset + 16, 1, true);
  let eocd64Err = "";
  try {
    await readZip(multiDiskEocd64.buffer as ArrayBuffer);
  } catch (err) {
    eocd64Err = String((err as Error).message);
  }
  assert.ok(/Multi-disk/i.test(eocd64Err), `Expected multi-disk EOCD64 error, got: ${eocd64Err}`);

  // Missing Zip64 extra field data when legacy header has 0xffffffff must still be rejected
  const truncatedExtra = new Uint8Array(zip64);
  const dvEx = new DataView(truncatedExtra.buffer, truncatedExtra.byteOffset, truncatedExtra.byteLength);
  // Central directory starts right before eocd64Offset; find 0x02014b50
  const cdPos = new TextDecoder("latin1").decode(truncatedExtra).indexOf("PK\x01\x02");
  assert.ok(cdPos >= 0);
  // Shrink Zip64 extra tag length in central directory to 16 bytes (omits localOffset)
  const nameLen = dvEx.getUint16(cdPos + 28, true);
  const extraStart = cdPos + 46 + nameLen;
  dvEx.setUint16(extraStart + 2, 16, true);
  let missingErr = "";
  try {
    await readZip(truncatedExtra.buffer as ArrayBuffer);
  } catch (err) {
    missingErr = String((err as Error).message);
  }
  assert.ok(/incomplete Zip64 metadata/i.test(missingErr), `Expected incomplete metadata error, got: ${missingErr}`);

  // Classic EOCD holding 0xffff disk-number sentinels resolves from Zip64 EOCD
  const sentinelDiskZip64 = new Uint8Array(zip64);
  const dvSentinel = new DataView(
    sentinelDiskZip64.buffer,
    sentinelDiskZip64.byteOffset,
    sentinelDiskZip64.byteLength,
  );
  const sentinelEocdOffset = sentinelDiskZip64.length - 22;
  dvSentinel.setUint16(sentinelEocdOffset + 4, 0xffff, true);
  dvSentinel.setUint16(sentinelEocdOffset + 6, 0xffff, true);
  const resolvedZip = await readZip(sentinelDiskZip64.buffer as ArrayBuffer);
  assert.deepStrictEqual(new TextDecoder().decode(resolvedZip.get("ok.txt")!), "hi");
});

test("zip: writeZip honors store:true for uncompressed ODF/EPUB mimetype entry #1", async () => {
  const mime = "application/vnd.oasis.opendocument.presentation";
  const mimeBytes = new TextEncoder().encode(mime);
  const archive = await writeZip([
    { name: "mimetype", data: mimeBytes, store: true },
    { name: "content.xml", data: new TextEncoder().encode("<office:document-content/>") },
  ]);
  const dv = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  assert.deepStrictEqual(dv.getUint32(0, true), 0x04034b50); // PK\x03\x04
  assert.deepStrictEqual(dv.getUint16(8, true), 0); // method 0 = STORE (uncompressed)
  assert.deepStrictEqual(dv.getUint16(26, true), 8); // "mimetype"
  assert.deepStrictEqual(dv.getUint16(28, true), 0); // extra len = 0
  assert.deepStrictEqual(new TextDecoder().decode(archive.subarray(30, 38)), "mimetype");
  assert.deepStrictEqual(new TextDecoder().decode(archive.subarray(38, 38 + mimeBytes.length)), mime);
  const extracted = await readZip(archive.buffer as ArrayBuffer);
  assert.deepStrictEqual(new TextDecoder().decode(extracted.get("mimetype")!), mime);
});

test("zip: readZip preserves duplicate sanitized entry names and invokes onDuplicate", async () => {
  const first = new TextEncoder().encode("first copy");
  const second = new TextEncoder().encode("second copy");
  const rawZip = await writeZip([
    { name: "aaaa.txt", data: first },
    { name: "bbbb.txt", data: second },
  ]);

  // Patch both local and central directory filenames from "bbbb.txt" to "aaaa.txt"
  const patched = new Uint8Array(rawZip);
  const latin1 = new TextDecoder("latin1").decode(patched);
  const needle = "bbbb.txt";
  const replacement = new TextEncoder().encode("aaaa.txt");
  let idx = latin1.indexOf(needle);
  assert.ok(idx >= 0);
  while (idx >= 0) {
    patched.set(replacement, idx);
    idx = latin1.indexOf(needle, idx + 1);
  }

  const dups: Array<[string, string]> = [];
  const extracted = await readZip(patched.buffer as ArrayBuffer, {
    onDuplicate: (orig, renamed) => dups.push([orig, renamed]),
  });
  assert.deepStrictEqual(extracted.size, 2);
  assert.deepStrictEqual(new TextDecoder().decode(extracted.get("aaaa.txt")!), "first copy");
  assert.deepStrictEqual(new TextDecoder().decode(extracted.get("aaaa (2).txt")!), "second copy");
  assert.deepStrictEqual(dups, [["aaaa.txt", "aaaa (2).txt"]]);
});

test("zip: readZip enforces compression-ratio guard on >1 MiB deflated entries", async () => {
  // 2 MiB of zeros deflates at >1000:1, well over the 200:1 default bomb guard
  const bomb = new Uint8Array(2 * 1024 * 1024);
  const zipBytes = await writeZip([{ name: "zeros.bin", data: bomb }]);
  await assert.rejects(
    () => readZip(zipBytes.buffer as ArrayBuffer),
    /compression-ratio safety limit/i,
  );
  // Raising the ratio cap allows deliberate highly-compressible payloads
  const allowed = await readZip(zipBytes.buffer as ArrayBuffer, { maxCompressionRatio: 5000 });
  assert.deepStrictEqual(allowed.get("zeros.bin")?.length, bomb.length);
});

test("zip: readZip does not let duplicate suffixes steal a distinct entry's literal filename", async () => {
  const rawZip = await writeZip([
    { name: "report.txt", data: new TextEncoder().encode("first") },
    { name: "xepor2.txt", data: new TextEncoder().encode("dup") },
    { name: "report (2).txt", data: new TextEncoder().encode("distinct") },
  ]);
  // Patch "xepor2.txt" (10 bytes) -> "report.txt" (10 bytes) in both local & central directory
  const patched = new Uint8Array(rawZip);
  const latin1 = new TextDecoder("latin1").decode(patched);
  const replacement = new TextEncoder().encode("report.txt");
  let idx = latin1.indexOf("xepor2.txt");
  assert.ok(idx >= 0);
  while (idx >= 0) {
    patched.set(replacement, idx);
    idx = latin1.indexOf("xepor2.txt", idx + 1);
  }
  const dups: Array<[string, string]> = [];
  const extracted = await readZip(patched.buffer as ArrayBuffer, {
    onDuplicate: (orig, renamed) => dups.push([orig, renamed]),
  });
  assert.deepStrictEqual(new TextDecoder().decode(extracted.get("report.txt")!), "first");
  assert.deepStrictEqual(new TextDecoder().decode(extracted.get("report (2).txt")!), "distinct");
  assert.deepStrictEqual(new TextDecoder().decode(extracted.get("report (3).txt")!), "dup");
  assert.deepStrictEqual(dups, [["report.txt", "report (3).txt"]]);
});

test("zip: readZip reports configured maxAggregateBytes limit and advances duplicate suffix cursor", async () => {
  const oneMb = new Uint8Array(1024 * 1024);
  for (let i = 0; i < oneMb.length; i++) oneMb[i] = (i * 31) & 0xff;
  const twoMbZip = await writeZip([
    { name: "a.bin", data: oneMb },
    { name: "b.bin", data: oneMb },
  ]);
  await assert.rejects(
    () => readZip(twoMbZip.buffer as ArrayBuffer, { maxAggregateBytes: 1024 * 1024 }),
    /safety limit of 1 MB\./,
  );

  // Build 4 entries: "dupX.txt" x3 (patched to "item.txt") plus reserved literal "item (2).txt" & "item (4).txt"
  const rawZip = await writeZip([
    { name: "item.txt", data: new TextEncoder().encode("e0") },
    { name: "dup1.txt", data: new TextEncoder().encode("e1") },
    { name: "dup2.txt", data: new TextEncoder().encode("e2") },
    { name: "item (2).txt", data: new TextEncoder().encode("reserved2") },
    { name: "dup3.txt", data: new TextEncoder().encode("e3") },
    { name: "item (4).txt", data: new TextEncoder().encode("reserved4") },
  ]);
  const patched = new Uint8Array(rawZip);
  const replacement = new TextEncoder().encode("item.txt");
  for (const needle of ["dup1.txt", "dup2.txt", "dup3.txt"]) {
    const latin1 = new TextDecoder("latin1").decode(patched);
    let idx = latin1.indexOf(needle);
    assert.ok(idx >= 0);
    while (idx >= 0) {
      patched.set(replacement, idx);
      idx = latin1.indexOf(needle, idx + 1);
    }
  }
  const dups: Array<[string, string]> = [];
  const extracted = await readZip(patched.buffer as ArrayBuffer, {
    onDuplicate: (orig, renamed) => dups.push([orig, renamed]),
  });
  assert.deepStrictEqual(new TextDecoder().decode(extracted.get("item.txt")!), "e0");
  assert.deepStrictEqual(new TextDecoder().decode(extracted.get("item (2).txt")!), "reserved2");
  assert.deepStrictEqual(new TextDecoder().decode(extracted.get("item (3).txt")!), "e1");
  assert.deepStrictEqual(new TextDecoder().decode(extracted.get("item (4).txt")!), "reserved4");
  assert.deepStrictEqual(new TextDecoder().decode(extracted.get("item (5).txt")!), "e2");
  assert.deepStrictEqual(new TextDecoder().decode(extracted.get("item (6).txt")!), "e3");
  assert.deepStrictEqual(dups, [
    ["item.txt", "item (3).txt"],
    ["item.txt", "item (5).txt"],
    ["item.txt", "item (6).txt"],
  ]);
});

