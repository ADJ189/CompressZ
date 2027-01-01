import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PDF_PAGE_SIZES,
  audioOptions,
  gifOptions,
  imageOptions,
  imagesToPdfOptions,
  pdfOptions,
  pdfPageSize,
  qualityToUnit,
  videoOptions,
  videoQualityFromCrf,
  videoCrfFromQuality,
} from "../src/lib/options.ts";
import {
  detectFileType,
  extensionForMime,
  getOutputExtension,
  outputFilename,
} from "../src/lib/types.ts";
import { resolvedAiModelTier, defaultSettings } from "../src/lib/settings.ts";
import { convertVideo } from "../src/lib/convertMedia.ts";
import { ffExec } from "../src/lib/ffmpeg.ts";
import { normalizeSvgForRasterization } from "../src/lib/imageDecode.ts";

test("options: quality percentages map to the engines' 0–1 range", () => {
  assert.deepStrictEqual(qualityToUnit(82), 0.82);
  assert.deepStrictEqual(qualityToUnit(100), 0.99);
  assert.deepStrictEqual(qualityToUnit(1), 0.01);
  assert.deepStrictEqual(qualityToUnit(Number.NaN), 0.82);
});

test("options: image quality, maxDim and target-size mode", () => {
  const quality = imageOptions({
    quality: 82,
    format: "image/webp",
    maxDim: 1600,
  });
  assert.deepStrictEqual(quality.quality, 0.82);
  assert.deepStrictEqual(quality.maxWidth, 1600);
  assert.deepStrictEqual(quality.maxHeight, 1600);
  assert.deepStrictEqual(quality.format, "image/webp");

  const targeted = imageOptions({
    quality: 82,
    format: "image/jpeg",
    mode: "targetSize",
    targetSizeKB: 240,
  });
  assert.deepStrictEqual(targeted.targetSizeKB, 240);
  assert.deepStrictEqual(targeted.quality, undefined);
});

test("options: audio uses engine keys, not UI keys", () => {
  const actual = audioOptions({
    fmt: "flac",
    bitrate: 320,
    sampleRate: 44100,
    stripMeta: true,
    passthrough: true,
  });
  assert.deepStrictEqual(actual.audioFormat, "flac");
  assert.deepStrictEqual(actual.audioBitrate, 320);
  assert.deepStrictEqual(actual.audioSampleRate, 44100);
  assert.deepStrictEqual(actual.stripMetadata, true);
  assert.deepStrictEqual(actual.audioPassthrough, true);
  assert.deepStrictEqual((actual as Record<string, unknown>).format, undefined);
  assert.deepStrictEqual((actual as Record<string, unknown>).bitrate, undefined);
});

test("options: video mode selects one rate control and keeps codec/preset", () => {
  const crf = videoOptions({
    mode: "crf",
    crfQuality: 75,
    bitrate: 2000,
    targetSizeMB: 8,
    codec: "h264",
    preset: "fast",
    maxWidth: 1280,
    fps: 30,
  });
  assert.deepStrictEqual(crf.quality, 0.75);
  assert.deepStrictEqual(crf.videoCodec, "h264");
  assert.deepStrictEqual(crf.videoPreset, "fast");
  assert.deepStrictEqual(crf.videoBitrate, undefined);
  assert.deepStrictEqual(crf.targetSizeKB, undefined);
  assert.deepStrictEqual(crf.maxWidth, 1280);
  assert.deepStrictEqual(crf.fps, 30);

  const bitrate = videoOptions({
    mode: "bitrate",
    crfQuality: 75,
    bitrate: 2000,
    targetSizeMB: 8,
    codec: "vp9",
    preset: "medium",
  });
  assert.deepStrictEqual(bitrate.videoBitrate, 2_000_000);
  assert.deepStrictEqual(bitrate.quality, undefined);

  const target = videoOptions({
    mode: "targetSize",
    crfQuality: 75,
    bitrate: 2000,
    targetSizeMB: 8,
    codec: "av1",
    preset: "slow",
    tenBit: true,
    audioPassthrough: true,
    audioDownmix: true,
    audioTrackMode: "all",
    subtitleMode: "all",
  });
  assert.deepStrictEqual(target.targetSizeKB, 8192);
  assert.deepStrictEqual(target.videoTenBit, true);
  assert.deepStrictEqual(target.audioPassthrough, true);
  assert.deepStrictEqual(target.audioDownmixStereo, undefined);
  assert.deepStrictEqual(target.audioTrackMode, "all");
  assert.deepStrictEqual(target.subtitleMode, "all");
});

