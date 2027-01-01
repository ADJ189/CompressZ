import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AI_MODEL_CACHE_NAME,
  ENGINE_CACHE_NAME,
  clearAllEngineCaches,
  getAssetCacheCatalog,
  precacheAssets,
  subscribeAssetCacheTask,
} from "../src/lib/assetCache.ts";
import { supportsWasmSimd } from "../src/lib/browserProfile.ts";
import { TESS_LANGS as OCR_TESS_LANGS } from "../src/lib/ocrEngines.ts";
import { TESS_LANGS, getTesseractTrainedDataUrl } from "../src/lib/tesseractUrls.ts";
import { WASM_SHA256 } from "../src/lib/wasm/wasmChecksums.ts";
import { getTrustedWasmVersionedUrl } from "../src/lib/wasm/verifiedWasm.ts";

interface FakeCacheEntry {
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string;
}

function createFakeCacheStorage(opts?: { deleteResult?: boolean; throwOnDelete?: boolean }) {
  const buckets = new Map<string, Map<string, FakeCacheEntry>>();
  const ensure = (name: string) => {
    let b = buckets.get(name);
    if (!b) {
      b = new Map();
      buckets.set(name, b);
    }
    return b;
  };
  const storage = {
    async has(name: string) {
      return buckets.has(name);
    },
    async open(name: string) {
      const b = ensure(name);
      return {
        async match(key: string) {
          const entry = b.get(key);
          if (!entry) return undefined;
          return new Response(entry.bytes, {
            status: 200,
            headers: { "content-type": entry.contentType },
          });
        },
        async put(key: string, res: Response) {
          const ab = await res.arrayBuffer();
          b.set(key, {
            bytes: new Uint8Array(ab) as Uint8Array<ArrayBuffer>,
            contentType: res.headers.get("content-type") || "application/octet-stream",
          });
        },
        async delete(key: string) {
          return b.delete(key);
        },
      };
    },
    async delete(name: string) {
      if (opts?.throwOnDelete) throw new Error("delete failed");
      if (opts?.deleteResult === false) return false;
      return buckets.delete(name);
    },
  };
  return { buckets, ensure, storage };
}

test("assetCache: shares TESS_LANGS URL with ocrEngines and uses correct versioned WASM paths", () => {
  assert.deepStrictEqual(TESS_LANGS, OCR_TESS_LANGS);
  const catalog = getAssetCacheCatalog({ ocrLang: "eng" });
  const ocr = catalog.find((c) => c.id === "ocr-tesseract")!;
  assert.ok(ocr.entries.some((e) => e.url === getTesseractTrainedDataUrl("eng")), "Catalog must use the shared Tesseract traineddata URL");
  assert.ok(!ocr.entries.some((e) => e.url.includes("4.0.0_fast")), "Catalog must not hardcode 4.0.0_fast");

  const wasm = catalog.find((c) => c.id === "core-wasm")!;
  const byLabel = new Map(wasm.entries.map((e) => [e.label, e]));
  for (const label of ["Imaging WASM", "Core WASM", "Crypto WASM", "Codecs WASM"]) {
    const entry = byLabel.get(label)!;
    assert.ok(entry.wasmBaseUrl && entry.wasmBaseUrl.endsWith(".wasm"), `${label} must use .wasm`);
    assert.ok(!entry.wasmBaseUrl!.endsWith(".gz"), `${label} must not use .wasm.gz`);
    assert.deepStrictEqual(entry.url, getTrustedWasmVersionedUrl(entry.wasmBaseUrl!));
    assert.ok(entry.verified, `${label} must be marked verified`);
    assert.ok(Boolean(WASM_SHA256[entry.wasmBaseUrl!]), `${label} base URL must exist in WASM_SHA256`);
  }
  const aiOcr = byLabel.get("AI OCR WASM")!;
  assert.ok(aiOcr.wasmBaseUrl!.endsWith(".wasm.gz"), "AI OCR WASM must stay .wasm.gz");
  assert.deepStrictEqual(aiOcr.url, getTrustedWasmVersionedUrl(aiOcr.wasmBaseUrl!));

  if (supportsWasmSimd()) {
    const pairs: Array<[string, string]> = [
      ["Imaging WASM", "/wasm/compressz_imaging.wasm"],
      ["Core WASM", "/wasm/compressz_core.wasm"],
      ["Crypto WASM", "/wasm/compressz_crypto.wasm"],
      ["Codecs WASM", "/wasm/compressz_codecs.wasm"],
      ["AI OCR WASM", "/wasm/compressz_ai_ocr.wasm.gz"],
    ];
    for (const [label, baseline] of pairs) {
      const fb = byLabel.get(`${label} (baseline fallback)`);
      assert.ok(Boolean(fb), `Expected baseline fallback entry for ${label} when SIMD is supported`);
      assert.deepStrictEqual(fb!.wasmBaseUrl, baseline);
      assert.deepStrictEqual(fb!.url, getTrustedWasmVersionedUrl(baseline as keyof typeof WASM_SHA256));
      assert.ok(Boolean(WASM_SHA256[fb!.wasmBaseUrl!]), `Baseline fallback for ${label} must exist in WASM_SHA256`);
    }
  }
});

