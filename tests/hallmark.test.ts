import { test } from "node:test";
import { readdir, readFile } from "node:fs/promises";
import { assert, assertEquals } from "./assert.ts";

test("hallmark & anti-slop rules: CSS floor compliance", async () => {
  const css = await readFile(new URL("../src/style.css", import.meta.url), "utf-8");

  // Rule 4: overflow-x: clip on html and body
  assert(css.includes("overflow-x: clip"), "Must have overflow-x: clip");

  // Rule 6: focus-visible ring
  assert(css.includes(":focus-visible"), "Must have focus-visible styling");

  // Rule 7: prefers-reduced-motion fallback
  assert(
    css.includes("prefers-reduced-motion: reduce"),
    "Must have prefers-reduced-motion query",
  );

  // Rule 5: overflow-wrap on headings
  assert(
    css.includes("overflow-wrap: break-word"),
    "Headings must carry overflow-wrap: break-word",
  );

  // Rule 2: never transition: all
  assert(!css.includes("transition: all"), "Must never use transition: all");
});

test("anti-slop & architecture: React and animejs removal verified", async () => {
  const pkgStr = await readFile(new URL("../package.json", import.meta.url), "utf-8");
  const pkg = JSON.parse(pkgStr);

  const allDeps = {
    ...(pkg.dependencies || {}),
    ...(pkg.devDependencies || {}),
  };

  // React completely removed
  assertEquals(allDeps["react"], undefined);
  assertEquals(allDeps["react-dom"], undefined);
  assertEquals(allDeps["@types/react"], undefined);
  assertEquals(allDeps["@types/react-dom"], undefined);

  // animejs replaced with WAAPI / Svelte transitions
  assertEquals(allDeps["animejs"], undefined);

  // Svelte added
  assert(allDeps["svelte"] !== undefined, "Svelte must be present in dependencies");

  // tsconfig.json has no react-jsx
  const tsconfigStr = await readFile(new URL("../tsconfig.json", import.meta.url), "utf-8");
  assert(!tsconfigStr.includes("react-jsx"), "tsconfig.json must not specify react-jsx");
});

test("anti-slop & architecture: no TSX files in src/components", async () => {
  for (const entry of await readdir(new URL("../src/components", import.meta.url), { withFileTypes: true })) {
    assert(
      !entry.name.endsWith(".tsx"),
      `Found residual React TSX file: ${entry.name}`,
    );
    assert(
      entry.name.endsWith(".svelte") || entry.name.endsWith(".ts"),
      `Unexpected non-Svelte file in components: ${entry.name}`,
    );
  }
});

test("package standards: package.json has zero deno mentions in scripts & gitignore isolates local deno", async () => {
  const pkgStr = await readFile(new URL("../package.json", import.meta.url), "utf-8");
  const pkg = JSON.parse(pkgStr);

  for (const [scriptName, scriptCmd] of Object.entries(pkg.scripts || {})) {
    assert(
      !String(scriptCmd).includes("deno"),
      `package.json script "${scriptName}" must not call deno directly (found: "${scriptCmd}")`,
    );
  }

  const gitignoreStr = await readFile(new URL("../.gitignore", import.meta.url), "utf-8");
  assert(gitignoreStr.includes("deno.json"), ".gitignore must exclude deno.json to protect Cloudflare Pages & CI");
  assert(gitignoreStr.includes("deno.lock"), ".gitignore must exclude deno.lock to protect Cloudflare Pages & CI");

  const nodeVersionStr = await readFile(new URL("../.node-version", import.meta.url), "utf-8");
  assert(nodeVersionStr.trim().length > 0, ".node-version must exist to pin Node runtime for Cloudflare Pages");
});

function stripJsoncTrailingCommas(jsonc: string): string {
  let out = "";
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < jsonc.length; i++) {
    const ch = jsonc[i];
    if (inStr) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < jsonc.length && /\s/.test(jsonc[j])) j++;
      if (jsonc[j] === "}" || jsonc[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}

function recordSpecIntegrity(
  map: Map<string, string>,
  spec: string,
  integrity: string,
  sourceLabel: string,
  syncHint: string,
): void {
  assert(
    integrity.length > 0,
    `Missing integrity for ${spec} in ${sourceLabel}. ${syncHint}`,
  );
  const existing = map.get(spec);
  if (existing !== undefined) {
    assertEquals(
      integrity,
      existing,
      `Conflicting integrity values for ${spec} in ${sourceLabel}. ${syncHint}`,
    );
    return;
  }
  map.set(spec, integrity);
}

function splitBunPackageKey(key: string): string[] {
  const raw = key.split("/");
  const segments: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i].startsWith("@") && i + 1 < raw.length) {
      segments.push(`${raw[i]}/${raw[i + 1]}`);
      i++;
    } else {
      segments.push(raw[i]);
    }
  }
  return segments;
}

