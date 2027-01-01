#!/usr/bin/env node
/**
 * scripts/test.mjs — Parallel Node 26 native `node:test` runner for CompressZ.
 *
 * Canonical CI runner (`npm test`). Local development prefers `bun test --parallel`
 * (configured via `bunfig.toml`). Both execute the exact same `node:test` suites
 * directly from source with zero shims and zero `.test-dist` build artifacts.
 */
import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));
const TEST_DIR = join(ROOT_DIR, "tests");
const LOADER_URL = pathToFileURL(join(ROOT_DIR, "scripts", "ts-loader.mjs")).href;

const entries = await readdir(TEST_DIR);
const testFiles = entries
  .filter((name) => name.endsWith(".test.ts"))
  .sort((a, b) => a.localeCompare(b))
  .map((name) => join(TEST_DIR, name));

if (testFiles.length === 0) {
  console.log("\nTest results: 0 passed, 0 failed (0ms).\n");
  process.exit(0);
}

const sequential = process.argv.includes("--sequential");
const concurrency = sequential
  ? 1
  : Math.min(Math.max(2, availableParallelism() - 1), 6, testFiles.length);

const args = [
  "--no-warnings=ExperimentalWarning",
  "--import",
  LOADER_URL,
  "--test",
  `--test-concurrency=${concurrency}`,
  "--test-timeout=15000",
  ...testFiles,
];

const res = spawnSync(process.execPath, args, {
  cwd: ROOT_DIR,
  stdio: "inherit",
});

if (res.error) {
  console.error(res.error);
  process.exit(1);
}
process.exit(res.status ?? 1);
