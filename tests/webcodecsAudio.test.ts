import { test } from "node:test";
import assert from "node:assert/strict";
import {
  audioWebCodecsRouteFor,
  encodePcm16Wav,
  estimateWavTaskBytes,
  evaluateWavPredecodeGuard,
  hasVerifiedMetadataFreeWav,
  parseAudioHeaderMeta,
  tryAudioViaWebCodecs,
} from "../src/lib/webcodecsAudio.ts";

test("webcodecsAudio: routes AAC/Opus/WAV and defers MP3/OGG/FLAC/passthrough to FFmpeg", () => {
  assert.deepStrictEqual(audioWebCodecsRouteFor({ audioFormat: "aac" })?.codec, "aac");
  assert.deepStrictEqual(audioWebCodecsRouteFor({ audioFormat: "opus" })?.codec, "opus");
  assert.deepStrictEqual(audioWebCodecsRouteFor({ audioFormat: "opus" })?.container, "webm");
  assert.deepStrictEqual(audioWebCodecsRouteFor({ audioFormat: "flac" }), null);
  assert.deepStrictEqual(audioWebCodecsRouteFor({ audioFormat: "wav" })?.container, "wav");
  assert.deepStrictEqual(audioWebCodecsRouteFor({ audioFormat: "mp3" }), null);
  assert.deepStrictEqual(audioWebCodecsRouteFor({ audioFormat: "ogg" }), null);
  assert.deepStrictEqual(audioWebCodecsRouteFor({ audioFormat: "aac", audioPassthrough: true }), null);
  assert.deepStrictEqual(audioWebCodecsRouteFor({ audioFormat: "opus", stripMetadata: true }), null);
});

test("webcodecsAudio: encodePcm16Wav produces valid RIFF/WAVE header and samples", () => {
  const ch0 = new Float32Array([0, 0.5, -0.5, 1.0]);
  const ch1 = new Float32Array([0, -0.5, 0.5, -1.0]);
  const wav = encodePcm16Wav([ch0, ch1], 48000);
  const dec = new TextDecoder();
  assert.deepStrictEqual(dec.decode(wav.subarray(0, 4)), "RIFF");
  assert.deepStrictEqual(dec.decode(wav.subarray(8, 12)), "WAVE");
  assert.deepStrictEqual(dec.decode(wav.subarray(12, 16)), "fmt ");
  assert.deepStrictEqual(dec.decode(wav.subarray(36, 40)), "data");
  assert.deepStrictEqual(wav.byteLength, 44 + 4 * 2 * 2);

  const dv = new DataView(wav.buffer);
  assert.deepStrictEqual(dv.getUint16(22, true), 2); // stereo
  assert.deepStrictEqual(dv.getUint32(24, true), 48000);
  assert.deepStrictEqual(dv.getUint16(34, true), 16); // 16-bit
  assert.deepStrictEqual(dv.getInt16(44, true), 0); // frame 0 left
  assert.deepStrictEqual(dv.getInt16(46, true), 0); // frame 0 right
  assert.ok(dv.getInt16(48, true) > 16000, "positive sample should be scaled to +Int16");
  assert.ok(dv.getInt16(50, true) < -16000, "negative sample should be scaled to -Int16");
});

