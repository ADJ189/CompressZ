import { test } from "node:test";
import assert from "node:assert/strict";
import {
  estimateJpegExifApp1Bytes,
  inspectImageMetadata,
  MAX_EXIF_TAG_COUNT,
  MAX_EXIF_TEXT_CHARS,
  MAX_EXIF_TOTAL_TEXT_CHARS,
  MAX_JPEG_EXIF_APP1_BYTES,
  stripImageMetadataLossless,
  updateJpegExifTags,
} from "../src/lib/exif.ts";
import { crc32Finish, crc32Step } from "../src/lib/wasmMath.ts";

function buildMinimalExifApp1(opts: {
  make?: string;
  artist?: string;
  withGps?: boolean;
}): Uint8Array {
  // Minimal TIFF little-endian EXIF block:
  // Header(8) + IFD0 count(2) + entries + nextIFD(4) + data
  const makeStr = (opts.make ?? "TestCam") + "\0";
  const artistStr = (opts.artist ?? "Alice") + "\0";
  const entryCount = opts.withGps ? 3 : 2;
  const ifd0Start = 8;
  const ifd0Size = 2 + entryCount * 12 + 4;
  const gpsIfdStart = ifd0Start + ifd0Size;
  const gpsSize = opts.withGps ? 2 + 2 * 12 + 4 + 24 * 2 : 0;
  const stringsStart = gpsIfdStart + gpsSize;
  const makeOff = stringsStart;
  const artistOff = makeOff + makeStr.length;
  const totalTiff = artistOff + artistStr.length;

  const tiff = new Uint8Array(totalTiff);
  const v = new DataView(tiff.buffer);
  // "II" + 42 + offset 8
  tiff[0] = 0x49;
  tiff[1] = 0x49;
  v.setUint16(2, 42, true);
  v.setUint32(4, 8, true);

  v.setUint16(ifd0Start, entryCount, true);
  let p = ifd0Start + 2;

  // Tag 0x010F Make (ASCII = 2)
  v.setUint16(p, 0x010f, true);
  v.setUint16(p + 2, 2, true);
  v.setUint32(p + 4, makeStr.length, true);
  v.setUint32(p + 8, makeOff, true);
  p += 12;

  // Tag 0x013B Artist (ASCII = 2)
  v.setUint16(p, 0x013b, true);
  v.setUint16(p + 2, 2, true);
  v.setUint32(p + 4, artistStr.length, true);
  if (artistStr.length <= 4) {
    for (let i = 0; i < artistStr.length; i++) tiff[p + 8 + i] = artistStr.charCodeAt(i);
  } else {
    v.setUint32(p + 8, artistOff, true);
  }
  p += 12;

  if (opts.withGps) {
    // Tag 0x8825 GPSInfoIFDPointer (LONG = 4)
    v.setUint16(p, 0x8825, true);
    v.setUint16(p + 2, 4, true);
    v.setUint32(p + 4, 1, true);
    v.setUint32(p + 8, gpsIfdStart, true);

    // Minimal GPS IFD: LatitudeRef 'N' + Latitude 37 deg 46 min 30 sec
    v.setUint16(gpsIfdStart, 2, true);
    let gp = gpsIfdStart + 2;
    v.setUint16(gp, 0x0001, true);
    v.setUint16(gp + 2, 2, true);
    v.setUint32(gp + 4, 2, true);
    tiff[gp + 8] = 0x4e; // 'N'
    tiff[gp + 9] = 0;
    gp += 12;

    const ratOff = gpsIfdStart + 2 + 2 * 12 + 4;
    v.setUint16(gp, 0x0002, true);
    v.setUint16(gp + 2, 5, true); // RATIONAL
    v.setUint32(gp + 4, 3, true);
    v.setUint32(gp + 8, ratOff, true);
    gp += 12;
    v.setUint32(gp, 0, true); // next IFD

    // 37/1, 46/1, 30/1
    v.setUint32(ratOff, 37, true);
    v.setUint32(ratOff + 4, 1, true);
    v.setUint32(ratOff + 8, 46, true);
    v.setUint32(ratOff + 12, 1, true);
    v.setUint32(ratOff + 16, 30, true);
    v.setUint32(ratOff + 20, 1, true);
  }

  for (let i = 0; i < makeStr.length; i++) tiff[makeOff + i] = makeStr.charCodeAt(i);
  for (let i = 0; i < artistStr.length; i++) tiff[artistOff + i] = artistStr.charCodeAt(i);

  const payloadLen = 2 + 6 + tiff.length;
  const seg = new Uint8Array(2 + payloadLen);
  seg[0] = 0xff;
  seg[1] = 0xe1; // APP1
  seg[2] = (payloadLen >> 8) & 0xff;
  seg[3] = payloadLen & 0xff;
  seg.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4); // "Exif\0\0"
  seg.set(tiff, 10);
  return seg;
}

