import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyDecodeSample,
  calculateImageDrawnSizes,
  scanImageDrawnSizes,
  calculateEffectiveDpi,
  calculateDpiScale,
  calculateTargetQuality,
  decodeAsciiHex,
  decodeXObjectToBlob,
  decompressFlate,
  decompressFlateNode,
  getPageContentText,
  MAX_PAGE_SCAN_STREAM_BYTES,
  MAX_PAGE_SCAN_TOTAL_BYTES,
} from "../src/lib/compressPdf.ts";
import { computeSharedPdfCompareScale } from "../src/lib/pdfTools/comparePdf.ts";

async function compressWithDeflate(data: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === "undefined") return null;
  const cs = new CompressionStream("deflate");
  const writer = cs.writable.getWriter();
  void (async () => {
    await writer.write(data as any);
    await writer.close();
  })();
  const reader = cs.readable.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  const len = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(len);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function createMockPdfDoc() {
  return {
    context: {
      obj: (v: string) => v,
      lookup: (v: any) => v,
    },
  };
}

function createMockPageAndDoc(items: any[]) {
  const mockPage = {
    node: {
      Contents: () => items,
    },
  };
  return { mockPage, mockPdfDoc: createMockPdfDoc() };
}

test("compressPdf: calculateImageDrawnSizes extracts drawn dimensions from CTM", () => {
  const stream = `
    q
    100 0 0 200 50 80 cm
    /Im1 Do
    Q
    q
    0 300 -150 0 20 40 cm
    /Im2 Do
    Q
  `;
  const drawn = calculateImageDrawnSizes(stream);
  assert.deepStrictEqual(drawn.has("Im1"), true);
  const im1 = drawn.get("Im1")!;
  assert.deepStrictEqual(im1.length, 1);
  assert.deepStrictEqual(Math.round(im1[0].widthPt), 100);
  assert.deepStrictEqual(Math.round(im1[0].heightPt), 200);

  assert.deepStrictEqual(drawn.has("Im2"), true);
  const im2 = drawn.get("Im2")!;
  assert.deepStrictEqual(im2.length, 1);
  assert.deepStrictEqual(Math.round(im2[0].widthPt), 300);
  assert.deepStrictEqual(Math.round(im2[0].heightPt), 150);
});

test("compressPdf: calculateImageDrawnSizes ignores strings and comments", () => {
  const stream = `
    % /ImFake Do
    (Some text with /ImFake Do and 100 0 0 200 0 0 cm) Tj
    q
    120 0 0 240 0 0 cm
    /ImReal Do
    Q
  `;
  const drawn = calculateImageDrawnSizes(stream);
  assert.deepStrictEqual(drawn.has("ImFake"), false);
  assert.deepStrictEqual(drawn.has("ImReal"), true);
  const imReal = drawn.get("ImReal")!;
  assert.deepStrictEqual(Math.round(imReal[0].widthPt), 120);
  assert.deepStrictEqual(Math.round(imReal[0].heightPt), 240);
});

test("compressPdf: calculateImageDrawnSizes handles TJ text arrays with [ and ] without infinite loop", () => {
  const stream = `
    BT
    /F1 12 Tf
    [(Hello) -250 (World) 100 (PDF)] TJ
    [3 2] 0 d
    ET
    q
    150 0 0 250 10 20 cm
    /ImWithTJ Do
    Q
  `;
  const drawn = calculateImageDrawnSizes(stream);
  assert.deepStrictEqual(drawn.has("ImWithTJ"), true);
  const im = drawn.get("ImWithTJ")!;
  assert.deepStrictEqual(im.length, 1);
  assert.deepStrictEqual(Math.round(im[0].widthPt), 150);
  assert.deepStrictEqual(Math.round(im[0].heightPt), 250);
});

test("compressPdf: effective DPI and dpiScale avoids blanket 300 DPI assumption", () => {
  // An image of 300x300 displayed at 300x300 points (4.17 x 4.17 inches):
  // effDpi = 300 / (300 / 72) = 72 DPI.
  // If targetDpi is 150, effDpi (72) <= targetDpi (150).
  // dpiScale MUST be 1 (no downsampling!), unlike old blanket targetDpi/300 which gave 0.5.
  const effDpi = calculateEffectiveDpi(300, 300, 300, 300);
  assert.deepStrictEqual(Math.round(effDpi), 72);

  const scale = calculateDpiScale(effDpi, 150);
  assert.deepStrictEqual(scale, 1);
});