test("webcodecsAudio: parseAudioHeaderMeta reads WAV and FLAC metadata and estimateWavTaskBytes enforces multi-channel/high-rate bounds", () => {
  const wav = encodePcm16Wav([new Float32Array(480), new Float32Array(480)], 48000);
  const wavMeta = parseAudioHeaderMeta(wav);
  assert.deepStrictEqual(wavMeta?.channels, 2);
  assert.deepStrictEqual(wavMeta?.sampleRate, 48000);
  assert.ok(typeof wavMeta?.duration === "number" && Math.abs(wavMeta.duration - 0.01) < 1e-4);

  // Build synthetic 6-channel 96 kHz FLAC STREAMINFO (42 bytes)
  const flac = new Uint8Array(42);
  flac.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0x00, 0x00, 0x22]); // fLaC + STREAMINFO (34 bytes)
  // sampleRate = 96000 (0x17700), channels = 6 (bits = 5), bps = 24 (bits = 23)
  flac[18] = (96000 >> 12) & 0xff;
  flac[19] = (96000 >> 4) & 0xff;
  flac[20] = ((96000 & 0x0f) << 4) | ((6 - 1) << 1);
  const flacMeta = parseAudioHeaderMeta(flac);
  assert.deepStrictEqual(flacMeta?.channels, 6);
  assert.deepStrictEqual(flacMeta?.sampleRate, 96000);

  // 100s of 6ch @ 96 kHz exceeds 256 MiB even though old 2ch/48kHz heuristic underestimated it
  assert.ok(estimateWavTaskBytes(100, flacMeta, 48000) > 256 * 1024 * 1024);
  // Unknown container header uses conservative 8ch @ 96 kHz bound
  assert.ok(estimateWavTaskBytes(90, null, 48000) > 256 * 1024 * 1024);
  // Normal 2ch @ 48 kHz 180s song stays well under 256 MiB
  assert.ok(estimateWavTaskBytes(180, { channels: 2, sampleRate: 48000 }, 48000) < 256 * 1024 * 1024);
});

test("webcodecsAudio: evaluateWavPredecodeGuard fails closed when duration is missing or invalid", () => {
  assert.deepStrictEqual(evaluateWavPredecodeGuard(null, { channels: 2, sampleRate: 48000 }, 48000).allowed, false);
  assert.deepStrictEqual(evaluateWavPredecodeGuard(0, { channels: 2, sampleRate: 48000 }, 48000).allowed, false);
  assert.deepStrictEqual(evaluateWavPredecodeGuard(-5, { channels: 2, sampleRate: 48000 }, 48000).allowed, false);
  assert.deepStrictEqual(evaluateWavPredecodeGuard(Number.NaN, { channels: 2, sampleRate: 48000 }, 48000).allowed, false);
  assert.deepStrictEqual(evaluateWavPredecodeGuard(180, { channels: 2, sampleRate: 48000 }, 48000).allowed, true);
  assert.deepStrictEqual(evaluateWavPredecodeGuard(100, { channels: 6, sampleRate: 96000 }, 48000).allowed, false);
});

test("webcodecsAudio: parseAudioHeaderMeta parses OGG Opus/Vorbis, rejects bogus WAV 0xffffffff size, and validates consecutive MP3 frames", () => {
  // OGG OpusHead (stereo, 48 kHz)
  const opus = new Uint8Array(64);
  opus.set([0x4f, 0x67, 0x67, 0x53]); // OggS
  opus[26] = 1;
  opus[27] = 19; // OpusHead packet length (RFC 7845)
  opus.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 28); // OpusHead
  opus[28 + 9] = 2;
  assert.deepStrictEqual(parseAudioHeaderMeta(opus), { channels: 2, sampleRate: 48000 });

  // OGG Vorbis (mono, 44.1 kHz)
  const vorbis = new Uint8Array(64);
  vorbis.set([0x4f, 0x67, 0x67, 0x53]);
  vorbis[26] = 1;
  vorbis[27] = 30; // Vorbis identification header length (Vorbis I)
  vorbis[28] = 0x01;
  vorbis.set([0x76, 0x6f, 0x72, 0x62, 0x69, 0x73], 29); // vorbis
  vorbis[28 + 11] = 1;
  new DataView(vorbis.buffer).setUint32(28 + 12, 44100, true);
  assert.deepStrictEqual(parseAudioHeaderMeta(vorbis), { channels: 1, sampleRate: 44100 });

  // WAV with streaming placeholder data size 0xffffffff leaves duration undefined
  const wav = encodePcm16Wav([new Float32Array(10)], 48000);
  new DataView(wav.buffer).setUint32(40, 0xffffffff, true);
  const streamWav = parseAudioHeaderMeta(wav);
  assert.deepStrictEqual(streamWav?.channels, 1);
  assert.deepStrictEqual(streamWav?.sampleRate, 48000);
  assert.deepStrictEqual(streamWav?.duration, undefined);

  // MP3 MPEG-1 Layer III 128 kbps 44.1 kHz stereo -> frameLen = floor(144 * 128000 / 44100) = 417
  const mp3 = new Uint8Array(1024);
  // Single bogus syncword (no matching second frame) must be ignored
  mp3.set([0xff, 0xfb, 0x90, 0x00], 0);
  assert.deepStrictEqual(parseAudioHeaderMeta(mp3), null);
  // Two consecutive valid frames at 0 and 417 match cleanly
  mp3.set([0xff, 0xfb, 0x90, 0x00], 417);
  assert.deepStrictEqual(parseAudioHeaderMeta(mp3), { channels: 2, sampleRate: 44100 });
});