test("options: 10-bit is only offered to h265/av1", () => {
  const h264 = videoOptions({
    mode: "crf",
    crfQuality: 75,
    bitrate: 0,
    targetSizeMB: 0,
    codec: "h264",
    preset: "fast",
    tenBit: true,
  });
  assert.deepStrictEqual(h264.videoTenBit, undefined);

  const autoPreset = videoOptions({
    mode: "crf",
    crfQuality: 75,
    bitrate: 0,
    targetSizeMB: 0,
    codec: "h264",
    preset: "auto",
  });
  assert.deepStrictEqual(autoPreset.videoPreset, undefined);

  const trimmedMuted = videoOptions({
    mode: "crf",
    crfQuality: 80,
    bitrate: 0,
    targetSizeMB: 0,
    codec: "h264",
    preset: "fast",
    muteAudio: true,
    trimStartSec: 1.5,
    trimEndSec: 12.25,
  });
  assert.deepStrictEqual(trimmedMuted.muteAudio, true);
  assert.deepStrictEqual(trimmedMuted.trimStartSec, 1.5);
  assert.deepStrictEqual(trimmedMuted.trimEndSec, 12.3);

  const shortTrim = videoOptions({
    mode: "crf",
    crfQuality: 80,
    bitrate: 0,
    targetSizeMB: 0,
    codec: "h264",
    preset: "fast",
    trimStartSec: 1.0,
    trimEndSec: 1.2,
  });
  assert.deepStrictEqual(shortTrim.trimStartSec, 1.0);
  assert.deepStrictEqual(shortTrim.trimEndSec, 1.2);

  assert.throws(() =>
    videoOptions({
      mode: "crf",
      crfQuality: 80,
      bitrate: 0,
      targetSizeMB: 0,
      codec: "h264",
      preset: "fast",
      trimStartSec: 1.06,
      trimEndSec: 1.09,
    }));
});

test("options: PDF level and metadata intent", () => {
  assert.deepStrictEqual(pdfOptions({ level: "extreme" }), {
    pdfCompressionLevel: "extreme",
  });
  assert.deepStrictEqual(pdfOptions({ level: "low", stripMeta: "on" }), {
    pdfCompressionLevel: "low",
    stripMetadata: true,
  });
  assert.deepStrictEqual(pdfOptions({ level: "recommended", stripMeta: "off" }), {
    pdfCompressionLevel: "recommended",
    stripMetadata: false,
  });
  assert.deepStrictEqual(pdfOptions({ level: "recommended", stripMeta: "auto" }), {
    pdfCompressionLevel: "recommended",
  });
});

test("options: GIF quality feeds a valid palette size", () => {
  const gif = gifOptions({
    quality: 82,
    gifToVideo: true,
    maxWidth: 720,
    fps: 15,
  });
  assert.deepStrictEqual(gif.quality, 0.82);
  assert.deepStrictEqual(gif.gifToVideo, true);
  assert.deepStrictEqual(gif.maxWidth, 720);
  assert.deepStrictEqual(gif.fps, 15);

  // compressGif.ts turns quality into palettegen's max_colors.
  const colors = Math.round(16 + (gif.quality ?? 0) * 240);
  assert.ok(
    colors > 1 && colors <= 256,
    `palette colours must stay within FFmpeg's 256 limit, got ${colors}`,
  );
});