test("compressPdf: effective DPI downsamples only when exceeding targetDpi", () => {
  // An image of 1200x1200 displayed at 144x144 points (2 x 2 inches):
  // effDpi = 1200 / (144 / 72) = 600 DPI.
  // If targetDpi is 150: dpiScale = 150 / 600 = 0.25.
  const effDpi = calculateEffectiveDpi(1200, 1200, 144, 144);
  assert.deepStrictEqual(Math.round(effDpi), 600);

  const scale = calculateDpiScale(effDpi, 150);
  assert.deepStrictEqual(scale, 0.25);
});

test("compressPdf: effective DPI falls back to page bound when displayed size unavailable", () => {
  // Page is 612 x 792 pt. max(origW, origH) = 1584.
  // Page size in inches = 792 / 72 = 11 inches.
  // effDpi = 1584 / 11 = 144 DPI.
  const effDpi = calculateEffectiveDpi(1584, 1224, undefined, undefined, 612, 792);
  assert.deepStrictEqual(Math.round(effDpi), 144);

  // If target is 150, 144 <= 150, so scale is 1
  const scale = calculateDpiScale(effDpi, 150);
  assert.deepStrictEqual(scale, 1);
});

test("compressPdf: calculateTargetQuality does not scale quality by pixel area ratio", () => {
  const baseQuality = 0.75;
  // targetSizeKB = 500, originalSize = 1000KB -> sizeRatio = 0.5
  // Downscaling from 1000x1000 to 500x500 is area ratio 0.25.
  // Old formula did: 0.75 * 0.25 = 0.1875 -> clamped to 0.2 floor!
  // New formula derives quality from target size vs original size and does not multiply by area ratio.
  const quality = calculateTargetQuality(baseQuality, 500, 1000 * 1024);
  // Quality should be based on sizeRatio (e.g. 0.75 * 0.5 = 0.375), well above the 0.2 floor
  assert.ok(quality > 0.3, `Quality ${quality} should be above 0.3 and not crushed to 0.2 floor`);
  assert.deepStrictEqual(Math.round(quality * 100) / 100, 0.38);

  // If targetSizeKB is not set (<= 0), quality remains baseQuality
  const unconstrainedQuality = calculateTargetQuality(baseQuality, 0, 1000 * 1024);
  assert.deepStrictEqual(unconstrainedQuality, baseQuality);
});

test("compressPdf: decompressFlate respects decoded-byte limits", async () => {
  assert.deepStrictEqual(MAX_PAGE_SCAN_STREAM_BYTES > 0, true);
  assert.deepStrictEqual(MAX_PAGE_SCAN_TOTAL_BYTES > MAX_PAGE_SCAN_STREAM_BYTES, true);

  // Compress a repeated sequence
  const raw = new TextEncoder().encode("Hello world! ".repeat(1000)); // 13,000 bytes
  const compressed = await compressWithDeflate(raw);
  if (!compressed) return;

  // Decompressing with limit of 100 bytes must cap output at 100 bytes
  const bounded = await decompressFlate(compressed, 100);
  assert.ok(bounded !== null);
  assert.deepStrictEqual(bounded!.length, 100);

  // Decompressing without limit (or large limit) returns all bytes
  const full = await decompressFlate(compressed, 50_000);
  assert.ok(full !== null);
  assert.deepStrictEqual(full!.length, raw.length);
});

test("compressPdf: getPageContentText stops reading when decoded-byte limit is reached", async () => {
  const item1 = {
    contents: new TextEncoder().encode("q 100 0 0 100 0 0 cm /Im1 Do Q"),
    dict: { lookup: () => null },
  };
  const item2 = {
    contents: new TextEncoder().encode("q 200 0 0 200 0 0 cm /Im2 Do Q"),
    dict: { lookup: () => null },
  };

  const { mockPage, mockPdfDoc } = createMockPageAndDoc([item1, item2]);

  // With a limit of 25 bytes, it reads item1 up to 25 bytes and stops before item2
  const { text, bytesRead, truncated } = await getPageContentText(mockPage, mockPdfDoc, undefined, 25);
  assert.deepStrictEqual(bytesRead, 25);
  assert.deepStrictEqual(truncated, true);
  assert.deepStrictEqual(text.includes("/Im1"), true);
  assert.deepStrictEqual(text.includes("/Im2"), false);
});

