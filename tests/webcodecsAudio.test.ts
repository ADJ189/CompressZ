import { assert, assertEquals } from "./assert.ts";
import {
  audioWebCodecsRouteFor,
  encodePcm16Wav,
  estimateWavTaskBytes,
  parseAudioHeaderMeta,
} from "../src/lib/webcodecsAudio.ts";

Deno.test("webcodecsAudio: routes AAC/Opus/WAV and defers MP3/OGG/FLAC/passthrough to FFmpeg", () => {
  assertEquals(audioWebCodecsRouteFor({ audioFormat: "aac" })?.codec, "aac");
  assertEquals(audioWebCodecsRouteFor({ audioFormat: "opus" })?.codec, "opus");
  assertEquals(audioWebCodecsRouteFor({ audioFormat: "opus" })?.container, "webm");
  assertEquals(audioWebCodecsRouteFor({ audioFormat: "flac" }), null);
  assertEquals(audioWebCodecsRouteFor({ audioFormat: "wav" })?.container, "wav");
  assertEquals(audioWebCodecsRouteFor({ audioFormat: "mp3" }), null);
  assertEquals(audioWebCodecsRouteFor({ audioFormat: "ogg" }), null);
  assertEquals(audioWebCodecsRouteFor({ audioFormat: "aac", audioPassthrough: true }), null);
  assertEquals(audioWebCodecsRouteFor({ audioFormat: "opus", stripMetadata: true }), null);
});

Deno.test("webcodecsAudio: encodePcm16Wav produces valid RIFF/WAVE header and samples", () => {
  const ch0 = new Float32Array([0, 0.5, -0.5, 1.0]);
  const ch1 = new Float32Array([0, -0.5, 0.5, -1.0]);
  const wav = encodePcm16Wav([ch0, ch1], 48000);
  const dec = new TextDecoder();
  assertEquals(dec.decode(wav.subarray(0, 4)), "RIFF");
  assertEquals(dec.decode(wav.subarray(8, 12)), "WAVE");
  assertEquals(dec.decode(wav.subarray(12, 16)), "fmt ");
  assertEquals(dec.decode(wav.subarray(36, 40)), "data");
  assertEquals(wav.byteLength, 44 + 4 * 2 * 2);

  const dv = new DataView(wav.buffer);
  assertEquals(dv.getUint16(22, true), 2); // stereo
  assertEquals(dv.getUint32(24, true), 48000);
  assertEquals(dv.getUint16(34, true), 16); // 16-bit
  assertEquals(dv.getInt16(44, true), 0); // frame 0 left
  assertEquals(dv.getInt16(46, true), 0); // frame 0 right
  assert(dv.getInt16(48, true) > 16000, "positive sample should be scaled to +Int16");
  assert(dv.getInt16(50, true) < -16000, "negative sample should be scaled to -Int16");
});

Deno.test("webcodecsAudio: parseAudioHeaderMeta reads WAV and FLAC metadata and estimateWavTaskBytes enforces multi-channel/high-rate bounds", () => {
  const wav = encodePcm16Wav([new Float32Array(480), new Float32Array(480)], 48000);
  const wavMeta = parseAudioHeaderMeta(wav);
  assertEquals(wavMeta?.channels, 2);
  assertEquals(wavMeta?.sampleRate, 48000);
  assert(typeof wavMeta?.duration === "number" && Math.abs(wavMeta.duration - 0.01) < 1e-4);

  // Build synthetic 6-channel 96 kHz FLAC STREAMINFO (42 bytes)
  const flac = new Uint8Array(42);
  flac.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0x00, 0x00, 0x22]); // fLaC + STREAMINFO (34 bytes)
  // sampleRate = 96000 (0x17700), channels = 6 (bits = 5), bps = 24 (bits = 23)
  flac[18] = (96000 >> 12) & 0xff;
  flac[19] = (96000 >> 4) & 0xff;
  flac[20] = ((96000 & 0x0f) << 4) | ((6 - 1) << 1);
  const flacMeta = parseAudioHeaderMeta(flac);
  assertEquals(flacMeta?.channels, 6);
  assertEquals(flacMeta?.sampleRate, 96000);

  // 100s of 6ch @ 96 kHz exceeds 256 MiB even though old 2ch/48kHz heuristic underestimated it
  assert(estimateWavTaskBytes(100, flacMeta, 48000) > 256 * 1024 * 1024);
  // Unknown container header uses conservative 8ch @ 96 kHz bound
  assert(estimateWavTaskBytes(90, null, 48000) > 256 * 1024 * 1024);
  // Normal 2ch @ 48 kHz 180s song stays well under 256 MiB
  assert(estimateWavTaskBytes(180, { channels: 2, sampleRate: 48000 }, 48000) < 256 * 1024 * 1024);
});
