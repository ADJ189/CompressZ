/**
 * cfCdn.test.ts — Verifies Cloudflare Pages same-origin CDN/WASM delivery
 * (`src/lib/cfCdn.ts`, `functions/cf-cdn/[[path]].ts`, and `public/_headers`).
 */
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import {
  fetchViaPagesOrCdn,
  isPagesProxyActive,
  probePagesProxy,
  resetPagesProxyStateForTesting,
  toPagesCdnUrl,
} from "../src/lib/cfCdn.ts";
import {
  handleCfCdnRequest,
  isAllowedUpstreamHost,
  isAllowedUpstreamPath,
} from "../functions/cf-cdn/[[path]].ts";

test("cfCdn: toPagesCdnUrl maps allowlisted hosts and rejects others", () => {
  assert.deepStrictEqual(toPagesCdnUrl("https://cdn.jsdelivr.net/npm/7z-wasm@1.2.0/7zz.wasm"), "/cf-cdn/cdn.jsdelivr.net/npm/7z-wasm@1.2.0/7zz.wasm");
  assert.deepStrictEqual(toPagesCdnUrl("https://esm.sh/@jsquash/avif@1.3.0/codec/enc/avif_enc.js"), "/cf-cdn/esm.sh/@jsquash/avif@1.3.0/codec/enc/avif_enc.js");
  assert.deepStrictEqual(toPagesCdnUrl("https://cas-bridge.xethub.hf.co/abc/model.onnx?token=1"), "/cf-cdn/cas-bridge.xethub.hf.co/abc/model.onnx?token=1");
  assert.deepStrictEqual(toPagesCdnUrl("https://evil.example.com/payload.wasm"), null);
  assert.deepStrictEqual(toPagesCdnUrl("http://cdn.jsdelivr.net/npm/foo/bar.js"), null);
  assert.deepStrictEqual(toPagesCdnUrl("not-a-url"), null);
});

test("cfCdn: fetchViaPagesOrCdn honors fetchImpl seam without rewriting", async () => {
  resetPagesProxyStateForTesting();
  let seenUrl = "";
  const res = await fetchViaPagesOrCdn(
    "https://cdn.jsdelivr.net/npm/qpdf-wasm@0.3.0/dist/qpdf.wasm",
    {
      fetchImpl: (async (input: RequestInfo | URL) => {
        seenUrl = String(input);
        return new Response(new Uint8Array([0, 97, 115, 109]), { status: 200 });
      }) as typeof fetch,
    },
  );
  assert.deepStrictEqual(seenUrl, "https://cdn.jsdelivr.net/npm/qpdf-wasm@0.3.0/dist/qpdf.wasm");
  assert.deepStrictEqual(res.status, 200);
  assert.deepStrictEqual(isPagesProxyActive(), false);
});