test("compressPdf: production decoder path limits highly compressible Flate stream incrementally", async () => {
  // Create a highly compressible stream (e.g. 200,000 bytes repeating)
  const expanded = new TextEncoder().encode("q 100 0 0 100 0 0 cm /HugeImage Do Q\n".repeat(5000)); // ~185,000 bytes
  const compressedStream = await compressWithDeflate(expanded);
  if (!compressedStream) return;

  const mockItem = {
    contents: compressedStream,
    dict: {
      lookup: () => ({ encodedName: "/FlateDecode" }),
    },
  };
  const { mockPage, mockPdfDoc } = createMockPageAndDoc([mockItem]);

  // Decode with remaining budget of 500 bytes: must stop decoding and not expand the full 185 KB
  const cap = 500;
  const { text, bytesRead, truncated } = await getPageContentText(mockPage, mockPdfDoc, undefined, cap);
  assert.deepStrictEqual(bytesRead, cap);
  assert.deepStrictEqual(truncated, true);
  assert.deepStrictEqual(text.length <= cap + 10, true);
  assert.deepStrictEqual(text.includes("/HugeImage"), true);
});

test("compressPdf: getPageContentText handles PDFArray filter chains (ASCIIHexDecode + FlateDecode)", async () => {
  const rawText = "q 250 0 0 350 10 20 cm /TargetImage Do Q\n";
  const rawBytes = new TextEncoder().encode(rawText);

  // Compress with Flate
  const compressed = await compressWithDeflate(rawBytes);
  if (!compressed) return;

  // Convert to ASCIIHex
  let hexString = "";
  for (let i = 0; i < compressed.length; i++) {
    hexString += compressed[i].toString(16).padStart(2, "0");
  }
  hexString += ">";
  const hexBytes = new TextEncoder().encode(hexString);

  // Real PDFArray mock matching pdf-lib structure (not a JS Array)
  class MockPDFArray {
    asArray() {
      return [{ encodedName: "/ASCIIHexDecode" }, { encodedName: "/FlateDecode" }];
    }
    get array() {
      return this.asArray();
    }
  }

  const mockItem = {
    contents: hexBytes,
    dict: {
      lookup: () => new MockPDFArray(),
    },
  };
  const { mockPage, mockPdfDoc } = createMockPageAndDoc([mockItem]);

  const res = await getPageContentText(mockPage, mockPdfDoc);
  assert.deepStrictEqual(res.incomplete, false);
  assert.deepStrictEqual(res.truncated, false);
  assert.deepStrictEqual(res.text.includes("/TargetImage"), true);
});

test("compressPdf: getPageContentText marks incomplete: true on unsupported filter (e.g. ASCII85Decode)", async () => {
  const mockItem = {
    contents: new TextEncoder().encode("<~s4IA0~>"),
    dict: {
      lookup: () => ({ encodedName: "/ASCII85Decode" }),
    },
  };
  const { mockPage, mockPdfDoc } = createMockPageAndDoc([mockItem]);

  const res = await getPageContentText(mockPage, mockPdfDoc);
  assert.deepStrictEqual(res.incomplete, true);
});

test("compressPdf: decodeAsciiHex handles valid hex and returns null on malformed content", () => {
  // Valid hex with whitespace and termination '>'
  const valid = new TextEncoder().encode(" 48 65 6c 6c 6f >");
  const decoded = decodeAsciiHex(valid, 1000);
  assert.ok(decoded !== null);
  assert.deepStrictEqual(new TextDecoder().decode(decoded!), "Hello");

  // Invalid non-hexadecimal character before '>'
  const invalidChar = new TextEncoder().encode("4865ZZ6c>");
  assert.deepStrictEqual(decodeAsciiHex(invalidChar, 1000), null);

  // Unterminated non-empty stream (missing '>')
  const unterminated = new TextEncoder().encode("48656c6c6f");
  assert.deepStrictEqual(decodeAsciiHex(unterminated, 1000), null);
});

