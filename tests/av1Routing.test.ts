import { test } from "node:test";
import assert from "node:assert/strict";
import { VIDEO_CODECS_BY_CONTAINER, isSupportedVideoCodec } from "../src/lib/convertMedia.ts";
import { parseFfmpegEncoders } from "../src/lib/ffmpeg.ts";
import { webCodecsRouteFor, webCodecsRouteLabel } from "../src/lib/webcodecsVideo.ts";
import { rav1eKeyintFor } from "../src/lib/av1WasmVideo.ts";
import { videoOptions } from "../src/lib/options.ts";

test("av1Routing: convertMedia supports AV1 across MP4, WebM, and MKV", () => {
  assert.ok(isSupportedVideoCodec("mp4", "av1"));
  assert.ok(isSupportedVideoCodec("webm", "av1"));
  assert.ok(isSupportedVideoCodec("mkv", "av1"));
  assert.ok(isSupportedVideoCodec("webm", "vp8"));
  assert.deepStrictEqual(isSupportedVideoCodec("mov", "av1"), false);
  assert.ok(VIDEO_CODECS_BY_CONTAINER.mp4.includes("av1"));
  assert.ok(VIDEO_CODECS_BY_CONTAINER.webm.includes("av1"));
  assert.ok(VIDEO_CODECS_BY_CONTAINER.mkv.includes("av1"));
});

test("av1Routing: webCodecsRouteFor routes AV1 to MP4 by default and WebM when requested", () => {
  const mp4Route = webCodecsRouteFor({ videoCodec: "av1" });
  assert.deepStrictEqual(mp4Route?.container, "mp4");
  assert.deepStrictEqual(mp4Route?.audioCodec, "aac");
  assert.deepStrictEqual(mp4Route?.videoCodec, "av1");

  const webmRoute = webCodecsRouteFor({ videoCodec: "av1", videoContainer: "webm" });
  assert.deepStrictEqual(webmRoute?.container, "webm");
  assert.deepStrictEqual(webmRoute?.audioCodec, "opus");
  assert.deepStrictEqual(webmRoute?.videoCodec, "av1");

  assert.deepStrictEqual(webCodecsRouteLabel(mp4Route!, "hardware"), "video/mp4 · WebCodecs (HW pref) / Mediabunny");
  assert.deepStrictEqual(webCodecsRouteLabel(webmRoute!, "software"), "video/webm · WebCodecs (SW pref) / Mediabunny");
});

test("av1Routing: options.videoOptions passes videoContainer and hardwareAcceleration", () => {
  const opts = videoOptions({
    mode: "crf",
    crfQuality: 75,
    bitrate: 0,
    targetSizeMB: 0,
    codec: "av1",
    videoContainer: "webm",
    hardwareAcceleration: "prefer-hardware",
    preset: "auto",
  });
  assert.deepStrictEqual(opts.videoCodec, "av1");
  assert.deepStrictEqual(opts.videoContainer, "webm");
  assert.deepStrictEqual(opts.hardwareAcceleration, "prefer-hardware");
});

test("av1Routing: parseFfmpegEncoders extracts compiled encoders accurately", () => {
  const sample = [
    "Encoders:",
    " V..... = Video",
    " ------",
    " V....D libx264              libx264 H.264 / AVC",
    " V..... libvpx-vp9           libvpx VP9",
    " V....D libsvtav1            SVT-AV1(Scalable Video Technology for AV1) encoder",
    " A....D libopus              libopus Opus",
  ];
  const parsed = parseFfmpegEncoders(sample);
  assert.ok(parsed.has("libx264"));
  assert.ok(parsed.has("libvpx-vp9"));
  assert.ok(parsed.has("libsvtav1"));
  assert.ok(parsed.has("libopus"));
  assert.deepStrictEqual(parsed.has("libaom-av1"), false);
});

test("av1Routing: rav1eKeyintFor forces all-intra keyframes for edit proxies", () => {
  assert.deepStrictEqual(rav1eKeyintFor(30, true), 1);
  assert.deepStrictEqual(rav1eKeyintFor(24, true), 1);
  assert.deepStrictEqual(rav1eKeyintFor(30, false), 60);
  assert.deepStrictEqual(rav1eKeyintFor(24), 48);
});
