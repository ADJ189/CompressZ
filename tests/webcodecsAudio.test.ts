import { assert, assertEquals } from "./assert.ts";
import { audioWebCodecsRouteFor, encodePcm16Wav } from "../src/lib/webcodecsAudio.ts";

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
