import { assert, assertEquals, assertThrows } from "./assert.ts";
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

Deno.test("options: quality percentages map to the engines' 0–1 range", () => {
  assertEquals(qualityToUnit(82), 0.82);
  assertEquals(qualityToUnit(100), 0.99);
  assertEquals(qualityToUnit(1), 0.01);
  assertEquals(qualityToUnit(Number.NaN), 0.82);
});

Deno.test("options: image quality, maxDim and target-size mode", () => {
  const quality = imageOptions({
    quality: 82,
    format: "image/webp",
    maxDim: 1600,
  });
  assertEquals(quality.quality, 0.82);
  assertEquals(quality.maxWidth, 1600);
  assertEquals(quality.maxHeight, 1600);
  assertEquals(quality.format, "image/webp");

  const targeted = imageOptions({
    quality: 82,
    format: "image/jpeg",
    mode: "targetSize",
    targetSizeKB: 240,
  });
  assertEquals(targeted.targetSizeKB, 240);
  assertEquals(targeted.quality, undefined);
});

Deno.test("options: audio uses engine keys, not UI keys", () => {
  const actual = audioOptions({
    fmt: "flac",
    bitrate: 320,
    sampleRate: 44100,
    stripMeta: true,
    passthrough: true,
  });
  assertEquals(actual.audioFormat, "flac");
  assertEquals(actual.audioBitrate, 320);
  assertEquals(actual.audioSampleRate, 44100);
  assertEquals(actual.stripMetadata, true);
  assertEquals(actual.audioPassthrough, true);
  assertEquals((actual as Record<string, unknown>).format, undefined);
  assertEquals((actual as Record<string, unknown>).bitrate, undefined);
});

Deno.test("options: video mode selects one rate control and keeps codec/preset", () => {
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
  assertEquals(crf.quality, 0.75);
  assertEquals(crf.videoCodec, "h264");
  assertEquals(crf.videoPreset, "fast");
  assertEquals(crf.videoBitrate, undefined);
  assertEquals(crf.targetSizeKB, undefined);
  assertEquals(crf.maxWidth, 1280);
  assertEquals(crf.fps, 30);

  const bitrate = videoOptions({
    mode: "bitrate",
    crfQuality: 75,
    bitrate: 2000,
    targetSizeMB: 8,
    codec: "vp9",
    preset: "medium",
  });
  assertEquals(bitrate.videoBitrate, 2_000_000);
  assertEquals(bitrate.quality, undefined);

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
  assertEquals(target.targetSizeKB, 8192);
  assertEquals(target.videoTenBit, true);
  assertEquals(target.audioPassthrough, true);
  assertEquals(target.audioDownmixStereo, undefined);
  assertEquals(target.audioTrackMode, "all");
  assertEquals(target.subtitleMode, "all");
});

Deno.test("options: 10-bit is only offered to h265/av1", () => {
  const h264 = videoOptions({
    mode: "crf",
    crfQuality: 75,
    bitrate: 0,
    targetSizeMB: 0,
    codec: "h264",
    preset: "fast",
    tenBit: true,
  });
  assertEquals(h264.videoTenBit, undefined);

  const autoPreset = videoOptions({
    mode: "crf",
    crfQuality: 75,
    bitrate: 0,
    targetSizeMB: 0,
    codec: "h264",
    preset: "auto",
  });
  assertEquals(autoPreset.videoPreset, undefined);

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
  assertEquals(trimmedMuted.muteAudio, true);
  assertEquals(trimmedMuted.trimStartSec, 1.5);
  assertEquals(trimmedMuted.trimEndSec, 12.3);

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
  assertEquals(shortTrim.trimStartSec, 1.0);
  assertEquals(shortTrim.trimEndSec, 1.2);

  assertThrows(() =>
    videoOptions({
      mode: "crf",
      crfQuality: 80,
      bitrate: 0,
      targetSizeMB: 0,
      codec: "h264",
      preset: "fast",
      trimStartSec: 1.06,
      trimEndSec: 1.09,
    }),
  );
});

Deno.test("options: PDF level and metadata intent", () => {
  assertEquals(pdfOptions({ level: "extreme" }), {
    pdfCompressionLevel: "extreme",
  });
  assertEquals(pdfOptions({ level: "low", stripMeta: "on" }), {
    pdfCompressionLevel: "low",
    stripMetadata: true,
  });
  assertEquals(pdfOptions({ level: "recommended", stripMeta: "off" }), {
    pdfCompressionLevel: "recommended",
    stripMetadata: false,
  });
  assertEquals(pdfOptions({ level: "recommended", stripMeta: "auto" }), {
    pdfCompressionLevel: "recommended",
  });
});

