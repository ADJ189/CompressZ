#!/usr/bin/env node
/**
 * Compiles all Rust/WASM workspace crates (`crates/*`) to `public/wasm/*.wasm`
 * (baseline + `+simd128` variants) using the installed Rust toolchain.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CRATES_DIR = join(ROOT, "crates");
const MANIFEST = join(CRATES_DIR, "Cargo.toml");
const OUT_DIR = join(ROOT, "public", "wasm");

const CRATES = [
  { pkg: "compressz-imaging", wasmName: "compressz_imaging" },
  { pkg: "compressz-core", wasmName: "compressz_core" },
  { pkg: "compressz-crypto", wasmName: "compressz_crypto" },
  { pkg: "compressz-codecs", wasmName: "compressz_codecs" },
];

const cargoCandidates = [
  join(homedir(), ".cargo", "bin", process.platform === "win32" ? "cargo.exe" : "cargo"),
  "cargo",
];
const cargoBin = cargoCandidates.find((p) => p === "cargo" || existsSync(p)) ?? "cargo";

/**
 * On Windows, Cargo build-scripts (e.g. `crc32fast`) compile for the MSVC host target
 * and need `link.exe` + Windows SDK libs even when cross-compiling to `wasm32-unknown-unknown`.
 */
function resolveWindowsMsvcEnv(baseEnv) {
  if (process.platform !== "win32") return baseEnv;
  const env = { ...baseEnv };
  const vsRoots = [
    "C:\\Program Files\\Microsoft Visual Studio\\2022\\Community\\VC\\Tools\\MSVC",
    "C:\\Program Files\\Microsoft Visual Studio\\2022\\BuildTools\\VC\\Tools\\MSVC",
    "C:\\Program Files (x86)\\Microsoft Visual Studio\\2022\\BuildTools\\VC\\Tools\\MSVC",
  ];
  let msvcVerDir = "";
  for (const root of vsRoots) {
    if (!existsSync(root)) continue;
    const versions = readdirSync(root).sort().reverse();
    if (versions.length > 0) {
      msvcVerDir = join(root, versions[0]);
      break;
    }
  }
  if (msvcVerDir) {
    const linkDir = join(msvcVerDir, "bin", "Hostx64", "x64");
    const msvcLib = join(msvcVerDir, "lib", "x64");
    if (existsSync(join(linkDir, "link.exe"))) {
      env.PATH = `${linkDir};${env.PATH || ""}`;
      const libParts = [msvcLib];
      const wkBase = "C:\\Program Files (x86)\\Windows Kits\\10\\Lib";
      if (existsSync(wkBase)) {
        const sdkVersions = readdirSync(wkBase).filter((d) => /^\d+\./.test(d)).sort().reverse();
        if (sdkVersions.length > 0) {
          libParts.push(join(wkBase, sdkVersions[0], "um", "x64"));
          libParts.push(join(wkBase, sdkVersions[0], "ucrt", "x64"));
        }
      }
      env.LIB = [env.LIB, ...libParts].filter(Boolean).join(";");
    }
  }
  return env;
}

const baseEnv = resolveWindowsMsvcEnv(process.env);
mkdirSync(OUT_DIR, { recursive: true });

if (process.argv.includes("--test")) {
  execFileSync(
    cargoBin,
    ["test", "--manifest-path", MANIFEST, "--workspace"],
    { cwd: ROOT, stdio: "inherit", env: baseEnv },
  );
  execFileSync(
    cargoBin,
    [
      "clippy",
      "--manifest-path",
      MANIFEST,
      "--workspace",
      "--target",
      "wasm32-unknown-unknown",
      "--",
      "-D",
      "warnings",
    ],
    { cwd: ROOT, stdio: "inherit", env: baseEnv },
  );
  process.exit(0);
}

function buildVariant(simd) {
  const targetDir = simd ? join(CRATES_DIR, "target-simd") : join(CRATES_DIR, "target");
  const env = { ...baseEnv };
  if (simd) {
    env.RUSTFLAGS = [env.RUSTFLAGS, "-C target-feature=+simd128"].filter(Boolean).join(" ");
  }

  execFileSync(
    cargoBin,
    [
      "build",
      "--manifest-path",
      MANIFEST,
      "--workspace",
      "--target",
      "wasm32-unknown-unknown",
      "--target-dir",
      targetDir,
      "--release",
    ],
    { cwd: ROOT, stdio: "inherit", env },
  );

  for (const { wasmName } of CRATES) {
    const builtWasm = join(targetDir, "wasm32-unknown-unknown", "release", `${wasmName}.wasm`);
    const suffix = simd ? "_simd.wasm" : ".wasm";
    const outWasm = join(OUT_DIR, `${wasmName}${suffix}`);
    copyFileSync(builtWasm, outWasm);
    const bytes = statSync(outWasm).size;
    console.log(`[build:wasm] Wrote ${outWasm} (${(bytes / 1024).toFixed(1)} KiB)`);
  }
}

buildVariant(false);
buildVariant(true);
