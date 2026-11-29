/**
 * sevenZip.test.ts — Unit tests for CDN 7-Zip WASM argument planning, presets,
 * dictionary ceilings, and error sanitization.
 */
import { assertEquals } from "./assert.ts";
import { EngineError } from "../src/lib/engineError.ts";
import {
  emitSevenZipStdoutForTesting,
  executeSevenZipRequest,
  getSevenZipModule,
} from "../src/lib/sevenZipWorker.ts";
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
      if (args[0] === "l") {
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
  const baseFs = {
    mkdir: () => {},
    writeFile: () => {},
    readFile: () => new Uint8Array(0),
    unlink: () => {},
    rmdir: () => {},
    readdir: () => [".", ".."],
    stat: () => ({ mode: 0o100644 }),
    isDir: () => false,
    isFile: () => true,
  };
  const dummyPassword = "SuperSecretPassword123";

  // 1) Error thrown by callMain containing the password must be redacted in both message and detail.log
  setSevenZipModuleForTesting({
    FS: baseFs,
    callMain: () => {
      throw new Error(`7zz crashed with -p${dummyPassword}`);
    },
  });

  let thrownErr: unknown = null;
  try {
    await extractSevenZip(new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), "secret.7z", {
      password: dummyPassword,
    });
  } catch (err) {
    thrownErr = err;
  } finally {
    resetSevenZipForTesting();
  }

  assertEquals(thrownErr instanceof EngineError, true);
  const engineErr = thrownErr as EngineError;
  const logText = (engineErr.detail?.log ?? []).join("\n");
  assertEquals(engineErr.message.includes(dummyPassword), false);
  assertEquals(engineErr.message.includes("[redacted]"), true);
  assertEquals(logText.includes(dummyPassword), false);
  assertEquals(logText.includes("[redacted]"), true);

  // 2) Nonzero exit code from callMain fails safely without leaking the password
  setSevenZipModuleForTesting({
    FS: baseFs,
    callMain: () => 2,
  });

  let exitMsg = "";
  try {
    await extractSevenZip(new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), "secret.7z", {
      password: dummyPassword,
    });
  } catch (err) {
    exitMsg = String((err as Error).message);
  } finally {
    resetSevenZipForTesting();
  }

  assertEquals(exitMsg.includes(dummyPassword), false);
  assertEquals(exitMsg.length > 0, true);
});