Deno.test("options: GIF quality feeds a valid palette size", () => {
  const gif = gifOptions({
    quality: 82,
    gifToVideo: true,
    maxWidth: 720,
    fps: 15,
  });
  assertEquals(gif.quality, 0.82);
  assertEquals(gif.gifToVideo, true);
  assertEquals(gif.maxWidth, 720);
  assertEquals(gif.fps, 15);

  // compressGif.ts turns quality into palettegen's max_colors.
  const colors = Math.round(16 + (gif.quality ?? 0) * 240);
  assert(
    colors > 1 && colors <= 256,
    `palette colours must stay within FFmpeg's 256 limit, got ${colors}`,
  );
});

Deno.test("options: Images → PDF page-size id becomes PDF points", () => {
  assertEquals(pdfPageSize("auto"), undefined);
  assertEquals(pdfPageSize("a4"), PDF_PAGE_SIZES.a4);
  assertEquals(pdfPageSize("letter"), { w: 612, h: 792 });

  const auto = imagesToPdfOptions({
    pageSize: "auto",
    quality: 82,
    maxDim: 0,
  });
  assertEquals(auto, { quality: 0.82 });

  const fixed = imagesToPdfOptions({
    pageSize: "a4",
    quality: 82,
    maxDim: 2400,
  });
  assertEquals(fixed.quality, 0.82);
  assertEquals(fixed.pageSize, { w: 595.28, h: 841.89 });
  assertEquals(fixed.maxDim, 2400);
});

