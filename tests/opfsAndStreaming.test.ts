/**
 * opfsAndStreaming.test.ts — Unit tests for OPFS scratch streaming, wake lock, and wasm64 probe.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isOpfsSupported,
  saveStreamOrBlob,
} from "../src/lib/opfsStream.ts";
import { acquireWakeLock } from "../src/lib/wakeLock.ts";
import {
  BROWSER_PROFILES,
  resetWasm64SupportForTesting,
  supportsWasm64,
} from "../src/lib/browserProfile.ts";
import { ffHasMT, ffMountInput } from "../src/lib/ffmpeg.ts";
import {
  resetQpdfForTesting,
  runQpdfCommand,
  setQpdfInstance,
} from "../src/lib/qpdfWasm.ts";

test("wakeLock: acquireWakeLock returns idempotent no-op release when unsupported", async () => {
  const release = await acquireWakeLock();
  assert.deepStrictEqual(typeof release, "function");
  await release();
  await release();
});

test("opfsStream: isOpfsSupported returns false safely in headless environments", async () => {
  const supported = await isOpfsSupported();
  assert.deepStrictEqual(typeof supported, "boolean");
});

test("opfsStream: saveStreamOrBlob falls back to blob callback when picker is unavailable", async () => {
  const received: { blob: Blob | null; name: string } = { blob: null, name: "" };
  const enc = new TextEncoder();

  const res = await saveStreamOrBlob(
    "archive.zip",
    "application/zip",
    async (writeChunk) => {
      await writeChunk(enc.encode("hello "));
      await writeChunk(enc.encode("world"));
    },
    (blob, name) => {
      received.blob = blob;
      received.name = name;
    },
  );

  assert.deepStrictEqual(res.method, "blob");
  assert.deepStrictEqual(res.bytes, 11);
  assert.deepStrictEqual(received.name, "archive.zip");
  if (!received.blob) {
    throw new Error("Expected fallback callback to receive a Blob");
  }
  assert.deepStrictEqual(await received.blob.text(), "hello world");
});

test("opfsStream: saveStreamOrBlob aborts picker stream instead of committing on producer error", async () => {
  const events: string[] = [];
  const g = globalThis as unknown as {
    window?: { showSaveFilePicker?: unknown };
  };
  const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
  const fakeWindow = {
    ...(g.window ?? {}),
    showSaveFilePicker: async () => ({
      createWritable: async () => ({
        write: async () => { events.push("write"); },
        close: async () => { events.push("close"); },
        abort: async () => { events.push("abort"); },
      }),
    }),
  };
  Object.defineProperty(globalThis, "window", {
    value: fakeWindow,
    configurable: true,
    writable: true,
  });

  let caught = false;
  try {
    await saveStreamOrBlob("broken.zip", "application/zip", async (writeChunk) => {
      await writeChunk(new Uint8Array([1, 2, 3]));
      throw new Error("boom mid-stream");
    });
  } catch (err) {
    caught = (err as Error).message.includes("boom mid-stream");
  } finally {
    if (prevWindowDesc) {
      Object.defineProperty(globalThis, "window", prevWindowDesc);
    } else {
      delete (globalThis as Record<string, unknown>).window;
    }
  }

  assert.deepStrictEqual(caught, true);
  assert.deepStrictEqual(events, ["write", "abort"]);
});

test("opfsStream: saveStreamOrBlob retains OPFS entry so lazy Blob remains readable for download", async () => {
  const opfsFiles = new Map<string, Uint8Array>();
  const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  // Ensure picker is absent so OPFS fallback path runs
  Object.defineProperty(globalThis, "window", {
    value: {},
    configurable: true,
    writable: true,
  });

  const fakeStorage = {
    getDirectory: async () => ({
      getDirectoryHandle: async () => ({
        getDirectoryHandle: async () => { throw new Error("unused"); },
        getFileHandle: async (name: string) => {
          const chunks: Uint8Array[] = [];
          return {
            createWritable: async () => ({
              write: async (data: BufferSource) => {
                const view = data instanceof ArrayBuffer
                  ? new Uint8Array(data)
                  : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
                chunks.push(new Uint8Array(view));
              },
              close: async () => {
                const len = chunks.reduce((s, c) => s + c.length, 0);
                const joined = new Uint8Array(len);
                let off = 0;
                for (const c of chunks) {
                  joined.set(c, off);
                  off += c.length;
                }
                opfsFiles.set(name, joined);
              },
              abort: async () => { opfsFiles.delete(name); },
            }),
            getFile: async () => {
              // Lazy File-like backed by opfsFiles: reading fails if removeEntry already ran
              return {
                get size() {
                  return (opfsFiles.get(name) ?? new Uint8Array(0)).byteLength;
                },
                type: "",
                slice: (_start?: number, _end?: number, type?: string) => ({
                  type: type ?? "",
                  text: async () => {
                    const data = opfsFiles.get(name);
                    if (!data) throw new Error("NotFoundError: OPFS file already removed");
                    return new TextDecoder().decode(data);
                  },
                }),
                text: async () => {
                  const data = opfsFiles.get(name);
                  if (!data) throw new Error("NotFoundError: OPFS file already removed");
                  return new TextDecoder().decode(data);
                },
              } as unknown as File;
            },
          };
        },
        removeEntry: async (name: string) => {
          opfsFiles.delete(name);
        },
      }),
    }),
  };

  Object.defineProperty(globalThis, "navigator", {
    value: { storage: fakeStorage },
    configurable: true,
    writable: true,
  });

  const received: { blob: Blob | null } = { blob: null };
  try {
    const enc = new TextEncoder();
    const res = await saveStreamOrBlob(
      "streamed.zip",
      "application/zip",
      async (writeChunk) => {
        await writeChunk(enc.encode("opfs "));
        await writeChunk(enc.encode("payload"));
      },
      (blob) => {
        received.blob = blob;
      },
    );
    assert.deepStrictEqual(res.method, "blob");
    assert.deepStrictEqual(res.bytes, 12);
    if (!received.blob) {
      throw new Error("Expected fallback callback to receive an OPFS-backed Blob");
    }
    assert.deepStrictEqual(await received.blob.text(), "opfs payload");
    assert.deepStrictEqual(typeof res.cleanup, "function");
    await res.cleanup?.();
    assert.deepStrictEqual(opfsFiles.size, 0);
  } finally {
    if (prevWindowDesc) {
      Object.defineProperty(globalThis, "window", prevWindowDesc);
    } else {
      delete (globalThis as Record<string, unknown>).window;
    }
    if (prevNavDesc) {
      Object.defineProperty(globalThis, "navigator", prevNavDesc);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
  }
});

test("opfsStream: stale sweep skips active locked OPFS entries and removes abandoned ones", async () => {
  const oldTs = String(Date.now() - 20 * 60 * 1000).padStart(13, "0");
  const activeName = `save-${oldTs}-act111.bin`;
  const abandonedName = `save-${oldTs}-old222.bin`;
  const opfsFiles = new Map<string, Uint8Array>([
    [activeName, new Uint8Array([1, 2])],
    [abandonedName, new Uint8Array([3, 4])],
  ]);

  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const activeLocks = new Set<string>([`cz-opfs-tmp:${activeName}`]);

  Object.defineProperty(globalThis, "navigator", {
    value: {
      locks: {
        request: async <T>(
          lockName: string,
          optsOrCb: { ifAvailable?: boolean } | ((lock: unknown) => Promise<T>),
          maybeCb?: (lock: unknown) => Promise<T>,
        ) => {
          const cb = typeof optsOrCb === "function" ? optsOrCb : maybeCb!;
          const opts = typeof optsOrCb === "function" ? {} : optsOrCb;
          if (opts.ifAvailable && activeLocks.has(lockName)) {
            return await cb(null);
          }
          return await cb({ name: lockName });
        },
      },
      storage: {
        getDirectory: async () => ({
          getDirectoryHandle: async () => ({
            keys: async function* () {
              for (const k of Array.from(opfsFiles.keys())) yield k;
            },
            removeEntry: async (name: string) => {
              opfsFiles.delete(name);
            },
            getFileHandle: async () => { throw new Error("unused"); },
            getDirectoryHandle: async () => { throw new Error("unused"); },
          }),
        }),
      },
    },
    configurable: true,
    writable: true,
  });

  try {
    await isOpfsSupported();
    // Allow microtasks from non-blocking sweepStaleOpfsFiles to settle
    await new Promise((r) => setTimeout(r, 20));
    assert.deepStrictEqual(opfsFiles.has(activeName), true);
    assert.deepStrictEqual(opfsFiles.has(abandonedName), false);
  } finally {
    if (prevNavDesc) {
      Object.defineProperty(globalThis, "navigator", prevNavDesc);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
  }
});

test("browserProfile: desktop and mobile profiles define safe 7-Zip dictionary ceilings", () => {
  assert.deepStrictEqual(BROWSER_PROFILES["chromium-desktop"].wasm.maxSevenZipDictMB, 32);
  assert.deepStrictEqual(BROWSER_PROFILES["chromium-mobile"].wasm.maxSevenZipDictMB, 16);
  assert.deepStrictEqual(BROWSER_PROFILES["webkit-mobile"].wasm.maxSevenZipDictMB, 16);
  assert.deepStrictEqual(BROWSER_PROFILES["gecko-mobile"].wasm.maxSevenZipDictMB, 16);
  assert.deepStrictEqual(typeof supportsWasm64(), "boolean");
});

test("browserProfile: supportsWasm64 detects Memory64 address:'i64' support and rejects unsupported engines", () => {
  const prevMemory = WebAssembly.Memory;
  try {
    resetWasm64SupportForTesting();
    let seenAddress: unknown = null;
    let seenInitialType = "";
    let seenMaximumType = "";
    (WebAssembly as unknown as { Memory: unknown }).Memory = class MockMemory64 {
      constructor(desc: Record<string, unknown>) {
        seenAddress = desc.address;
        seenInitialType = typeof desc.initial;
        seenMaximumType = typeof desc.maximum;
        if (
          desc.address !== "i64" ||
          typeof desc.initial !== "bigint" ||
          typeof desc.maximum !== "bigint"
        ) {
          throw new TypeError("Unsupported Memory64 descriptor");
        }
      }
    };
    assert.deepStrictEqual(supportsWasm64(), true);
    assert.deepStrictEqual(seenAddress, "i64");
    assert.deepStrictEqual(seenInitialType, "bigint");
    assert.deepStrictEqual(seenMaximumType, "bigint");

    resetWasm64SupportForTesting();
    (WebAssembly as unknown as { Memory: unknown }).Memory = class MockNoMemory64 {
      constructor() {
        throw new TypeError("Cannot convert a BigInt value to a number");
      }
    };
    assert.deepStrictEqual(supportsWasm64(), false);
  } finally {
    (WebAssembly as unknown as { Memory: typeof prevMemory }).Memory = prevMemory;
    resetWasm64SupportForTesting();
  }
});

test("ffmpeg: ffMountInput prefers WORKERFS mount and falls back to writeFile cleanly", async () => {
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
  assert.deepStrictEqual(mounted.inputPath.endsWith("/clip.mp4"), true);
  await mounted.cleanup();
  assert.deepStrictEqual(calls.some((c) => c.startsWith("mount:WORKERFS:")), true);
  assert.deepStrictEqual(calls.some((c) => c.startsWith("unmount:")), true);

  let written = "";
  let deleted = "";
  const mockFallback = {
    writeFile: async (name: string) => { written = name; },
    deleteFile: async (name: string) => { deleted = name; },
  };
  const fb = await ffMountInput(mockFallback, fakeFile, "vin");
  assert.deepStrictEqual(fb.inputPath, "vin.mp4");
  assert.deepStrictEqual(written, "vin.mp4");
  await fb.cleanup();
  assert.deepStrictEqual(deleted, "vin.mp4");
  assert.deepStrictEqual(typeof ffHasMT(), "boolean");
});

test("qpdfWasm: runQpdfCommand uses injected instance and cleans up virtual files", async () => {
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
    assert.deepStrictEqual(res.exitCode, 0);
    assert.deepStrictEqual(res.outputFiles.length, 1);
    assert.deepStrictEqual(res.outputFiles[0].name, "out.pdf");
    assert.deepStrictEqual(fsMap.size, 0);
  } finally {
    resetQpdfForTesting();
  }
});