function buildSyntheticJpeg(app1: Uint8Array): { jpeg: Uint8Array; scanTail: Uint8Array } {
  const soi = new Uint8Array([0xff, 0xd8]);
  // Minimal SOS + image scan payload + EOI
  const scanTail = new Uint8Array([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x11, 0x22, 0x33, 0xff, 0xd9]);
  const out = new Uint8Array(soi.length + app1.length + scanTail.length);
  out.set(soi, 0);
  out.set(app1, soi.length);
  out.set(scanTail, soi.length + app1.length);
  return { jpeg: out, scanTail };
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32Finish(crc32Step(0xffffffff, out.subarray(4, 8 + data.length)));
  v.setUint32(8 + data.length, crc, false);
  return out;
}

test("exif: JPEG inspect detects Make/Artist/GPS and lossless strip preserves scan bytes", () => {
  const app1 = buildMinimalExifApp1({ make: "Nikon", artist: "Bob", withGps: true });
  const { jpeg, scanTail } = buildSyntheticJpeg(app1);

  const report = inspectImageMetadata(jpeg, "image/jpeg");
  assert.deepStrictEqual(report.format, "jpeg");
  assert.deepStrictEqual(report.hasExif, true);
  assert.deepStrictEqual(report.hasGps, true);
  assert.deepStrictEqual(report.tags.Make, "Nikon");
  assert.deepStrictEqual(report.tags.Artist, "Bob");

  const stripped = stripImageMetadataLossless(jpeg, "image/jpeg");
  assert.ok(stripped.strippedSegments.includes("APP1 (EXIF)"), "Expected APP1 EXIF stripped");
  assert.deepStrictEqual(stripped.bytes.length, 2 + scanTail.length);
  // Scan payload must be byte-identical
  for (let i = 0; i < scanTail.length; i++) {
    assert.deepStrictEqual(stripped.bytes[2 + i], scanTail[i]);
  }

  const after = inspectImageMetadata(stripped.bytes, "image/jpeg");
  assert.deepStrictEqual(after.hasExif, false);
  assert.deepStrictEqual(after.hasGps, false);
});

