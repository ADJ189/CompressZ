import { test } from "node:test";
import { assert, assertEquals } from "./assert.ts";
import { VIDEO_CODECS_BY_CONTAINER, isSupportedVideoCodec } from "../src/lib/convertMedia.ts";
import { parseFfmpegEncoders } from "../src/lib/ffmpeg.ts";
import { webCodecsRouteFor, webCodecsRouteLabel } from "../src/lib/webcodecsVideo.ts";
import { rav1eKeyintFor } from "../src/lib/av1WasmVideo.ts";
import { videoOptions } from "../src/lib/options.ts";

test("av1Routing: convertMedia supports AV1 across MP4, WebM, and MKV", () => {
  assert(isSupportedVideoCodec("mp4", "av1"));
  assert(isSupportedVideoCodec("webm", "av1"));
  assert(isSupportedVideoCodec("mkv", "av1"));
  assert(isSupportedVideoCodec("webm", "vp8"));
  assertEquals(isSupportedVideoCodec("mov", "av1"), false);
  assert(VIDEO_CODECS_BY_CONTAINER.mp4.includes("av1"));
  assert(VIDEO_CODECS_BY_CONTAINER.webm.includes("av1"));
  assert(VIDEO_CODECS_BY_CONTAINER.mkv.includes("av1"));
});

test("av1Routing: webCodecsRouteFor routes AV1 to MP4 by default and WebM when requested", () => {
  const mp4Route = webCodecsRouteFor({ videoCodec: "av1" });
  assertEquals(mp4Route?.container, "mp4");
  assertEquals(mp4Route?.audioCodec, "aac");
  assertEquals(mp4Route?.videoCodec, "av1");

  const webmRoute = webCodecsRouteFor({ videoCodec: "av1", videoContainer: "webm" });
  assertEquals(webmRoute?.container, "webm");
  assertEquals(webmRoute?.audioCodec, "opus");
  assertEquals(webmRoute?.videoCodec, "av1");

  assertEquals(webCodecsRouteLabel(mp4Route!, "hardware"), "video/mp4 · WebCodecs (HW pref) / Mediabunny");
  assertEquals(webCodecsRouteLabel(webmRoute!, "software"), "video/webm · WebCodecs (SW pref) / Mediabunny");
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
  assertEquals(opts.videoCodec, "av1");
  assertEquals(opts.videoContainer, "webm");
  assertEquals(opts.hardwareAcceleration, "prefer-hardware");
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
  assert(parsed.has("libx264"));
  assert(parsed.has("libvpx-vp9"));
  assert(parsed.has("libsvtav1"));
  assert(parsed.has("libopus"));
  assertEquals(parsed.has("libaom-av1"), false);
});

test("av1Routing: rav1eKeyintFor forces all-intra keyframes for edit proxies", () => {
  assertEquals(rav1eKeyintFor(30, true), 1);
  assertEquals(rav1eKeyintFor(24, true), 1);
  assertEquals(rav1eKeyintFor(30, false), 60);
  assertEquals(rav1eKeyintFor(24), 48);
});
