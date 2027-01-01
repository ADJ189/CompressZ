import { test } from "node:test";
import assert from "node:assert/strict";
import { installMemoryStorage } from "./assert.ts";
import {
  clearToolPreferences,
  getToolPreference,
  loadToolPreferences,
  saveToolPreference,
} from "../src/lib/toolPreferences.ts";

test("toolPreferences: persists per-tool numeric/format settings safely and clears cleanly", () => {
  installMemoryStorage();
  clearToolPreferences();

  saveToolPreference("images", { quality: 76, format: "image/avif", maxWidth: 1920 });
  saveToolPreference("video", { quality: 64, videoCodec: "h264", videoBitrateKbps: 2400 });

  const imgPref = getToolPreference("images");
  assert.ok(imgPref !== null);
  assert.deepStrictEqual(imgPref.quality, 76);
  assert.deepStrictEqual(imgPref.format, "image/avif");
  assert.deepStrictEqual(imgPref.maxWidth, 1920);

  const vidPref = getToolPreference("video");
  assert.deepStrictEqual(vidPref?.quality, 64);
  assert.deepStrictEqual(vidPref?.videoBitrateKbps, 2400);

  // Disabled persistence leaves existing map untouched
  saveToolPreference("images", { quality: 10 }, false);
  assert.deepStrictEqual(getToolPreference("images")?.quality, 76);

  // Invalid numeric clamping
  saveToolPreference("audio", { quality: 250, audioBitrate: 5000 });
  assert.deepStrictEqual(getToolPreference("audio")?.quality, 100);
  assert.deepStrictEqual(getToolPreference("audio")?.audioBitrate, 1024);

  clearToolPreferences();
  assert.deepStrictEqual(loadToolPreferences(), {});
});
