import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { AI_MODEL_MANIFEST, buildPinnedHfUrl, isPinnedHfAssetUrl } from "../src/lib/ai/modelManifest.ts";
import {
  AI_MODEL_CACHE_NAME,
  clearAiModelCache,
  computeSha256Hex,
  fetchVerifiedModelFile,
} from "../src/lib/ai/verifiedModelFetch.ts";
import { createWasmShimImports, instantiateVerifiedWasm } from "../src/lib/wasm/verifiedWasm.ts";
import { WASM_RAW_SHA256, type TrustedWasmUrl } from "../src/lib/wasm/wasmChecksums.ts";

test("modelManifest pins every Hugging Face asset to a 40-char commit SHA and SHA-256", () => {
  const keys = Object.keys(AI_MODEL_MANIFEST);
  assert.ok(keys.length >= 10, `expected >= 10 model specs, got ${keys.length}`);

  for (const key of keys) {
    const spec = AI_MODEL_MANIFEST[key as keyof typeof AI_MODEL_MANIFEST];
    assert.match(spec.revision, /^[0-9a-f]{40}$/, `${key} revision must be 40-char hex SHA`);
    assert.ok(spec.files.length > 0, `${key} must declare files`);
    for (const f of spec.files) {
      assert.match(f.sha256, /^[0-9a-f]{64}$/, `${key}/${f.path} sha256 must be 64-char hex`);
      assert.ok(!f.path.endsWith(".bin") && !f.path.endsWith(".pkl"), `${key}/${f.path} must never use pickle weights`);
      assert.ok(f.bytes > 0 && f.bytes <= f.maxBytes, `${key}/${f.path} byte bounds invalid`);
      const url = `https://huggingface.co/${spec.repo}/resolve/${spec.revision}/${f.path}`;
      assert.deepStrictEqual(isPinnedHfAssetUrl(url), true, `URL must pass pinning check: ${url}`);
    }
  }

  assert.deepStrictEqual(isPinnedHfAssetUrl("https://huggingface.co/google/vit-base-patch16-224/resolve/main/model.safetensors"), false);
  assert.deepStrictEqual(isPinnedHfAssetUrl("https://huggingface.co/google/vit-base-patch16-224/resolve/1234/model.safetensors"), false);
});