function resolveNpmEdge(
  npmPackages: Record<string, { version?: string; integrity?: string; dependencies?: Record<string, string> }>,
  fromPath: string,
  depName: string,
): { pathKey: string; version: string; integrity: string; dependencies?: Record<string, string> } | undefined {
  const parts = fromPath
    ? fromPath.split("node_modules/").filter(Boolean).map((s) => s.replace(/\/$/, ""))
    : [];
  for (let len = parts.length; len >= 0; len--) {
    const prefix = len > 0 ? `${parts.slice(0, len).map((p) => `node_modules/${p}`).join("/")}/` : "";
    const candidate = `${prefix}node_modules/${depName}`;
    const meta = npmPackages[candidate];
    if (meta?.version && meta?.integrity) {
      return {
        pathKey: candidate,
        version: meta.version,
        integrity: meta.integrity,
        dependencies: meta.dependencies,
      };
    }
  }
  return undefined;
}

function resolveBunEdge(
  bunPackages: Record<string, unknown[]>,
  fromKey: string,
  depName: string,
): { key: string; entry: unknown[] } | undefined {
  const segments = fromKey ? splitBunPackageKey(fromKey) : [];
  for (let len = segments.length; len >= 0; len--) {
    const candidate = len > 0 ? `${segments.slice(0, len).join("/")}/${depName}` : depName;
    const entry = bunPackages[candidate];
    if (entry) return { key: candidate, entry };
  }
  return undefined;
}

/**
 * Explicitly validated nested transitive deduplication exceptions produced by
 * `bun install --lockfile-only --save-text-lockfile --offline` when migrating
 * from `package-lock.json`. Any version or integrity change invalidates the
 * exception and fails CI.
 */
const EXPLICIT_NESTED_EDGE_EXCEPTIONS = [
  {
    npmPathKey: "node_modules/@puppeteer/browsers/node_modules/yargs-parser",
    fromBunKey: "@puppeteer/browsers/yargs",
    depName: "yargs-parser",
    npmSpec: "yargs-parser@22.0.1",
    npmIntegrity: "sha512-gkUDz4TQOR0uDZku22nSnyeaCEpfoKlTKLGH1T5dpNU25rDX185GjC0y2xupfLAX0V+cxwjAoqREmh9XWqv5vQ==",
    bunSpec: "yargs-parser@22.0.0",
    bunIntegrity: "sha512-rwu/ClNdSMpkSrUb+d6BRsSkLUq1fmfsY6TOpYzTwvwkg1/NRG85KBy3kq++A8LKQwX6lsu+aWad+2khvuXrqw==",
  },
] as const;