test("webcodecsAudio: WAV Source (Auto) preserves input sample rate or defers to FFmpeg", async () => {
  const g = globalThis as { AudioContext?: unknown; webkitAudioContext?: unknown };
  const origAudioContext = g.AudioContext;
  const origWebkitAudioContext = g.webkitAudioContext;

  const wavBytes = encodePcm16Wav([new Float32Array(441), new Float32Array(441)], 44100);
  const wavFile = new File([wavBytes as BlobPart], "clip.wav", { type: "audio/wav" });

  let requestedRate: number | undefined;
  let closedCount = 0;

  const makeMockAudioCtx = (effectiveRate: number) =>
    class MockAudioContext {
      sampleRate: number;
      constructor(opts?: { sampleRate?: number }) {
        requestedRate = opts?.sampleRate;
        this.sampleRate = effectiveRate;
      }
      async decodeAudioData() {
        const ch = new Float32Array(441);
        return {
          numberOfChannels: 2,
          length: 441,
          sampleRate: this.sampleRate,
          duration: 441 / this.sampleRate,
          getChannelData: () => ch,
        };
      }
      async close() {
        closedCount++;
      }
    };

  try {
    // 1. When AudioContext honors the source sample rate (44.1 kHz), output WAV keeps 44.1 kHz.
    g.AudioContext = makeMockAudioCtx(44100);
    delete g.webkitAudioContext;
    requestedRate = undefined;
    closedCount = 0;
    const ok = await tryAudioViaWebCodecs(wavFile, { audioFormat: "wav" });
    assert.deepStrictEqual(ok.status, "ok");
    assert.deepStrictEqual(requestedRate, 44100);
    assert.deepStrictEqual(closedCount, 1);
    if (ok.status === "ok") {
      const outMeta = parseAudioHeaderMeta(new Uint8Array(await ok.result.blob.arrayBuffer()));
      assert.deepStrictEqual(outMeta?.sampleRate, 44100);
    }

    // 2. When AudioContext ignores the requested rate and falls back to 48 kHz, defer to FFmpeg.
    g.AudioContext = makeMockAudioCtx(48000);
    closedCount = 0;
    const mismatch = await tryAudioViaWebCodecs(wavFile, { audioFormat: "wav" });
    assert.deepStrictEqual(mismatch.status, "unavailable");
    assert.deepStrictEqual(closedCount, 1);

    // 3. When AudioContext constructor throws for the source rate, defer to FFmpeg.
    g.AudioContext = class ThrowingAudioContext {
      constructor() {
        throw new Error("Unsupported sampleRate");
      }
    };
    const rejected = await tryAudioViaWebCodecs(wavFile, { audioFormat: "wav" });
    assert.deepStrictEqual(rejected.status, "unavailable");

    // 4. When decoded sampleRate differs even if ctx.sampleRate matched, defer to FFmpeg.
    g.AudioContext = class MismatchedDecodeAudioContext {
      sampleRate = 44100;
      async decodeAudioData() {
        return {
          numberOfChannels: 2,
          length: 480,
          sampleRate: 48000,
          duration: 480 / 48000,
          getChannelData: () => new Float32Array(480),
        };
      }
      async close() {}
    };
    const decodedMismatch = await tryAudioViaWebCodecs(wavFile, { audioFormat: "wav" });
    assert.deepStrictEqual(decodedMismatch.status, "unavailable");
  } finally {
    if (origAudioContext !== undefined) g.AudioContext = origAudioContext;
    else delete g.AudioContext;
    if (origWebkitAudioContext !== undefined) g.webkitAudioContext = origWebkitAudioContext;
    else delete g.webkitAudioContext;
  }
});

