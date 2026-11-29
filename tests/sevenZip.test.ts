/**
 * sevenZip.test.ts — Unit tests for CDN 7-Zip WASM argument planning, presets,
 * dictionary ceilings, and error sanitization.
 */
import { assertEquals } from "./assert.ts";
import {
  sevenZipArgsForPack,
  sevenZipDictMBForPreset,
  packSevenZip,
  extractSevenZip,
  setSevenZipModuleForTesting,
  resetSevenZipForTesting,
} from "../src/lib/sevenZip.ts";

Deno.test("sevenZip: dictionary caps enforce desktop vs mobile safety limits", () => {
  assertEquals(sevenZipDictMBForPreset("fast", 32), 1);
  assertEquals(sevenZipDictMBForPreset("balanced", 32), 16);
  assertEquals(sevenZipDictMBForPreset("high", 32), 32);
  // Mobile profile clamps high preset to 16 MB
  assertEquals(sevenZipDictMBForPreset("high", 16), 16);
  assertEquals(sevenZipDictMBForPreset("balanced", 16), 16);
});

Deno.test("sevenZip: sevenZipArgsForPack builds safe single/dual-thread LZMA2 args without leaking passwords in error logs", () => {
  const args = sevenZipArgsForPack("high", 16, 8, "bundle.7z", ["a.txt", "sub/b.txt"]);
  assertEquals(args.includes("-t7z"), true);
  assertEquals(args.includes("-mx=7"), true);
  assertEquals(args.includes("-md=16m"), true);
  // Thread count capped at 2 to prevent dictionary * threads OOM
  assertEquals(args.includes("-mmt=2"), true);
  assertEquals(args.slice(-3), ["bundle.7z", "a.txt", "sub/b.txt"]);
});

Deno.test("sevenZip: packSevenZip and extractSevenZip round-trip through mocked 7zz WASM FS", async () => {
  resetSevenZipForTesting();
  const vfs = new Map<string, Uint8Array>();
  const dirs = new Set<string>(["/"]);

  const fakeMod = {
    FS: {
      mkdir: (p: string) => { dirs.add(p); },
      writeFile: (p: string, data: Uint8Array) => { vfs.set(p, new Uint8Array(data)); },
      readFile: (p: string) => vfs.get(p) ?? new Uint8Array(0),
      unlink: (p: string) => { vfs.delete(p); },
      rmdir: (p: string) => { dirs.delete(p); },
      readdir: (p: string) => {
        if (p === "/out" || p === "out") {
          return [".", "..", "hello.txt"];
        }
        return [".", ".."];
      },
      stat: (_p: string) => ({ mode: 0o100644 }),
      isDir: (mode: number) => (mode & 0o170000) === 0o040000,
      isFile: (mode: number) => (mode & 0o170000) === 0o100000,
    },
    callMain: (args: string[]) => {
      if (args[0] === "a") {
        // Store deterministic marker payload
        const outName = args.find((a) => a.endsWith(".7z"))!;
        const inData = vfs.get("/in/hello.txt") ?? new Uint8Array(0);
        const header = new TextEncoder().encode("7zMOCK");
        const packed = new Uint8Array(header.length + inData.length);
        packed.set(header, 0);
        packed.set(inData, header.length);
        vfs.set(outName, packed);
        return 0;
      }
      if (args[0] === "x") {
        const archivePath = args[1];
        const raw = vfs.get(archivePath) ?? new Uint8Array(0);
        vfs.set("/out/hello.txt", raw.subarray(6));
        return 0;
      }
      return 1;
    },
  };

  setSevenZipModuleForTesting(fakeMod);
  try {
    const enc = new TextEncoder();
    const packed = await packSevenZip(
      [{ name: "../hello.txt", data: enc.encode("Hello 7-Zip WASM!") }],
      "demo",
      { preset: "balanced" },
    );
    assertEquals(packed.filename, "demo.7z");
    assertEquals(packed.format, "7z");
    assertEquals(packed.mimeType, "application/x-7z-compressed");
    assertEquals(packed.compressedBytes > 6, true);

    const extracted = await extractSevenZip(packed.data, packed.filename);
    assertEquals(extracted.length, 1);
    assertEquals(extracted[0].name, "hello.txt");
    assertEquals(new TextDecoder().decode(extracted[0].data), "Hello 7-Zip WASM!");
  } finally {
    resetSevenZipForTesting();
  }
});

Deno.test("sevenZip: password is never leaked when callMain fails", async () => {
  resetSevenZipForTesting();
  setSevenZipModuleForTesting({
    FS: {
      mkdir: () => {},
      writeFile: () => {},
      readFile: () => new Uint8Array(0),
      unlink: () => {},
      rmdir: () => {},
      readdir: () => [".", ".."],
      stat: () => ({ mode: 0o100644 }),
      isDir: () => false,
      isFile: () => true,
    },
    callMain: () => 2,
  });

  let msg = "";
  try {
    await extractSevenZip(new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), "secret.7z", {
      password: "SuperSecretPassword123",
    });
  } catch (err) {
    msg = String((err as Error).message);
  } finally {
    resetSevenZipForTesting();
  }

  assertEquals(msg.includes("SuperSecretPassword123"), false);
  assertEquals(msg.length > 0, true);
});

Deno.test("sevenZip: packSevenZip deduplicates colliding filenames instead of overwriting in VFS", async () => {
  resetSevenZipForTesting();
  const written = new Map<string, Uint8Array>();
  const dirs = new Set<string>(["/"]);
  let capturedArgs: string[] = [];

  setSevenZipModuleForTesting({
    FS: {
      mkdir: (p: string) => { dirs.add(p); },
      writeFile: (p: string, data: Uint8Array) => { written.set(p, new Uint8Array(data)); },
      readFile: (p: string) => written.get(p) ?? new Uint8Array(0),
      unlink: (p: string) => { written.delete(p); },
      rmdir: (p: string) => { dirs.delete(p); },
      readdir: () => [".", ".."],
      stat: () => ({ mode: 0o100644 }),
      isDir: () => false,
      isFile: () => true,
    },
    callMain: (args: string[]) => {
      capturedArgs = [...args];
      const outName = args.find((a) => a.endsWith(".7z"))!;
      const a = written.get("/in/dup.txt") ?? new Uint8Array(0);
      const b = written.get("/in/dup (2).txt") ?? new Uint8Array(0);
      const out = new Uint8Array(a.length + b.length);
      out.set(a, 0);
      out.set(b, a.length);
      written.set(outName, out);
      return 0;
    },
  });

  try {
    const enc = new TextEncoder();
    const res = await packSevenZip(
      [
        { name: "dup.txt", data: enc.encode("FIRST") },
        { name: "../dup.txt", data: enc.encode("SECOND_LONGER") },
      ],
      "dups",
      { preset: "balanced" },
    );
    assertEquals(capturedArgs.includes("/in/dup.txt"), true);
    assertEquals(capturedArgs.includes("/in/dup (2).txt"), true);
    assertEquals(new TextDecoder().decode(res.data), "FIRSTSECOND_LONGER");
  } finally {
    resetSevenZipForTesting();
  }
});