test("package standards: bun.lock stays in parity with package.json and package-lock.json", async () => {
  const pkg = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf-8"),
  ) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    overrides?: Record<string, string>;
  };
  const npmLock = JSON.parse(
    await readFile(new URL("../package-lock.json", import.meta.url), "utf-8"),
  ) as {
    packages?: Record<string, { version?: string; integrity?: string; dependencies?: Record<string, string> }>;
  };
  const bunLockRaw = await readFile(new URL("../bun.lock", import.meta.url), "utf-8");
  const bunLock = JSON.parse(stripJsoncTrailingCommas(bunLockRaw)) as {
    workspaces?: Record<
      string,
      {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
      }
    >;
    overrides?: Record<string, string>;
    packages?: Record<string, unknown[]>;
  };

  const syncHint = "Remove bun.lock first, then run: bun install --lockfile-only --save-text-lockfile --offline";
  const bunRoot = bunLock.workspaces?.[""] ?? {};
  const bunPackages = bunLock.packages ?? {};
  const depSections = [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ] as const;

  // 1. Root workspace dependency specs must match package.json exactly.
  for (const section of depSections) {
    const expected = Object.entries(pkg[section] ?? {}).sort(([a], [b]) => a.localeCompare(b));
    const actual = Object.entries(bunRoot[section] ?? {}).sort(([a], [b]) => a.localeCompare(b));
    assertEquals(
      actual,
      expected,
      `bun.lock root ${section} drifted from package.json. ${syncHint}`,
    );
  }

  // 2. Overrides must match package.json exactly.
  const expectedOverrides = Object.entries(pkg.overrides ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const actualOverrides = Object.entries(bunLock.overrides ?? {}).sort(([a], [b]) => a.localeCompare(b));
  assertEquals(
    actualOverrides,
    expectedOverrides,
    `bun.lock overrides drifted from package.json. ${syncHint}`,
  );

  // Build resolved maps from package-lock.json and bun.lock without letting duplicates overwrite conflicts.
  const npmPackages = npmLock.packages ?? {};
  const npmBySpec = new Map<string, string>();
  for (const [pathKey, meta] of Object.entries(npmPackages)) {
    if (pathKey === "" || !meta.version || !meta.integrity) continue;
    const parts = pathKey.split("node_modules/");
    const name = parts[parts.length - 1];
    recordSpecIntegrity(
      npmBySpec,
      `${name}@${meta.version}`,
      meta.integrity,
      `package-lock.json (${pathKey})`,
      syncHint,
    );
  }

  const bunBySpec = new Map<string, string>();
  for (const [key, entry] of Object.entries(bunPackages)) {
    if (!Array.isArray(entry) || entry.length < 4) {
      throw new Error(`Unexpected bun.lock package tuple for "${key}". ${syncHint}`);
    }
    const spec = String(entry[0]);
    const integrity = typeof entry[3] === "string" ? entry[3] : "";
    recordSpecIntegrity(bunBySpec, spec, integrity, `bun.lock (${key})`, syncHint);
  }

  // 3. Every direct dependency and override must resolve at the top-level bunLock.packages[name] key.
  const directNames = new Set<string>([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...Object.keys(pkg.overrides ?? {}),
  ]);
  for (const name of directNames) {
    const npmTop = npmPackages[`node_modules/${name}`];
    if (!npmTop?.version || !npmTop?.integrity) continue;
    const expectedSpec = `${name}@${npmTop.version}`;
    const bunTop = bunPackages[name];
    assert(
      Array.isArray(bunTop) && bunTop.length >= 4,
      `Top-level entry bun.lock packages["${name}"] is missing or malformed for ${expectedSpec}. ${syncHint}`,
    );
    assertEquals(
      String(bunTop[0]),
      expectedSpec,
      `Top-level spec mismatch for ${name} between package-lock.json and bun.lock. ${syncHint}`,
    );
    assertEquals(
      typeof bunTop[3] === "string" ? bunTop[3] : "",
      npmTop.integrity,
      `Top-level integrity mismatch for ${expectedSpec} between package-lock.json and bun.lock. ${syncHint}`,
    );
  }

  // 4. Every package in bun.lock must exist in package-lock.json with identical integrity.
  for (const [spec, bunIntegrity] of bunBySpec.entries()) {
    const npmIntegrity = npmBySpec.get(spec);
    assert(
      npmIntegrity !== undefined,
      `bun.lock contains ${spec} which is absent from package-lock.json. ${syncHint}`,
    );
    assertEquals(
      bunIntegrity,
      npmIntegrity,
      `Integrity mismatch for ${spec} between bun.lock and package-lock.json. ${syncHint}`,
    );
  }

  // 5. Every package-lock.json entry must exist in bun.lock with exact version + integrity
  //    unless covered by an explicitly pinned exception.
  const matchedPathExceptions = new Set<string>();
  for (const [pathKey, meta] of Object.entries(npmPackages)) {
    if (pathKey === "" || !meta.version || !meta.integrity) continue;
    const parts = pathKey.split("node_modules/");
    const name = parts[parts.length - 1];
    const spec = `${name}@${meta.version}`;
    const bunIntegrity = bunBySpec.get(spec);
    if (bunIntegrity !== undefined) {
      assertEquals(
        bunIntegrity,
        meta.integrity,
        `Integrity mismatch for ${spec} (${pathKey}) between package-lock.json and bun.lock. ${syncHint}`,
      );
      continue;
    }
    const exc = EXPLICIT_NESTED_EDGE_EXCEPTIONS.find(
      (e) =>
        e.npmPathKey === pathKey &&
        e.npmSpec === spec &&
        e.npmIntegrity === meta.integrity &&
        bunBySpec.get(e.bunSpec) === e.bunIntegrity,
    );
    assert(
      exc !== undefined,
      `package-lock.json entry ${spec} (${pathKey}) is missing from bun.lock. ${syncHint}`,
    );
    matchedPathExceptions.add(exc.npmPathKey);
  }

  // 6. Verify every reachable dependency edge resolves to the exact same version + integrity
  //    in both lockfiles (catching nested patch drift even when another branch holds the older copy).
  const matchedEdgeExceptions = new Set<string>();
  const visited = new Set<string>();
  const queue: Array<{ npmPath: string; bunKey: string; depName: string }> = [];
  for (const section of depSections) {
    for (const depName of Object.keys(bunRoot[section] ?? {})) {
      queue.push({ npmPath: "", bunKey: "", depName });
    }
  }
  while (queue.length > 0) {
    const { npmPath, bunKey, depName } = queue.shift()!;
    const npmRes = resolveNpmEdge(npmPackages, npmPath, depName);
    const bunRes = resolveBunEdge(bunPackages, bunKey, depName);
    if (!npmRes || !bunRes) {
      if (!npmRes && bunRes) continue;
      throw new Error(
        `Dependency edge ${bunKey || "<root>"} -> ${depName} does not resolve in both lockfiles. ${syncHint}`,
      );
    }
    const npmSpec = `${depName}@${npmRes.version}`;
    const bunSpec = String(bunRes.entry[0]);
    const bunIntegrity = typeof bunRes.entry[3] === "string" ? bunRes.entry[3] : "";
    if (npmSpec !== bunSpec || npmRes.integrity !== bunIntegrity) {
      const fromBunKey = bunKey || "<root>";
      const exc = EXPLICIT_NESTED_EDGE_EXCEPTIONS.find(
        (e) =>
          e.fromBunKey === fromBunKey &&
          e.depName === depName &&
          e.npmPathKey === npmRes.pathKey &&
          e.npmSpec === npmSpec &&
          e.npmIntegrity === npmRes.integrity &&
          e.bunSpec === bunSpec &&
          e.bunIntegrity === bunIntegrity,
      );
      assert(
        exc !== undefined,
        `Dependency edge ${fromBunKey} -> ${depName} drifted: npm=${npmSpec} (${npmRes.pathKey}) vs bun=${bunSpec} (${bunRes.key}). ${syncHint}`,
      );
      matchedEdgeExceptions.add(`${exc.fromBunKey}->${exc.depName}`);
    }

    const pairKey = `${npmRes.pathKey}=>${bunRes.key}`;
    if (visited.has(pairKey)) continue;
    visited.add(pairKey);

    const bunMeta = bunRes.entry[2] as { dependencies?: Record<string, string> } | undefined;
    const childDeps = new Set<string>([
      ...Object.keys(npmRes.dependencies ?? {}),
      ...Object.keys(bunMeta?.dependencies ?? {}),
    ]);
    for (const child of childDeps) {
      queue.push({ npmPath: npmRes.pathKey, bunKey: bunRes.key, depName: child });
    }
  }

  for (const exc of EXPLICIT_NESTED_EDGE_EXCEPTIONS) {
    assert(
      matchedPathExceptions.has(exc.npmPathKey) &&
        matchedEdgeExceptions.has(`${exc.fromBunKey}->${exc.depName}`),
      `Stale EXPLICIT_NESTED_EDGE_EXCEPTIONS entry for ${exc.fromBunKey} -> ${exc.depName}; remove it from tests/hallmark.test.ts.`,
    );
  }
});