test("cf-cdn Pages Function: enforces exact package allowlist, methods, redirects, CSP, and removes wildcard CORS", async () => {
  assert.ok(isAllowedUpstreamHost("cdn.jsdelivr.net"));
  assert.ok(isAllowedUpstreamHost("sub.cdn.hf.co"));
  assert.ok(!isAllowedUpstreamHost("evil.example.com"));
  assert.ok(!isAllowedUpstreamHost("127.0.0.1"));

  // OPTIONS preflight (no wildcard CORS)
  const preflight = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/npm/7z-wasm@1.2.0/7zz.wasm", {
      method: "OPTIONS",
    }),
  );
  assert.deepStrictEqual(preflight.status, 204);
  assert.deepStrictEqual(preflight.headers.get("access-control-allow-origin"), null);
  assert.ok(preflight.headers.get("content-security-policy")?.includes("default-src 'none'"));

  // Reject POST
  const postRes = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/npm/7z-wasm@1.2.0/7zz.wasm", {
      method: "POST",
    }),
  );
  assert.deepStrictEqual(postRes.status, 405);

  // Reject non-allowlisted host & traversal
  const blockedHost = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/evil.example.com/x.wasm"),
  );
  assert.deepStrictEqual(blockedHost.status, 403);

  const traversal = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/npm/7z-wasm@1.2.0/../../secret"),
  );
  assert.deepStrictEqual(traversal.status, 403);

  // Reject arbitrary GitHub repo, npm package, Hugging Face file, and direct LFS host
  for (const arbitrary of [
    "https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/gh/attacker/repo@main/evil.js",
    "https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/npm/arbitrary-pkg@1.0.0/index.js",
    "https://compressz.pages.dev/cf-cdn/esm.sh/arbitrary-pkg@1.0.0",
    "https://compressz.pages.dev/cf-cdn/huggingface.co/attacker/repo/resolve/0123456789abcdef0123456789abcdef01234567/weights.bin",
    "https://compressz.pages.dev/cf-cdn/cas-bridge.xethub.hf.co/abc/model.onnx",
    "https://compressz.pages.dev/cf-cdn/tessdata.projectnaptha.com/4.0.0/evil.js",
  ]) {
    const res = await handleCfCdnRequest(new Request(arbitrary));
    assert.deepStrictEqual(res.status, 403, `Expected 403 for unallowlisted proxy path: ${arbitrary}`);
    assert.deepStrictEqual(res.headers.get("access-control-allow-origin"), null);
    assert.ok(res.headers.get("content-security-policy")?.includes("sandbox"));
  }

  // Reject redirect to non-allowlisted host
  const badRedirect = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/huggingface.co/onnx-community/mobilenet_v2_1.0_224/resolve/c5903ea5f5bb219f02c85a778af0fedf14f502d8/config.json"),
    undefined,
    (async () =>
      new Response(null, {
        status: 302,
        headers: { Location: "https://attacker.example.com/steal" },
      })) as unknown as typeof fetch,
  );
  assert.deepStrictEqual(badRedirect.status, 403);

  // Follow allowlisted path and return WASM/immutable headers without wildcard CORS
  let calls = 0;
  const okRes = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/npm/7z-wasm@1.2.0/7zz.wasm"),
    undefined,
    (async (url: RequestInfo | URL) => {
      calls += 1;
      if (calls === 1) {
        assert.deepStrictEqual(String(url), "https://cdn.jsdelivr.net/npm/7z-wasm@1.2.0/7zz.wasm");
        return new Response(new Uint8Array([0x00, 0x61, 0x73, 0x6d]), { status: 200 });
      }
      throw new Error("Unexpected extra fetch");
    }) as unknown as typeof fetch,
  );
  assert.deepStrictEqual(okRes.status, 200);
  assert.deepStrictEqual(okRes.headers.get("content-type"), "application/wasm");
  assert.deepStrictEqual(okRes.headers.get("x-cz-cdn-proxy"), "1");
  assert.deepStrictEqual(okRes.headers.get("access-control-allow-origin"), null);
  assert.deepStrictEqual(okRes.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.ok(okRes.headers.get("content-security-policy")?.includes("sandbox; default-src 'none'"));
  assert.deepStrictEqual(okRes.headers.get("cache-control"), "public, max-age=31536000, immutable");
});

