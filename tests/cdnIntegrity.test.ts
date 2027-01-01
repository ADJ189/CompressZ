/**
 * cdnIntegrity.test.ts — The CDN supply chain must stay pinned.
 *
 * `AGENTS.md` allows heavyweight engines to be lazy-loaded from jsDelivr and
 * esm.sh, but a version-pinned URL only says *which* bytes we asked for. These
 * tests keep the integrity layer honest:
 *
 *  - every pin is an https, immutably versioned URL with a base64 SHA-256
 *  - the assets we actually execute (mammoth UMD, Tesseract UMD, 7z WASM,
 *    QPDF WASM) all have pins
 *  - a digest mismatch throws instead of returning bytes
 *  - `applyScriptSri()` refuses to boot an unpinned `<script>`
 *  - no source file injects a CDN `<script>` without going through it
 *  - no loader references a floating tag (`@latest`, `@next`)
 */
import { test } from "node:test";
import { readdir, readFile } from "node:fs/promises";
import { assert } from "./assert.ts";
import {
  CDN_ASSET_PINS,
  applyScriptSri,
  bytesToBase64,
  cdnSri,
  fetchVerifiedCdnBytes,
  sha256Base64,
  type CdnAssetPin,
} from "../src/lib/cdnIntegrity.ts";

const SRC_DIR = new URL("../src/", import.meta.url);

const BASE64_SHA256 = /^[A-Za-z0-9+/]{43}=$/;
const PINNED_VERSION_HOSTS = new Set(["cdn.jsdelivr.net", "esm.sh"]);

test("cdn integrity: every pin is immutable, versioned and well-formed", () => {
  const urls = Object.keys(CDN_ASSET_PINS);
  assert(urls.length > 0, "expected at least one pinned CDN asset");

  for (const url of urls) {
    const pin = CDN_ASSET_PINS[url];
    const parsed = new URL(url);
    assert(parsed.protocol === "https:", `${url} must be https`);
    assert(
      PINNED_VERSION_HOSTS.has(parsed.hostname),
      `${url} is pinned on an unexpected host ${parsed.hostname}`,
    );
    // `/npm/<pkg>@<semver>/…` or `/<pkg>@<semver>/…` — a floating tag such as
    // `@latest` would make the pin stale by design and is rejected here.
    assert(
      /@\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\//.test(parsed.pathname),
      `${url} must reference an exact published version`,
    );
    assert(
      !/@(latest|next|beta|canary)\//.test(parsed.pathname),
      `${url} must not use a floating dist-tag`,
    );
    assert(
      BASE64_SHA256.test(pin.sha256),
      `${url} sha256 must be base64-encoded SHA-256, got "${pin.sha256}"`,
    );
    assert(pin.bytes > 0, `${url} must record an expected byte length`);
    assert(pin.label.length > 0, `${url} must have a human label`);
  }
});

test("cdn integrity: executed CDN assets are all pinned", async () => {
  const required = [
    // Classic <script> UMD bundles (SRI enforced by the browser)
    "https://cdn.jsdelivr.net/npm/mammoth@1.11.0/mammoth.browser.min.js",
    "https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js",
    "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js",
    // Worker scripts & WASM binaries fetched and verified before blob execution
    "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js",
    "https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0/tesseract-core-simd-lstm.wasm.js",
    "https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0/tesseract-core-lstm.wasm.js",
    "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.4.168/build/pdf.worker.mjs",
    "https://cdn.jsdelivr.net/npm/7z-wasm@1.2.0/7zz.wasm",
    "https://cdn.jsdelivr.net/npm/@neslinesli93/qpdf-wasm@0.3.0/dist/qpdf.wasm",
    "https://cdn.jsdelivr.net/npm/zxing-wasm@2.2.2/dist/full/zxing_full.wasm",
  ];
  for (const url of required) {
    assert(CDN_ASSET_PINS[url], `missing integrity pin for ${url}`);
    assert(cdnSri(url)?.startsWith("sha256-"), `cdnSri() must return an SRI token for ${url}`);
  }
});

test("cdn integrity: base64 encoder matches known vectors", async () => {
  assert(bytesToBase64(new Uint8Array([])) === "", "empty input encodes to empty string");
  assert(
    bytesToBase64(new TextEncoder().encode("abc")) === "YWJj",
    "abc must encode to YWJj",
  );
  assert(
    bytesToBase64(new TextEncoder().encode("ab")) === "YWI=",
    "two-byte padding must be correct",
  );
  assert(
    bytesToBase64(new TextEncoder().encode("a")) === "YQ==",
    "one-byte padding must be correct",
  );
  // SHA-256("abc"), FIPS 180-4 test vector.
  assert(
    (await sha256Base64(new TextEncoder().encode("abc"))) ===
      "ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=",
    "sha256Base64 must match the FIPS 180-4 vector",
  );
});

