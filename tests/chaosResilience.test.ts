/**
 * chaosResilience.test.ts — Chaos Monkey fault-injection & cross-layer regression suite.
 *
 * Exercises adverse runtime environments that real browsers encounter:
 *   1. Blocked / throwing `localStorage` (`QuotaExceededError`, `SecurityError`)
 *   2. Missing / throwing browser capabilities (`navigator.clipboard`, `navigator = {}`)
 *   3. Adversarial / corrupted settings & out-of-range numbers across all 6 BrowserProfiles
 *   4. Overlapping concurrent `engineWarmup` lifecycles + crashing listeners
 *   5. Truncated / oversized / adversarial container headers (JPEG Extended-XMP, PNG, WebP, TAR GNU 'L')
 *   6. Invalid limits to Rust/WASM TAR scanner (`maxEntries < 0`, `> uint32`, `NaN`, >64 MiB)
 *   7. Mixed-file batch filtering (`filterFilesForRouteAction`) + extract/compare routing safety
 *   8. `toolRegistry` & `routePrefetch` canonical metadata consistency
 */

import { assert, assertEquals, assertThrows } from "./assert.ts";
import { BROWSER_PROFILE_IDS } from "../src/lib/browserProfile.ts";
import {
  getSettings,
  mergeSettings,
  resolveExecutionProfile,
} from "../src/lib/settings.ts";
import {
  beginEngineWarmup,
  updateEngineWarmup,
  endEngineWarmup,
  getEngineWarmup,
  subscribeEngineWarmup,
} from "../src/lib/engineWarmup.ts";
import { filterFilesForRouteAction } from "../src/lib/fileRouter.ts";
import {
  getRouteLoadingMeta,
  HOME_TOOL_ENTRIES,
  TOOL_MENU_CATEGORIES,
} from "../src/lib/toolRegistry.ts";
import {
  getRouteLoader,
  resolveRouteLoaderKey,
} from "../src/lib/routePrefetch.ts";
import { scanTarEntriesCoreWasmSync } from "../src/lib/wasm/coreWasm.ts";
import { stripImageMetadataLossless, MAX_EXIF_BYTES } from "../src/lib/exif.ts";
import { readTar } from "../src/lib/tar.ts";
import { copyText } from "../src/lib/clipboard.ts";

function buildTarHeader(name: string, size: number, typeflag: string): Uint8Array {
  const blk = new Uint8Array(512);
  const enc = new TextEncoder();
  const nBytes = enc.encode(name);
  blk.set(nBytes.subarray(0, 100), 0);
  enc.encodeInto("0000644\0", blk.subarray(100, 108));
  enc.encodeInto("0000000\0", blk.subarray(108, 116));
  enc.encodeInto("0000000\0", blk.subarray(116, 124));
  enc.encodeInto(`${size.toString(8).padStart(11, "0")}\0`, blk.subarray(124, 136));
  enc.encodeInto("00000000000\0", blk.subarray(136, 148));
  blk.fill(0x20, 148, 156);
  blk[156] = typeflag.charCodeAt(0);
  enc.encodeInto("ustar\0", blk.subarray(257, 263));
  enc.encodeInto("00", blk.subarray(263, 265));
  let cksum = 0;
  for (let i = 0; i < 512; i++) cksum += blk[i];
  enc.encodeInto(`${cksum.toString(8).padStart(6, "0")}\0 `, blk.subarray(148, 156));
  return blk;
}

function crc32(bytes: Uint8Array): number {
  let c = ~0;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

function webpChunk(fourcc: string, data: Uint8Array): Uint8Array {
  const pad = data.length & 1;
  const out = new Uint8Array(8 + data.length + pad);
  for (let i = 0; i < 4; i++) out[i] = fourcc.charCodeAt(i);
  new DataView(out.buffer).setUint32(4, data.length, true);
  out.set(data, 8);
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const part of parts) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

Deno.test("chaos: settings & theme survive throwing localStorage", () => {
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  try {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Storage disabled in sandbox", "SecurityError");
      },
    });
    const s = getSettings();
    assertEquals(typeof s.engines.images.quality, "number");
    for (const id of BROWSER_PROFILE_IDS) {
      const merged = mergeSettings(s, { browserProfile: id, resourceMode: "memory-saver" });
      const profile = resolveExecutionProfile(merged);
      assertEquals(profile.browserProfile.id, id);
      assert(profile.maxConcurrentImages >= 1);
    }
  } finally {
    if (origDesc) {
      Object.defineProperty(globalThis, "localStorage", origDesc);
    } else {
      delete (globalThis as Record<string, unknown>).localStorage;
    }
  }
});