test("cf-cdn Pages Function: rejects document-capable HTML/SVG content and rewrites unpinned AVIF/JXL ESM imports", async () => {
  const htmlBlocked = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/npm/mammoth@1.11.0/index.html"),
    undefined,
    (async () =>
      new Response("<html><script>alert(1)</script></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      })) as unknown as typeof fetch,
  );
  assert.deepStrictEqual(htmlBlocked.status, 415);

  const svgBlocked = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/npm/mammoth@1.11.0/icon.svg"),
    undefined,
    (async () =>
      new Response("<svg xmlns='http://www.w3.org/2000/svg'></svg>", {
        status: 200,
        headers: { "Content-Type": "image/svg+xml" },
      })) as unknown as typeof fetch,
  );
  assert.deepStrictEqual(svgBlocked.status, 415);

  const spoofedMimeBlocked = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/npm/mammoth@1.11.0/asset"),
    undefined,
    (async () =>
      new Response("<svg/>", {
        status: 200,
        headers: { "Content-Type": "image/svg+xml; charset=utf-8" },
      })) as unknown as typeof fetch,
  );
  assert.deepStrictEqual(spoofedMimeBlocked.status, 415);

  // Unpinned esm.sh AVIF/JXL wrapper + dependency + WASM URL rewriting
  const wrapperJs = [
    'export * from "/@jsquash/avif@1.3.0/es2022/codec/enc/avif_enc.mjs";',
    'import { helper } from "/v135/helper.mjs";',
    'const w1 = new URL("/@jsquash/avif@1.3.0/codec/enc/avif_enc.wasm", import.meta.url);',
    'const w2 = "https://esm.sh/@jsquash/jxl@1.3.0/codec/enc/jxl_enc.wasm";',
  ].join("\n");
  const rewrittenRes = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/esm.sh/@jsquash/avif@1.3.0/codec/enc/avif_enc.js"),
    undefined,
    (async () =>
      new Response(wrapperJs, {
        status: 200,
        headers: { "Content-Type": "application/javascript; charset=utf-8" },
      })) as unknown as typeof fetch,
  );
  assert.deepStrictEqual(rewrittenRes.status, 200);
  assert.ok(rewrittenRes.headers.get("content-security-policy")?.includes("object-src 'none'"));
  const rewrittenBody = await rewrittenRes.text();
  assert.ok(rewrittenBody.includes('"/cf-cdn/esm.sh/@jsquash/avif@1.3.0/es2022/codec/enc/avif_enc.mjs"'));
  assert.ok(rewrittenBody.includes('"/cf-cdn/esm.sh/v135/helper.mjs"'));
  assert.ok(rewrittenBody.includes('"/cf-cdn/esm.sh/@jsquash/avif@1.3.0/codec/enc/avif_enc.wasm"'));
  assert.ok(rewrittenBody.includes('"/cf-cdn/esm.sh/@jsquash/jxl@1.3.0/codec/enc/jxl_enc.wasm"'));

  // Digest-pinned JS asset body must remain byte-for-byte unchanged
  const pinnedBody = '/* pinned */ export const x = "/@jsquash/should-stay-untouched.js";';
  const pinnedRes = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/npm/mammoth@1.11.0/mammoth.browser.min.js"),
    undefined,
    (async () =>
      new Response(pinnedBody, {
        status: 200,
        headers: { "Content-Type": "application/javascript; charset=utf-8" },
      })) as unknown as typeof fetch,
  );
  assert.deepStrictEqual(pinnedRes.status, 200);
  assert.deepStrictEqual(await pinnedRes.text(), pinnedBody);
});

test("cfCdn: probePagesProxy aborts HEAD request on deadline and localhost retries proxy on non-OK", async () => {
  resetPagesProxyStateForTesting();
  let observedSignal: AbortSignal | undefined;
  let rejectedOnTimeout = false;
  try {
    await probePagesProxy("https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js", {
      timeoutMs: 15,
      fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) => {
        observedSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => {
          // Never resolves
        });
      }) as typeof fetch,
    });
  } catch {
    rejectedOnTimeout = true;
  }
  assert.deepStrictEqual(rejectedOnTimeout, true);
  assert.deepStrictEqual(observedSignal?.aborted, true);

  resetPagesProxyStateForTesting();
  const origFetch = globalThis.fetch;
  const origLocDesc = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", {
    value: { hostname: "localhost" },
    configurable: true,
  });
  try {
    // 1. Direct non-OK falls back to /cf-cdn/ proxy when proxy succeeds
    const seenUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      seenUrls.push(u);
      if (u.startsWith("https://")) {
        return new Response("not found", { status: 404 });
      }
      return new Response("ok-from-proxy", {
        status: 200,
        headers: { "x-cz-cdn-proxy": "1" },
      });
    }) as typeof fetch;

    const okViaProxy = await fetchViaPagesOrCdn(
      "https://cdn.jsdelivr.net/npm/qpdf-wasm@0.3.0/dist/qpdf.wasm",
    );
    assert.deepStrictEqual(okViaProxy.status, 200);
    assert.deepStrictEqual(await okViaProxy.text(), "ok-from-proxy");
    assert.deepStrictEqual(seenUrls.length, 2);

    // 2. When proxy also fails on localhost, original non-OK response is returned
    resetPagesProxyStateForTesting();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.startsWith("https://")) {
        return new Response("upstream-503", { status: 503 });
      }
      throw new Error("proxy down");
    }) as typeof fetch;

    const origFallback = await fetchViaPagesOrCdn(
      "https://cdn.jsdelivr.net/npm/qpdf-wasm@0.3.0/dist/qpdf.wasm",
    );
    assert.deepStrictEqual(origFallback.status, 503);
    assert.deepStrictEqual(await origFallback.text(), "upstream-503");
  } finally {
    resetPagesProxyStateForTesting();
    globalThis.fetch = origFetch;
    if (origLocDesc) {
      Object.defineProperty(globalThis, "location", origLocDesc);
    } else {
      delete (globalThis as Record<string, unknown>).location;
    }
  }
});

