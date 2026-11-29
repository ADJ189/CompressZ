/**
 * opfsAndStreaming.test.ts — Unit tests for OPFS scratch streaming, wake lock, and wasm64 probe.
 */
import { assertEquals } from "./assert.ts";
import {
  isOpfsSupported,
  saveStreamOrBlob,
} from "../src/lib/opfsStream.ts";
import { acquireWakeLock } from "../src/lib/wakeLock.ts";
import {
  BROWSER_PROFILES,
  supportsWasm64,
} from "../src/lib/browserProfile.ts";
import { ffHasMT, ffMountInput } from "../src/lib/ffmpeg.ts";
import {
  resetQpdfForTesting,
  runQpdfCommand,
  setQpdfInstance,
} from "../src/lib/qpdfWasm.ts";

Deno.test("wakeLock: acquireWakeLock returns idempotent no-op release when unsupported", async () => {
  const release = await acquireWakeLock();
  assertEquals(typeof release, "function");
  await release();
  await release();
});

Deno.test("opfsStream: isOpfsSupported returns false safely in headless environments", async () => {
  const supported = await isOpfsSupported();
  assertEquals(typeof supported, "boolean");
});

Deno.test("opfsStream: saveStreamOrBlob falls back to blob callback when picker is unavailable", async () => {
  let receivedBlob: Blob | null = null;
  let receivedName = "";
  const enc = new TextEncoder();

  const res = await saveStreamOrBlob(
    "archive.zip",
    "application/zip",
    async (writeChunk) => {
      await writeChunk(enc.encode("hello "));
      await writeChunk(enc.encode("world"));
    },
    (blob, name) => {
      receivedBlob = blob;
      receivedName = name;
    },
  );

  assertEquals(res.method, "blob");
  assertEquals(res.bytes, 11);
  assertEquals(receivedName, "archive.zip");
  assertEquals(receivedBlob !== null, true);
  assertEquals(await receivedBlob!.text(), "hello world");
});

Deno.test("browserProfile: desktop and mobile profiles define safe 7-Zip dictionary ceilings", () => {
  assertEquals(BROWSER_PROFILES["chromium-desktop"].wasm.maxSevenZipDictMB, 32);
  assertEquals(BROWSER_PROFILES["chromium-mobile"].wasm.maxSevenZipDictMB, 16);
  assertEquals(BROWSER_PROFILES["webkit-mobile"].wasm.maxSevenZipDictMB, 16);
  assertEquals(BROWSER_PROFILES["gecko-mobile"].wasm.maxSevenZipDictMB, 16);
  assertEquals(typeof supportsWasm64(), "boolean");
});

Deno.test("ffmpeg: ffMountInput prefers WORKERFS mount and falls back to writeFile cleanly", async () => {
  const calls: string[] = [];
  const fakeFile = new File([new Uint8Array([1, 2, 3])], "clip.mp4", { type: "video/mp4" });

  const mockMt = {
    createDir: async (dir: string) => { calls.push(`mkdir:${dir}`); },
    mount: async (fs: string, _opts: unknown, dir: string) => { calls.push(`mount:${fs}:${dir}`); },
    unmount: async (dir: string) => { calls.push(`unmount:${dir}`); },
    deleteDir: async (dir: string) => { calls.push(`rmdir:${dir}`); },
    writeFile: async () => { throw new Error("should not writeFile when WORKERFS works"); },
  };
  const mounted = await ffMountInput(mockMt, fakeFile);
  assertEquals(mounted.inputPath.endsWith("/clip.mp4"), true);
  await mounted.cleanup();
  assertEquals(calls.some((c) => c.startsWith("mount:WORKERFS:")), true);
  assertEquals(calls.some((c) => c.startsWith("unmount:")), true);

  let written = "";
  let deleted = "";
  const mockFallback = {
    writeFile: async (name: string) => { written = name; },
    deleteFile: async (name: string) => { deleted = name; },
  };
  const fb = await ffMountInput(mockFallback, fakeFile, "vin");
  assertEquals(fb.inputPath, "vin.mp4");
  assertEquals(written, "vin.mp4");
  await fb.cleanup();
  assertEquals(deleted, "vin.mp4");
  assertEquals(typeof ffHasMT(), "boolean");
});

Deno.test("qpdfWasm: runQpdfCommand uses injected instance and cleans up virtual files", async () => {
  const fsMap = new Map<string, Uint8Array>();
  const mockQpdf = {
    FS: {
      writeFile: (name: string, data: Uint8Array) => { fsMap.set(name, data); },
      analyzePath: (name: string) => ({ exists: fsMap.has(name) }),
      readFile: (name: string) => fsMap.get(name)!,
      unlink: (name: string) => { fsMap.delete(name); },
    },
    callMain: (args: string[]) => {
      const out = args[args.length - 1];
      fsMap.set(out, new Uint8Array([0x25, 0x50, 0x44, 0x46]));
      return 0;
    },
  };
  setQpdfInstance(mockQpdf);
  try {
    const res = await runQpdfCommand(
      ["in.pdf", "out.pdf"],
      [{ name: "in.pdf", data: new Uint8Array([1, 2, 3]) }],
    );
    assertEquals(res.exitCode, 0);
    assertEquals(res.outputFiles.length, 1);
    assertEquals(res.outputFiles[0].name, "out.pdf");
    assertEquals(fsMap.size, 0);
  } finally {
    resetQpdfForTesting();
  }
});