test("verifiedModelFetch verifies SHA-256 on download and cache hit, rejecting tampered bytes", async () => {
  const payload = new TextEncoder().encode('{"ok":true,"v":1}');
  const goodDigest = await computeSha256Hex(payload.buffer);
  const specFile = {
    repo: "onnx-community/mobilenet_v2_1.0_224",
    revision: "c5903ea5f5bb219f02c85a778af0fedf14f502d8",
    path: "config.json",
    bytes: payload.byteLength,
    maxBytes: payload.byteLength + 1024,
    sha256: goodDigest,
  };

  // Tampered network response must throw EngineError
  await assert.rejects(() =>
      fetchVerifiedModelFile(specFile, {
        fetcher: async () =>
          new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
      }), /checksum/);

  // Oversized Content-Length must abort before buffering
  await assert.rejects(() =>
      fetchVerifiedModelFile(specFile, {
        fetcher: async () =>
          new Response(payload, {
            status: 200,
            headers: { "content-length": String(specFile.maxBytes + 1) },
          }),
      }), /exceeds/);

  // Non-finite or non-positive Content-Length with null body must fail before calling arrayBuffer()
  for (const [badLen, expected] of [
    ["abc", "Content-Length"],
    ["NaN", "Content-Length"],
    ["Infinity", "exceeds"],
    ["-5", "Content-Length"],
    ["0", "Content-Length"],
  ] as const) {
    let abCalled = false;
    await assert.rejects(() =>
        fetchVerifiedModelFile(specFile, {
          fetcher: async () =>
            ({
              ok: true,
              status: 200,
              url: buildPinnedHfUrl(specFile),
              body: null,
              headers: new Headers({ "content-length": badLen }),
              arrayBuffer: async () => {
                abCalled = true;
                return payload.buffer;
              },
            }) as unknown as Response,
        }), (err: unknown) => err instanceof Error && err.message.includes(expected));
    assert.deepStrictEqual(abCalled, false, `arrayBuffer() must not be called for Content-Length=${badLen}`);
  }

  // Disallowed redirect target must fail closed
  await assert.rejects(() =>
      fetchVerifiedModelFile(specFile, {
        fetcher: async () =>
          ({
            ok: true,
            status: 200,
            url: "https://evil.example.com/model.bin",
            headers: new Headers(),
            arrayBuffer: async () => payload.buffer,
          }) as unknown as Response,
      }), /origin/);

  // Valid bytes succeed and return exact Uint8Array
  const okBytes = await fetchVerifiedModelFile(specFile, {
    fetcher: async () =>
      new Response(payload, {
        status: 200,
        headers: { "content-length": String(payload.byteLength) },
      }),
  });
  assert.deepStrictEqual(Array.from(okBytes), Array.from(payload));

  // Cache-hit path without custom fetcher: seed valid cache entry, assert zero network calls,
  // then replace with same-size tampered bytes and assert cache eviction + verified network replacement.
  const origCaches = (globalThis as { caches?: CacheStorage }).caches;
  const origFetch = globalThis.fetch;
  const cacheStore = new Map<string, Response>();
  const keyOf = (req: RequestInfo | URL): string =>
    typeof req === "string" ? req : req instanceof URL ? req.href : req.url;
  const mockCache: Cache = {
    match: async (req) => cacheStore.get(keyOf(req))?.clone(),
    put: async (req, res) => {
      cacheStore.set(keyOf(req), res.clone());
    },
    delete: async (req) => cacheStore.delete(keyOf(req)),
    keys: async () => [...cacheStore.keys()].map((u) => new Request(u)),
    add: async () => {},
    addAll: async () => {},
    matchAll: async () => [],
  };
  Object.defineProperty(globalThis, "caches", {
    value: {
      open: async (name: string) => {
        if (name !== AI_MODEL_CACHE_NAME) throw new Error(`unexpected cache ${name}`);
        return mockCache;
      },
      has: async (name: string) => name === AI_MODEL_CACHE_NAME && cacheStore.size > 0,
      delete: async () => {
        cacheStore.clear();
        return true;
      },
      keys: async () => (cacheStore.size > 0 ? [AI_MODEL_CACHE_NAME] : []),
      match: async () => undefined,
    } as unknown as CacheStorage,
    configurable: true,
  });

  try {
    const pinnedUrl = buildPinnedHfUrl(specFile);
    await mockCache.put(pinnedUrl, new Response(payload, { status: 200 }));
    let networkCalls = 0;
    globalThis.fetch = (async () => {
      networkCalls += 1;
      throw new Error("Network must not be called on valid cache hit");
    }) as typeof fetch;

    const cachedHit = await fetchVerifiedModelFile(specFile);
    assert.deepStrictEqual(networkCalls, 0);
    assert.deepStrictEqual(Array.from(cachedHit), Array.from(payload));

    // Replace cached entry with different bytes of the exact same length
    const tamperedSameLen = new Uint8Array(payload);
    tamperedSameLen[tamperedSameLen.length - 2] = tamperedSameLen[tamperedSameLen.length - 2] === 49 ? 50 : 49;
    await mockCache.put(pinnedUrl, new Response(tamperedSameLen, { status: 200 }));
    globalThis.fetch = (async () => {
      networkCalls += 1;
      return new Response(payload, {
        status: 200,
        headers: { "content-length": String(payload.byteLength) },
      });
    }) as typeof fetch;

    const refreshed = await fetchVerifiedModelFile(specFile);
    assert.deepStrictEqual(networkCalls, 1);
    assert.deepStrictEqual(Array.from(refreshed), Array.from(payload));
    const reCached = await mockCache.match(pinnedUrl);
    assert.ok(reCached !== undefined, "Evicted cache entry must be replaced with verified bytes");
    assert.deepStrictEqual(Array.from(new Uint8Array(await reCached.arrayBuffer())), Array.from(payload));

    // Failure path: when cached bytes are corrupted and the network retry fails,
    // the invalid entry must remain evicted from mockCache.
    await mockCache.put(pinnedUrl, new Response(tamperedSameLen, { status: 200 }));
    globalThis.fetch = (async () => {
      return new Response(null, { status: 500, statusText: "Server Error" });
    }) as typeof fetch;
    let failedRetry = false;
    try {
      await fetchVerifiedModelFile(specFile);
    } catch {
      failedRetry = true;
    }
    assert.ok(failedRetry, "Tampered cache with failed network retry must reject");
    assert.deepStrictEqual(await mockCache.match(pinnedUrl), undefined, "Invalid cached entry must remain deleted when network retry fails");
  } finally {
    globalThis.fetch = origFetch;
    Object.defineProperty(globalThis, "caches", { value: origCaches, configurable: true });
  }
});