Deno.test("chaos: adversarial corrupt/NaN settings are clamped safely", () => {
  const corrupt = {
    resourceMode: "turbo-chaos",
    browserProfile: "nonexistent-browser",
    gpu: { images: "yes", pdf: null, ocr: 123 },
    engines: {
      images: { format: "image/bad", quality: NaN, maxDim: -99999 },
      pdf: { level: "ultra", renderScale: 999, defaultRedactDpi: 9999 },
      audio: { format: "wma", bitrate: Infinity },
      ocr: { engine: "magic", defaultDpi: -1 },
    },
  };
  const base = getSettings();
  const safe = mergeSettings(base, corrupt);
  assertEquals(safe.resourceMode, base.resourceMode);
  assertEquals(safe.browserProfile, base.browserProfile);
  assertEquals(safe.engines.images.format, base.engines.images.format);
  assertEquals(safe.engines.images.quality, base.engines.images.quality);
  assertEquals(safe.engines.images.maxDim, 0);
  assertEquals(safe.engines.pdf.renderScale, 4);
  assertEquals(safe.engines.pdf.defaultRedactDpi, base.engines.pdf.defaultRedactDpi);
  assertEquals(safe.engines.audio.bitrate, base.engines.audio.bitrate);
});

Deno.test("chaos: throwing navigator.clipboard returns clean failed status", async () => {
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    Object.defineProperty(globalThis, "navigator", {
      value: {
        get clipboard() {
          throw new Error("Permission blocked by enterprise policy");
        },
      },
      configurable: true,
      writable: true,
    });
    const res = await copyText("chaos-payload");
    assert(res.ok === false);
  } finally {
    if (origDesc) Object.defineProperty(globalThis, "navigator", origDesc);
  }
});

Deno.test("chaos: overlapping engineWarmup instances & crashing listener stay isolated", () => {
  const seen: string[] = [];
  const unsubCrash = subscribeEngineWarmup(() => {
    throw new Error("boom in subscriber");
  });
  const unsubOk = subscribeEngineWarmup((s) => {
    if (s) seen.push(`${s.engine}:${s.progress}:${s.label}`);
  });

  try {
    beginEngineWarmup("ffmpeg", "Loading FFmpeg…", 10);
    beginEngineWarmup("pdfjs", "Loading PDF.js…", 20);
    updateEngineWarmup("ffmpeg", 75, "Compiling core…");
    // Ending ffmpeg must preserve pdfjs
    endEngineWarmup("ffmpeg");
    const remaining = getEngineWarmup();
    assert(remaining !== null);
    assertEquals(remaining?.engine, "pdfjs");
    endEngineWarmup("pdfjs");
    assertEquals(getEngineWarmup(), null);
    assert(seen.some((x) => x.startsWith("ffmpeg:75:Compiling core")));
  } finally {
    endEngineWarmup("ffmpeg");
    endEngineWarmup("pdfjs");
    unsubCrash();
    unsubOk();
  }
});

Deno.test("chaos: JPEG Extended-XMP APP1 packet is stripped losslessly and truncated buffers survive", () => {
  const extXmpHeader = new TextEncoder().encode("http://ns.adobe.com/xmp/extension/\0");
  const body = new TextEncoder().encode("guid1234567890payload");
  const app1Len = 2 + extXmpHeader.length + body.length;
  const soi = [0xff, 0xd8];
  const app1 = [0xff, 0xe1, (app1Len >> 8) & 0xff, app1Len & 0xff, ...extXmpHeader, ...body];
  const sos = [0xff, 0xda, 0x00, 0x04, 0x00, 0x00, 0x11, 0x22, 0xff, 0xd9];
  const jpeg = new Uint8Array([...soi, ...app1, ...sos]);

  const stripped = stripImageMetadataLossless(jpeg, "image/jpeg");
  const decoded = new TextDecoder("latin1").decode(stripped.bytes);
  assert(!decoded.includes("xmp/extension"));
  assertEquals(stripped.strippedSegments.includes("APP1 (XMP)"), true);

  // Truncated/corrupt buffers should throw a descriptive error (never crash/hang)
  const truncatedJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x04]);
  assertThrows(() => stripImageMetadataLossless(truncatedJpeg, "image/jpeg"), "Truncated");
  assert(MAX_EXIF_BYTES === 200 * 1024 * 1024);
});