test("compressPdf: decompressFlate returns null on corrupted or invalid zlib payload", async () => {
  const corrupted = new Uint8Array([0x78, 0x9c, 0xff, 0xff, 0x00, 0x12, 0x34]);
  const result = await decompressFlate(corrupted, 1000);
  assert.deepStrictEqual(result, null);
});

test("compressPdf: getPageContentText marks incomplete: true when ASCIIHex or Flate decoding fails", async () => {
  // 1. Malformed ASCIIHex content stream
  const malformedHexItem = {
    contents: new TextEncoder().encode("4865ZZ>"), // invalid hex character
    dict: {
      lookup: () => ({ encodedName: "/ASCIIHexDecode" }),
    },
  };
  const { mockPage: mockPage1, mockPdfDoc: mockPdfDoc1 } = createMockPageAndDoc([malformedHexItem]);
  const res1 = await getPageContentText(mockPage1, mockPdfDoc1);
  assert.deepStrictEqual(res1.incomplete, true);

  // 2. Corrupted Flate stream
  const corruptedFlateItem = {
    contents: new Uint8Array([0x78, 0x9c, 0xff, 0xee, 0xdd]),
    dict: {
      lookup: () => ({ encodedName: "/FlateDecode" }),
    },
  };
  const { mockPage: mockPage2, mockPdfDoc: mockPdfDoc2 } = createMockPageAndDoc([corruptedFlateItem]);
  const res2 = await getPageContentText(mockPage2, mockPdfDoc2);
  assert.deepStrictEqual(res2.incomplete, true);
});

test("compressPdf: valid ASCIIHex stream exceeding cap returns prefix and counts toward budget", async () => {
  // A valid ASCIIHex stream with 760 chars (repeated 20 times) ending with '>'
  const rawChunk = "q 100 0 0 100 0 0 cm /AsciiImage Do Q\n";
  const repeated = rawChunk.repeat(20);
  let hexStr = "";
  for (let i = 0; i < repeated.length; i++) {
    hexStr += repeated.charCodeAt(i).toString(16).padStart(2, "0");
  }
  hexStr += " >";
  const hexBytes = new TextEncoder().encode(hexStr);

  // 1. Direct decodeAsciiHex with small maxBytes returns capped bytes and is not treated as null
  const cappedDecoded = decodeAsciiHex(hexBytes, 50);
  assert.ok(cappedDecoded !== null);
  assert.deepStrictEqual(cappedDecoded!.length, 50);
  assert.deepStrictEqual(new TextDecoder().decode(cappedDecoded!).startsWith("q 100 0 0"), true);

  // 2. In getPageContentText, bytesRead must count the 50 bytes toward budget, and mark truncated & incomplete
  const mockItem = {
    contents: hexBytes,
    dict: {
      lookup: () => ({ encodedName: "/ASCIIHexDecode" }),
    },
  };
  const { mockPage, mockPdfDoc } = createMockPageAndDoc([mockItem]);
  const res = await getPageContentText(mockPage, mockPdfDoc, undefined, 50);

  assert.deepStrictEqual(res.bytesRead, 50);
  assert.deepStrictEqual(res.truncated, true);
  assert.deepStrictEqual(res.incomplete, true);
  assert.deepStrictEqual(res.text.includes("/AsciiImage"), true);
});

test("compressPdf: decompressFlateNode settles at maxBytes limit for normal and raw inflate", async () => {
  const zlib = await import("node:zlib");
  const payload = Buffer.from("q 10 0 0 10 0 0 cm /NodeFlateImage Do Q\n".repeat(100)); // ~4000 bytes

  // Normal zlib inflate
  const normalDeflated = new Uint8Array(zlib.deflateSync(payload));
  const normalResult = await decompressFlateNode(normalDeflated, 50);
  assert.ok(normalResult !== null);
  assert.deepStrictEqual(normalResult!.length, 50);
  assert.deepStrictEqual(new TextDecoder().decode(normalResult!).startsWith("q 10 0 0"), true);

  // Raw deflate (no zlib headers)
  const rawDeflated = new Uint8Array(zlib.deflateRawSync(payload));
  const rawResult = await decompressFlateNode(rawDeflated, 50);
  assert.ok(rawResult !== null);
  assert.deepStrictEqual(rawResult!.length, 50);
  assert.deepStrictEqual(new TextDecoder().decode(rawResult!).startsWith("q 10 0 0"), true);
});