test("public/_headers: covers /wasm/*.wasm, immutable .wasm.gz, and HTML revalidation", async () => {
  const headers = await readFile(new URL("../public/_headers", import.meta.url), "utf-8");
  assert.ok(headers.includes("/wasm/*.wasm"), "public/_headers must explicitly match /wasm/*.wasm");
  assert.ok(headers.includes("/wasm/*.wasm.gz"), "public/_headers must match /wasm/*.wasm.gz");
  assert.ok(headers.includes("Cache-Control: public, max-age=0, must-revalidate"), "public/_headers must revalidate HTML shell");
});

test("cf-cdn Pages Function: rewrites unscoped esm.sh imports, sets traineddata.gz/bcmap types, and avoids caching HF 302 redirects", async () => {
  const unscopedJs = [
    'export * from "/mediabunny@1.62.1/es2022/mediabunny.mjs";',
    'const sub = "/heic2any@0.0.4/dist/libheif";',
    'importScripts("/helper/worker-shim");',
  ].join("\n");
  const jsRes = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/esm.sh/mediabunny@1.62.1"),
    undefined,
    (async () =>
      new Response(unscopedJs, {
        status: 200,
        headers: { "Content-Type": "application/javascript; charset=utf-8" },
      })) as unknown as typeof fetch,
  );
  assert.deepStrictEqual(jsRes.status, 200);
  const body = await jsRes.text();
  assert.ok(body.includes('"/cf-cdn/esm.sh/mediabunny@1.62.1/es2022/mediabunny.mjs"'));
  assert.ok(body.includes('"/cf-cdn/esm.sh/heic2any@0.0.4/dist/libheif"'));
  assert.ok(body.includes('importScripts("/cf-cdn/esm.sh/helper/worker-shim")'));

  const trainedRes = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/tessdata.projectnaptha.com/4.0.0/eng.traineddata.gz"),
    undefined,
    (async () => new Response(new Uint8Array([0x1f, 0x8b]), { status: 200 })) as unknown as typeof fetch,
  );
  assert.deepStrictEqual(trainedRes.status, 200);
  assert.deepStrictEqual(trainedRes.headers.get("content-type"), "application/octet-stream");

  const bcmapRes = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/npm/pdfjs-dist@4.4.168/cmaps/78-EUC-H.bcmap"),
    undefined,
    (async () => new Response(new Uint8Array([0x01, 0x02]), { status: 200 })) as unknown as typeof fetch,
  );
  assert.deepStrictEqual(bcmapRes.status, 200);
  assert.deepStrictEqual(bcmapRes.headers.get("content-type"), "application/octet-stream");

  const seenCalls: Array<{
    url: string;
    cf?: { cacheEverything?: boolean; cacheTtlByStatus?: Record<string, number> };
  }> = [];
  const hfRes = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/huggingface.co/onnx-community/mobilenet_v2_1.0_224/resolve/c5903ea5f5bb219f02c85a778af0fedf14f502d8/config.json"),
    undefined,
    (async (
      url: RequestInfo | URL,
      init?: RequestInit & { cf?: { cacheEverything?: boolean; cacheTtlByStatus?: Record<string, number> } },
    ) => {
      const targetUrl = String(url);
      seenCalls.push({ url: targetUrl, cf: init?.cf });
      if (seenCalls.length === 1) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: "https://cas-bridge.xethub.hf.co/xet-bridge-us/model.onnx?X-Amz-Signature=test",
          },
        });
      }
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }) as unknown as typeof fetch,
  );
  assert.deepStrictEqual(hfRes.status, 200);
  assert.deepStrictEqual(seenCalls.length, 2);
  assert.deepStrictEqual(seenCalls[0]?.cf?.cacheEverything, false);
  assert.deepStrictEqual(seenCalls[0]?.cf?.cacheTtlByStatus?.["300-399"], 0);
  assert.deepStrictEqual(seenCalls[0]?.cf?.cacheTtlByStatus?.["400-599"], 0);
  const upstreamHeader = hfRes.headers.get("x-cz-upstream-url") ?? "";
  assert.ok(upstreamHeader === "https://cas-bridge.xethub.hf.co/xet-bridge-us/model.onnx", `x-cz-upstream-url must strip signed query strings, got: ${upstreamHeader}`);
  assert.ok(!upstreamHeader.includes("?"), "x-cz-upstream-url must never contain query parameters");
  assert.ok(!upstreamHeader.includes("Signature"), "x-cz-upstream-url must never expose signatures");
});