test("ci standards: GitHub Actions workflows are resource-efficient and non-redundant", async () => {
  const ciYml = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf-8");
  const e2eYml = await readFile(new URL("../.github/workflows/e2e.yml", import.meta.url), "utf-8");
  const lhYml = await readFile(new URL("../.github/workflows/lighthouse.yml", import.meta.url), "utf-8");
  const safariYml = await readFile(new URL("../.github/workflows/safari.yml", import.meta.url), "utf-8");

  // Concurrency cancel-in-progress to avoid burning runner minutes on outdated pushes
  assert(ciYml.includes("cancel-in-progress: true"), "ci.yml must cancel in-progress runs");
  assert(e2eYml.includes("cancel-in-progress: true"), "e2e.yml must cancel in-progress runs");
  assert(lhYml.includes("cancel-in-progress: true"), "lighthouse.yml must cancel in-progress runs");
  assert(
    lhYml.includes("npm run lighthouse") && !lhYml.includes("lhci autorun"),
    "lighthouse.yml must run npm run lighthouse so both mobile and desktop profiles are audited"
  );
  assert(safariYml.includes("cancel-in-progress: true"), "safari.yml must cancel in-progress runs");

  // Valid Node 24/26-compatible official action pins (Node 20 @v4 actions are EOL/sunset)
  for (const [name, yml] of [
    ["ci.yml", ciYml],
    ["e2e.yml", e2eYml],
    ["lighthouse.yml", lhYml],
    ["safari.yml", safariYml],
  ]) {
    assert(yml.includes("actions/checkout@v7"), `${name} must use actions/checkout@v7`);
    assert(yml.includes("actions/setup-node@v7"), `${name} must use actions/setup-node@v7`);
    assert(yml.includes("persist-credentials: false"), `${name} must disable checkout credential persistence`);
    assert(!yml.includes("actions/checkout@v4"), `${name} must not use EOL Node 20 actions/checkout@v4`);
    assert(!yml.includes("actions/setup-node@v4"), `${name} must not use EOL Node 20 actions/setup-node@v4`);
    assert(!yml.includes("actions/cache@v4"), `${name} must not use EOL Node 20 actions/cache@v4`);
    assert(!yml.includes("actions/upload-artifact@v4"), `${name} must not use EOL Node 20 actions/upload-artifact@v4`);
  }
  const codeqlYml = await readFile(new URL("../.github/workflows/codeql.yml", import.meta.url), "utf-8");
  assert(codeqlYml.includes("actions/checkout@v7"), "codeql.yml must use actions/checkout@v7");
  assert(codeqlYml.includes("persist-credentials: false"), "codeql.yml must disable checkout credential persistence");
  assert(codeqlYml.includes("javascript-typescript"), "codeql.yml must scan javascript-typescript");
  assert(codeqlYml.includes("rust"), "codeql.yml must scan rust");
  assert(codeqlYml.includes("build-mode: none"), "codeql.yml must configure build-mode: none");
  assert(codeqlYml.includes("github/codeql-action/init@"), "codeql.yml must initialize CodeQL");
  assert(codeqlYml.includes("github/codeql-action/analyze@"), "codeql.yml must run CodeQL analysis");
  assert(ciYml.includes("actions/cache@v6"), "ci.yml must use actions/cache@v6");
  assert(e2eYml.includes("actions/cache@v6"), "e2e.yml must use actions/cache@v6");
  assert(e2eYml.includes("actions/upload-artifact@v7"), "e2e.yml must use actions/upload-artifact@v7");

  // Playwright matrix efficiency: scoped browser downloads rather than installing all 3 per job
  assert(
    e2eYml.includes("${{ matrix.browser }}"),
    "e2e.yml must only install the scoped browser required for each matrix project"
  );
  assert(
    e2eYml.includes("playwright-cache"),
    "e2e.yml must cache Playwright browsers across runs"
  );
  assert(
    ciYml.includes("package\\.json$"),
    "ci.yml must trigger Rust checks when package.json changes"
  );
  assert(
    /name:\s*e2e-dist[\s\S]*?retention-days:\s*30/.test(e2eYml),
    "e2e.yml must retain e2e-dist for 30 days to support failed job reruns"
  );
  assert(
    /name:\s*safari-dist[\s\S]*?retention-days:\s*30/.test(safariYml),
    "safari.yml must retain safari-dist for 30 days to support failed job reruns"
  );
  assert(
    /pull_request:\s*\r?\n\s*branches:\s*\[main\]\s*\r?\n\s*types:\s*\[[^\]]*\bedited\b[^\]]*\]/.test(safariYml),
    "safari.yml must trigger on pull_request edited events"
  );
  assert(
    safariYml.includes("GITHUB_GRAPHQL_URL") && safariYml.includes("hasNextPage"),
    "safari.yml must paginate PR commits via GraphQL beyond the 250-commit REST cap"
  );
  const ciSafariSh = await readFile(new URL("../scripts/ci-safari.sh", import.meta.url), "utf-8");
  assert(
    ciSafariSh.includes("json.loads") && !ciSafariSh.includes("tr '[:upper:],' '[:lower:] '"),
    "ci-safari.sh must parse PR_LABELS as JSON instead of splitting labels into words"
  );
});