test("compressPdf: valid ASCIIHex stream exceeding per-stream limit MAX_PAGE_SCAN_STREAM_BYTES is capped and accounted for", async () => {
  // Construct a valid ASCIIHex stream that decodes to more than the 4 MiB per-stream limit
  const decodedTargetLen = MAX_PAGE_SCAN_STREAM_BYTES + 2048;
  const hexInput = new Uint8Array(decodedTargetLen * 2 + 1);
  hexInput.fill(0x30); // Valid hex '0' digits
  hexInput[hexInput.length - 1] = 0x3e; // Terminating '>'

  // 1. decodeAsciiHex caps at MAX_PAGE_SCAN_STREAM_BYTES and marks terminated: false
  const directDecoded = decodeAsciiHex(hexInput, MAX_PAGE_SCAN_STREAM_BYTES);
  assert.ok(directDecoded !== null);
  assert.deepStrictEqual(directDecoded!.length, MAX_PAGE_SCAN_STREAM_BYTES);
  assert.deepStrictEqual(directDecoded!.terminated, false);

  // 2. getPageContentText processes up to MAX_PAGE_SCAN_STREAM_BYTES, marks truncated & incomplete,
  // and counts all capped bytes toward the PDF budget
  const mockItem = {
    contents: hexInput,
    dict: {
      lookup: () => ({ encodedName: "/ASCIIHexDecode" }),
    },
  };
  const { mockPage, mockPdfDoc } = createMockPageAndDoc([mockItem]);
  const res = await getPageContentText(mockPage, mockPdfDoc);

  assert.deepStrictEqual(res.bytesRead, MAX_PAGE_SCAN_STREAM_BYTES);
  assert.deepStrictEqual(res.truncated, true);
  assert.deepStrictEqual(res.incomplete, true);
});

test("compressPdf: decodeAsciiHex distinguishes output cap from terminator and terminated streams decode cleanly", () => {
  // A stream with 5 bytes 'Hello' terminated by '>'
  const text = "48656c6c6f>";
  const bytes = new TextEncoder().encode(text);

  // Decoded with exact budget: terminated is true
  const exact = decodeAsciiHex(bytes, 5);
  assert.ok(exact !== null);
  assert.deepStrictEqual(exact!.length, 5);
  assert.deepStrictEqual(exact!.terminated, true);

  // Decoded with cap smaller than available: terminated is false, does not fail
  const capped = decodeAsciiHex(bytes, 3);
  assert.ok(capped !== null);
  assert.deepStrictEqual(capped!.length, 3);
  assert.deepStrictEqual(capped!.terminated, false);

  // Unterminated stream with cap larger than available: returns null (genuinely missing terminator)
  const unterminated = new TextEncoder().encode("48656c6c6f");
  const malformed = decodeAsciiHex(unterminated, 10);
  assert.deepStrictEqual(malformed, null);
});

test("compressPdf: calculateImageDrawnSizes skips inline images (BI...ID...EI)", () => {
  const stream = `
    q 100 0 0 100 0 0 cm /Im1 Do Q
    BI /W 1 /H 1 /CS /G /BPC 8 ID Q q 5000 0 0 5000 0 0 cm /Im1 Do EI
    q 10 0 0 10 0 0 cm /Im1 Do Q
  `;
  const drawn = calculateImageDrawnSizes(stream);
  const im1 = drawn.get("Im1") ?? [];
  assert.deepStrictEqual(im1.length, 2);
  assert.deepStrictEqual(Math.round(im1[0].widthPt), 100);
  assert.deepStrictEqual(Math.round(im1[0].heightPt), 100);
  assert.deepStrictEqual(Math.round(im1[1].widthPt), 10);
  assert.deepStrictEqual(Math.round(im1[1].heightPt), 10);
});

