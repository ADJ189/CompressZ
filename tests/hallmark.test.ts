import { assert, assertEquals } from "./assert.ts";

Deno.test("hallmark & anti-slop rules: CSS floor compliance", async () => {
  const css = await Deno.readTextFile(new URL("../src/style.css", import.meta.url));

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

Deno.test("anti-slop & architecture: React and animejs removal verified", async () => {
  const pkgStr = await Deno.readTextFile(new URL("../package.json", import.meta.url));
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
  const tsconfigStr = await Deno.readTextFile(new URL("../tsconfig.json", import.meta.url));
  assert(!tsconfigStr.includes("react-jsx"), "tsconfig.json must not specify react-jsx");
});

Deno.test("anti-slop & architecture: no TSX files in src/components", async () => {
  for await (const entry of Deno.readDir(new URL("../src/components", import.meta.url))) {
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

Deno.test("package standards: package.json has zero deno mentions in scripts & gitignore isolates local deno", async () => {
  const pkgStr = await Deno.readTextFile(new URL("../package.json", import.meta.url));
  const pkg = JSON.parse(pkgStr);

  for (const [scriptName, scriptCmd] of Object.entries(pkg.scripts || {})) {
    assert(
      !String(scriptCmd).includes("deno"),
      `package.json script "${scriptName}" must not call deno directly (found: "${scriptCmd}")`,
    );
  }

  const gitignoreStr = await Deno.readTextFile(new URL("../.gitignore", import.meta.url));
  assert(gitignoreStr.includes("deno.json"), ".gitignore must exclude deno.json to protect Cloudflare Pages & CI");
  assert(gitignoreStr.includes("deno.lock"), ".gitignore must exclude deno.lock to protect Cloudflare Pages & CI");

  const nodeVersionStr = await Deno.readTextFile(new URL("../.node-version", import.meta.url));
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

function majorMinor(version: string): string {
  const m = /^(\d+\.\d+)/.exec(version);
  return m ? m[1] : version;
}

Deno.test("package standards: bun.lock stays in parity with package.json and package-lock.json", async () => {
  const pkg = JSON.parse(
    await Deno.readTextFile(new URL("../package.json", import.meta.url)),
  ) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    overrides?: Record<string, string>;
  };
  const npmLock = JSON.parse(
    await Deno.readTextFile(new URL("../package-lock.json", import.meta.url)),
  ) as {
    packages?: Record<string, { version?: string; integrity?: string }>;
  };
  const bunLockRaw = await Deno.readTextFile(new URL("../bun.lock", import.meta.url));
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

  const syncHint = "Run: bun install --lockfile-only --save-text-lockfile --offline";
  const bunRoot = bunLock.workspaces?.[""] ?? {};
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

  // Build resolved maps from package-lock.json and bun.lock.
  const npmPackages = npmLock.packages ?? {};
  const npmBySpec = new Map<string, string>();
  for (const [pathKey, meta] of Object.entries(npmPackages)) {
    if (pathKey === "" || !meta.version || !meta.integrity) continue;
    const parts = pathKey.split("node_modules/");
    const name = parts[parts.length - 1];
    npmBySpec.set(`${name}@${meta.version}`, meta.integrity);
  }

  const bunBySpec = new Map<string, string>();
  const bunByNameMajorMinor = new Set<string>();
  for (const [key, entry] of Object.entries(bunLock.packages ?? {})) {
    if (!Array.isArray(entry) || entry.length < 4) {
      throw new Error(`Unexpected bun.lock package tuple for "${key}". ${syncHint}`);
    }
    const spec = String(entry[0]);
    const integrity = String(entry[3]);
    bunBySpec.set(spec, integrity);
    const at = spec.lastIndexOf("@");
    if (at > 0) {
      bunByNameMajorMinor.add(`${spec.slice(0, at)}@${majorMinor(spec.slice(at + 1))}`);
    }
  }

  // 3. Every direct dependency and override must resolve to the exact same version + integrity.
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
    const spec = `${name}@${npmTop.version}`;
    const bunIntegrity = bunBySpec.get(spec);
    assert(
      bunIntegrity === npmTop.integrity,
      `Direct/override package ${spec} mismatch between package-lock.json and bun.lock. ${syncHint}`,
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

  // 5. Every package-lock.json entry must have a matching spec (or transitive major.minor dedup) in bun.lock.
  for (const [pathKey, meta] of Object.entries(npmPackages)) {
    if (pathKey === "" || !meta.version || !meta.integrity) continue;
    const parts = pathKey.split("node_modules/");
    const name = parts[parts.length - 1];
    const spec = `${name}@${meta.version}`;
    const isNestedTransitive = parts.length > 2;
    const hasExact = bunBySpec.has(spec);
    const hasNestedDedup =
      isNestedTransitive && bunByNameMajorMinor.has(`${name}@${majorMinor(meta.version)}`);
    assert(
      hasExact || hasNestedDedup,
      `package-lock.json entry ${spec} (${pathKey}) is missing from bun.lock. ${syncHint}`,
    );
  }
});

Deno.test("ci standards: GitHub Actions workflows are resource-efficient and non-redundant", async () => {
  const ciYml = await Deno.readTextFile(new URL("../.github/workflows/ci.yml", import.meta.url));
  const e2eYml = await Deno.readTextFile(new URL("../.github/workflows/e2e.yml", import.meta.url));
  const lhYml = await Deno.readTextFile(new URL("../.github/workflows/lighthouse.yml", import.meta.url));
  const safariYml = await Deno.readTextFile(new URL("../.github/workflows/safari.yml", import.meta.url));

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
  const codeqlYml = await Deno.readTextFile(new URL("../.github/workflows/codeql.yml", import.meta.url));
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
  const ciSafariSh = await Deno.readTextFile(new URL("../scripts/ci-safari.sh", import.meta.url));
  assert(
    ciSafariSh.includes("json.loads") && !ciSafariSh.includes("tr '[:upper:],' '[:lower:] '"),
    "ci-safari.sh must parse PR_LABELS as JSON instead of splitting labels into words"
  );
});
