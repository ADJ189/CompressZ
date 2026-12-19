/**
 * scripts/bun-preload.ts — Bun test preload bridging CompressZ's offline test suite.
 *
 * Bridges the minimal `Deno.test`, `Deno.readTextFile`, and `Deno.readDir` surface
 * used across `tests/*.test.ts` onto `bun:test` and `node:fs/promises`, so `bun test`
 * runs every suite natively without a transpile step or extra dependencies.
 *
 * Kept under `scripts/` so `tsc --noEmit`, ESLint, and `deno check` stay completely
 * free of Bun-only types (`bun:test`).
 */
import { test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));

// Argon2id work-budget verification can take >5s under CPU load.
const DEFAULT_TEST_TIMEOUT_MS = 15000;

type TestFn = () => void | Promise<void>;
type TestDef = {
  name?: string;
  fn?: TestFn;
  ignore?: boolean;
  only?: boolean;
};

function resolvePath(filePath: string | URL): string {
  return filePath instanceof URL ? fileURLToPath(filePath) : resolve(ROOT_DIR, filePath);
}

const denoBridge = {
  test(nameOrDef: string | TestFn | TestDef, fn?: TestFn): void {
    let name = "anonymous test";
    let testFn: TestFn | undefined = fn;
    let ignore = false;
    let only = false;

    if (typeof nameOrDef === "string") {
      name = nameOrDef;
    } else if (typeof nameOrDef === "function") {
      testFn = nameOrDef;
      name = nameOrDef.name || "anonymous test";
    } else if (typeof nameOrDef === "object" && nameOrDef !== null) {
      name = nameOrDef.name || "anonymous test";
      testFn = nameOrDef.fn ?? fn;
      ignore = Boolean(nameOrDef.ignore);
      only = Boolean(nameOrDef.only);
    }

    if (!testFn) {
      throw new Error(`Test "${name}" is missing a test function`);
    }

    if (ignore) {
      test.skip(name, testFn);
    } else if (only) {
      test.only(name, testFn, DEFAULT_TEST_TIMEOUT_MS);
    } else {
      test(name, testFn, DEFAULT_TEST_TIMEOUT_MS);
    }
  },

  async readTextFile(filePath: string | URL): Promise<string> {
    return await readFile(resolvePath(filePath), "utf-8");
  },

  async *readDir(
    dirPath: string | URL,
  ): AsyncGenerator<{ name: string; isFile: boolean; isDirectory: boolean; isSymlink: boolean }> {
    const entries = await readdir(resolvePath(dirPath), { withFileTypes: true });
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

const g = globalThis as Record<string, unknown>;
if (typeof g.Deno === "undefined") {
  g.Deno = denoBridge;
} else {
  g.Deno = { ...(g.Deno as Record<string, unknown>), ...denoBridge };
}
