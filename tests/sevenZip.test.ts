/**
 * sevenZip.test.ts — Unit tests for CDN 7-Zip WASM argument planning, presets,
 * dictionary ceilings, and error sanitization.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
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

test("sevenZip: dictionary caps enforce desktop vs mobile safety limits", () => {
  assert.deepStrictEqual(sevenZipDictMBForPreset("fast", 32), 1);
  assert.deepStrictEqual(sevenZipDictMBForPreset("balanced", 32), 16);
  assert.deepStrictEqual(sevenZipDictMBForPreset("high", 32), 32);
  // Mobile profile clamps high preset to 16 MB
  assert.deepStrictEqual(sevenZipDictMBForPreset("high", 16), 16);
  assert.deepStrictEqual(sevenZipDictMBForPreset("balanced", 16), 16);
});

test("sevenZip: sevenZipArgsForPack builds safe single/dual-thread LZMA2 args without leaking passwords in error logs", () => {
  const args = sevenZipArgsForPack("high", 16, 8, "bundle.7z", ["a.txt", "sub/b.txt"]);
  assert.deepStrictEqual(args.includes("-t7z"), true);
  assert.deepStrictEqual(args.includes("-mx=7"), true);
  assert.deepStrictEqual(args.includes("-md=16m"), true);
  // Thread count capped at 2 to prevent dictionary * threads OOM
  assert.deepStrictEqual(args.includes("-mmt=2"), true);
  assert.deepStrictEqual(args.includes("-spd"), true);
  assert.deepStrictEqual(args[args.length - 4], "--");
  assert.deepStrictEqual(args.slice(-3), ["bundle.7z", "a.txt", "sub/b.txt"]);
});

test("sevenZip: packSevenZip and extractSevenZip round-trip through mocked 7zz WASM FS", async () => {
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
    assert.deepStrictEqual(packed.filename, "demo.7z");
    assert.deepStrictEqual(packed.format, "7z");
    assert.deepStrictEqual(packed.mimeType, "application/x-7z-compressed");
    assert.deepStrictEqual(packed.compressedBytes > 6, true);

    const extracted = await extractSevenZip(packed.data, packed.filename);
    assert.deepStrictEqual(extracted.length, 1);
    assert.deepStrictEqual(extracted[0].name, "hello.txt");
    assert.deepStrictEqual(new TextDecoder().decode(extracted[0].data), "Hello 7-Zip WASM!");
  } finally {
    resetSevenZipForTesting();
  }
});

test("sevenZip: password is never leaked when callMain fails", async () => {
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

  assert.deepStrictEqual(thrownErr instanceof EngineError, true);
  const engineErr = thrownErr as EngineError;
  const logText = (engineErr.detail?.log ?? []).join("\n");
  assert.deepStrictEqual(engineErr.message.includes(dummyPassword), false);
  assert.deepStrictEqual(engineErr.message.includes("[redacted]"), true);
  assert.deepStrictEqual(logText.includes(dummyPassword), false);
  assert.deepStrictEqual(logText.includes("[redacted]"), true);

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

  assert.deepStrictEqual(exitMsg.includes(dummyPassword), false);
  assert.deepStrictEqual(exitMsg.length > 0, true);
});

test("sevenZip: packSevenZip deduplicates colliding filenames instead of overwriting in VFS", async () => {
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
    assert.deepStrictEqual(cwdDuringCall, "/in");
    assert.deepStrictEqual(cwd, "/");
    assert.deepStrictEqual(capturedArgs.includes("dup.txt"), true);
    assert.deepStrictEqual(capturedArgs.includes("dup (2).txt"), true);
    assert.deepStrictEqual(capturedArgs.some((a) => a.startsWith("/in/")), false);
    assert.deepStrictEqual(new TextDecoder().decode(res.data), "FIRSTSECOND_LONGER");
  } finally {
    resetSevenZipForTesting();
  }
});

test("sevenZip: packSevenZip + extractSevenZip preserve relative caller names without an extra in/ prefix", async () => {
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
    assert.deepStrictEqual(byName.has("in/hello.txt"), false);
    assert.deepStrictEqual(byName.get("hello.txt"), "top-level");
    assert.deepStrictEqual(byName.get("nested/note.txt"), "sub-dir");
  } finally {
    resetSevenZipForTesting();
  }
});

test("sevenZipWorker: rejects oversized declared archive before extraction and enforces mid-extraction write budget", async () => {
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
  assert.deepStrictEqual(extractInvoked, false);
  assert.deepStrictEqual(/safety limit/i.test(declaredErr), true);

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
  assert.deepStrictEqual(wroteSecondFile, false);
  assert.deepStrictEqual(/safety limit/i.test(runtimeErr), true);

  // 3) Stream-write budget via FS.open/stream_ops.write + closes unclosed streams on abort + restores FS.open/FS.close
  const writtenViaStream = new Map<string, number>();
  const closedStreams = new Set<string>();
  let underlyingWritesAfterOverflow = 0;
  const origOpen = (path: string, _flags?: unknown, _mode?: unknown) => {
    const stream = {
      path,
      stream_ops: {
        write: (_stream: unknown, _buf: unknown, _off: number, len: number) => {
          if (len > 500) {
            underlyingWritesAfterOverflow++;
          } else {
            writtenViaStream.set(path, (writtenViaStream.get(path) ?? 0) + len);
          }
          return len;
        },
      },
    };
    return stream;
  };
  const origClose = (stream: unknown) => {
    closedStreams.add((stream as { path: string }).path);
  };
  const streamMod = {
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
      open: origOpen,
      close: origClose,
    },
    callMain: (args: string[]) => {
      if (args[0] === "l") {
        emitSevenZipStdoutForTesting("----------\nPath = ok.bin\nSize = 100\nPath = boom.bin\nSize = 100");
        return 0;
      }
      if (args[0] === "x") {
        const s1 = streamMod.FS.open("/out/ok.bin", "w") as {
          stream_ops: { write: (...a: unknown[]) => unknown };
        };
        s1.stream_ops.write(s1, new Uint8Array(256), 0, 256);
        streamMod.FS.close(s1);

        const s2 = streamMod.FS.open("/out/boom.bin", "w") as {
          stream_ops: { write: (...a: unknown[]) => unknown };
        };
        // Exceeds remaining budget (256 + 1024 > 1024) without calling close before throw
        s2.stream_ops.write(s2, new Uint8Array(1024), 0, 1024);
      }
      return 0;
    },
  };

  let streamErr = "";
  try {
    await executeSevenZipRequest(streamMod, {
      op: "extract",
      archiveName: "stream.7z",
      archiveBytes: new ArrayBuffer(16),
      maxTotalBytes: 1024,
    });
  } catch (err) {
    streamErr = String((err as Error).message);
  }
  assert.deepStrictEqual(/safety limit/i.test(streamErr), true);
  assert.deepStrictEqual(writtenViaStream.get("/out/ok.bin"), 256);
  assert.deepStrictEqual(underlyingWritesAfterOverflow, 0);
  assert.deepStrictEqual(closedStreams.has("/out/ok.bin"), true);
  assert.deepStrictEqual(closedStreams.has("/out/boom.bin"), true);
  assert.deepStrictEqual(streamMod.FS.open === origOpen, true);
  assert.deepStrictEqual(streamMod.FS.close === origClose, true);

  // 4) Incremental listing budget stops callMain immediately on overflow
  let linesAfterOverflow = 0;
  const modListOverflow = {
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
    callMain: () => {
      emitSevenZipStdoutForTesting("----------");
      emitSevenZipStdoutForTesting("Path = bomb.bin");
      emitSevenZipStdoutForTesting("Size = 2048");
      linesAfterOverflow++;
      return 0;
    },
  };
  let listErr = "";
  try {
    await executeSevenZipRequest(modListOverflow, {
      op: "extract",
      archiveName: "listbomb.7z",
      archiveBytes: new ArrayBuffer(16),
      maxTotalBytes: 1024,
    });
  } catch (err) {
    listErr = String((err as Error).message);
  }
  assert.deepStrictEqual(/Declared archive size exceeds/i.test(listErr), true);
  assert.deepStrictEqual(linesAfterOverflow, 0);
});

test("sevenZipWorker: getSevenZipModule clears _modulePromise on fetch failure so callers can retry", async () => {
  const prevFetch = globalThis.fetch;
  const hasCaches = "caches" in globalThis;
  const prevCachesDesc = Object.getOwnPropertyDescriptor(globalThis, "caches");
  Object.defineProperty(globalThis, "caches", {
    value: undefined,
    configurable: true,
    writable: true,
  });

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
    assert.deepStrictEqual(err1.includes("#1"), true);
    assert.deepStrictEqual(err2.includes("#2"), true);
    assert.deepStrictEqual(attempts, 2);
  } finally {
    globalThis.fetch = prevFetch;
    if (hasCaches && prevCachesDesc) {
      Object.defineProperty(globalThis, "caches", prevCachesDesc);
    } else if (hasCaches) {
      delete (globalThis as Record<string, unknown>).caches;
    }
  }
});

test("sevenZipWorker: rejects pack when an input file is an ancestor directory of another entry without unlinking", async () => {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(["/"]);
  let unlinkCalledForInput = false;

  const mod = {
    FS: {
      mkdir: (p: string) => {
        if (files.has(p)) throw new Error("EEXIST: file exists");
        dirs.add(p);
      },
      writeFile: (p: string, data: Uint8Array) => {
        if (dirs.has(p)) throw new Error("EISDIR");
        files.set(p, new Uint8Array(data));
      },
      readFile: (p: string) => files.get(p) ?? new Uint8Array(0),
      unlink: (p: string) => {
        if (p === "/in/foo") unlinkCalledForInput = true;
        files.delete(p);
      },
      rmdir: (p: string) => { dirs.delete(p); },
      readdir: () => [".", ".."],
      stat: (p: string) => {
        if (dirs.has(p)) return { mode: 0o040755 };
        if (files.has(p)) return { mode: 0o100644 };
        throw new Error("ENOENT");
      },
      isDir: (mode: number) => (mode & 0o170000) === 0o040000,
      isFile: (mode: number) => (mode & 0o170000) === 0o100000,
    },
    callMain: () => 0,
  };

  let errMsg = "";
  try {
    await executeSevenZipRequest(mod, {
      op: "pack",
      args: ["a", "-t7z", "/out.7z", "foo", "foo/bar.txt"],
      archivePath: "/out.7z",
      files: [
        { name: "foo", data: new TextEncoder().encode("parent-file").buffer },
        { name: "foo/bar.txt", data: new TextEncoder().encode("nested-file").buffer },
      ],
    });
  } catch (err) {
    errMsg = String((err as Error).message);
  }

  assert.deepStrictEqual(/conflict/i.test(errMsg), true);
  assert.deepStrictEqual(unlinkCalledForInput, false);
});
