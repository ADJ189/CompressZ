#!/usr/bin/env node
/**
 * scripts/lighthouse.mjs — Runs Lighthouse CI for both mobile and desktop profiles.
 *
 * Automatically resolves Chrome/Chromium (system binary or Playwright's cached
 * Chromium on Fedora/Linux) and isolates XDG config/cache directories so headless
 * Chrome works cleanly in both local workstations and sandboxed environments.
 *
 * Usage:
 *   node scripts/lighthouse.mjs            # run mobile + desktop
 *   node scripts/lighthouse.mjs --mobile   # run mobile only
 *   node scripts/lighthouse.mjs --desktop  # run desktop only
 *   node scripts/lighthouse.mjs --runs=1   # override numberOfRuns
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));
const LHCI_BIN = join(ROOT_DIR, "node_modules", "@lhci", "cli", "src", "cli.js");

function findOnPath(binName) {
  const pathEntries = (process.env.PATH || "").split(":").filter(Boolean);
  for (const dir of pathEntries) {
    const candidate = join(dir, binName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function findPlaywrightChromium() {
  const cacheBase = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(cacheBase)) return null;

  let entries = [];
  try {
    entries = readdirSync(cacheBase, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^chromium-\d+$/.test(d.name))
      .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));
  } catch {
    return null;
  }

  for (const dir of entries) {
    const candidates = [
      join(cacheBase, dir.name, "chrome-linux64", "chrome"),
      join(cacheBase, dir.name, "chrome-linux", "chrome"),
      join(cacheBase, dir.name, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
      join(cacheBase, dir.name, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function resolveChromePath() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
    const found = findOnPath(name);
    if (found) return found;
  }
  for (const abs of [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/opt/google/chrome/chrome",
  ]) {
    if (existsSync(abs)) return abs;
  }
  return findPlaywrightChromium();
}

function summarizeLhrDir(dir, label) {
  if (!existsSync(dir)) return;
  const files = readdirSync(dir)
    .filter((f) => (/\.report\.json$/.test(f) || /^lhr-\d+\.json$/.test(f)))
    .sort();
  if (files.length === 0) return;

  const runs = files
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")))
    .filter((r) => r && r.categories);
  const avg = (fn) => {
    const vals = runs.map(fn).filter((v) => typeof v === "number" && Number.isFinite(v));
    if (vals.length === 0) return null;
    return vals.reduce((a, b) => a + b, 0) / vals.length;
  };
  const pct = (v) => (v == null ? "n/a" : `${Math.round(v * 100)}`);
  const ms = (v) => (v == null ? "n/a" : `${Math.round(v)}ms`);
  const cls = (v) => (v == null ? "n/a" : v.toFixed(3));

  const perf = avg((r) => r.categories?.performance?.score);
  const a11y = avg((r) => r.categories?.accessibility?.score);
  const bp = avg((r) => r.categories?.["best-practices"]?.score);
  const seo = avg((r) => r.categories?.seo?.score);
  const fcp = avg((r) => r.audits?.["first-contentful-paint"]?.numericValue);
  const lcp = avg((r) => r.audits?.["largest-contentful-paint"]?.numericValue);
  const tbt = avg((r) => r.audits?.["total-blocking-time"]?.numericValue);
  const clsVal = avg((r) => r.audits?.["cumulative-layout-shift"]?.numericValue);
  const si = avg((r) => r.audits?.["speed-index"]?.numericValue);

  console.log(
    `\n[${label}] ${runs.length} run(s) mean — Perf: ${pct(perf)} | A11y: ${pct(a11y)} | Best Practices: ${pct(bp)} | SEO: ${pct(seo)}`,
  );
  console.log(
    `[${label}] CWV mean — FCP: ${ms(fcp)} | LCP: ${ms(lcp)} | TBT: ${ms(tbt)} | CLS: ${cls(clsVal)} | SI: ${ms(si)}`,
  );
}

const args = process.argv.slice(2);
const wantMobile = args.includes("--mobile") || (!args.includes("--desktop"));
const wantDesktop = args.includes("--desktop") || (!args.includes("--mobile"));
const runsArg = args.find((a) => a.startsWith("--runs="));
const runsOverride = runsArg ? Number(runsArg.split("=")[1]) : null;
const isCi = Boolean(process.env.CI);

const profiles = [];
if (wantMobile) profiles.push({ name: "mobile", config: "lighthouserc.json" });
if (wantDesktop) profiles.push({ name: "desktop", config: "lighthouserc.desktop.json" });

const chromePath = resolveChromePath();
if (!chromePath) {
  console.error("ERROR: Could not find Chrome or Playwright Chromium binary. Set CHROME_PATH or install a browser.");
  process.exit(1);
}
console.log(`Using Chrome binary: ${chromePath}`);

const distIndex = join(ROOT_DIR, "dist", "index.html");
if (!existsSync(distIndex)) {
  console.log("dist/ not found; running `npm run build` first...");
  const buildRes = spawnSync("npm", ["run", "build"], { cwd: ROOT_DIR, stdio: "inherit" });
  if (buildRes.status !== 0) process.exit(buildRes.status || 1);
}

const xdgTemp = mkdtempSync(join(tmpdir(), "compressz-lhci-"));
const xdgConfig = join(xdgTemp, "config");
const xdgCache = join(xdgTemp, "cache");
mkdirSync(xdgConfig, { recursive: true });
mkdirSync(xdgCache, { recursive: true });

let exitCode = 0;

try {
  for (const profile of profiles) {
    console.log(`\n=== Running Lighthouse (${profile.name}) with ${profile.config} ===`);
    const outDir = resolve(ROOT_DIR, ".lighthouseci", profile.name);
    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });

    const lhciArgs = [LHCI_BIN, "autorun", `--config=${join(ROOT_DIR, profile.config)}`];
    if (runsOverride && Number.isFinite(runsOverride) && runsOverride > 0) {
      lhciArgs.push(`--collect.numberOfRuns=${runsOverride}`);
    }
    if (!isCi || args.includes("--local")) {
      lhciArgs.push("--upload.target=filesystem", `--upload.outputDir=${outDir}`);
    }

    const res = spawnSync(process.execPath, lhciArgs, {
      cwd: ROOT_DIR,
      stdio: "inherit",
      env: {
        ...process.env,
        CHROME_PATH: chromePath,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_CACHE_HOME: xdgCache,
      },
    });

    summarizeLhrDir(isCi && !args.includes("--local") ? join(ROOT_DIR, ".lighthouseci") : outDir, profile.name);

    if (res.status !== 0) {
      exitCode = res.status || 1;
    }
  }
} finally {
  rmSync(xdgTemp, { recursive: true, force: true });
}

process.exit(exitCode);