test("cf-cdn Pages Function: preserves JS comments, caps JS rewrite buffering, rejects >512MiB, and skips non-module hosts (H-5)", async () => {
  // 1. Comments must not be rewritten while sourceMappingURL still is
  const approvedPath = "/@jsquash/avif@1.3.0/codec/enc/index.mjs";
  const commentedJs = [
    '// import "/should-stay-commented.mjs";',
    '/* from "/also-commented.mjs" */',
    `export * from "${approvedPath}";`,
    `//# sourceMappingURL=${approvedPath}.map`,
  ].join("\n");
  const commentRes = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/esm.sh/@jsquash/avif@1.3.0/codec/enc/index.js"),
    undefined,
    (async () =>
      new Response(commentedJs, {
        status: 200,
        headers: { "Content-Type": "application/javascript; charset=utf-8" },
      })) as unknown as typeof fetch,
  );
  const commentBody = await commentRes.text();
  assert.ok(commentBody.includes('// import "/should-stay-commented.mjs";'));
  assert.ok(commentBody.includes('/* from "/also-commented.mjs" */'));
  assert.ok(commentBody.includes(`export * from "/cf-cdn/esm.sh${approvedPath}";`));
  assert.ok(commentBody.includes(`//# sourceMappingURL=/cf-cdn/esm.sh${approvedPath}.map`));
  assert.deepStrictEqual(isAllowedUpstreamPath(new URL(`https://esm.sh${approvedPath}`)), true);

  // 2. Non-module host JS (e.g. huggingface.co) must not be rewritten
  const hfJs = 'export * from "/raw/path.mjs";';
  const hfJsRes = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/huggingface.co/onnx-community/mobilenet_v2_1.0_224/resolve/c5903ea5f5bb219f02c85a778af0fedf14f502d8/config.json"),
    undefined,
    (async () =>
      new Response(hfJs, {
        status: 200,
        headers: { "Content-Type": "application/javascript; charset=utf-8" },
      })) as unknown as typeof fetch,
  );
  assert.deepStrictEqual(await hfJsRes.text(), hfJs);

  // 3. Content-Length > 2 MiB JS bypasses rewrite and passes through unmodified
  const bigJs = 'export const a = "/pkg@1.0.0/raw.mjs";\n' + "x".repeat(2 * 1024 * 1024 + 32);
  const bigRes = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/esm.sh/@jsquash/avif@1.3.0/codec/enc/big.js"),
    undefined,
    (async () =>
      new Response(bigJs, {
        status: 200,
        headers: {
          "Content-Type": "application/javascript; charset=utf-8",
          "Content-Length": String(bigJs.length),
        },
      })) as unknown as typeof fetch,
  );
  assert.deepStrictEqual(await bigRes.text(), bigJs);

  // 4. Streamed JS > 2 MiB without Content-Length streams through unmodified without dropping bytes
  const streamRes = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/esm.sh/@jsquash/avif@1.3.0/codec/enc/stream.js"),
    undefined,
    (async () =>
      new Response(bigJs, {
        status: 200,
        headers: { "Content-Type": "application/javascript; charset=utf-8" },
      })) as unknown as typeof fetch,
  );
  assert.deepStrictEqual(await streamRes.text(), bigJs);

  // 5. Absurd Content-Length > 512 MiB rejected with 413
  const hugeRes = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/npm/7z-wasm@1.2.0/huge.wasm"),
    undefined,
    (async () =>
      new Response(null, {
        status: 200,
        headers: { "Content-Length": String(600 * 1024 * 1024) },
      })) as unknown as typeof fetch,
  );
  assert.deepStrictEqual(hugeRes.status, 413);

  // 6. Double-encoded traversal & backslashes are rejected with 403
  const doubleEncoded = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/%252e%252e/secret.wasm"),
  );
  assert.deepStrictEqual(doubleEncoded.status, 403);
  const backslash = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/npm/a%5cb.wasm"),
  );
  assert.deepStrictEqual(backslash.status, 403);
  const doubleEncodedBackslash = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/npm/%255c..%255csecret.wasm"),
  );
  assert.deepStrictEqual(doubleEncodedBackslash.status, 403);
  const doubleEncodedSlash = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/npm/%252f..%252fsecret.wasm"),
  );
  assert.deepStrictEqual(doubleEncodedSlash.status, 403);

  // 7. Unread redirect body is canceled before following next hop
  let redirectCanceled = false;
  const redirectStream = new ReadableStream<Uint8Array>({
    cancel() {
      redirectCanceled = true;
    },
  });
  let hop = 0;
  const followed = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/npm/7z-wasm@1.2.0/start.wasm"),
    undefined,
    (async () => {
      hop += 1;
      if (hop === 1) {
        return new Response(redirectStream, {
          status: 302,
          headers: { Location: "https://cdn.jsdelivr.net/npm/7z-wasm@1.2.0/7zz.wasm" },
        });
      }
      return new Response(new Uint8Array([0x00, 0x61, 0x73, 0x6d]), { status: 200 });
    }) as unknown as typeof fetch,
  );
  assert.deepStrictEqual(followed.status, 200);
  assert.deepStrictEqual(redirectCanceled, true);
});