test("webcodecsAudio: estimateWavTaskBytes reserves resample buffer on ctxSampleRate mismatch", () => {
  // Source rate matches target (48 kHz), but AudioContext runs at 44.1 kHz -> must reserve resample buffer.
  const duration = 10;
  const meta = { channels: 2, sampleRate: 48000 };
  const withMismatch = estimateWavTaskBytes(duration, meta, 44100, 48000);
  const expectedDecoded = duration * 48000 * 2 * 4;
  const expectedResample = duration * 48000 * 2 * 4;
  const expectedWav = 44 + duration * 48000 * 2 * 2;
  assert.deepStrictEqual(withMismatch, expectedDecoded + expectedResample + expectedWav);

  // Conservative source rate (96 kHz) matches target (96 kHz), ctx is 48 kHz -> still reserves resample buffer
  // and keeps conservative 8ch / 96 kHz sizing.
  const unknownMeta = estimateWavTaskBytes(10, null, 48000, 96000);
  assert.deepStrictEqual(
    unknownMeta,
    10 * 96000 * 8 * 4 + 10 * 96000 * 8 * 4 + (44 + 10 * 96000 * 8 * 2),
  );

  // When ctxSampleRate matches targetSampleRate, no resample buffer is reserved.
  const matching = estimateWavTaskBytes(duration, meta, 48000, 48000);
  assert.deepStrictEqual(matching, expectedDecoded + expectedWav);

  // When targetSampleRate matches ctxSampleRate (48 kHz) but source is higher (96 kHz),
  // keep conservative decodeRate for decodedBytes and use ctxSampleRate for output WAV bytes.
  const hiSrc = estimateWavTaskBytes(duration, { channels: 2, sampleRate: 96000 }, 48000, 48000);
  assert.deepStrictEqual(
    hiSrc,
    duration * 96000 * 2 * 4 + (44 + duration * 48000 * 2 * 2),
  );
});

test("webcodecsAudio: hasVerifiedMetadataFreeWav fails closed for tagged WAV and non-WAV inputs", async () => {
  const bareBytes = encodePcm16Wav([new Float32Array(64), new Float32Array(64)], 48000);
  const bareFile = new File([bareBytes as BlobPart], "bare.wav", { type: "audio/wav" });
  assert.deepStrictEqual(await hasVerifiedMetadataFreeWav(bareFile), true);

  // Append a LIST/INFO metadata chunk and update RIFF size.
  const listChunk = new Uint8Array(20);
  listChunk.set([0x4c, 0x49, 0x53, 0x54]); // "LIST"
  new DataView(listChunk.buffer).setUint32(4, 12, true);
  listChunk.set([0x49, 0x4e, 0x46, 0x4f], 8); // "INFO"
  listChunk.set([0x49, 0x4e, 0x41, 0x4d], 12); // "INAM"
  const tagged = new Uint8Array(bareBytes.byteLength + listChunk.byteLength);
  tagged.set(bareBytes, 0);
  tagged.set(listChunk, bareBytes.byteLength);
  new DataView(tagged.buffer).setUint32(4, tagged.byteLength - 8, true);
  const taggedFile = new File([tagged as BlobPart], "tagged.wav", { type: "audio/wav" });
  assert.deepStrictEqual(await hasVerifiedMetadataFreeWav(taggedFile), false);

  // Trailing bytes beyond RIFF length fail closed.
  const trailing = new Uint8Array(bareBytes.byteLength + 4);
  trailing.set(bareBytes, 0);
  assert.deepStrictEqual(
    await hasVerifiedMetadataFreeWav(new File([trailing as BlobPart], "trail.wav", { type: "audio/wav" })),
    false,
  );

  // Non-WAV input (MP3/ID3) fails closed so FFmpeg preserves tags.
  const mp3File = new File([new Uint8Array([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0, 0, 0, 0, 0])], "song.mp3", {
    type: "audio/mpeg",
  });
  assert.deepStrictEqual(await hasVerifiedMetadataFreeWav(mp3File), false);

  // End-to-end: tryAudioViaWebCodecs defers tagged WAV to FFmpeg when stripMetadata is unset.
  const deferred = await tryAudioViaWebCodecs(taggedFile, { audioFormat: "wav" });
  assert.deepStrictEqual(deferred.status, "unavailable");
});