test("exif: updateJpegExifTags injects/updates Artist & Copyright without altering scan bytes", () => {
  const app1 = buildMinimalExifApp1({ make: "Canon", artist: "Old", withGps: false });
  const { jpeg, scanTail } = buildSyntheticJpeg(app1);

  const updated = updateJpegExifTags(jpeg, {
    artist: "NewAuthor",
    copyright: "2026 CompressZ",
    description: "Edited Tag",
  });
  const report = inspectImageMetadata(updated, "image/jpeg");
  assert.deepStrictEqual(report.hasExif, true);
  assert.deepStrictEqual(report.tags.Artist, "NewAuthor");
  assert.deepStrictEqual(report.tags.Copyright, "2026 CompressZ");
  assert.deepStrictEqual(report.tags.ImageDescription, "Edited Tag");

  // Tail scan bytes preserved verbatim
  const tailOffset = updated.length - scanTail.length;
  for (let i = 0; i < scanTail.length; i++) {
    assert.deepStrictEqual(updated[tailOffset + i], scanTail[i]);
  }
});

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function buildPngWithChunks(extraChunks: Uint8Array[]): Uint8Array {
  const ihdr = makePngChunk("IHDR", new Uint8Array(13));
  const iend = makePngChunk("IEND", new Uint8Array(0));
  const parts = [PNG_SIG, ihdr, ...extraChunks, iend];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function buildPngWithExifDescription(description: string): Uint8Array {
  const strBytes = new TextEncoder().encode(`${description}\0`);
  const ifdOffset = 8;
  const dataOffset = ifdOffset + 2 + 12 + 4;
  const tiff = new Uint8Array(dataOffset + strBytes.length);
  const tv = new DataView(tiff.buffer);
  tiff[0] = 0x49;
  tiff[1] = 0x49;
  tv.setUint16(2, 42, true);
  tv.setUint32(4, ifdOffset, true);
  tv.setUint16(ifdOffset, 1, true);
  tv.setUint16(ifdOffset + 2, 0x010e, true); // ImageDescription
  tv.setUint16(ifdOffset + 4, 2, true); // ASCII
  tv.setUint32(ifdOffset + 6, strBytes.length, true);
  tv.setUint32(ifdOffset + 10, dataOffset, true);
  tiff.set(strBytes, dataOffset);
  return buildPngWithChunks([makePngChunk("eXIf", tiff)]);
}

test("exif: PNG strips eXIf/tEXt chunks while keeping IHDR/IDAT/IEND intact", () => {
  const text = makePngChunk("tEXt", new TextEncoder().encode("Author\0Secret"));
  const idat = makePngChunk("IDAT", new Uint8Array([1, 2, 3, 4]));
  const png = buildPngWithChunks([text, idat]);

  const report = inspectImageMetadata(png, "image/png");
  assert.deepStrictEqual(report.format, "png");
  assert.deepStrictEqual(report.tags["tEXt:Author"], "Secret");

  const stripped = stripImageMetadataLossless(png, "image/png");
  assert.deepStrictEqual(stripped.strippedSegments.length, 1);
  const after = inspectImageMetadata(stripped.bytes, "image/png");
  assert.deepStrictEqual(Object.keys(after.tags).length, 0);
});

test("exif: WebP strips RIFF EXIF and XMP chunks cleanly", () => {
  const vp8Payload = new Uint8Array([1, 2, 3, 4]);
  const exifPayload = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
  const bodySize = 4 + (8 + vp8Payload.length) + (8 + exifPayload.length);
  const webp = new Uint8Array(8 + bodySize);
  const v = new DataView(webp.buffer);
  webp.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  v.setUint32(4, bodySize, true);
  webp.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  webp.set([0x56, 0x50, 0x38, 0x20], 12); // VP8
  v.setUint32(16, vp8Payload.length, true);
  webp.set(vp8Payload, 20);
  webp.set([0x45, 0x58, 0x49, 0x46], 24); // EXIF
  v.setUint32(28, exifPayload.length, true);
  webp.set(exifPayload, 32);

  const report = inspectImageMetadata(webp, "image/webp");
  assert.deepStrictEqual(report.hasExif, true);
  const stripped = stripImageMetadataLossless(webp, "image/webp");
  assert.deepStrictEqual(inspectImageMetadata(stripped.bytes, "image/webp").hasExif, false);
});

test("exif: rejects malformed JPEG segment length without crashing", () => {
  const bad = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x01, 0xff, 0xd9]);
  let threw = false;
  try {
    stripImageMetadataLossless(bad, "image/jpeg");
  } catch {
    threw = true;
  }
  assert.ok(threw, "Truncated/invalid JPEG segment length (<2) must throw");
});

test("exif: updateJpegExifTags rejects metadata exceeding 65,535-byte APP1 limit", () => {
  const { jpeg } = buildSyntheticJpeg(buildMinimalExifApp1({ artist: "Alice" }));
  let threw = false;
  let message = "";
  try {
    updateJpegExifTags(jpeg, { description: "A".repeat(70_000) });
  } catch (err) {
    threw = true;
    message = err instanceof Error ? err.message : String(err);
  }
  assert.ok(threw, "Oversized EXIF APP1 payload must throw instead of truncating 16-bit length");
  assert.ok(/APP1|65,535/i.test(message), `Unexpected error message: ${message}`);
});

