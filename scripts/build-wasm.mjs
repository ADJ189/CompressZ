#!/usr/bin/env node
/**
 * Compiles all Rust/WASM workspace crates (`crates/*`) to `public/wasm/*.wasm`
 * (baseline + `+simd128` variants) using the installed Rust toolchain.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CRATES_DIR = join(ROOT, "crates");
const MANIFEST = join(CRATES_DIR, "Cargo.toml");
const OUT_DIR = join(ROOT, "public", "wasm");

const CRATES = [
  { pkg: "compressz-imaging", wasmName: "compressz_imaging", simd: true, gzip: false },
  { pkg: "compressz-core", wasmName: "compressz_core", simd: true, gzip: false },
  { pkg: "compressz-crypto", wasmName: "compressz_crypto", simd: true, gzip: false },
  { pkg: "compressz-codecs", wasmName: "compressz_codecs", simd: true, gzip: false },
  { pkg: "compressz-av1", wasmName: "compressz_av1", simd: true, gzip: true },
  { pkg: "compressz-office", wasmName: "compressz_office", simd: false, gzip: true },
  { pkg: "compressz-ai-classify", wasmName: "compressz_ai_classify", simd: true, gzip: true },
  { pkg: "compressz-ai-ocr", wasmName: "compressz_ai_ocr", simd: true, gzip: true },
  { pkg: "compressz-ai-vision", wasmName: "compressz_ai_vision", simd: true, gzip: true },
];
const MAX_WASM_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_WASM_ASSET_BYTES = 24 * 1024 * 1024;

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
    const msvcInc = join(msvcVerDir, "include");
    if (existsSync(join(linkDir, "link.exe"))) {
      env.PATH = `${linkDir};${env.PATH || ""}`;
      const libParts = [msvcLib];
      const incParts = [msvcInc];
      const wkLibBase = "C:\\Program Files (x86)\\Windows Kits\\10\\Lib";
      if (existsSync(wkLibBase)) {
        const sdkVersions = readdirSync(wkLibBase).filter((d) => /^\d+\./.test(d)).sort().reverse();
        if (sdkVersions.length > 0) {
          libParts.push(join(wkLibBase, sdkVersions[0], "um", "x64"));
          libParts.push(join(wkLibBase, sdkVersions[0], "ucrt", "x64"));
        }
      }
      const wkIncBase = "C:\\Program Files (x86)\\Windows Kits\\10\\Include";
      if (existsSync(wkIncBase)) {
        const sdkVersions = readdirSync(wkIncBase).filter((d) => /^\d+\./.test(d)).sort().reverse();
        if (sdkVersions.length > 0) {
          incParts.push(join(wkIncBase, sdkVersions[0], "ucrt"));
          incParts.push(join(wkIncBase, sdkVersions[0], "um"));
          incParts.push(join(wkIncBase, sdkVersions[0], "shared"));
        }
      }
      env.LIB = [env.LIB, ...libParts].filter(Boolean).join(";");
      env.INCLUDE = [env.INCLUDE, ...incParts].filter(Boolean).join(";");
    }
  }
  return env;
}

const baseEnv = resolveWindowsMsvcEnv(process.env);
mkdirSync(OUT_DIR, { recursive: true });

if (process.argv.includes("--test")) {
  let hasNextest = false;
  try {
    execFileSync(cargoBin, ["nextest", "--version"], {
      cwd: ROOT,
      stdio: "ignore",
      env: baseEnv,
    });
    hasNextest = true;
  } catch {
    hasNextest = false;
  }

  execFileSync(
    cargoBin,
    hasNextest
      ? ["nextest", "run", "--manifest-path", MANIFEST, "--workspace"]
      : ["test", "--manifest-path", MANIFEST, "--workspace"],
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

const stagedOutputs = [];

function buildVariant(simd) {
  const activeCrates = CRATES.filter((c) => !simd || c.simd);
  const targetDir = simd ? join(CRATES_DIR, "target-simd") : join(CRATES_DIR, "target");
  const env = { ...baseEnv };
  if (simd) {
    env.RUSTFLAGS = [env.RUSTFLAGS, "-C target-feature=+simd128"].filter(Boolean).join(" ");
  }

  const buildSubgroup = (subCrates) => {
    if (subCrates.length === 0) return;
    const pkgArgs = subCrates.flatMap((c) => ["-p", c.pkg]);
    execFileSync(
      cargoBin,
      [
        "build",
        "--manifest-path",
        MANIFEST,
        ...pkgArgs,
        "--target",
        "wasm32-unknown-unknown",
        "--target-dir",
        targetDir,
        "--release",
      ],
      { cwd: ROOT, stdio: "inherit", env },
    );
  };

  // Build pure no-import crates independently from typst/candle/rten/rav1e crates so
  // Cargo workspace feature unification never injects `__wbindgen_*` imports
  // into `compressz_codecs.wasm` or `compressz_imaging.wasm`.
  buildSubgroup(activeCrates.filter((c) => !c.pkg.startsWith("compressz-ai-") && c.pkg !== "compressz-office" && c.pkg !== "compressz-av1"));
  buildSubgroup(activeCrates.filter((c) => c.pkg.startsWith("compressz-ai-") || c.pkg === "compressz-office" || c.pkg === "compressz-av1"));

  for (const { wasmName, gzip } of activeCrates) {
    const builtWasm = join(targetDir, "wasm32-unknown-unknown", "release", `${wasmName}.wasm`);
    const rawBuf = readFileSync(builtWasm);
    if (rawBuf.byteLength > MAX_WASM_UNCOMPRESSED_BYTES) {
      throw new Error(
        `[build:wasm] ${wasmName}.wasm raw size is ${(rawBuf.byteLength / (1024 * 1024)).toFixed(2)} MiB, exceeding the 64 MiB browser loader ceiling.`,
      );
    }
    const suffix = simd ? "_simd.wasm" : ".wasm";
    // Note: `verifiedWasm.ts` versions every `.wasm`/`.wasm.gz` fetch with `?v=<sha256>`
    // so `/wasm/*.wasm.gz` can be served with `immutable` caching in `public/_headers`.
    const fileName = gzip ? `${wasmName}${suffix}.gz` : `${wasmName}${suffix}`;
    const outWasm = join(OUT_DIR, fileName);
    const outBuf = gzip ? gzipSync(rawBuf, { level: 9 }) : rawBuf;
    const bytes = outBuf.byteLength;
    if (bytes >= MAX_WASM_ASSET_BYTES) {
      throw new Error(
        `[build:wasm] ${fileName} is ${(bytes / (1024 * 1024)).toFixed(2)} MiB, exceeding the 24 MiB Cloudflare Pages safety ceiling.`,
      );
    }
    const sha256Hex = createHash("sha256").update(outBuf).digest("hex");
    const rawSha256Hex = gzip ? createHash("sha256").update(rawBuf).digest("hex") : null;
    stagedOutputs.push({ outWasm, fileName, outBuf, sha256Hex, rawSha256Hex, bytes });
  }
}

buildVariant(false);
buildVariant(true);

const checksumEntries = [];
const rawChecksumEntries = [];
for (const { outWasm, fileName, outBuf, sha256Hex, rawSha256Hex, bytes } of stagedOutputs) {
  writeFileSync(outWasm, outBuf);
  checksumEntries.push([`/wasm/${fileName}`, sha256Hex]);
  if (rawSha256Hex) {
    rawChecksumEntries.push([`/wasm/${fileName}`, rawSha256Hex]);
  }
  console.log(`[build:wasm] Wrote ${outWasm} (${(bytes / 1024).toFixed(1)} KiB, sha256:${sha256Hex.slice(0, 12)}…)`);
}

const checksumsPath = join(ROOT, "src", "lib", "wasm", "wasmChecksums.ts");
const checksumLines = checksumEntries
  .sort((a, b) => a[0].localeCompare(b[0]))
  .map(([url, hex]) => `  ${JSON.stringify(url)}: ${JSON.stringify(hex)},`)
  .join("\n");
const rawChecksumLines = rawChecksumEntries
  .sort((a, b) => a[0].localeCompare(b[0]))
  .map(([url, hex]) => `  ${JSON.stringify(url)}: ${JSON.stringify(hex)},`)
  .join("\n");
writeFileSync(
  checksumsPath,
  `// Auto-generated by scripts/build-wasm.mjs — do not edit manually.\nexport const WASM_SHA256 = {\n${checksumLines}\n} as const;\n\nexport type TrustedWasmUrl = keyof typeof WASM_SHA256;\n\nexport const WASM_RAW_SHA256: Partial<Record<TrustedWasmUrl, string>> = {\n${rawChecksumLines}\n};\n`,
  "utf8",
);
console.log(`[build:wasm] Wrote ${checksumsPath}`);
