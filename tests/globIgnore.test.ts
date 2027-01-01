import { test } from "node:test";
import { readFileSync, existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
function parseSemver(version: string): [number, number, number] {
  const clean = version.split("-")[0] ?? "0.0.0";
  const parts = clean.split(".").map((n) => Number.parseInt(n, 10) || 0);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

function isAtLeast1406(version: string): boolean {
  const [maj, min, pat] = parseSemver(version);
  if (maj !== 14) return maj > 14;
  if (min !== 0) return min > 0;
  return pat >= 6;
}

function lockfileHasGlob(): boolean {
  const lock = JSON.parse(readFileSync(resolve(process.cwd(), "package-lock.json"), "utf8")) as {
    packages?: Record<string, { version?: string }>;
  };
  return Object.keys(lock.packages ?? {}).some(
    (pkgPath) => pkgPath === "node_modules/glob" || pkgPath.endsWith("/node_modules/glob"),
  );
}

test("security (GHSA-c6wh-w8c3-cv3g): package-lock.json contains no vulnerable glob <= 14.0.5", async () => {
  const lockRaw = await readFile(new URL("../package-lock.json", import.meta.url), "utf-8");
  const lock = JSON.parse(lockRaw) as {
    packages?: Record<string, { version?: string }>;
  };
  const packages = lock.packages ?? {};
  const globEntries = Object.entries(packages).filter(
    ([pkgPath]) => pkgPath === "node_modules/glob" || pkgPath.endsWith("/node_modules/glob"),
  );

  for (const [pkgPath, meta] of globEntries) {
    const version = meta.version ?? "0.0.0";
    assert.ok(
      isAtLeast1406(version),
      `${pkgPath} resolved to vulnerable glob@${version}; expected >= 14.0.6`,
    );
  }
});

const globEntryPath = resolve(process.cwd(), "node_modules/glob/dist/esm/index.js");

test("security (GHSA-c6wh-w8c3-cv3g): absolute ignore excludes files when root/cwd contains braces", async () => {
    if (!existsSync(globEntryPath)) {
      // Only permit absence when `glob` is genuinely not in package-lock.json;
      // if the lockfile declares `glob`, fail loudly instead of silently skipping.
      assert.ok(
        !lockfileHasGlob(),
        "package-lock.json includes glob, but node_modules/glob/dist/esm/index.js is missing",
      );
      return;
    }
    const globMod = (await import(
      pathToFileURL(globEntryPath).href
    )) as {
      globSync: (
        pattern: string | string[],
        options?: {
          cwd?: string;
          root?: string;
          nodir?: boolean;
          ignore?: string[];
        },
      ) => string[];
    };

    const braceRoot = await mkdtemp(join(tmpdir(), "cz-glob-{a,b}-"));
    try {
      await writeFile(join(braceRoot, "keep.txt"), "keep", "utf8");
      await writeFile(join(braceRoot, "other.txt"), "other", "utf8");
      await writeFile(join(braceRoot, "secret.txt"), "secret", "utf8");
      await mkdir(join(braceRoot, "nested"), { recursive: true });
      await writeFile(join(braceRoot, "nested", "public.txt"), "public", "utf8");
      await mkdir(join(braceRoot, "ignored"), { recursive: true });
      await writeFile(join(braceRoot, "ignored", "token.txt"), "token", "utf8");

      const results = globMod
        .globSync("**/*", {
          cwd: braceRoot,
          root: braceRoot,
          nodir: true,
          ignore: ["/secret.txt", "/ignored/**"],
        })
        .map((p) => p.replace(/\\/g, "/"))
        .sort((a, b) => a.localeCompare(b));

      assert.deepStrictEqual(results, ["keep.txt", "nested/public.txt", "other.txt"]);

      // Verify normal brace pattern matching remains intact alongside absolute ignore.
      const bracePatternResults = globMod
        .globSync("{keep,secret}.txt", {
          cwd: braceRoot,
          root: braceRoot,
          nodir: true,
          ignore: ["/secret.txt"],
        })
        .map((p) => p.replace(/\\/g, "/"))
        .sort((a, b) => a.localeCompare(b));

      assert.deepStrictEqual(bracePatternResults, ["keep.txt"]);
    } finally {
      await rm(braceRoot, { recursive: true, force: true });
    }
});