test("exif: updateJpegExifTags and inspectImageMetadata round-trip tags longer than 4096 bytes", () => {
  const { jpeg } = buildSyntheticJpeg(buildMinimalExifApp1({ artist: "Alice" }));
  const longArtist = "A".repeat(5000);
  const longCopyright = "C".repeat(5000);
  const longSoftware = "S".repeat(2500);
  const updated = updateJpegExifTags(jpeg, {
    artist: longArtist,
    copyright: longCopyright,
    software: longSoftware,
  });
  const report = inspectImageMetadata(updated, "image/jpeg");
  assert.deepStrictEqual(report.tags.Artist, longArtist);
  assert.deepStrictEqual(report.tags.Copyright, longCopyright);
  assert.deepStrictEqual(report.tags.Software, longSoftware);

  const estimated = estimateJpegExifApp1Bytes(report.tags, {
    artist: "A".repeat(40_000),
    copyright: "C".repeat(30_000),
  });
  assert.ok(
    estimated > MAX_JPEG_EXIF_APP1_BYTES,
    `Expected combined estimate > ${MAX_JPEG_EXIF_APP1_BYTES}, got ${estimated}`,
  );
});

test("exif: PNG eXIf reader preserves ASCII tags longer than 65,535 bytes", () => {
  const png = buildPngWithExifDescription("D".repeat(70_000));
  const report = inspectImageMetadata(png, "image/png");
  assert.deepStrictEqual(report.format, "png");
  assert.deepStrictEqual(report.hasExif, true);
  assert.deepStrictEqual(report.tags.ImageDescription?.length, 70_000);
});

test("exif: readAscii caps oversized PNG eXIf ASCII tags at MAX_EXIF_TEXT_CHARS", () => {
  const png = buildPngWithExifDescription("X".repeat(MAX_EXIF_TEXT_CHARS + 5_000));
  const report = inspectImageMetadata(png, "image/png");
  assert.deepStrictEqual(report.format, "png");
  assert.deepStrictEqual(report.hasExif, true);
  assert.deepStrictEqual(report.tags.ImageDescription?.length, MAX_EXIF_TEXT_CHARS);
});