test("assetCache: precacheAssets reports cancelled state without counting abort as failure", async () => {
  const origCaches = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const origFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const fake = createFakeCacheStorage();
  const ac = new AbortController();
  const events: Array<{ pct: number; label: string }> = [];
  let fetchCalls = 0;

  Object.defineProperty(globalThis, "caches", {
    value: fake.storage,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "fetch", {
    value: async () => {
      fetchCalls++;
      ac.abort();
      throw new DOMException("Aborted", "AbortError");
    },
    configurable: true,
    writable: true,
  });

  try {
    const summary = await precacheAssets(["ocr-tesseract"], {
      ocrLang: "eng",
      signal: ac.signal,
      onProgress: (pct, label) => events.push({ pct, label }),
    });
    assert.deepStrictEqual(summary.cancelled, true);
    assert.deepStrictEqual(summary.failed, 0);
    assert.deepStrictEqual(fetchCalls, 1);
    const last = events[events.length - 1];
    assert.ok(last.pct < 100, `Cancelled progress must be < 100, got ${last.pct}`);
    assert.ok(last.label.startsWith("Cancelled"), `Expected Cancelled message, got "${last.label}"`);
  } finally {
    if (origCaches) Object.defineProperty(globalThis, "caches", origCaches);
    else delete (globalThis as { caches?: unknown }).caches;
    if (origFetch) Object.defineProperty(globalThis, "fetch", origFetch);
    else delete (globalThis as { fetch?: unknown }).fetch;
  }
});

test("assetCache: forceRedownload never overwrites a valid pinned entry with mismatched bytes", async () => {
  const origCaches = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const origFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const fake = createFakeCacheStorage();
  const catalog = getAssetCacheCatalog({ ocrLang: "eng" });
  const pinnedEntry = catalog
    .find((c) => c.id === "pdf-docs")!
    .entries.find((e) => e.verified)!;
  const goodBytes = new TextEncoder().encode("known-good-cached-bytes");
  fake.ensure(ENGINE_CACHE_NAME).set(pinnedEntry.url, {
    bytes: goodBytes,
    contentType: "application/octet-stream",
  });

  Object.defineProperty(globalThis, "caches", {
    value: fake.storage,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "fetch", {
    value: async () => new Response(new TextEncoder().encode("tampered-response"), { status: 200 }),
    configurable: true,
    writable: true,
  });

  try {
    const summary = await precacheAssets(["pdf-docs"], { forceRedownload: true });
    assert.ok(summary.failed > 0, "Tampered responses must be counted as failed");
    assert.deepStrictEqual(summary.succeeded, 0);
    const stored = fake.ensure(ENGINE_CACHE_NAME).get(pinnedEntry.url)!;
    assert.deepStrictEqual(new TextDecoder().decode(stored.bytes), "known-good-cached-bytes");
  } finally {
    if (origCaches) Object.defineProperty(globalThis, "caches", origCaches);
    else delete (globalThis as { caches?: unknown }).caches;
    if (origFetch) Object.defineProperty(globalThis, "fetch", origFetch);
    else delete (globalThis as { fetch?: unknown }).fetch;
  }
});

test("assetCache: clearAllEngineCaches only clears ENGINE_CACHE_NAME and reports failures", async () => {
  const origCaches = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const fake = createFakeCacheStorage();
  fake.ensure(ENGINE_CACHE_NAME).set("/x", { bytes: new Uint8Array([1]), contentType: "application/octet-stream" });
  fake.ensure(AI_MODEL_CACHE_NAME).set("/model", { bytes: new Uint8Array([2]), contentType: "application/octet-stream" });
  fake.ensure("transformers-cache").set("/legacy", { bytes: new Uint8Array([3]), contentType: "application/octet-stream" });

  Object.defineProperty(globalThis, "caches", {
    value: fake.storage,
    configurable: true,
    writable: true,
  });

  try {
    const cleared = await clearAllEngineCaches();
    assert.deepStrictEqual(cleared.ok, true);
    assert.deepStrictEqual(cleared.removedCaches, [ENGINE_CACHE_NAME]);
    assert.deepStrictEqual(cleared.failedCaches, []);
    assert.deepStrictEqual(fake.buckets.has(AI_MODEL_CACHE_NAME), true);
    assert.deepStrictEqual(fake.buckets.has("transformers-cache"), true);

    // Already-absent bucket is a successful no-op
    const absent = await clearAllEngineCaches();
    assert.deepStrictEqual(absent.ok, true);
    assert.deepStrictEqual(absent.removedCaches, []);
    assert.deepStrictEqual(absent.failedCaches, []);

    // Delete error returns ok: false
    const failing = createFakeCacheStorage({ throwOnDelete: true });
    failing.ensure(ENGINE_CACHE_NAME).set("/x", { bytes: new Uint8Array([1]), contentType: "application/octet-stream" });
    Object.defineProperty(globalThis, "caches", {
      value: failing.storage,
      configurable: true,
      writable: true,
    });
    const failedRes = await clearAllEngineCaches();
    assert.deepStrictEqual(failedRes.ok, false);
    assert.deepStrictEqual(failedRes.failedCaches, [ENGINE_CACHE_NAME]);
  } finally {
    if (origCaches) Object.defineProperty(globalThis, "caches", origCaches);
    else delete (globalThis as { caches?: unknown }).caches;
  }
});

test("assetCache: clearAllEngineCaches broadcasts clear event and peer tabs refresh inventory", async () => {
  const origCaches = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const origBC = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  const channels = new Map<string, Set<FakeBroadcastChannel>>();

  class FakeBroadcastChannel {
    name: string;
    private listeners = new Set<(event: { data: unknown }) => void>();
    constructor(name: string) {
      this.name = name;
      let set = channels.get(name);
      if (!set) {
        set = new Set();
        channels.set(name, set);
      }
      set.add(this);
    }
    addEventListener(type: string, fn: (event: { data: unknown }) => void) {
      if (type === "message") this.listeners.add(fn);
    }
    postMessage(data: unknown) {
      for (const peer of channels.get(this.name) ?? []) {
        if (peer === this) continue;
        for (const fn of peer.listeners) fn({ data });
      }
    }
    close() {
      channels.get(this.name)?.delete(this);
      this.listeners.clear();
    }
  }

  Object.defineProperty(globalThis, "BroadcastChannel", {
    value: FakeBroadcastChannel,
    configurable: true,
    writable: true,
  });

  const fake = createFakeCacheStorage();
  fake.ensure(ENGINE_CACHE_NAME).set("/x", { bytes: new Uint8Array([1]), contentType: "application/octet-stream" });
  Object.defineProperty(globalThis, "caches", {
    value: fake.storage,
    configurable: true,
    writable: true,
  });

  const seenVersions: number[] = [];
  const seenMsgs: string[] = [];
  const unsub = subscribeAssetCacheTask((snap) => {
    seenVersions.push(snap.inventoryVersion);
    seenMsgs.push(snap.statusMsg);
  });

  try {
    const startVer = seenVersions[seenVersions.length - 1];

    // Simulated clear from another tab bumps inventoryVersion and reports message
    const peer = new FakeBroadcastChannel("compressz-engine-cache");
    peer.postMessage({ type: "cleared" });
    peer.close();
    assert.ok(seenVersions[seenVersions.length - 1] > startVer, "Remote clear must bump inventoryVersion");
    assert.ok(seenMsgs[seenMsgs.length - 1].includes("another tab"), `Expected cross-tab clear status message, got "${seenMsgs[seenMsgs.length - 1]}"`);

    // Local clear bumps inventoryVersion and notifies peer channel
    const receivedByPeer: unknown[] = [];
    const listenerPeer = new FakeBroadcastChannel("compressz-engine-cache");
    listenerPeer.addEventListener("message", (ev) => receivedByPeer.push(ev.data));
    const beforeLocal = seenVersions[seenVersions.length - 1];
    await clearAllEngineCaches();
    assert.ok(seenVersions[seenVersions.length - 1] > beforeLocal, "Local clear must bump inventoryVersion");
    assert.deepStrictEqual(receivedByPeer, [{ type: "cleared" }]);
    listenerPeer.close();
  } finally {
    unsub();
    if (origCaches) Object.defineProperty(globalThis, "caches", origCaches);
    else delete (globalThis as { caches?: unknown }).caches;
    if (origBC) Object.defineProperty(globalThis, "BroadcastChannel", origBC);
    else delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
  }
});
