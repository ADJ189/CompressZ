import { test } from "node:test";
import assert from "node:assert/strict";
import { planVideoSize, buildFfmpegScaleFilter, getVideoMeta } from "../src/lib/videoMeta.ts";
import { videoViaMediaRecorder } from "../src/lib/compressVideo.ts";
import {
  tryVideoViaWebCodecs,
  videoViaWebCodecs,
  webCodecsFallbackWarningFor,
} from "../src/lib/webcodecsVideo.ts";

interface MockVideoEnv {
  revokedUrls: string[];
  setElementCreator: (fn: (tag: string) => any) => void;
  restore: () => void;
}

function setupMockVideoEnv(prefix = "mock-url"): MockVideoEnv {
  const revokedUrls: string[] = [];
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  const origDoc = (globalThis as any).document;
  const origNavDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origMediaRecorder = (globalThis as any).MediaRecorder;

  let count = 0;
  URL.createObjectURL = (_b?: any) => `blob:${prefix}-${++count}`;
  URL.revokeObjectURL = (u: string) => { revokedUrls.push(u); };

  try {
    Object.defineProperty(globalThis, "navigator", {
      value: { userAgent: "Chrome" },
      configurable: true,
      writable: true,
    });
  } catch {
    /**/
  }
  (globalThis as any).MediaRecorder = { isTypeSupported: () => true };

  const setElementCreator = (fn: (tag: string) => any) => {
    (globalThis as any).document = { createElement: fn };
  };

  const restore = () => {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
    (globalThis as any).document = origDoc;
    if (origNavDescriptor) {
      Object.defineProperty(globalThis, "navigator", origNavDescriptor);
    }
    (globalThis as any).MediaRecorder = origMediaRecorder;
  };

  return { revokedUrls, setElementCreator, restore };
}

function createMockCanvas(onTrackStop?: () => void) {
  return {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage: () => {} }),
    captureStream: () => ({
      getVideoTracks: () => [{ stop: () => onTrackStop?.() }],
      getTracks: () => [{ stop: () => onTrackStop?.() }],
    }),
  };
}

test("videoMeta: planVideoSize rounds odd dimensions down without upscaling", () => {
  const result = planVideoSize(641, 481);
  assert.deepStrictEqual(result.width, 640);
  assert.deepStrictEqual(result.height, 480);
  assert.deepStrictEqual(result.resized, true);
  assert.ok(result.scale < 1);
});

test("videoMeta: planVideoSize keeps even dimensions untouched when no cap", () => {
  const result = planVideoSize(1920, 1080);
  assert.deepStrictEqual(result.width, 1920);
  assert.deepStrictEqual(result.height, 1080);
  assert.deepStrictEqual(result.resized, false);
  assert.deepStrictEqual(result.scale, 1);
});

test("videoMeta: planVideoSize never exceeds odd maxWidth cap", () => {
  const result = planVideoSize(1920, 1080, 1001);
  assert.ok(result.width <= 1001);
  assert.deepStrictEqual(result.width % 2, 0);
  assert.deepStrictEqual(result.height % 2, 0);
  assert.deepStrictEqual(result.width, 1000);
});

test("videoMeta: buildFfmpegScaleFilter matches planned even dimensions for odd-width inputs below and above cap", () => {
  const belowCap = planVideoSize(641, 361, 1001);
  assert.deepStrictEqual(belowCap.width, 640);
  assert.deepStrictEqual(belowCap.height, 360);
  assert.deepStrictEqual(buildFfmpegScaleFilter(belowCap), "scale=640:360:flags=lanczos");

  const aboveCap = planVideoSize(1921, 1081, 1001);
  assert.deepStrictEqual(aboveCap.width, 1000);
  assert.deepStrictEqual(aboveCap.height, 562);
  assert.deepStrictEqual(buildFfmpegScaleFilter(aboveCap), "scale=1000:562:flags=lanczos");

  const noResize = planVideoSize(640, 360, 1280);
  assert.deepStrictEqual(buildFfmpegScaleFilter(noResize), undefined);
});

test("videoMeta: getVideoMeta rejects on timeout with clear error and cleans up", async () => {
  const env = setupMockVideoEnv("mock-video-url");
  try {
    env.setElementCreator((tag: string) => {
      if (tag === "video") {
        return {
          preload: "",
          src: "",
          onloadedmetadata: null,
          onerror: null,
        };
      }
      return {};
    });

    const file = new File(["dummy video"], "test.mp4", { type: "video/mp4" });
    await assert.rejects(() => getVideoMeta(file, 20), /Timed out reading video metadata/);
    assert.deepStrictEqual(env.revokedUrls.includes("blob:mock-video-url-1"), true);
  } finally {
    env.restore();
  }
});