test("exif: PNG inspection enforces aggregate tag count and total character budgets", () => {
  const enc = new TextEncoder();

  // 1. Many large tEXt chunks hit MAX_EXIF_TOTAL_TEXT_CHARS before allocating megabytes
  const bigVal = "V".repeat(MAX_EXIF_TEXT_CHARS);
  const largePng = buildPngWithChunks(
    Array.from({ length: 10 }, (_, idx) =>
      makePngChunk("tEXt", enc.encode(`Key${idx}\0${bigVal}`)),
    ),
  );
  const largeReport = inspectImageMetadata(largePng, "image/png");
  const totalChars = Object.entries(largeReport.tags).reduce(
    (sum, [k, v]) => sum + k.length + v.length,
    0,
  );
  assert.ok(
    Object.keys(largeReport.tags).length >= 3,
    `Expected multiple large tEXt tags retained, got ${Object.keys(largeReport.tags).length}`,
  );
  assert.deepStrictEqual(largeReport.tags["tEXt:Key0"], bigVal);
  assert.ok(
    totalChars > MAX_EXIF_TEXT_CHARS * 2,
    `Expected substantial retained total (> ${MAX_EXIF_TEXT_CHARS * 2}), got ${totalChars}`,
  );
  assert.ok(
    totalChars <= MAX_EXIF_TOTAL_TEXT_CHARS,
    `Expected total chars <= ${MAX_EXIF_TOTAL_TEXT_CHARS}, got ${totalChars}`,
  );
  assert.ok(Object.keys(largeReport.tags).length < 10, "Expected excess tEXt chunks to be skipped");

  // 2. Near the total budget, a longer keyword (Author2) must NOT truncate into and overwrite Author
  const authorVal = "Alice";
  const fillerKey = "Pad";
  const usedBeforeAuthor2 =
    `tEXt:Author`.length + authorVal.length +
    `tEXt:${fillerKey}`.length;
  const remainingTarget = 11; // fits "tEXt:Author" (11 chars) if truncated, NOT "tEXt:Author2" (12 chars)
  const fillerChunks: Uint8Array[] = [];
  let remainingFiller = MAX_EXIF_TOTAL_TEXT_CHARS - remainingTarget - usedBeforeAuthor2;
  let padIdx = 0;
  while (remainingFiller > 0) {
    const k = padIdx === 0 ? fillerKey : `P${padIdx}`;
    const kOverhead = padIdx === 0 ? 0 : `tEXt:${k}`.length;
    const chunkValLen = Math.min(MAX_EXIF_TEXT_CHARS, Math.max(0, remainingFiller - kOverhead));
    if (chunkValLen <= 0 && kOverhead > remainingFiller) break;
    fillerChunks.push(makePngChunk("tEXt", enc.encode(`${k}\0${"F".repeat(chunkValLen)}`)));
    remainingFiller -= kOverhead + chunkValLen;
    padIdx++;
  }
  const collisionPng = buildPngWithChunks([
    makePngChunk("tEXt", enc.encode(`Author\0${authorVal}`)),
    ...fillerChunks,
    makePngChunk("tEXt", enc.encode("Author2\0Mallory")),
  ]);
  const collisionReport = inspectImageMetadata(collisionPng, "image/png");
  assert.deepStrictEqual(collisionReport.tags["tEXt:Author"], authorVal);
  assert.deepStrictEqual(collisionReport.tags["tEXt:Author2"], undefined);

  // 3. Many tiny tEXt chunks hit MAX_EXIF_TAG_COUNT
  const manyPng = buildPngWithChunks(
    Array.from({ length: MAX_EXIF_TAG_COUNT + 40 }, (_, idx) =>
      makePngChunk("tEXt", enc.encode(`K${idx}\0v`)),
    ),
  );
  const manyReport = inspectImageMetadata(manyPng, "image/png");
  assert.deepStrictEqual(Object.keys(manyReport.tags).length, MAX_EXIF_TAG_COUNT);
  assert.deepStrictEqual(manyReport.segments.length, MAX_EXIF_TAG_COUNT);
});