test("options: Images → PDF page-size id becomes PDF points", () => {
  assert.deepStrictEqual(pdfPageSize("auto"), undefined);
  assert.deepStrictEqual(pdfPageSize("a4"), PDF_PAGE_SIZES.a4);
  assert.deepStrictEqual(pdfPageSize("letter"), { w: 612, h: 792 });

  const auto = imagesToPdfOptions({
    pageSize: "auto",
    quality: 82,
    maxDim: 0,
  });
  assert.deepStrictEqual(auto, { quality: 0.82 });

  const fixed = imagesToPdfOptions({
    pageSize: "a4",
    quality: 82,
    maxDim: 2400,
  });
  assert.deepStrictEqual(fixed.quality, 0.82);
  assert.deepStrictEqual(fixed.pageSize, { w: 595.28, h: 841.89 });
  assert.deepStrictEqual(fixed.maxDim, 2400);
});

test("types: extension follows the actual blob MIME type", () => {
  assert.deepStrictEqual(extensionForMime("image/webp"), "webp");
  assert.deepStrictEqual(extensionForMime("audio/ogg; codecs=opus"), "ogg");
  assert.deepStrictEqual(extensionForMime("video/webm;codecs=vp9"), "webm");
  assert.deepStrictEqual(extensionForMime("audio/mp4"), "m4a");
  assert.deepStrictEqual(extensionForMime("application/zip"), "zip");
  assert.deepStrictEqual(extensionForMime(""), null);

  const avifFallback = new Blob([], { type: "image/webp" });
  assert.deepStrictEqual(
    getOutputExtension({
      blob: avifFallback,
      originalSize: 1,
      compressedSize: 1,
      compressionRatio: 1,
      format: "AVIF requested",
    }),
    "webp",
  );
});

test("types: download names never mislabel the output", () => {
  const webm = new Blob([], { type: "video/webm" });
  assert.deepStrictEqual(outputFilename("loop.gif", webm, { suffix: "-compressed" }), "loop-compressed.webm");

  const zip = new Blob([], { type: "application/zip" });
  assert.deepStrictEqual(outputFilename("report.pdf", zip, { suffix: "-images" }), "report-images.zip");

  const m4a = new Blob([], { type: "audio/mp4" });
  assert.deepStrictEqual(outputFilename("song.wav", m4a, { suffix: "-compressed" }), "song-compressed.m4a");

  const opaque = new Blob([], { type: "" });
  assert.deepStrictEqual(
    outputFilename("doc.docx", opaque, { suffix: "-converted", fallbackExt: "html" }),
    "doc-converted.html",
  );
});

test("options: video CRF slider endpoints preserve quality direction and defaults", () => {
  const options = (crfQuality: number) => videoOptions({
    mode: "crf", crfQuality, bitrate: 2000, targetSizeMB: 8,
    codec: "h264", preset: "fast",
  });
  assert.deepStrictEqual(options(videoQualityFromCrf(16)).quality, 0.99);
  assert.deepStrictEqual(options(videoQualityFromCrf(38)).quality, 0.01);
  assert.deepStrictEqual(options(75).quality, 0.75);
  assert.deepStrictEqual(videoCrfFromQuality(75), 22);
});

test("options: resolvedAiModelTier resolves auto to concrete efficient or powerful tier", () => {
  const s = defaultSettings();
  s.ai.modelTier = "auto";
  const tier = resolvedAiModelTier(s);
  assert.ok(tier === "efficient" || tier === "powerful");
  assert.ok(tier !== ("auto" as any));
});

