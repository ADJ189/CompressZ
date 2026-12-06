#!/usr/bin/env node
/**
 * Compiles `crates/compressz-imaging` to `public/wasm/compressz_imaging.wasm`
 * using the installed Rust toolchain (`~/.cargo/bin` + `PATH`).
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CRATE_DIR = join(ROOT, "crates", "compressz-imaging");
const OUT_DIR = join(ROOT, "public", "wasm");
const OUT_WASM = join(OUT_DIR, "compressz_imaging.wasm");

const cargoCandidates = [
  join(homedir(), ".cargo", "bin", process.platform === "win32" ? "cargo.exe" : "cargo"),
  "cargo",
];
const cargoBin = cargoCandidates.find((p) => p === "cargo" || existsSync(p)) ?? "cargo";

execFileSync(
  cargoBin,
  ["build", "--manifest-path", join(CRATE_DIR, "Cargo.toml"), "--target", "wasm32-unknown-unknown", "--release"],
  { cwd: ROOT, stdio: "inherit" },
);

const builtWasm = join(CRATE_DIR, "target", "wasm32-unknown-unknown", "release", "compressz_imaging.wasm");
mkdirSync(OUT_DIR, { recursive: true });
copyFileSync(builtWasm, OUT_WASM);
const bytes = statSync(OUT_WASM).size;
console.log(`[build:wasm] Wrote ${OUT_WASM} (${(bytes / 1024).toFixed(1)} KiB)`);