test("exif: PNG tEXt and JPEG Comment replace existing keys at count and total text limits", () => {
  const enc = new TextEncoder();

  // 1. PNG tEXt replacement at MAX_EXIF_TAG_COUNT succeeds without growing tag count
  const atLimitPng = buildPngWithChunks([
    ...Array.from({ length: MAX_EXIF_TAG_COUNT }, (_, idx) =>
      makePngChunk("tEXt", enc.encode(`K${idx}\0old${idx}`)),
    ),
    makePngChunk("tEXt", enc.encode("K0\0updated")),
  ]);
  const atLimitReport = inspectImageMetadata(atLimitPng, "image/png");
  assert.deepStrictEqual(Object.keys(atLimitReport.tags).length, MAX_EXIF_TAG_COUNT);
  assert.deepStrictEqual(atLimitReport.tags["tEXt:K0"], "updated");

  // 2. PNG tEXt replacement at MAX_EXIF_TOTAL_TEXT_CHARS credits existing value length
  const fullChunks: Uint8Array[] = [];
  let remaining = MAX_EXIF_TOTAL_TEXT_CHARS;
  let i = 0;
  while (remaining > 0) {
    const key = `F${i}`;
    const overhead = `tEXt:${key}`.length;
    const valLen = Math.min(MAX_EXIF_TEXT_CHARS, remaining - overhead);
    fullChunks.push(makePngChunk("tEXt", enc.encode(`${key}\0${"A".repeat(valLen)}`)));
    remaining -= overhead + valLen;
    i++;
  }
  fullChunks.push(makePngChunk("tEXt", enc.encode(`F0\0${"B".repeat(MAX_EXIF_TEXT_CHARS)}`)));
  const fullPng = buildPngWithChunks(fullChunks);
  const fullReport = inspectImageMetadata(fullPng, "image/png");
  assert.deepStrictEqual(fullReport.tags["tEXt:F0"], "B".repeat(MAX_EXIF_TEXT_CHARS));

  // 3. JPEG COM replacement at MAX_EXIF_TOTAL_TEXT_CHARS credits existing Comment value length
  //    and preserves last-value-wins without increasing tag count.
  const makeCom = (text: string) => {
    const payload = enc.encode(text);
    const len = payload.length + 2;
    const seg = new Uint8Array(2 + len);
    seg[0] = 0xff;
    seg[1] = 0xfe;
    seg[2] = (len >> 8) & 0xff;
    seg[3] = len & 0xff;
    seg.set(payload, 4);
    return seg;
  };
  const makeIfd0App1 = (tagId: number, val: string) => {
    const valBytes = enc.encode(`${val}\0`);
    const tiff = new Uint8Array(8 + 2 + 12 + 4 + valBytes.length);
    const tv = new DataView(tiff.buffer);
    tiff[0] = 0x49;
    tiff[1] = 0x49;
    tv.setUint16(2, 42, true);
    tv.setUint32(4, 8, true);
    tv.setUint16(8, 1, true);
    tv.setUint16(10, tagId, true);
    tv.setUint16(12, 2, true);
    tv.setUint32(14, valBytes.length, true);
    tv.setUint32(18, 26, true);
    tiff.set(valBytes, 26);
    const len = 2 + 6 + tiff.length;
    const seg = new Uint8Array(2 + len);
    seg[0] = 0xff;
    seg[1] = 0xe1;
    seg[2] = (len >> 8) & 0xff;
    seg[3] = len & 0xff;
    seg.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4);
    seg.set(tiff, 10);
    return seg;
  };
  const firstCom = "C".repeat(65_500);
  const comVal2 = "D".repeat(40_000);
  const fillTags: Array<[number, string]> = [
    [0x010e, "ImageDescription"],
    [0x010f, "Make"],
    [0x0110, "Model"],
    [0x0131, "Software"],
    [0x0132, "DateTime"],
    [0x013b, "Artist"],
    [0x8298, "Copyright"],
  ];
  const jpegParts: Uint8Array[] = [new Uint8Array([0xff, 0xd8]), makeCom(firstCom)];
  let remJpeg = MAX_EXIF_TOTAL_TEXT_CHARS - "Comment".length - firstCom.length;
  for (const [tagId, name] of fillTags) {
    if (remJpeg <= name.length) break;
    const vLen = Math.min(65_480, remJpeg - name.length);
    jpegParts.push(makeIfd0App1(tagId, "F".repeat(vLen)));
    remJpeg -= name.length + vLen;
  }
  if (remJpeg > "DateTimeOriginal".length) {
    const vLen = remJpeg - "DateTimeOriginal".length;
    const valBytes = enc.encode(`${"G".repeat(vLen)}\0`);
    const tiff = new Uint8Array(8 + 2 + 12 + 4 + 2 + 12 + 4 + valBytes.length);
    const tv = new DataView(tiff.buffer);
    tiff[0] = 0x49;
    tiff[1] = 0x49;
    tv.setUint16(2, 42, true);
    tv.setUint32(4, 8, true);
    tv.setUint16(8, 1, true);
    tv.setUint16(10, 0x8769, true);
    tv.setUint16(12, 4, true);
    tv.setUint32(14, 1, true);
    tv.setUint32(18, 26, true);
    tv.setUint16(26, 1, true);
    tv.setUint16(28, 0x9003, true);
    tv.setUint16(30, 2, true);
    tv.setUint32(32, valBytes.length, true);
    tv.setUint32(36, 44, true);
    tiff.set(valBytes, 44);
    const len = 2 + 6 + tiff.length;
    const seg = new Uint8Array(2 + len);
    seg[0] = 0xff;
    seg[1] = 0xe1;
    seg[2] = (len >> 8) & 0xff;
    seg[3] = len & 0xff;
    seg.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4);
    seg.set(tiff, 10);
    jpegParts.push(seg);
    remJpeg = 0;
  }
  assert.deepStrictEqual(remJpeg, 0);
  jpegParts.push(makeCom(comVal2));
  const scan = new Uint8Array([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x11, 0xff, 0xd9]);
  jpegParts.push(scan);
  const jpeg = new Uint8Array(jpegParts.reduce((s, p) => s + p.length, 0));
  let jp = 0;
  for (const part of jpegParts) {
    jpeg.set(part, jp);
    jp += part.length;
  }
  const jpegReport = inspectImageMetadata(jpeg, "image/jpeg");
  assert.deepStrictEqual(jpegReport.tags.Comment, comVal2);
  assert.deepStrictEqual(Object.keys(jpegReport.tags).length, 2 + fillTags.length);
});