test("cdn integrity: verified fetch returns matching bytes and throws on mismatch", async () => {
  const payload = new TextEncoder().encode("verified bytes");
  const digest = await sha256Base64(payload);
  const pin: CdnAssetPin = {
    sha256: digest,
    bytes: payload.byteLength,
    label: "test asset",
  };
  const url = "https://cdn.jsdelivr.net/npm/test-fixture@1.0.0/asset.bin";

  const okFetch = (async () => new Response(payload)) as unknown as typeof fetch;
  const good = await fetchVerifiedCdnBytes(url, {
    fetchImpl: okFetch,
    useCache: false,
    pin,
  });
  assert(good.byteLength === payload.byteLength, "verified fetch must return the bytes");
  assert(good[0] === payload[0], "verified fetch must return the original payload");

  const tampered = new TextEncoder().encode("tampered bytes");
  const badFetch = (async () => new Response(tampered)) as unknown as typeof fetch;
  let threw: unknown = null;
  try {
    await fetchVerifiedCdnBytes(url, { fetchImpl: badFetch, useCache: false, pin });
  } catch (err) {
    threw = err;
  }
  assert(threw instanceof Error, "a digest mismatch must throw");
  assert(
    /integrity check/i.test((threw as Error).message),
    "the mismatch error must name the integrity failure",
  );

  // An unpinned URL must never be fetched at all.
  let called = false;
  const spyFetch = (async () => {
    called = true;
    return new Response(payload);
  }) as unknown as typeof fetch;
  let unpinnedThrew = false;
  try {
    await fetchVerifiedCdnBytes("https://cdn.jsdelivr.net/npm/unknown@1.0.0/x.js", {
      fetchImpl: spyFetch,
      useCache: false,
    });
  } catch {
    unpinnedThrew = true;
  }
  assert(unpinnedThrew, "unpinned assets must be refused");
  assert(!called, "unpinned assets must not be downloaded");
});

test("cdn integrity: applyScriptSri pins and refuses unpinned scripts", async () => {
  const pinned = { integrity: "", crossOrigin: null as string | null };
  applyScriptSri(pinned, "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js");
  assert(pinned.integrity.startsWith("sha256-"), "integrity attribute must be set");
  assert(pinned.crossOrigin === "anonymous", "crossOrigin must be anonymous for SRI+CORS");

  const unpinned = { integrity: "", crossOrigin: null as string | null };
  let threw = false;
  try {
    applyScriptSri(unpinned, "https://cdn.jsdelivr.net/npm/some-lib@9.9.9/index.js");
  } catch {
    threw = true;
  }
  assert(threw, "unpinned scripts must be refused");
  assert(unpinned.integrity === "", "refused scripts must not be mutated");
});

async function walk(dir: URL): Promise<URL[]> {
  const out: URL[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      out.push(...(await walk(new URL(`${entry.name}/`, dir))));
    } else if (/\.(ts|svelte)$/.test(entry.name)) {
      out.push(new URL(entry.name, dir));
    }
  }
  return out;
}

test("cdn integrity: CDN <script> injection always goes through applyScriptSri", async () => {
  const offenders: string[] = [];
  const floating: string[] = [];

  for (const url of await walk(SRC_DIR)) {
    const text = await readFile(url, "utf-8");
    if (text.includes('createElement("script")') && !text.includes("applyScriptSri(")) {
      offenders.push(url.pathname);
    }
    if (/cdn\.jsdelivr\.net[^"'`]*@(latest|next)\b/.test(text)) {
      floating.push(url.pathname);
    }
  }

  assert(
    offenders.length === 0,
    `classic <script> loaders must call applyScriptSri(): ${offenders.join(", ")}`,
  );
  assert(
    floating.length === 0,
    `CDN URLs must not use floating dist-tags: ${floating.join(", ")}`,
  );
});

test("cdn integrity: engine binaries are fetched through the verifying loader", async () => {
  const mustVerify = [
    "src/lib/sevenZipWorker.ts",
    "src/lib/qpdfWasm.ts",
    "src/lib/qpdfWorker.ts",
  ];
  for (const rel of mustVerify) {
    const text = await readFile(new URL(`../${rel}`, import.meta.url), "utf-8");
    assert(
      text.includes("fetchVerifiedCdnBytes("),
      `${rel} must fetch its WebAssembly binary through fetchVerifiedCdnBytes()`,
    );
  }
});
