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

interface WorkflowStep {
  uses?: string;
  run?: string;
}

/** Extract per-job steps (uses & run blocks, skipping YAML comments) from a GitHub Actions workflow. */
function parseWorkflowJobs(yml: string): Map<string, WorkflowStep[]> {
  const jobs = new Map<string, WorkflowStep[]>();
  const lines = yml.split(/\r?\n/);
  let inJobs = false;
  let currentJob: string | null = null;
  let inSteps = false;
  let currentStep: WorkflowStep | null = null;
  let runIndent = -1;

  for (const raw of lines) {
    if (runIndent >= 0) {
      const indent = raw.search(/\S/);
      if (indent > runIndent || raw.trim() === "") {
        currentStep!.run = `${currentStep!.run}\n${raw.slice(Math.min(runIndent + 2, raw.length))}`;
        continue;
      }
      runIndent = -1;
    }

    const code = raw.replace(/\s+#.*$/, "").replace(/^#.*$/, "");
    if (!code.trim()) continue;
    const indent = code.search(/\S/);

    if (indent === 0) {
      inJobs = code.trim() === "jobs:";
      currentJob = null;
      inSteps = false;
      currentStep = null;
      continue;
    }
    if (!inJobs) continue;

    if (indent === 2 && /^[A-Za-z0-9_-]+:$/.test(code.trim())) {
      currentJob = code.trim().slice(0, -1);
      jobs.set(currentJob, []);
      inSteps = false;
      currentStep = null;
      continue;
    }
    if (!currentJob) continue;

    if (indent === 4 && code.trim() === "steps:") {
      inSteps = true;
      currentStep = null;
      continue;
    }
    if (!inSteps) continue;

    const trimmed = code.trim();
    if (trimmed.startsWith("- ")) {
      currentStep = {};
      jobs.get(currentJob)!.push(currentStep);
      const rest = trimmed.slice(2).trim();
      if (rest.startsWith("uses:")) {
        currentStep.uses = rest.slice(5).trim().replace(/^["']|["']$/g, "");
      } else if (rest.startsWith("run:")) {
        const rhs = rest.slice(4).trim();
        if (rhs === "|" || rhs === "|-" || rhs === ">" || rhs === ">-") {
          currentStep.run = "";
          runIndent = indent;
        } else {
          currentStep.run = rhs;
        }
      }
    } else if (currentStep) {
      if (trimmed.startsWith("uses:")) {
        currentStep.uses = trimmed.slice(5).trim().replace(/^["']|["']$/g, "");
      } else if (trimmed.startsWith("run:")) {
        const rhs = trimmed.slice(4).trim();
        if (rhs === "|" || rhs === "|-" || rhs === ">" || rhs === ">-") {
          currentStep.run = "";
          runIndent = indent;
        } else {
          currentStep.run = rhs;
        }
      }
    }
  }
  return jobs;
}

Deno.test("ci standards: GitHub Actions workflows are resource-efficient and non-redundant", async () => {
  const ciYml = await Deno.readTextFile(new URL("../.github/workflows/ci.yml", import.meta.url));
  const e2eYml = await Deno.readTextFile(new URL("../.github/workflows/e2e.yml", import.meta.url));
  const lhYml = await Deno.readTextFile(new URL("../.github/workflows/lighthouse.yml", import.meta.url));
  const safariYml = await Deno.readTextFile(new URL("../.github/workflows/safari.yml", import.meta.url));

  // Concurrency cancel-in-progress to avoid burning runner minutes on outdated pushes
  assert(ciYml.includes("cancel-in-progress: true"), "ci.yml must cancel in-progress runs");
  assert(e2eYml.includes("cancel-in-progress: true"), "e2e.yml must cancel in-progress runs");
  assert(lhYml.includes("cancel-in-progress: true"), "lighthouse.yml must cancel in-progress runs");
  assert(safariYml.includes("cancel-in-progress: true"), "safari.yml must cancel in-progress runs");

  // Valid official Node 24-compatible action pins inspected per job step (no masking across jobs)
  for (const [name, yml] of [
    ["ci.yml", ciYml],
    ["e2e.yml", e2eYml],
    ["lighthouse.yml", lhYml],
    ["safari.yml", safariYml],
  ]) {
    const jobs = parseWorkflowJobs(yml);
    assert(jobs.size > 0, `${name} must declare at least one job`);
    for (const [jobId, steps] of jobs) {
      const checkoutSteps = steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
      const nodeSteps = steps.filter((s) => s.uses?.startsWith("actions/setup-node@"));
      assert(checkoutSteps.length > 0, `${name} job "${jobId}" must include actions/checkout`);
      assert(nodeSteps.length > 0, `${name} job "${jobId}" must include actions/setup-node`);
      for (const s of checkoutSteps) {
        assert(s.uses === "actions/checkout@v7", `${name} job "${jobId}" must use actions/checkout@v7 (got ${s.uses})`);
      }
      for (const s of nodeSteps) {
        assert(
          s.uses === "actions/setup-node@v7",
          `${name} job "${jobId}" must use actions/setup-node@v7 (got ${s.uses})`,
        );
      }
    }
  }
  assert(e2eYml.includes("actions/cache@v6"), "e2e.yml must use actions/cache@v6");
  assert(e2eYml.includes("actions/upload-artifact@v7"), "e2e.yml must use actions/upload-artifact@v7");

  const safariJobs = parseWorkflowJobs(safariYml);
  const allSafariSteps = [...safariJobs.values()].flat();
  const safariCaches = allSafariSteps.filter((s) => s.uses?.startsWith("actions/cache@"));
  const safariUploads = allSafariSteps.filter((s) => s.uses?.startsWith("actions/upload-artifact@"));
  const safariDownloads = allSafariSteps.filter((s) => s.uses?.startsWith("actions/download-artifact@"));
  assert(safariCaches.length > 0, "safari.yml must cache Appium dependencies with actions/cache@v6");
  assert(safariUploads.length >= 2, "safari.yml must upload dist and test artifacts via actions/upload-artifact@v7");
  assert(safariDownloads.length >= 1, "safari.yml must download dist in the macOS job");
  for (const s of safariCaches) {
    assert(s.uses === "actions/cache@v6", `safari.yml cache step must use actions/cache@v6 (got ${s.uses})`);
  }
  for (const s of safariUploads) {
    assert(
      s.uses === "actions/upload-artifact@v7",
      `safari.yml upload step must use actions/upload-artifact@v7 (got ${s.uses})`,
    );
  }
  for (const s of safariDownloads) {
    assert(
      s.uses === "actions/download-artifact@v8",
      `safari.yml download step must use actions/download-artifact@v8 (got ${s.uses})`,
    );
  }

  // Pure Safari workflow must stay on-demand and never duplicate Playwright WebKit runs on macOS
  assert(safariYml.includes("workflow_dispatch:"), "safari.yml must support manual workflow_dispatch");
  const desktopSteps = safariJobs.get("safari-macos") ?? [];
  const stripShellComments = (script: string) =>
    script
      .split(/\r?\n/)
      .map((line) => line.replace(/(^|\s)#.*$/, "").trim())
      .filter(Boolean);
  assert(
    desktopSteps.some((s) =>
      s.run ? stripShellComments(s.run).some((line) => /\bsafaridriver\b/.test(line) && /--port\b/.test(line)) : false,
    ),
    "safari.yml safari-macos job must execute a run step starting safaridriver",
  );
  for (const [jobId, steps] of safariJobs) {
    for (const s of steps) {
      assert(
        !s.uses || !/playwright/i.test(s.uses),
        `safari.yml job "${jobId}" must not use Playwright actions (found ${s.uses})`,
      );
      if (s.run) {
        for (const line of stripShellComments(s.run)) {
          assert(
            !/\bplaywright\b|test:e2e/i.test(line),
            `safari.yml job "${jobId}" must not invoke Playwright in run step (found "${line}")`,
          );
        }
      }
    }
  }

  // Playwright matrix efficiency: scoped browser downloads rather than installing all 3 per job
  assert(
    e2eYml.includes("${{ matrix.browser }}"),
    "e2e.yml must only install the scoped browser required for each matrix project"
  );
  assert(
    e2eYml.includes("playwright-cache"),
    "e2e.yml must cache Playwright browsers across runs"
  );

  // Safari macOS runners: Apple Silicon only, ordered macos-latest -> lower versions, no Intel runners
  assert(
    !/macos-[^"'\s]*-intel/i.test(safariYml),
    "safari.yml must not use Intel macOS runners",
  );
  assert(
    safariYml.includes('default: "macos-latest"') &&
      safariYml.includes("inputs.runner || 'macos-latest'"),
    "safari.yml must default primary safari-macos job to macos-latest",
  );
  const latestIdx = safariYml.indexOf("- macos-latest");
  const m26Idx = safariYml.indexOf("- macos-26");
  const m15Idx = safariYml.indexOf("- macos-15");
  assert(
    latestIdx >= 0 && m26Idx > latestIdx && m15Idx > m26Idx,
    "safari.yml runner options must be ordered macos-latest -> macos-26 -> macos-15",
  );
  assert(
    safariJobs.has("safari-macos-fallback"),
    "safari.yml must define safari-macos-fallback for lower macOS version fallback",
  );
  assert(
    safariYml.includes("needs.safari-macos.outputs.started != 'true'"),
    "safari.yml fallback job must only trigger when primary safari-macos failed before starting",
  );
  assert(
    safariYml.includes("appium-xcuitest-${{ runner.os }}-${{ runner.arch }}-"),
    "safari.yml Appium cache key must include runner.arch",
  );
});
