import { test } from "node:test";
import { assert, assertEquals, installMemoryStorage } from "./assert.ts";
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
  assert(imgPref !== null);
  assertEquals(imgPref.quality, 76);
  assertEquals(imgPref.format, "image/avif");
  assertEquals(imgPref.maxWidth, 1920);

  const vidPref = getToolPreference("video");
  assertEquals(vidPref?.quality, 64);
  assertEquals(vidPref?.videoBitrateKbps, 2400);

  // Disabled persistence leaves existing map untouched
  saveToolPreference("images", { quality: 10 }, false);
  assertEquals(getToolPreference("images")?.quality, 76);

  // Invalid numeric clamping
  saveToolPreference("audio", { quality: 250, audioBitrate: 5000 });
  assertEquals(getToolPreference("audio")?.quality, 100);
  assertEquals(getToolPreference("audio")?.audioBitrate, 1024);

  clearToolPreferences();
  assertEquals(loadToolPreferences(), {});
});
