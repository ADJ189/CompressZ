import { assert, assertEquals } from "./assert.ts";
import {
  clearToolPreferences,
  getToolPreference,
  loadToolPreferences,
  saveToolPreference,
} from "../src/lib/toolPreferences.ts";

function installMemoryStorage(): void {
  const map = new Map<string, string>();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(k: string) {
      return map.get(k) ?? null;
    },
    key(i: number) {
      return Array.from(map.keys())[i] ?? null;
    },
    removeItem(k: string) {
      map.delete(k);
    },
    setItem(k: string, v: string) {
      map.set(k, v);
    },
  };
}

Deno.test("toolPreferences: persists per-tool numeric/format settings safely and clears cleanly", () => {
  installMemoryStorage();
  clearToolPreferences();

  saveToolPreference("images", { quality: 76, format: "avif", maxWidth: 1920 });
  saveToolPreference("video", { quality: 64, videoCodec: "h264", videoBitrateKbps: 2400 });

  const imgPref = getToolPreference("images");
  assert(imgPref !== null);
  assertEquals(imgPref.quality, 76);
  assertEquals(imgPref.format, "avif");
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