Deno.test("chaos: TAR parser preserves UStar name when GNU 'L' override is whitespace-only", () => {
  const enc = new TextEncoder();
  const payload = enc.encode("   \n\0");
  const longHdr = buildTarHeader("././@LongLink", payload.length, "L");
  const longDataBlk = new Uint8Array(512);
  longDataBlk.set(payload, 0);

  const filePayload = enc.encode("real-content");
  const regularHdr = buildTarHeader("preserved-fallback.txt", filePayload.length, "0");
  const fileDataBlk = new Uint8Array(512);
  fileDataBlk.set(filePayload, 0);
  const eof = new Uint8Array(1024);

  const archive = new Uint8Array(longHdr.length + longDataBlk.length + regularHdr.length + fileDataBlk.length + eof.length);
  let off = 0;
  for (const part of [longHdr, longDataBlk, regularHdr, fileDataBlk, eof]) {
    archive.set(part, off);
    off += part.length;
  }

  const entries = readTar(archive);
  assertEquals(entries.length, 1);
  assertEquals(entries[0].name, "preserved-fallback.txt");
});

Deno.test("chaos: PNG metadata chunks are stripped losslessly and truncated or oversized chunks throw", () => {
  const enc = new TextEncoder();
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = pngChunk("IHDR", new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]));
  const text = pngChunk("tEXt", enc.encode("Comment\0chaos"));
  const exif = pngChunk("eXIf", new Uint8Array([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08]));
  const idat = pngChunk("IDAT", new Uint8Array([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]));
  const iend = pngChunk("IEND", new Uint8Array(0));
  const png = concatBytes([sig, ihdr, text, exif, idat, iend]);

  const stripped = stripImageMetadataLossless(png, "image/png");
  assertEquals(stripped.strippedSegments.includes("tEXt"), true);
  assertEquals(stripped.strippedSegments.includes("eXIf"), true);
  assertEquals(stripped.bytes.length, png.length - text.length - exif.length);
  assertEquals(stripped.bytes.subarray(0, 8), sig);

  assertThrows(() => stripImageMetadataLossless(sig.subarray(0, 4), "image/png"), "Truncated");

  const lying = concatBytes([sig, ihdr, new Uint8Array([0xff, 0xff, 0xff, 0xf0, 0x74, 0x45, 0x58, 0x74, 0, 0, 0, 0])]);
  assertThrows(() => stripImageMetadataLossless(lying, "image/png"), "Invalid PNG chunk");
});

