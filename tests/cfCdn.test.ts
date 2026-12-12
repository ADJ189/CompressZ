/**
 * cfCdn.test.ts — Verifies Cloudflare Pages same-origin CDN/WASM delivery
 * (`src/lib/cfCdn.ts`, `functions/cf-cdn/[[path]].ts`, and `public/_headers`).
 */
import { assert, assertEquals } from "./assert.ts";
import {
  fetchViaPagesOrCdn,
  isPagesProxyActive,
  resetPagesProxyStateForTesting,
  toPagesCdnUrl,
} from "../src/lib/cfCdn.ts";
import {
  handleCfCdnRequest,
  isAllowedUpstreamHost,
} from "../functions/cf-cdn/[[path]].ts";

Deno.test("cfCdn: toPagesCdnUrl maps allowlisted hosts and rejects others", () => {
  assertEquals(
    toPagesCdnUrl("https://cdn.jsdelivr.net/npm/7z-wasm@1.2.0/7zz.wasm"),
    "/cf-cdn/cdn.jsdelivr.net/npm/7z-wasm@1.2.0/7zz.wasm",
  );
  assertEquals(
    toPagesCdnUrl("https://esm.sh/@jsquash/avif@1.3.0/codec/enc/avif_enc.js"),
    "/cf-cdn/esm.sh/@jsquash/avif@1.3.0/codec/enc/avif_enc.js",
  );
  assertEquals(
    toPagesCdnUrl("https://cas-bridge.xethub.hf.co/abc/model.onnx?token=1"),
    "/cf-cdn/cas-bridge.xethub.hf.co/abc/model.onnx?token=1",
  );
  assertEquals(toPagesCdnUrl("https://evil.example.com/payload.wasm"), null);
  assertEquals(toPagesCdnUrl("http://cdn.jsdelivr.net/npm/foo/bar.js"), null);
  assertEquals(toPagesCdnUrl("not-a-url"), null);
});

Deno.test("cfCdn: fetchViaPagesOrCdn honors fetchImpl seam without rewriting", async () => {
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
  assertEquals(seenUrl, "https://cdn.jsdelivr.net/npm/qpdf-wasm@0.3.0/dist/qpdf.wasm");
  assertEquals(res.status, 200);
  assertEquals(isPagesProxyActive(), false);
});

Deno.test("cf-cdn Pages Function: enforces allowlist, methods, redirects, and CORS headers", async () => {
  assert(isAllowedUpstreamHost("cdn.jsdelivr.net"));
  assert(isAllowedUpstreamHost("sub.cdn.hf.co"));
  assert(!isAllowedUpstreamHost("evil.example.com"));
  assert(!isAllowedUpstreamHost("127.0.0.1"));

  // OPTIONS preflight
  const preflight = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/npm/a/b.wasm", {
      method: "OPTIONS",
    }),
  );
  assertEquals(preflight.status, 204);
  assertEquals(preflight.headers.get("access-control-allow-origin"), "*");

  // Reject POST
  const postRes = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/npm/a/b.wasm", {
      method: "POST",
    }),
  );
  assertEquals(postRes.status, 405);

  // Reject non-allowlisted host & traversal
  const blockedHost = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/evil.example.com/x.wasm"),
  );
  assertEquals(blockedHost.status, 403);

  const traversal = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/../secret"),
  );
  assertEquals(traversal.status, 403);

  // Reject redirect to non-allowlisted host
  const badRedirect = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/huggingface.co/model/resolve/0123456789abcdef0123456789abcdef01234567/weights.bin"),
    undefined,
    (async () =>
      new Response(null, {
        status: 302,
        headers: { Location: "https://attacker.example.com/steal" },
      })) as unknown as typeof fetch,
  );
  assertEquals(badRedirect.status, 403);

  // Follow allowlisted redirect and return WASM/immutable headers
  let calls = 0;
  const okRes = await handleCfCdnRequest(
    new Request("https://compressz.pages.dev/cf-cdn/cdn.jsdelivr.net/npm/7z-wasm@1.2.0/7zz.wasm"),
    undefined,
    (async (url: RequestInfo | URL) => {
      calls += 1;
      if (calls === 1) {
        assertEquals(String(url), "https://cdn.jsdelivr.net/npm/7z-wasm@1.2.0/7zz.wasm");
        return new Response(new Uint8Array([0x00, 0x61, 0x73, 0x6d]), { status: 200 });
      }
      throw new Error("Unexpected extra fetch");
    }) as unknown as typeof fetch,
  );
  assertEquals(okRes.status, 200);
  assertEquals(okRes.headers.get("content-type"), "application/wasm");
  assertEquals(okRes.headers.get("x-cz-cdn-proxy"), "1");
  assertEquals(okRes.headers.get("access-control-allow-origin"), "*");
  assertEquals(okRes.headers.get("cross-origin-resource-policy"), "same-origin");
  assertEquals(
    okRes.headers.get("cache-control"),
    "public, max-age=31536000, immutable",
  );
});

Deno.test("public/_headers: covers /wasm/*.wasm, immutable .wasm.gz, and HTML revalidation", async () => {
  const headers = await Deno.readTextFile(new URL("../public/_headers", import.meta.url));
  assert(headers.includes("/wasm/*.wasm"), "public/_headers must explicitly match /wasm/*.wasm");
  assert(
    headers.includes("/wasm/*.wasm.gz"),
    "public/_headers must match /wasm/*.wasm.gz",
  );
  assert(
    headers.includes("Cache-Control: public, max-age=0, must-revalidate"),
    "public/_headers must revalidate HTML shell",
  );
});
