#!/usr/bin/env node
/**
 * scripts/test.mjs — Parallel unified test runner for CompressZ.
 *
 * Runs all unit and compliance tests under Node.js / npm (canonical for CI and GitHub)
 * as well as Deno (for local offline development).
 *
 * Optimization:
 * - Uses Node 26 native `stripTypeScriptTypes` (C++/SWC speed) with `typescript` fallback.
 * - Transpiles files concurrently and executes test suites in parallel `worker_threads`
 *   with isolated `globalThis.Deno` shims, printing deterministic sorted results.
 */
import { readdir, readFile, mkdir, rm, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join, resolve, dirname, relative } from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));
const TEST_DIR = join(ROOT_DIR, "tests");
const CACHE_DIR = join(ROOT_DIR, ".test-dist");

function createDenoShim(queue) {
  return {
    test: (nameOrFn, fn) => {
      let name = "anonymous test";
      let testFn = fn;
      let ignore = false;
      if (typeof nameOrFn === "string") {
        name = nameOrFn;
      } else if (typeof nameOrFn === "function") {
        testFn = nameOrFn;
        name = nameOrFn.name || "anonymous test";
      } else if (typeof nameOrFn === "object" && nameOrFn !== null) {
        name = nameOrFn.name || "anonymous test";
        testFn = nameOrFn.fn || fn;
        ignore = Boolean(nameOrFn.ignore);
      }
      queue.push({ name, fn: testFn, ignore });
    },
    readTextFile: async (filePath) => {
      let full = filePath instanceof URL ? fileURLToPath(filePath) : resolve(ROOT_DIR, filePath);
      if (full.includes(".test-dist")) {
        full = full.replace(/[/\\]\.test-dist([/\\])?/, "$1");
      }
      return await readFile(full, "utf-8");
    },
    readDir: async function* (dirPath) {
      let full = dirPath instanceof URL ? fileURLToPath(dirPath) : resolve(ROOT_DIR, dirPath);
      if (full.includes(".test-dist")) {
        full = full.replace(/[/\\]\.test-dist([/\\])?/, "$1");
      }
      const entries = await readdir(full, { withFileTypes: true });
      for (const entry of entries) {
        yield {
          name: entry.name,
          isFile: entry.isFile(),
          isDirectory: entry.isDirectory(),
          isSymlink: entry.isSymbolicLink(),
        };
      }
    },
  };
}