test("compressPdf: decodeXObjectToBlob rejects unsupported filters, predictors, CMYK, and bad DCTDecode", async () => {
  const pdfName = { of: (s: string) => s };
  const makeXObj = (contents: Uint8Array, entries: Record<string, unknown>) => ({
    contents,
    dict: {
      lookup: (k: unknown) => entries[String(k)] ?? null,
    },
  });

  // Unsupported filter (LZWDecode)
  await assert.rejects(
    () =>
      decodeXObjectToBlob(
        makeXObj(new Uint8Array(64), {
          Filter: { encodedName: "/LZWDecode" },
          ColorSpace: { encodedName: "/DeviceRGB" },
        }),
        2,
        2,
        pdfName,
      ),
    "LZWDecode should reject",
  );

  // DCTDecode missing JPEG SOI marker
  await assert.rejects(
    () =>
      decodeXObjectToBlob(
        makeXObj(new Uint8Array([0x00, 0x01, 0x02, 0x03]), {
          Filter: { encodedName: "/DCTDecode" },
          ColorSpace: { encodedName: "/DeviceRGB" },
        }),
        2,
        2,
        pdfName,
      ),
    "DCTDecode bad magic should reject",
  );

  // DCTDecode valid JPEG SOI marker succeeds
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const jpegBlob = await decodeXObjectToBlob(
    makeXObj(jpegBytes, {
      Filter: { encodedName: "/DCTDecode" },
      ColorSpace: { encodedName: "/DeviceRGB" },
    }),
    2,
    2,
    pdfName,
  );
  assert.deepStrictEqual(jpegBlob.type, "image/jpeg");
  assert.deepStrictEqual(jpegBlob.size, jpegBytes.length);

  // FlateDecode with PNG predictor > 1 must reject so stream is left untouched
  const rawPixels = new Uint8Array(2 * 2 * 3).fill(128);
  const deflated = (await compressWithDeflate(rawPixels)) ?? rawPixels;
  await assert.rejects(
    () =>
      decodeXObjectToBlob(
        makeXObj(deflated, {
          Filter: { encodedName: "/FlateDecode" },
          ColorSpace: { encodedName: "/DeviceRGB" },
          DecodeParms: { lookup: (k: string) => (k === "Predictor" ? { numberValue: 12 } : null) },
        }),
        2,
        2,
        pdfName,
      ),
    "FlateDecode predictor > 1 should reject",
  );

  // FlateDecode with CMYK / unsupported ColorSpace must reject
  await assert.rejects(
    () =>
      decodeXObjectToBlob(
        makeXObj(deflated, {
          Filter: { encodedName: "/FlateDecode" },
          ColorSpace: { encodedName: "/DeviceCMYK" },
        }),
        2,
        2,
        pdfName,
      ),
    "FlateDecode CMYK should reject",
  );

  // Multi-filter chain must reject
  await assert.rejects(
    () =>
      decodeXObjectToBlob(
        makeXObj(deflated, {
          Filter: {
            asArray: () => [{ encodedName: "/ASCII85Decode" }, { encodedName: "/FlateDecode" }],
          },
          ColorSpace: { encodedName: "/DeviceRGB" },
        }),
        2,
        2,
        pdfName,
      ),
    "multi-filter chain should reject",
  );

  // Unfiltered raw XObject exceeding MAX_XOBJECT_DECODED_BYTES must reject BEFORE canvas allocation
  await assert.rejects(
    () =>
      decodeXObjectToBlob(
        makeXObj(new Uint8Array([1, 2, 3, 4]), {
          ColorSpace: { encodedName: "/DeviceRGB" },
        }),
        10000,
        10000,
        pdfName,
      ),
    "unfiltered oversized raw XObject should reject",
  );

  // DCTDecode with non-default /Decode [1 0] must reject rather than lose inversion
  await assert.rejects(
    () =>
      decodeXObjectToBlob(
        makeXObj(jpegBytes, {
          Filter: { encodedName: "/DCTDecode" },
          ColorSpace: { encodedName: "/DeviceGray" },
          Decode: {
            asArray: () => [{ numberValue: 1 }, { numberValue: 0 }],
          },
        }),
        2,
        2,
        pdfName,
      ),
    "DCTDecode non-default Decode should reject",
  );

  // FlateDecode with malformed /Decode array length must reject
  await assert.rejects(
    () =>
      decodeXObjectToBlob(
        makeXObj(deflated, {
          Filter: { encodedName: "/FlateDecode" },
          ColorSpace: { encodedName: "/DeviceRGB" },
          Decode: {
            asArray: () => [{ numberValue: 1 }, { numberValue: 0 }],
          },
        }),
        2,
        2,
        pdfName,
      ),
    "FlateDecode malformed Decode should reject",
  );
});