test("exif: JPEG strip drops MPF segment and appended secondary image containing GPS", () => {
  const enc = new TextEncoder();
  const mainApp1 = buildMinimalExifApp1({ make: "Pixel", artist: "Alice", withGps: true });

  // APP2 MPF segment ("MPF\0" + fake offset payload)
  const mpfPayload = new Uint8Array([0x4d, 0x50, 0x46, 0x00, 0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08]);
  const mpfLen = mpfPayload.length + 2;
  const mpfSeg = new Uint8Array(2 + mpfLen);
  mpfSeg[0] = 0xff;
  mpfSeg[1] = 0xe2;
  mpfSeg[2] = (mpfLen >> 8) & 0xff;
  mpfSeg[3] = mpfLen & 0xff;
  mpfSeg.set(mpfPayload, 4);

  // Primary scan includes byte-stuffed 0xFF 0x00 and restart marker 0xFF 0xD0 before real EOI
  const primaryScan = new Uint8Array([
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0x11, 0xff, 0x00, 0x22, 0xff, 0xd0, 0x33, 0xff, 0xd9,
  ]);

  // Appended secondary JPEG with hidden GPS and marker text
  const hiddenApp1 = buildMinimalExifApp1({ make: "HiddenCam", artist: "SECRET_GPS_OWNER", withGps: true });
  const appendedJpeg = new Uint8Array([
    0xff, 0xd8,
    ...hiddenApp1,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x44, 0xff, 0xd9,
  ]);

  const combined = new Uint8Array(2 + mainApp1.length + mpfSeg.length + primaryScan.length + appendedJpeg.length);
  let p = 0;
  combined.set([0xff, 0xd8], p); p += 2;
  combined.set(mainApp1, p); p += mainApp1.length;
  combined.set(mpfSeg, p); p += mpfSeg.length;
  combined.set(primaryScan, p); p += primaryScan.length;
  combined.set(appendedJpeg, p);

  const stripped = stripImageMetadataLossless(combined, "image/jpeg");
  assert.ok(stripped.strippedSegments.includes("APP1 (EXIF)"));
  assert.ok(stripped.strippedSegments.includes("APP2 (MPF)"));
  assert.ok(stripped.strippedSegments.includes("Trailing data"));

  // Primary scan bytes including stuffed 0xFF 0x00 and RST0 0xFF 0xD0 remain byte-identical
  assert.deepStrictEqual(stripped.bytes.subarray(2), primaryScan);
  const latin1 = new TextDecoder("latin1").decode(stripped.bytes);
  assert.ok(!latin1.includes("SECRET_GPS_OWNER"), "Appended image GPS/artist survived stripping");
  assert.ok(!latin1.includes("HiddenCam"), "Appended image EXIF survived stripping");
  assert.ok(!latin1.includes("MPF\0"), "MPF segment survived stripping");
  assert.ok(!enc.encode("dummy").includes(0xfe));
});