if (!isMainThread) {
  const queue = [];
  const denoShim = createDenoShim(queue);
  if (typeof globalThis.Deno === "undefined") {
    globalThis.Deno = denoShim;
  } else {
    try {
      Object.defineProperty(globalThis, "Deno", {
        value: {
          ...globalThis.Deno,
          test: denoShim.test,
          readTextFile: denoShim.readTextFile,
          readDir: denoShim.readDir,
        },
        configurable: true,
        writable: true,
      });
    } catch {
      globalThis.Deno.test = denoShim.test;
      globalThis.Deno.readTextFile = denoShim.readTextFile;
      globalThis.Deno.readDir = denoShim.readDir;
    }
  }

  const runSuite = async ({ name, outPath }) => {
    const lines = [];
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    await import(pathToFileURL(outPath).href);
    const suiteTests = queue.splice(0, queue.length);
    lines.push(`Suite: test/${name} (${suiteTests.length} tests)`);
    for (const t of suiteTests) {
      if (t.ignore) {
        lines.push(`  - ${t.name} (skipped)`);
        skipped++;
        continue;
      }
      try {
        await t.fn();
        lines.push(`  ✓ ${t.name}`);
        passed++;
      } catch (err) {
        lines.push(`  ✗ ${t.name}`);
        lines.push(`    ${err?.stack || err?.message || String(err)}`);
        failed++;
      }
    }
    return { name, passed, failed, skipped, lines };
  };

  parentPort.on("message", async (msg) => {
    if (msg.type === "run") {
      try {
        const res = await runSuite(msg.suite);
        parentPort.postMessage({ type: "done", index: msg.index, res });
      } catch (err) {
        parentPort.postMessage({
          type: "done",
          index: msg.index,
          res: {
            name: msg.suite.name,
            passed: 0,
            failed: 1,
            skipped: 0,
            lines: [
              `Suite: test/${msg.suite.name} (crash)`,
              `  ✗ suite load failed: ${err?.stack || err?.message || String(err)}`,
            ],
          },
        });
      }
    } else if (msg.type === "exit") {
      process.exit(0);
    }
  });
  parentPort.postMessage({ type: "ready", workerId: workerData?.workerId ?? 0 });
} else {
  // If running directly inside Deno CLI, delegate to native `deno test`
  const hasEnvAccess =
    typeof Deno !== "undefined" &&
    Deno.permissions?.querySync?.({ name: "env" })?.state === "granted";
  const forceNode =
    hasEnvAccess && typeof process !== "undefined" && Boolean(process.env?.FORCE_NODE_RUNNER);
  if (typeof Deno !== "undefined" && !forceNode) {
    const cmd = new Deno.Command(Deno.execPath(), {
      args: ["test", "--allow-read", "--unstable-sloppy-imports", TEST_DIR],
      cwd: ROOT_DIR,
      stdout: "inherit",
      stderr: "inherit",
    });
    const { code } = await cmd.output();
    if (typeof process !== "undefined" && process.exit) process.exit(code);
    Deno.exit(code);
  }

  let tsFallback = null;
  async function getTsFallback() {
    if (!tsFallback) {
      tsFallback = await import("../node_modules/typescript/lib/typescript.js").then(
        (m) => m.default || m,
      );
    }
    return tsFallback;
  }

  function fixImports(code) {
    return code.replace(/\bfrom\s+(['"])(\.\.?\/[^'"]+)\1/g, (_match, quote, relPath) => {
      let target = relPath;
      if (target.endsWith(".ts")) {
        target = target.slice(0, -3) + ".js";
      } else if (!target.endsWith(".js") && !target.endsWith(".json")) {
        target = target + ".js";
      }
      return `from ${quote}${target}${quote}`;
    });
  }

  async function transpileFile(srcPath, outPath) {
    const content = await readFile(srcPath, "utf-8");
    let jsText;
    try {
      jsText = stripTypeScriptTypes(content, { mode: "strip" });
    } catch {
      const ts = await getTsFallback();
      jsText = ts.transpileModule(content, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ESNext,
          isolatedModules: true,
          esModuleInterop: true,
        },
      }).outputText;
    }
    const fixed = fixImports(jsText);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, fixed, "utf-8");
  }

  async function* walkTsFiles(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        yield* walkTsFiles(full);
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
        yield full;
      }
    }
  }

  await rm(CACHE_DIR, { recursive: true, force: true });
  await mkdir(CACHE_DIR, { recursive: true });

  try {
    const transpileJobs = [];

    const srcLibDir = join(ROOT_DIR, "src", "lib");
    for await (const fullPath of walkTsFiles(srcLibDir)) {
      const rel = relative(srcLibDir, fullPath);
      const outPath = join(CACHE_DIR, "src", "lib", rel.replace(/\.ts$/, ".js"));
      transpileJobs.push(() => transpileFile(fullPath, outPath));
    }

    const functionsDir = join(ROOT_DIR, "functions");
    try {
      for await (const fullPath of walkTsFiles(functionsDir)) {
        const rel = relative(functionsDir, fullPath);
        const outPath = join(CACHE_DIR, "functions", rel.replace(/\.ts$/, ".js"));
        transpileJobs.push(() => transpileFile(fullPath, outPath));
      }
    } catch {
      // functions/ directory is optional
    }

    const testEntries = await readdir(TEST_DIR);
    const testSuites = [];
    for (const entry of testEntries) {
      if (entry.endsWith(".ts")) {
        const outPath = join(CACHE_DIR, "test", entry.replace(/\.ts$/, ".js"));
        transpileJobs.push(() => transpileFile(join(TEST_DIR, entry), outPath));
        if (entry.endsWith(".test.ts")) {
          testSuites.push({ name: entry, outPath });
        }
      }
    }

    // Concurrent bounded transpilation
    const CONCURRENCY = 16;
    for (let i = 0; i < transpileJobs.length; i += CONCURRENCY) {
      await Promise.all(transpileJobs.slice(i, i + CONCURRENCY).map((fn) => fn()));
    }

    testSuites.sort((a, b) => a.name.localeCompare(b.name));
    if (testSuites.length === 0) {
      console.log("\nTest results: 0 passed, 0 failed (0ms).\n");
    } else {
      const sequential = process.argv.includes("--sequential");
      const workerCount = sequential
        ? 1
        : Math.min(Math.max(2, availableParallelism() - 1), 6, testSuites.length);

      console.log(
        `\nRunning ${testSuites.length} test suites across ${workerCount} worker${workerCount === 1 ? "" : "s"}...\n`,
      );

      const startTime = Date.now();
      const results = new Array(testSuites.length);
      let nextIdx = 0;
      let completed = 0;
      const selfUrl = pathToFileURL(fileURLToPath(import.meta.url));

      await new Promise((resolveAll, rejectAll) => {
        const workers = [];
        for (let w = 0; w < workerCount; w++) {
          const worker = new Worker(selfUrl, { workerData: { workerId: w } });
          workers.push(worker);

          const dispatchNext = () => {
            if (nextIdx < testSuites.length) {
              const idx = nextIdx++;
              worker.postMessage({ type: "run", index: idx, suite: testSuites[idx] });
            } else {
              worker.postMessage({ type: "exit" });
            }
          };

          worker.on("message", (msg) => {
            if (msg.type === "ready") {
              dispatchNext();
            } else if (msg.type === "done") {
              results[msg.index] = msg.res;
              completed++;
              if (completed === testSuites.length) {
                for (const wk of workers) wk.postMessage({ type: "exit" });
                resolveAll();
              } else {
                dispatchNext();
              }
            }
          });

          worker.on("error", rejectAll);
        }
      });

      let passed = 0;
      let failed = 0;
      let skipped = 0;
      for (const res of results) {
        for (const line of res.lines) console.log(line);
        passed += res.passed;
        failed += res.failed;
        skipped += res.skipped;
      }

      const duration = Date.now() - startTime;
      const skippedSummary = skipped > 0 ? `, ${skipped} skipped` : "";
      console.log(
        `\nTest results: ${passed} passed, ${failed} failed${skippedSummary} (${duration}ms).\n`,
      );

      if (failed > 0) {
        process.exit(1);
      }
    }
  } finally {
    await rm(CACHE_DIR, { recursive: true, force: true });
  }
}