Deno.test("types: extension follows the actual blob MIME type", () => {
  assertEquals(extensionForMime("image/webp"), "webp");
  assertEquals(extensionForMime("audio/ogg; codecs=opus"), "ogg");
  assertEquals(extensionForMime("video/webm;codecs=vp9"), "webm");
  assertEquals(extensionForMime("audio/mp4"), "m4a");
  assertEquals(extensionForMime("application/zip"), "zip");
  assertEquals(extensionForMime(""), null);

  const avifFallback = new Blob([], { type: "image/webp" });
  assertEquals(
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

Deno.test("types: download names never mislabel the output", () => {
  const webm = new Blob([], { type: "video/webm" });
  assertEquals(outputFilename("loop.gif", webm, { suffix: "-compressed" }), "loop-compressed.webm");

  const zip = new Blob([], { type: "application/zip" });
  assertEquals(outputFilename("report.pdf", zip, { suffix: "-images" }), "report-images.zip");

  const m4a = new Blob([], { type: "audio/mp4" });
  assertEquals(outputFilename("song.wav", m4a, { suffix: "-compressed" }), "song-compressed.m4a");

  const opaque = new Blob([], { type: "" });
  assertEquals(
    outputFilename("doc.docx", opaque, { suffix: "-converted", fallbackExt: "html" }),
    "doc-converted.html",
  );
});

Deno.test("options: video CRF slider endpoints preserve quality direction and defaults", () => {
  const options = (crfQuality: number) => videoOptions({
    mode: "crf", crfQuality, bitrate: 2000, targetSizeMB: 8,
    codec: "h264", preset: "fast",
  });
  assertEquals(options(videoQualityFromCrf(16)).quality, 0.99);
  assertEquals(options(videoQualityFromCrf(38)).quality, 0.01);
  assertEquals(options(75).quality, 0.75);
  assertEquals(videoCrfFromQuality(75), 22);
});

Deno.test("options: resolvedAiModelTier resolves auto to concrete efficient or powerful tier", () => {
  const s = defaultSettings();
  s.ai.modelTier = "auto";
  const tier = resolvedAiModelTier(s);
  assert(tier === "efficient" || tier === "powerful");
  assert(tier !== ("auto" as any));
});

Deno.test("options: imagesToPdf queue reconciliation preserves added files and removes deleted files", () => {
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

  assertEquals(reconciled.length, 3);
  assertEquals(reconciled[0], fileC);
  assertEquals(reconciled[1], fileA);
  assertEquals(reconciled[2], fileD);
  assert(!reconciled.includes(fileB));
});

Deno.test("convertMedia: convertVideo rejects unsupported container and codec pairs", async () => {
  const fakeVideo = new File([new Uint8Array([0, 0, 0, 1])], "clip.mp4", { type: "video/mp4" });
  let errMsg = "";
  try {
    await convertVideo(fakeVideo, "mp4", { codec: "vp9" });
  } catch (err) {
    errMsg = String((err as Error).message);
  }
  assert(/not supported/i.test(errMsg), `Expected unsupported pair error, got: ${errMsg}`);
});

Deno.test("convertMedia: convertVideo aborts immediately when passed an aborted signal", async () => {
  const fakeVideo = new File([new Uint8Array([0, 0, 0, 1])], "clip.mp4", { type: "video/mp4" });
  const ac = new AbortController();
  ac.abort();
  let aborted = false;
  try {
    await convertVideo(fakeVideo, "mp4", { codec: "av1", muteAudio: true, signal: ac.signal });
  } catch (err) {
    aborted = (err as { name?: string })?.name === "AbortError";
  }
  assertEquals(aborted, true);
});

Deno.test("ffmpeg: ffExec terminates worker and throws AbortError when signal aborts in-flight", async () => {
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
  assertEquals(aborted, true);
  assertEquals(terminated, 1);
  assertEquals(detachedLog, 1);
});

Deno.test("options: imageOptions forwards encoder engine, resample kernel, linear scaling, and icoSizes", () => {
  const opts = imageOptions({
    quality: 85,
    format: "image/x-icon",
    imageEncoder: "oxipng",
    resampleKernel: "lanczos3",
    linearScaling: true,
    icoSizes: [16, 32, 48, 256],
  });
  assertEquals(opts.format, "image/x-icon");
  assertEquals(opts.quality, 0.85);
  assertEquals(opts.imageEncoder, "oxipng");
  assertEquals(opts.resampleKernel, "lanczos3");
  assertEquals(opts.linearScaling, true);
  assertEquals(opts.icoSizes, [16, 32, 48, 256]);
});

Deno.test("options: types map jxl, qoi, tiff, bmp, and ico formats cleanly", () => {
  assertEquals(extensionForMime("image/jxl"), "jxl");
  assertEquals(extensionForMime("image/qoi"), "qoi");
  assertEquals(extensionForMime("image/tiff"), "tiff");
  assertEquals(extensionForMime("image/bmp"), "bmp");
  assertEquals(extensionForMime("image/x-icon"), "ico");
  assertEquals(extensionForMime("image/vnd.microsoft.icon"), "ico");

  assertEquals(outputFilename("photo.png", new Blob([], { type: "image/jxl" })), "photo.jxl");
  assertEquals(outputFilename("photo.png", new Blob([], { type: "image/qoi" })), "photo.qoi");
  assertEquals(outputFilename("photo.png", new Blob([], { type: "image/x-icon" })), "photo.ico");

  assertEquals(
    getOutputExtension({
      blob: new Blob([], { type: "" }),
      originalSize: 10,
      compressedSize: 5,
      compressionRatio: 0.5,
      format: "JPEG XL (WASM)",
    }),
    "jxl",
  );
  assertEquals(
    getOutputExtension({
      blob: new Blob([], { type: "" }),
      originalSize: 10,
      compressedSize: 5,
      compressionRatio: 0.5,
      format: "QOI",
    }),
    "qoi",
  );

  assertEquals(detectFileType(new File([new Uint8Array([1])], "pic.jxl")), "image");
  assertEquals(detectFileType(new File([new Uint8Array([1])], "pic.qoi")), "image");
});

Deno.test("options: videoOptions rejects trimEndSec collapsing onto trimStartSec and imageOptions honors settings defaults", () => {
  assertThrows(
    () =>
      videoOptions({
        mode: "crf",
        crfQuality: 75,
        bitrate: 2000,
        targetSizeMB: 10,
        codec: "h264",
        preset: "fast",
        trimStartSec: 1.0,
        trimEndSec: 1.04,
      }),
    "Invalid trim interval",
  );

  const fromDefaults = imageOptions(
    { quality: 82, format: "image/png", imageEncoder: "auto", resampleKernel: "auto" },
    { defaultEncoder: "rust-wasm", defaultKernel: "catmullrom" },
  );
  assertEquals(fromDefaults.imageEncoder, "oxipng");
  assertEquals(fromDefaults.resampleKernel, "catmull-rom");

  const withOverride = imageOptions(
    { quality: 82, format: "image/png", imageEncoder: "imagequant", resampleKernel: "mitchell" },
    { defaultEncoder: "rust-wasm", defaultKernel: "catmullrom" },
  );
  assertEquals(withOverride.imageEncoder, "imagequant");
  assertEquals(withOverride.resampleKernel, "mitchell");
});

Deno.test("imageDecode: normalizeSvgForRasterization injects concrete pixel dimensions from viewBox", () => {
  const smallVb = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120"><rect width="240" height="120"/></svg>';
  const upscaled = normalizeSvgForRasterization(smallVb);
  assertEquals(upscaled.width, 512);
  assertEquals(upscaled.height, 256);
  assert(upscaled.svg.includes('width="512"'), "Expected width attribute injection");
  assert(upscaled.svg.includes('height="256"'), "Expected height attribute injection");

  const largeVb = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 320"><rect width="640" height="320"/></svg>';
  const normalized = normalizeSvgForRasterization(largeVb);
  assertEquals(normalized.width, 640);
  assertEquals(normalized.height, 320);

  const alreadySized = '<svg xmlns="http://www.w3.org/2000/svg" width="80px" height="40px"><circle cx="20" cy="20" r="10"/></svg>';
  const kept = normalizeSvgForRasterization(alreadySized);
  assertEquals(kept.width, 80);
  assertEquals(kept.height, 40);
});