test("compressPdf: calculateImageDrawnSizes skips inline images with embedded EI bytes", () => {
  // 1. Unfiltered 2x2 RGB inline image (12 bytes) containing " EI " inside its payload
  const payloadWithEi = "a EI b\x00\x01\x02\x03\x04\x05"; // 12 bytes
  const streamUnfiltered =
    `q 100 0 0 100 0 0 cm /Im1 Do Q\n` +
    `BI /W 2 /H 2 /CS /RGB /BPC 8 ID ${payloadWithEi} EI\n` +
    `q 20 0 0 20 0 0 cm /Im1 Do Q`;
  const drawn1 = calculateImageDrawnSizes(streamUnfiltered);
  const im1 = drawn1.get("Im1") ?? [];
  assert.deepStrictEqual(im1.length, 2);
  assert.deepStrictEqual(Math.round(im1[0].widthPt), 100);
  assert.deepStrictEqual(Math.round(im1[1].widthPt), 20);

  // 2. Binary Flate inline image containing " EI " followed by binary bytes (must not terminate early)
  const streamFlate =
    `q 80 0 0 80 0 0 cm /Im2 Do Q\n` +
    `BI /W 4 /H 4 /CS /G /BPC 8 /F /Fl ID \x89\x90 EI \xfe\xffq 5000 0 0 5000 0 0 cm /Im2 Do EI\n` +
    `q 30 0 0 30 0 0 cm /Im2 Do Q`;
  const drawn2 = calculateImageDrawnSizes(streamFlate);
  const im2 = drawn2.get("Im2") ?? [];
  assert.deepStrictEqual(im2.length, 2);
  assert.deepStrictEqual(Math.round(im2[0].widthPt), 80);
  assert.deepStrictEqual(Math.round(im2[1].widthPt), 30);

  // 3. ASCIIHex inline image ignores fake tokens until `>` EOD + EI
  const streamAhx =
    `q 60 0 0 60 0 0 cm /Im3 Do Q\n` +
    `BI /W 1 /H 1 /CS /G /BPC 8 /F /AHx ID FF> EI\n` +
    `q 15 0 0 15 0 0 cm /Im3 Do Q`;
  const drawn3 = calculateImageDrawnSizes(streamAhx);
  const im3 = drawn3.get("Im3") ?? [];
  assert.deepStrictEqual(im3.length, 2);
  assert.deepStrictEqual(Math.round(im3[0].widthPt), 60);
  assert.deepStrictEqual(Math.round(im3[1].widthPt), 15);
});

test("compressPdf: applyDecodeSample honors DeviceGray [1 0] inversion and clamps bounds", () => {
  // Inverted grayscale (/Decode [1 0]): 0 -> 255 (white), 255 -> 0 (black), 128 -> 127
  assert.deepStrictEqual(applyDecodeSample(0, 1, 0), 255);
  assert.deepStrictEqual(applyDecodeSample(255, 1, 0), 0);
  assert.deepStrictEqual(applyDecodeSample(128, 1, 0), 127);
  // Identity (/Decode [0 1])
  assert.deepStrictEqual(applyDecodeSample(0, 0, 1), 0);
  assert.deepStrictEqual(applyDecodeSample(200, 0, 1), 200);
  assert.deepStrictEqual(applyDecodeSample(255, 0, 1), 255);
  // Out-of-range values clamp to [0, 255]
  assert.deepStrictEqual(applyDecodeSample(255, 0, 2), 255);
  assert.deepStrictEqual(applyDecodeSample(0, -1, 1), 0);
});

test("comparePdf: computeSharedPdfCompareScale applies one shared scale when either page clamps", () => {
  // Page A fits easily at 1.25; Page B has huge blank space exceeding maxDim=1000.
  const shared = computeSharedPdfCompareScale(
    [
      { width: 600, height: 800 },
      { width: 600, height: 1600 },
    ],
    1.25,
    1000,
    1000,
    10_000_000,
  );
  // 1600 * 1.25 = 2000 -> clamped to 1000 -> scale 0.625 for BOTH pages.
  assert.deepStrictEqual(shared, 0.625);

  // Neither page exceeds limits -> keeps targetScale.
  const unclamped = computeSharedPdfCompareScale(
    [
      { width: 400, height: 500 },
      { width: 500, height: 600 },
    ],
    1.25,
    2000,
    2000,
    10_000_000,
  );
  assert.deepStrictEqual(unclamped, 1.25);

  // Area limit triggers shared downscale.
  const areaClamped = computeSharedPdfCompareScale(
    [
      { width: 600, height: 800 },
      { width: 1000, height: 1000 },
    ],
    1.0,
    4096,
    4096,
    250_000,
  );
  assert.deepStrictEqual(areaClamped, 0.5);
});

