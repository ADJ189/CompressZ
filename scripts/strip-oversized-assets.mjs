#!/usr/bin/env node
// strip-oversized-assets.mjs
//
// Cloudflare Pages rejects any single deployed file over 25MiB
// ("Pages only supports files up to 25 MiB in size"). Vite statically
// bundles onnxruntime-web's threaded+SIMD+asyncify WASM binary
// (ort-wasm-simd-threaded.asyncify-*.wasm, ~26MB) into dist/assets purely
// because it's referenced via `new URL(..., import.meta.url)` somewhere in
// onnxruntime-web's loader — regardless of whether that specific backend
// variant is ever actually selected at runtime.
//
// aiEngine.ts sets `env.backends.onnx.wasm.wasmPaths` to load onnxruntime-web's
// WASM binaries from a CDN instead of a local path, so this bundled local
// copy is always dead weight. Delete anything over the limit (with a safety
// margin) from the build output so a future dependency bump that produces a
// different/larger asset fails loudly in CI instead of silently breaking
// deployment — and so this script isn't hardcoded to one specific filename.
//
// Run automatically as part of `npm run build` (see package.json).

import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// `new URL(...).pathname` yields "/C:/..." on Windows, which fs then treats as
// an invalid root and silently skips every oversized asset. fileURLToPath is
// the platform-correct conversion.
const DIST_ASSETS_DIR = fileURLToPath(new URL("../dist/assets", import.meta.url));
const DIST_WASM_DIR = fileURLToPath(new URL("../dist/wasm", import.meta.url));
const CLOUDFLARE_PAGES_LIMIT = 25 * 1024 * 1024; // 25 MiB, Cloudflare Pages' hard per-file cap
const SAFETY_MARGIN = 1 * 1024 * 1024; // strip anything within 1MiB of the cap too
const THRESHOLD = CLOUDFLARE_PAGES_LIMIT - SAFETY_MARGIN;

// Only CDN-backed optional bundles may be pruned from dist/assets.
const DISPOSABLE_ASSET_PATTERN = /^ort-wasm/;

async function main() {
  let removed = 0;

  try {
    const assetEntries = await readdir(DIST_ASSETS_DIR);
    for (const name of assetEntries) {
      const path = join(DIST_ASSETS_DIR, name);
      const st = await stat(path);
      if (!st.isFile() || st.size <= THRESHOLD) continue;

      const mb = (st.size / (1024 * 1024)).toFixed(1);
      if (!DISPOSABLE_ASSET_PATTERN.test(name)) {
        throw new Error(
          `[strip-oversized-assets] Required asset dist/assets/${name} (${mb}MiB) exceeds Cloudflare Pages' 25MiB per-file limit.`,
        );
      }
      console.log(
        `[strip-oversized-assets] Removing ${name} (${mb}MiB — exceeds Cloudflare Pages' 25MiB per-file limit)`,
      );
      await unlink(path);
      removed++;
    }
  } catch (err) {
    if ((err && typeof err === "object" && "code" in err && err.code === "ENOENT")) {
      console.warn(
        `[strip-oversized-assets] ${DIST_ASSETS_DIR} not found, skipping (did the build produce no assets?)`,
      );
    } else {
      throw err;
    }
  }

  try {
    const wasmEntries = await readdir(DIST_WASM_DIR);
    for (const name of wasmEntries) {
      const path = join(DIST_WASM_DIR, name);
      const st = await stat(path);
      if (!st.isFile() || st.size <= THRESHOLD) continue;

      const mb = (st.size / (1024 * 1024)).toFixed(1);
      throw new Error(
        `[strip-oversized-assets] Required WASM asset dist/wasm/${name} (${mb}MiB) exceeds Cloudflare Pages' 25MiB per-file limit.`,
      );
    }
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      console.warn(
        `[strip-oversized-assets] ${DIST_WASM_DIR} not found, skipping.`,
      );
    } else {
      throw err;
    }
  }

  if (removed === 0) {
    console.log(
      "[strip-oversized-assets] No oversized assets found — nothing to strip.",
    );
  } else {
    console.log(
      `[strip-oversized-assets] Stripped ${removed} file(s). Make sure any code referencing them (e.g. aiEngine.ts's onnxruntime wasmPaths) loads them from a CDN instead of a local path.`,
    );
  }
}

main().catch((err) => {
  console.error("[strip-oversized-assets] Failed:", err);
  process.exit(1);
});