test("options: imagesToPdf queue reconciliation preserves added files and removes deleted files", () => {
  const fileA = { name: "a.jpg" } as File;
  const fileB = { name: "b.jpg" } as File;
  const fileC = { name: "c.jpg" } as File;
  const fileD = { name: "d.jpg" } as File;

  const rawFiles = [fileA, fileB, fileC];
  const sortedFiles = [fileC, fileA, fileB]; // AI sorted order

  // Simulate queue mutated during async analysis: fileB removed, fileD added
  const currentFiles = [fileA, fileC, fileD];

  const currentSet = new Set(currentFiles);
  const remainingSorted = sortedFiles.filter((f) => currentSet.has(f));
  const newlyAdded = currentFiles.filter((f) => !rawFiles.includes(f));
  const reconciled = [...remainingSorted, ...newlyAdded];

  assert.deepStrictEqual(reconciled.length, 3);
  assert.deepStrictEqual(reconciled[0], fileC);
  assert.deepStrictEqual(reconciled[1], fileA);
  assert.deepStrictEqual(reconciled[2], fileD);
  assert.ok(!reconciled.includes(fileB));
});

test("convertMedia: convertVideo rejects unsupported container and codec pairs", async () => {
  const fakeVideo = new File([new Uint8Array([0, 0, 0, 1])], "clip.mp4", { type: "video/mp4" });
  let errMsg = "";
  try {
    await convertVideo(fakeVideo, "mp4", { codec: "vp9" });
  } catch (err) {
    errMsg = String((err as Error).message);
  }
  assert.ok(/not supported/i.test(errMsg), `Expected unsupported pair error, got: ${errMsg}`);
});

test("convertMedia: convertVideo aborts immediately when passed an aborted signal", async () => {
  const fakeVideo = new File([new Uint8Array([0, 0, 0, 1])], "clip.mp4", { type: "video/mp4" });
  const ac = new AbortController();
  ac.abort();
  let aborted = false;
  try {
    await convertVideo(fakeVideo, "mp4", { codec: "av1", muteAudio: true, signal: ac.signal });
  } catch (err) {
    aborted = (err as { name?: string })?.name === "AbortError";
  }
  assert.deepStrictEqual(aborted, true);
});

test("ffmpeg: ffExec terminates worker and throws AbortError when signal aborts in-flight", async () => {
  const ac = new AbortController();
  let terminated = 0;
  let detachedLog = 0;
  const fakeFf = {
    on() {},
    off() {
      detachedLog++;
    },
    terminate() {
      terminated++;
    },
    exec() {
      return new Promise<number>(() => {
        /* never resolves without terminate */
      });
    },
  };
  const promise = ffExec(fakeFf, ["-i", "in.mp4", "out.mp4"], "convert the video", ac.signal);
  setTimeout(() => ac.abort(), 5);
  let aborted = false;
  try {
    await promise;
  } catch (err) {
    aborted = (err as { name?: string })?.name === "AbortError";
  }
  assert.deepStrictEqual(aborted, true);
  assert.deepStrictEqual(terminated, 1);
  assert.deepStrictEqual(detachedLog, 1);
});

test("options: imageOptions forwards encoder engine, resample kernel, linear scaling, and icoSizes", () => {
  const opts = imageOptions({
    quality: 85,
    format: "image/x-icon",
    imageEncoder: "oxipng",
    resampleKernel: "lanczos3",
    linearScaling: true,
    icoSizes: [16, 32, 48, 256],
  });
  assert.deepStrictEqual(opts.format, "image/x-icon");
  assert.deepStrictEqual(opts.quality, 0.85);
  assert.deepStrictEqual(opts.imageEncoder, "oxipng");
  assert.deepStrictEqual(opts.resampleKernel, "lanczos3");
  assert.deepStrictEqual(opts.linearScaling, true);
  assert.deepStrictEqual(opts.icoSizes, [16, 32, 48, 256]);
});