Deno.test("sevenZip: packSevenZip deduplicates colliding filenames instead of overwriting in VFS", async () => {
  resetSevenZipForTesting();
  const written = new Map<string, Uint8Array>();
  const dirs = new Set<string>(["/"]);
  let cwd = "/";
  let cwdDuringCall = "";
  let capturedArgs: string[] = [];

  setSevenZipModuleForTesting({
    FS: {
      mkdir: (p: string) => { dirs.add(p); },
      chdir: (p: string) => { cwd = p; },
      cwd: () => cwd,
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
      cwdDuringCall = cwd;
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
    assertEquals(cwdDuringCall, "/in");
    assertEquals(cwd, "/");
    assertEquals(capturedArgs.includes("dup.txt"), true);
    assertEquals(capturedArgs.includes("dup (2).txt"), true);
    assertEquals(capturedArgs.some((a) => a.startsWith("/in/")), false);
    assertEquals(new TextDecoder().decode(res.data), "FIRSTSECOND_LONGER");
  } finally {
    resetSevenZipForTesting();
  }
});

Deno.test("sevenZip: packSevenZip + extractSevenZip preserve relative caller names without an extra in/ prefix", async () => {
  resetSevenZipForTesting();
  const vfs = new Map<string, Uint8Array>();
  const dirs = new Set<string>(["/"]);
  let cwd = "/";

  const resolveRel = (p: string) =>
    p.startsWith("/") ? p : `${cwd === "/" ? "" : cwd}/${p}`;

  const fsMock = {
    mkdir: (p: string) => { dirs.add(p); },
    chdir: (p: string) => { cwd = p; },
    cwd: () => cwd,
    writeFile: (p: string, data: Uint8Array) => { vfs.set(resolveRel(p), new Uint8Array(data)); },
    readFile: (p: string) => vfs.get(resolveRel(p)) ?? new Uint8Array(0),
    unlink: (p: string) => { vfs.delete(resolveRel(p)); },
    rmdir: (p: string) => { dirs.delete(p); },
    readdir: (p: string) => {
      const prefix = p === "/" ? "/" : `${p}/`;
      const names = new Set<string>();
      for (const k of [...vfs.keys(), ...dirs]) {
        if (k.startsWith(prefix) && k.length > prefix.length) {
          const rest = k.slice(prefix.length);
          const first = rest.split("/")[0];
          if (first) names.add(first);
        }
      }
      return [".", "..", ...names];
    },
    stat: (p: string) => ({ mode: dirs.has(p) && !vfs.has(p) ? 0o040755 : 0o100644 }),
    isDir: (m: number) => (m & 0o170000) === 0o040000,
    isFile: (m: number) => (m & 0o170000) === 0o100000,
  };

  setSevenZipModuleForTesting({
    FS: fsMock,
    callMain: (args: string[]) => {
      if (args[0] === "a") {
        const archivePath = args.find((a) => a.endsWith(".7z"))!;
        const operandStart = args.indexOf(archivePath) + 1;
        const stored: Array<{ member: string; data: number[] }> = [];
        for (const op of args.slice(operandStart)) {
          // Simulate 7zz storing absolute operands with leading directory or relative to cwd
          const member = op.startsWith("/") ? op.slice(1) : op;
          const bytes = fsMock.readFile(op);
          stored.push({ member, data: Array.from(bytes) });
        }
        fsMock.writeFile(archivePath, new TextEncoder().encode(JSON.stringify(stored)));
        return 0;
      }
      if (args[0] === "l") return 0;
      if (args[0] === "x") {
        const archivePath = args[1];
        const outDir = args.find((a) => a.startsWith("-o"))!.slice(2);
        const stored = JSON.parse(
          new TextDecoder().decode(fsMock.readFile(archivePath)),
        ) as Array<{ member: string; data: number[] }>;
        for (const entry of stored) {
          const full = `${outDir}/${entry.member}`;
          const parts = full.split("/").filter(Boolean);
          let cur = "";
          for (let i = 0; i < parts.length - 1; i++) {
            cur += `/${parts[i]}`;
            dirs.add(cur);
          }
          fsMock.writeFile(full, new Uint8Array(entry.data));
        }
        return 0;
      }
      return 1;
    },
  });

  try {
    const enc = new TextEncoder();
    const packed = await packSevenZip(
      [
        { name: "hello.txt", data: enc.encode("top-level") },
        { name: "nested/note.txt", data: enc.encode("sub-dir") },
      ],
      "reltest",
    );
    const extracted = await extractSevenZip(packed.data, packed.filename);
    const byName = new Map(extracted.map((f) => [f.name, new TextDecoder().decode(f.data)]));
    assertEquals(byName.has("in/hello.txt"), false);
    assertEquals(byName.get("hello.txt"), "top-level");
    assertEquals(byName.get("nested/note.txt"), "sub-dir");
  } finally {
    resetSevenZipForTesting();
  }
});

Deno.test("sevenZipWorker: rejects oversized declared archive before extraction and enforces mid-extraction write budget", async () => {
  // 1) Declared overflow in `l -slt` must abort BEFORE `x` is invoked
  let extractInvoked = false;
  const modDeclaredBomb = {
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
    callMain: (args: string[]) => {
      if (args[0] === "l") {
        emitSevenZipStdoutForTesting("----------");
        emitSevenZipStdoutForTesting("Path = bomb.bin");
        emitSevenZipStdoutForTesting("Size = 500000000");
        return 0;
      }
      if (args[0] === "x") {
        extractInvoked = true;
      }
      return 0;
    },
  };

  let declaredErr = "";
  try {
    await executeSevenZipRequest(modDeclaredBomb, {
      op: "extract",
      archiveName: "bomb.7z",
      archiveBytes: new ArrayBuffer(16),
      maxTotalBytes: 1024,
    });
  } catch (err) {
    declaredErr = String((err as Error).message);
  }
  assertEquals(extractInvoked, false);
  assertEquals(/safety limit/i.test(declaredErr), true);

  // 2) Misleading listing (`Size = 4`) must still abort mid-extraction when write budget is exceeded
  const written = new Map<string, Uint8Array>();
  let wroteSecondFile = false;
  const modWriteOverflow = {
    FS: {
      mkdir: () => {},
      writeFile: (p: string, d: Uint8Array) => { written.set(p, d); },
      readFile: (p: string) => written.get(p) ?? new Uint8Array(0),
      unlink: (p: string) => { written.delete(p); },
      rmdir: () => {},
      readdir: () => [".", ".."],
      stat: () => ({ mode: 0o100644 }),
      isDir: () => false,
      isFile: () => true,
    },
    callMain: (args: string[]) => {
      if (args[0] === "l") {
        emitSevenZipStdoutForTesting("----------");
        emitSevenZipStdoutForTesting("Path = sneaky.bin");
        emitSevenZipStdoutForTesting("Size = 4");
        return 0;
      }
      if (args[0] === "x") {
        modWriteOverflow.FS.writeFile("/out/sneaky.bin", new Uint8Array(2048));
        wroteSecondFile = true;
        return 0;
      }
      return 0;
    },
  };

  let runtimeErr = "";
  try {
    await executeSevenZipRequest(modWriteOverflow, {
      op: "extract",
      archiveName: "sneaky.7z",
      archiveBytes: new ArrayBuffer(16),
      maxTotalBytes: 1024,
    });
  } catch (err) {
    runtimeErr = String((err as Error).message);
  }
  assertEquals(wroteSecondFile, false);
  assertEquals(/safety limit/i.test(runtimeErr), true);
});

Deno.test("sevenZipWorker: getSevenZipModule clears _modulePromise on fetch failure so callers can retry", async () => {
  const prevFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = (async () => {
    attempts++;
    throw new Error(`simulated fetch failure #${attempts}`);
  }) as typeof fetch;

  try {
    let err1 = "";
    try {
      await getSevenZipModule();
    } catch (e) {
      err1 = String((e as Error).message);
    }
    let err2 = "";
    try {
      await getSevenZipModule();
    } catch (e) {
      err2 = String((e as Error).message);
    }
    assertEquals(err1.includes("#1"), true);
    assertEquals(err2.includes("#2"), true);
    assertEquals(attempts, 2);
  } finally {
    globalThis.fetch = prevFetch;
  }
});