test("compressVideo: videoViaMediaRecorder revokes blob URL when metadata loading fails", async () => {
  const env = setupMockVideoEnv("mock-url");
  try {
    let createdCount = 0;
    env.setElementCreator((tag: string) => {
      if (tag === "video") {
        createdCount++;
        const el: any = {
          preload: "",
          src: "",
          videoWidth: 640,
          videoHeight: 360,
          duration: 10,
          onloadedmetadata: null,
          onerror: null,
        };
        if (createdCount === 1) {
          // First call is for getVideoMeta: trigger onloadedmetadata
          setTimeout(() => el.onloadedmetadata?.(), 5);
        } else {
          // Second call is for fallback vid: trigger onerror
          setTimeout(() => el.onerror?.(), 5);
        }
        return el;
      }
      return {};
    });

    const file = new File(["dummy"], "test.mp4", { type: "video/mp4" });
    await assert.rejects(() => videoViaMediaRecorder(file, {}), /Failed to load video in MediaRecorder fallback/);
    // URL 1 was from getVideoMeta (revoked on metadata load)
    // URL 2 was from videoViaMediaRecorder fallback (MUST be revoked on metadata error)
    assert.deepStrictEqual(env.revokedUrls.includes("blob:mock-url-2"), true);
  } finally {
    env.restore();
  }
});

test("compressVideo: videoViaMediaRecorder revokes blob URL when metadata loading times out", async () => {
  const env = setupMockVideoEnv("mock-timeout-url");
  try {
    let createdCount = 0;
    env.setElementCreator((tag: string) => {
      if (tag === "video") {
        createdCount++;
        const el: any = {
          preload: "",
          src: "",
          videoWidth: 640,
          videoHeight: 360,
          duration: 10,
          onloadedmetadata: null,
          onerror: null,
        };
        if (createdCount === 1) {
          // First call is for getVideoMeta: trigger onloadedmetadata so initial read succeeds
          setTimeout(() => el.onloadedmetadata?.(), 5);
        }
        return el;
      }
      return {};
    });

    const file = new File(["dummy"], "test.mp4", { type: "video/mp4" });
    await assert.rejects(() => videoViaMediaRecorder(file, {}, undefined, 20), /Timeout loading video metadata in MediaRecorder fallback/);
    // URL 2 was from videoViaMediaRecorder fallback (MUST be revoked on metadata timeout)
    assert.deepStrictEqual(env.revokedUrls.includes("blob:mock-timeout-url-2"), true);
  } finally {
    env.restore();
  }
});

test("compressVideo: videoViaMediaRecorder stops recorder and capture tracks when play() rejects", async () => {
  let recorderStopped = false;
  let trackStopped = false;
  const env = setupMockVideoEnv("mock-play-fail");

  try {
    class MockMediaRecorder {
      state = "inactive";
      ondataavailable: any = null;
      onstop: any = null;
      static isTypeSupported() { return true; }
      start() { this.state = "recording"; }
      stop() {
        this.state = "inactive";
        recorderStopped = true;
      }
    }
    (globalThis as any).MediaRecorder = MockMediaRecorder;

    env.setElementCreator((tag: string) => {
      if (tag === "video") {
        const el: any = {
          preload: "",
          src: "",
          videoWidth: 640,
          videoHeight: 360,
          duration: 10,
          onloadedmetadata: null,
          onerror: null,
          pause: () => {},
          play: () => Promise.reject(new Error("AutoplayNotAllowed")),
        };
        setTimeout(() => el.onloadedmetadata?.(), 5);
        return el;
      }
      if (tag === "canvas") {
        return createMockCanvas(() => { trackStopped = true; });
      }
      return {};
    });

    const file = new File(["dummy"], "test.mp4", { type: "video/mp4" });
    await assert.rejects(() => videoViaMediaRecorder(file, {}), /MediaRecorder fallback could not start playback/);

    assert.deepStrictEqual(recorderStopped, true);
    assert.deepStrictEqual(trackStopped, true);
    assert.deepStrictEqual(env.revokedUrls.includes("blob:mock-play-fail-2"), true);
  } finally {
    env.restore();
  }
});