test("options: types map jxl, qoi, tiff, bmp, and ico formats cleanly", () => {
  assert.deepStrictEqual(extensionForMime("image/jxl"), "jxl");
  assert.deepStrictEqual(extensionForMime("image/qoi"), "qoi");
  assert.deepStrictEqual(extensionForMime("image/tiff"), "tiff");
  assert.deepStrictEqual(extensionForMime("image/bmp"), "bmp");
  assert.deepStrictEqual(extensionForMime("image/x-icon"), "ico");
  assert.deepStrictEqual(extensionForMime("image/vnd.microsoft.icon"), "ico");

  assert.deepStrictEqual(outputFilename("photo.png", new Blob([], { type: "image/jxl" })), "photo.jxl");
  assert.deepStrictEqual(outputFilename("photo.png", new Blob([], { type: "image/qoi" })), "photo.qoi");
  assert.deepStrictEqual(outputFilename("photo.png", new Blob([], { type: "image/x-icon" })), "photo.ico");

  assert.deepStrictEqual(
    getOutputExtension({
      blob: new Blob([], { type: "" }),
      originalSize: 10,
      compressedSize: 5,
      compressionRatio: 0.5,
      format: "JPEG XL (WASM)",
    }),
    "jxl",
  );
  assert.deepStrictEqual(
    getOutputExtension({
      blob: new Blob([], { type: "" }),
      originalSize: 10,
      compressedSize: 5,
      compressionRatio: 0.5,
      format: "QOI",
    }),
    "qoi",
  );

  assert.deepStrictEqual(detectFileType(new File([new Uint8Array([1])], "pic.jxl")), "image");
  assert.deepStrictEqual(detectFileType(new File([new Uint8Array([1])], "pic.qoi")), "image");
});

test("options: videoOptions rejects trimEndSec collapsing onto trimStartSec and imageOptions honors settings defaults", () => {
  assert.throws(() =>
      videoOptions({
        mode: "crf",
        crfQuality: 75,
        bitrate: 2000,
        targetSizeMB: 10,
        codec: "h264",
        preset: "fast",
        trimStartSec: 1.0,
        trimEndSec: 1.04,
      }), /Invalid trim interval/);

  const fromDefaults = imageOptions(
    { quality: 82, format: "image/png", imageEncoder: "auto", resampleKernel: "auto" },
    { defaultEncoder: "rust-wasm", defaultKernel: "catmullrom" },
  );
  assert.deepStrictEqual(fromDefaults.imageEncoder, "oxipng");
  assert.deepStrictEqual(fromDefaults.resampleKernel, "catmull-rom");

  const withOverride = imageOptions(
    { quality: 82, format: "image/png", imageEncoder: "imagequant", resampleKernel: "mitchell" },
    { defaultEncoder: "rust-wasm", defaultKernel: "catmullrom" },
  );
  assert.deepStrictEqual(withOverride.imageEncoder, "imagequant");
  assert.deepStrictEqual(withOverride.resampleKernel, "mitchell");
});

test("imageDecode: normalizeSvgForRasterization injects concrete pixel dimensions from viewBox", () => {
  const smallVb = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120"><rect width="240" height="120"/></svg>';
  const upscaled = normalizeSvgForRasterization(smallVb);
  assert.deepStrictEqual(upscaled.width, 512);
  assert.deepStrictEqual(upscaled.height, 256);
  assert.ok(upscaled.svg.includes('width="512"'), "Expected width attribute injection");
  assert.ok(upscaled.svg.includes('height="256"'), "Expected height attribute injection");

  const largeVb = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 320"><rect width="640" height="320"/></svg>';
  const normalized = normalizeSvgForRasterization(largeVb);
  assert.deepStrictEqual(normalized.width, 640);
  assert.deepStrictEqual(normalized.height, 320);

  const alreadySized = '<svg xmlns="http://www.w3.org/2000/svg" width="80px" height="40px"><circle cx="20" cy="20" r="10"/></svg>';
  const kept = normalizeSvgForRasterization(alreadySized);
  assert.deepStrictEqual(kept.width, 80);
  assert.deepStrictEqual(kept.height, 40);
});