test("cf-cdn Pages Function: allows pdf-lib transitive deps, blocks broad /vN/ esm.sh paths, and scopes HF resolve-cache redirects", async () => {
  for (const dep of [
    "https://cdn.jsdelivr.net/npm/@pdf-lib/standard-fonts@1.0.0/+esm",
    "https://cdn.jsdelivr.net/npm/@pdf-lib/upng@1.0.1/+esm",
    "https://cdn.jsdelivr.net/npm/pako@1.0.11/+esm",
    "https://cdn.jsdelivr.net/npm/tslib@1.14.1/+esm",
    "https://esm.sh/node/process.mjs",
    "https://esm.sh/pako@^1.0.5?target=es2022",
    "https://esm.sh/pako@1.0.11",
    "https://esm.sh/pako@1.0.11/es2022/pako.mjs",
    "https://esm.sh/wasm-feature-detect@^1.2.11?target=es2022",
    "https://esm.sh/wasm-feature-detect@1.2.11",
    "https://esm.sh/wasm-feature-detect@1.8.0/es2022/wasm-feature-detect.mjs",
  ]) {
    assert.deepStrictEqual(isAllowedUpstreamPath(new URL(dep)), true, `Expected allowed: ${dep}`);
  }
  for (const blocked of [
    "https://esm.sh/v135/evil-pkg@1.0.0/es2022/evil-pkg.mjs",
    "https://esm.sh/pako@2.0.0/es2022/pako.mjs",
    "https://esm.sh/pako@1.0.11-evil/es2022/pako.mjs",
    "https://esm.sh/pako@1.0.11evil/pako.mjs",
    "https://esm.sh/wasm-feature-detect@2.0.0/es2022/wasm-feature-detect.mjs",
    "https://esm.sh/wasm-feature-detect@1.2.11-rc.1/index.mjs",
  ]) {
    assert.deepStrictEqual(isAllowedUpstreamPath(new URL(blocked)), false, `Expected blocked: ${blocked}`);
  }

  // Same-repo/revision Hugging Face /api/resolve-cache/models/... redirect succeeds
  const hfReq =
    "https://compressz.pages.dev/cf-cdn/huggingface.co/onnx-community/mobilenet_v2_1.0_224/resolve/c5903ea5f5bb219f02c85a778af0fedf14f502d8/config.json";
  let hop = 0;
  const cacheRedirectOk = await handleCfCdnRequest(
    new Request(hfReq),
    undefined,
    (async () => {
      hop++;
      if (hop === 1) {
        return new Response(null, {
          status: 302,
          headers: {
            Location:
              "/api/resolve-cache/models/onnx-community/mobilenet_v2_1.0_224/c5903ea5f5bb219f02c85a778af0fedf14f502d8/config.json?etag=%22abc%22",
          },
        });
      }
      return new Response('{"ok":true}', {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch,
  );
  assert.deepStrictEqual(cacheRedirectOk.status, 200);
  assert.deepStrictEqual(await cacheRedirectOk.text(), '{"ok":true}');

  // Cross-repo / wrong-revision resolve-cache redirect is blocked
  const cacheRedirectBad = await handleCfCdnRequest(
    new Request(hfReq),
    undefined,
    (async () =>
      new Response(null, {
        status: 302,
        headers: {
          Location:
            "/api/resolve-cache/models/other-org/other-repo/c5903ea5f5bb219f02c85a778af0fedf14f502d8/config.json",
        },
      })) as unknown as typeof fetch,
  );
  assert.deepStrictEqual(cacheRedirectBad.status, 403);
});