test("exif: JPEG strip preserves Orientation tag (2..8) while stripping GPS/Artist, unless disabled", () => {
  // Build APP1 with Orientation=6, Artist="Alice", and GPS pointer
  const artist = "Alice\0";
  const ifd0Start = 8;
  const entryCount = 3;
  const gpsStart = ifd0Start + 2 + entryCount * 12 + 4;
  const artistOff = gpsStart + 2 + 12 + 4 + 24;
  const tiff = new Uint8Array(artistOff + artist.length);
  const tv = new DataView(tiff.buffer);
  tiff[0] = 0x49;
  tiff[1] = 0x49;
  tv.setUint16(2, 42, true);
  tv.setUint32(4, 8, true);
  tv.setUint16(ifd0Start, entryCount, true);
  let p = ifd0Start + 2;
  // Orientation (0x0112, SHORT=3, count=1, val=6)
  tv.setUint16(p, 0x0112, true);
  tv.setUint16(p + 2, 3, true);
  tv.setUint32(p + 4, 1, true);
  tv.setUint16(p + 8, 6, true);
  p += 12;
  // Artist (0x013b)
  tv.setUint16(p, 0x013b, true);
  tv.setUint16(p + 2, 2, true);
  tv.setUint32(p + 4, artist.length, true);
  tv.setUint32(p + 8, artistOff, true);
  p += 12;
  // GPS pointer (0x8825)
  tv.setUint16(p, 0x8825, true);
  tv.setUint16(p + 2, 4, true);
  tv.setUint32(p + 4, 1, true);
  tv.setUint32(p + 8, gpsStart, true);
  // Minimal GPS IFD
  tv.setUint16(gpsStart, 1, true);
  tv.setUint16(gpsStart + 2, 0x0001, true);
  tv.setUint16(gpsStart + 4, 2, true);
  tv.setUint32(gpsStart + 6, 2, true);
  tiff[gpsStart + 10] = 0x4e;
  for (let i = 0; i < artist.length; i++) tiff[artistOff + i] = artist.charCodeAt(i);

  const payloadLen = 2 + 6 + tiff.length;
  const app1 = new Uint8Array(2 + payloadLen);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1[2] = (payloadLen >> 8) & 0xff;
  app1[3] = payloadLen & 0xff;
  app1.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4);
  app1.set(tiff, 10);

  const { jpeg } = buildSyntheticJpeg(app1);
  const before = inspectImageMetadata(jpeg, "image/jpeg");
  assert.deepStrictEqual(before.hasGps, true);
  assert.deepStrictEqual(before.tags.Orientation, "6");
  assert.deepStrictEqual(before.tags.Artist, "Alice");

  // Default: preserve Orientation=6, strip GPS and Artist
  const stripped = stripImageMetadataLossless(jpeg, "image/jpeg");
  const after = inspectImageMetadata(stripped.bytes, "image/jpeg");
  assert.deepStrictEqual(after.hasGps, false);
  assert.deepStrictEqual(after.tags.Artist, undefined);
  assert.deepStrictEqual(after.tags.Orientation, "6");

  // Opt-out: drop Orientation as well
  const fullyStripped = stripImageMetadataLossless(jpeg, "image/jpeg", { preserveOrientation: false });
  const afterDrop = inspectImageMetadata(fullyStripped.bytes, "image/jpeg");
  assert.deepStrictEqual(afterDrop.hasExif, false);
  assert.deepStrictEqual(afterDrop.tags.Orientation, undefined);
});

test("exif: JPEG strip drops appended secondary JPEG even when primary scan lacks EOI", () => {
  const primaryScanNoEoi = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0x11, 0x22, 0x33,
  ]);
  const hiddenApp1 = buildMinimalExifApp1({ make: "LeakCam", artist: "NO_EOI_SECRET", withGps: true });
  const appendedJpeg = new Uint8Array([
    0xff, 0xd8,
    ...hiddenApp1,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x44, 0xff, 0xd9,
  ]);
  const combined = new Uint8Array(primaryScanNoEoi.length + appendedJpeg.length);
  combined.set(primaryScanNoEoi, 0);
  combined.set(appendedJpeg, primaryScanNoEoi.length);

  const stripped = stripImageMetadataLossless(combined, "image/jpeg");
  const latin1 = new TextDecoder("latin1").decode(stripped.bytes);
  assert.ok(!latin1.includes("NO_EOI_SECRET"), "Appended secondary JPEG secret survived missing-EOI strip");
  assert.ok(!latin1.includes("LeakCam"), "Appended secondary JPEG EXIF survived missing-EOI strip");
  assert.ok(stripped.strippedSegments.includes("Trailing data"));
});