test("self-hosted Rust AI WASM modules instantiate with verified SHA-256 and pass ABI check", async () => {
  const modules: Array<{ url: TrustedWasmUrl; abiFn: string }> = [
    { url: "/wasm/compressz_ai_classify.wasm.gz", abiFn: "cz_ai_classify_abi_version" },
    { url: "/wasm/compressz_ai_classify_simd.wasm.gz", abiFn: "cz_ai_classify_abi_version" },
    { url: "/wasm/compressz_ai_ocr.wasm.gz", abiFn: "cz_ai_ocr_abi_version" },
    { url: "/wasm/compressz_ai_ocr_simd.wasm.gz", abiFn: "cz_ai_ocr_abi_version" },
    { url: "/wasm/compressz_ai_vision.wasm.gz", abiFn: "cz_ai_vision_abi_version" },
    { url: "/wasm/compressz_ai_vision_simd.wasm.gz", abiFn: "cz_ai_vision_abi_version" },
  ];

  for (const modSpec of modules) {
    const gz = readFileSync(`public${modSpec.url}`);
    const raw = gunzipSync(gz);
    const exportsObj = await instantiateVerifiedWasm<{
      memory: WebAssembly.Memory;
      cz_alloc: (n: number) => number;
      [k: string]: unknown;
    }>(raw, {
      expectedSha256: WASM_RAW_SHA256[modSpec.url],
      maxBytes: 16 * 1024 * 1024,
      imports: createWasmShimImports,
    });
    assert.ok(exportsObj !== null, `Expected ${modSpec.url} to instantiate`);
    const fn = exportsObj[modSpec.abiFn];
    assert.ok(typeof fn === "function", `Missing ABI export ${modSpec.abiFn} in ${modSpec.url}`);
    assert.deepStrictEqual((fn as () => number)(), 1);
  }
});

test("verifiedModelFetch aborts stalled stream reads immediately and clearAiModelCache reports delete failures", async () => {
  const payload = new TextEncoder().encode("stream-abort-payload");
  const specFile = {
    repo: "onnx-community/mobilenet_v2_1.0_224",
    revision: "a".repeat(40),
    path: "stalled-model.bin",
    sha256: await computeSha256Hex(payload.buffer),
    bytes: payload.byteLength,
    maxBytes: payload.byteLength + 1024,
  };

  const origFetch = globalThis.fetch;
  const origCaches = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const ac = new AbortController();

  globalThis.fetch = (async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "content-length": String(payload.byteLength) },
    });
  }) as typeof fetch;

  let deleteCalls = 0;
  Object.defineProperty(globalThis, "caches", {
    value: {
      has: async () => true,
      open: async () => ({
        match: async () => undefined,
        put: async () => {},
        delete: async () => false,
        keys: async () => [],
      }),
      delete: async () => {
        deleteCalls += 1;
        throw new Error("Quota/storage locked");
      },
    },
    configurable: true,
  });

  try {
    setTimeout(() => ac.abort(), 10);
    let abortErrName = "";
    try {
      await fetchVerifiedModelFile(specFile, { signal: ac.signal });
    } catch (err) {
      abortErrName = (err as { name?: string }).name ?? "";
    }
    assert.deepStrictEqual(abortErrName, "AbortError");
    const cleared = await clearAiModelCache();
    assert.ok(deleteCalls > 0, "clearAiModelCache must invoke caches.delete when caches.has returns true");
    assert.deepStrictEqual(cleared, false, "Storage delete failure must report false");
  } finally {
    globalThis.fetch = origFetch;
    if (origCaches) {
      Object.defineProperty(globalThis, "caches", origCaches);
    } else {
      delete (globalThis as Record<string, unknown>).caches;
    }
  }
});