Deno.test("chaos: WebP EXIF/XMP chunks are stripped losslessly and truncated or oversized chunks throw", () => {
  const enc = new TextEncoder();
  const vp8x = webpChunk("VP8X", new Uint8Array([0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
  const image = webpChunk("VP8L", new Uint8Array([0x2f, 0x00, 0x00, 0x00, 0x00]));
  const exif = webpChunk("EXIF", enc.encode("Exif\0\0chaos"));
  const xmp = webpChunk("XMP ", enc.encode("<x:xmpmeta/>"));
  const body = concatBytes([enc.encode("WEBP"), vp8x, image, exif, xmp]);
  const header = new Uint8Array(8);
  header.set(enc.encode("RIFF"), 0);
  new DataView(header.buffer).setUint32(4, body.length, true);
  const webp = concatBytes([header, body]);

  const stripped = stripImageMetadataLossless(webp, "image/webp");
  assertEquals(stripped.strippedSegments.includes("EXIF"), true);
  assertEquals(stripped.strippedSegments.includes("XMP"), true);
  const decoded = new TextDecoder("latin1").decode(stripped.bytes);
  assert(!decoded.includes("EXIF") && !decoded.includes("XMP "));
  assertEquals(stripped.bytes[20] & (0x08 | 0x04), 0);

  assertThrows(() => stripImageMetadataLossless(webp.subarray(0, 8), "image/webp"), "Truncated");

  const lying = concatBytes([webp.subarray(0, 12), new Uint8Array([0x45, 0x58, 0x49, 0x46, 0xff, 0xff, 0xff, 0x7f])]);
  assertThrows(() => stripImageMetadataLossless(lying, "image/webp"), "Invalid WebP chunk");
});

Deno.test("chaos: WASM TAR scanner rejects invalid caps cleanly without wrapping uint32", () => {
  const smallTar = new Uint8Array(1024);
  assertEquals(scanTarEntriesCoreWasmSync(smallTar, -1, 1000), null);
  assertEquals(scanTarEntriesCoreWasmSync(smallTar, 100, -5), null);
  assertEquals(scanTarEntriesCoreWasmSync(smallTar, Number.NaN, 100), null);
  assertEquals(scanTarEntriesCoreWasmSync(smallTar, 0xffff_ffff + 1, 100), null);
});

Deno.test("chaos: TAR larger than the 64 MiB WASM scan cap is declined by the scanner and still parsed by the TS reader", () => {
  const payloadLen = 64 * 1024 * 1024 + 1024;
  const hdr = buildTarHeader("oversized.bin", payloadLen, "0");
  const paddedLen = Math.ceil(payloadLen / 512) * 512;
  const tar = new Uint8Array(512 + paddedLen + 1024);
  tar.set(hdr, 0);
  tar.fill(0x5a, 512, 512 + payloadLen);

  assertEquals(scanTarEntriesCoreWasmSync(tar, 100, 0xffff_ffff), null);
  const entries = readTar(tar);
  assertEquals(entries.length, 1);
  assertEquals(entries[0].name, "oversized.bin");
  assertEquals(entries[0].data.length, payloadLen);
});

Deno.test("chaos: mixed batch Universal Drop filters incompatible files per destination", () => {
  const jpg = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], "photo.jpg", { type: "image/jpeg" });
  const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" });
  const pdf = new File([new TextEncoder().encode("%PDF-1.7\n")], "doc.pdf", { type: "application/pdf" });
  const zip = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "bundle.zip", { type: "application/zip" });
  const txt = new File(["hello"], "notes.txt", { type: "text/plain" });

  // Mixed drop routed to PDF compression drops JPG & TXT
  const pdfRes = filterFilesForRouteAction([pdf, jpg, txt], "compress/pdf", "compress-pdf");
  assertEquals(pdfRes.accepted.map((f) => f.name), ["doc.pdf"]);
  assertEquals(pdfRes.rejected.length, 2);

  // Mixed drop routed to OCR keeps PDF + images, rejects ZIP & TXT
  const ocrRes = filterFilesForRouteAction([pdf, jpg, zip, txt], "compress/ocr", "ocr-pdf");
  assertEquals(ocrRes.accepted.map((f) => f.name), ["doc.pdf", "photo.jpg"]);
  assertEquals(ocrRes.rejected.length, 2);

  // Multi-file drop routed to Extract Archive keeps single archive, never packs
  const extractRes = filterFilesForRouteAction([zip, pdf, jpg], "tools/archives", "extract-archive");
  assertEquals(extractRes.accepted.map((f) => f.name), ["bundle.zip"]);
  assertEquals(extractRes.truncatedSingleFile, false);

  // Single-file PDF Suite truncates second PDF
  const suiteRes = filterFilesForRouteAction([pdf, new File([new Uint8Array(4)], "b.pdf", { type: "application/pdf" })], "pdf", "pdf-suite");
  assertEquals(suiteRes.accepted.length, 1);
  assertEquals(suiteRes.truncatedSingleFile, true);

  // Compare keeps at most 2 same-kind images
  const cmpRes = filterFilesForRouteAction([jpg, png, new File([new Uint8Array(4)], "c.png", { type: "image/png" }), pdf], "tools/compare");
  assertEquals(cmpRes.accepted.map((f) => f.name), ["photo.jpg", "shot.png"]);
});

Deno.test("registry & prefetch: OCR label matches Home catalog and all routes resolve", () => {
  const ocrHome = HOME_TOOL_ENTRIES.find((t) => t.route === "compress/ocr");
  const ocrMeta = getRouteLoadingMeta("compress/ocr");
  assertEquals(ocrMeta.name, ocrHome?.name ?? "Searchable PDF OCR");
  assertEquals(ocrMeta.name, "Searchable PDF OCR");
  assert(TOOL_MENU_CATEGORIES.length >= 5);
  assertEquals(resolveRouteLoaderKey("/pdf/watermark?foo=1"), "pdf");
  assertEquals(resolveRouteLoaderKey("archives"), "tools/archives");
  assertEquals(resolveRouteLoaderKey("vault"), "tools/vault");
  assertEquals(resolveRouteLoaderKey("tools/vector"), "tools/color");
  assert(getRouteLoader("settings") !== null);
  for (const inherited of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
    assertEquals(getRouteLoader(inherited), null);
    assertEquals(getRouteLoader(`/${inherited}`), null);
  }
});