test("compressVideo: videoViaMediaRecorder rejects when MediaRecorder errors or becomes inactive after start() before playback ends", async () => {
  let trackStopped = false;
  const env = setupMockVideoEnv("mock-rec-fail");

  try {
    let activeRecorderInstance: any = null;
    (globalThis as any).MediaRecorder = class MockFailingRecorder {
      state = "recording";
      ondataavailable: ((e: any) => void) | null = null;
      onerror: ((e: any) => void) | null = null;
      onstop: (() => void) | null = null;

      constructor(_stream: any, _opts: any) {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        activeRecorderInstance = this;
      }
      start(_timeslice?: number) {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.onstop?.();
      }
      static isTypeSupported() {
        return true;
      }
    };

    env.setElementCreator((tag: string) => {
      if (tag === "video") {
        let loadedMetaListener: (() => void) | null = null;
        return {
          src: "",
          preload: "",
          muted: true,
          playsInline: true,
          videoWidth: 640,
          videoHeight: 480,
          duration: 1.0,
          currentTime: 0,
          set onloadedmetadata(fn: () => void) {
            loadedMetaListener = fn;
            setTimeout(() => { if (loadedMetaListener) loadedMetaListener(); }, 5);
          },
          play: () => {
            // Simulate asynchronous error on MediaRecorder after start()
            setTimeout(() => {
              if (activeRecorderInstance) {
                activeRecorderInstance.state = "inactive";
                activeRecorderInstance.onerror?.({
                  type: "error",
                  error: new Error("Hardware encoder reset"),
                });
              }
            }, 10);
            return Promise.resolve();
          },
          pause: () => {},
          captureStream: () => ({
            getVideoTracks: () => [
              { stop: () => { trackStopped = true; } },
            ],
            getAudioTracks: () => [],
          }),
        };
      }
      if (tag === "canvas") {
        return createMockCanvas(() => { trackStopped = true; });
      }
      return {};
    });

    const file = new File(["dummy"], "test.mp4", { type: "video/mp4" });
    await assert.rejects(() => videoViaMediaRecorder(file, {}), /Hardware encoder reset/);

    assert.deepStrictEqual(trackStopped, true);
    assert.deepStrictEqual(env.revokedUrls.includes("blob:mock-rec-fail-2"), true);
  } finally {
    env.restore();
  }
});

test("videoMeta: planVideoSize constrains portrait video height when maxHeight is supplied", () => {
  const planned = planVideoSize(1080, 1920, undefined, 720);
  assert.deepStrictEqual(planned.width, 404);
  assert.deepStrictEqual(planned.height, 720);
  assert.deepStrictEqual(planned.resized, true);
});

test("webcodecsVideo: tryVideoViaWebCodecs distinguishes unsupported-request from unavailable capability (H-6)", async () => {
  const file = new File(["dummy"], "sample.mp4", { type: "video/mp4" });

  // Request shapes that intentionally bypass WebCodecs return unsupported-request with no warning
  for (const opts of [
    { videoTenBit: true },
    { videoProxy: true },
    { videoPreset: "slow" as const },
  ]) {
    const attempt = await tryVideoViaWebCodecs(file, opts);
    assert.deepStrictEqual(attempt.status, "unsupported-request");
    assert.deepStrictEqual(webCodecsFallbackWarningFor(attempt), null);
    assert.deepStrictEqual(await videoViaWebCodecs(file, opts), null);
  }

  // Eligible request when VideoEncoder/VideoDecoder are missing returns unavailable + warning
  const origEncoder = (globalThis as { VideoEncoder?: unknown }).VideoEncoder;
  const origDecoder = (globalThis as { VideoDecoder?: unknown }).VideoDecoder;
  try {
    delete (globalThis as { VideoEncoder?: unknown }).VideoEncoder;
    delete (globalThis as { VideoDecoder?: unknown }).VideoDecoder;
    const attempt = await tryVideoViaWebCodecs(file, { videoCodec: "h264", videoPreset: "fast" });
    assert.deepStrictEqual(attempt.status, "unavailable");
    const warning = webCodecsFallbackWarningFor(attempt, "compressed");
    assert.deepStrictEqual(warning?.code, "webcodecs-fallback");
    assert.deepStrictEqual(warning?.engine, "video");
    assert.ok(Boolean(warning?.detail), "fallback warning should include reason detail");
    assert.deepStrictEqual(await videoViaWebCodecs(file, { videoCodec: "h264", videoPreset: "fast" }), null);
  } finally {
    if (origEncoder !== undefined) (globalThis as { VideoEncoder?: unknown }).VideoEncoder = origEncoder;
    if (origDecoder !== undefined) (globalThis as { VideoDecoder?: unknown }).VideoDecoder = origDecoder;
  }
});