test("compressPdf: scanImageDrawnSizes preserves Q before a subsequent binary inline image and scopes uncertainty to affected names", () => {
  const stream =
    `q 150 0 0 150 0 0 cm /ImClean Do Q\n` +
    `q 100 0 0 100 0 0 cm\n` +
    `q 20 0 0 20 0 0 cm\n` +
    `BI /W 4 /H 4 /CS /G /BPC 8 /F /Fl ID \x01\x02 EI Q\n` +
    `BI /W 4 /H 4 /CS /G /BPC 8 /F /Fl ID \x89\x90\xfe\xff EI\n` +
    `/Im1 Do Q`;
  const scan = scanImageDrawnSizes(stream);
  assert.deepStrictEqual(scan.incomplete, true);
  assert.deepStrictEqual(scan.uncertainNames.has("Im1"), true);
  assert.deepStrictEqual(scan.uncertainNames.has("ImClean"), false);
  const imClean = scan.sizes.get("ImClean") ?? [];
  assert.deepStrictEqual(imClean.length, 1);
  assert.deepStrictEqual(Math.round(imClean[0].widthPt), 150);
  const im1 = scan.sizes.get("Im1") ?? [];
  assert.deepStrictEqual(im1.length, 1);
  assert.deepStrictEqual(Math.round(im1[0].widthPt), 100);
  assert.deepStrictEqual(Math.round(im1[0].heightPt), 100);

  // Unfiltered exact-length inline image should NOT mark the placement scan incomplete.
  const exactStream =
    `q 100 0 0 100 0 0 cm\n` +
    `BI /W 2 /H 1 /CS /RGB /BPC 8 ID 123456 EI\n` +
    `/Im1 Do Q`;
  const exactScan = scanImageDrawnSizes(exactStream);
  assert.deepStrictEqual(exactScan.incomplete, false);
  assert.deepStrictEqual(exactScan.uncertainNames.size, 0);
  assert.deepStrictEqual(Math.round(exactScan.sizes.get("Im1")![0].widthPt), 100);
});

test("compressPdf: scanImageDrawnSizes ignores non-Do slash tokens after uncertain inline image", () => {
  const stream =
    `q 150 0 0 150 0 0 cm /ImClean Do Q\n` +
    `BI /W 4 /H 4 /CS /G /BPC 8 /F /Fl ID \x01\x02 EI\n` +
    `% /ImClean Do\n` +
    `(/ImClean Do) Tj\n` +
    `<</Name /ImClean>>\n` +
    `q 200 0 0 200 0 0 cm /Im#20After Do Q`;
  const scan = scanImageDrawnSizes(stream);
  assert.deepStrictEqual(scan.incomplete, true);
  assert.deepStrictEqual(scan.uncertainNames.has("ImClean"), false);
  assert.deepStrictEqual(scan.uncertainNames.has("Im#20After"), true);
  assert.deepStrictEqual(scan.uncertainNames.has("Im After"), true);
});

test("comparePdf: computeSharedPdfCompareScale accounts for rounded canvas dimensions on area limits", () => {
  // Raw area = 999.6 * 999.6 = 999_200.16 <= 999_999,
  // but rounded canvas dimensions = 1000 * 1000 = 1_000_000 > 999_999.
  const shared = computeSharedPdfCompareScale(
    [
      { width: 600, height: 800 },
      { width: 999.6, height: 999.6 },
    ],
    1.0,
    2000,
    2000,
    999_999,
  );
  assert.ok(shared < 1.0, `Expected shared scale < 1.0 when rounded area exceeds maxArea, got ${shared}`);
  assert.deepStrictEqual(Math.round(999.6 * shared), 999);
});




