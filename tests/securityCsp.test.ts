/**
 * securityCsp.test.ts — the two copies of the Content-Security-Policy must not
 * drift apart.
 *
 * `public/_headers` is what Cloudflare Pages serves in production;
 * `vite.config.ts` re-declares the same policy for the dev (Report-Only) and
 * preview (enforcing) servers. A divergence here means the policy being
 * tested locally is not the policy that ships, which is worse than no test.
 */
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
const HEADERS_URL = new URL("../public/_headers", import.meta.url);
const VITE_URL = new URL("../vite.config.ts", import.meta.url);

/** Collapse the whitespace a multi-line header directive may contain. */
function normalise(policy: string): string {
  return policy
    .replace(/\\\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\s*;\s*/g, "; ")
    .replace(/;\s*$/, "")
    .trim();
}

test("security: CSP in public/_headers matches vite.config.ts", async () => {
  const headers = await readFile(HEADERS_URL, "utf-8");
  const vite = await readFile(VITE_URL, "utf-8");

  const fromHeaders = headers.match(/Content-Security-Policy:(.+)/)?.[1];
  assert.ok(fromHeaders, "public/_headers must declare a Content-Security-Policy");

  // vite.config.ts keeps the policy as a `[...].join("; ")` array.
  const arrayMatch = vite.match(/const CSP = \[([\s\S]*?)\]\.join\("; "\)/);
  assert.ok(arrayMatch, "vite.config.ts must keep the CSP in a `const CSP = [...]` array");

  const directives = [...arrayMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(directives.length > 5, "CSP array looks empty");

  assert.deepStrictEqual(
    normalise(fromHeaders),
    normalise(directives.join("; ")),
    "CSP differs between public/_headers and vite.config.ts — update both",
  );
});

test("security: CSP locks down the dangerous directives", async () => {
  const headers = await readFile(HEADERS_URL, "utf-8");
  const csp = headers.match(/Content-Security-Policy:(.+)/)?.[1] ?? "";

  for (const directive of [
    "default-src 'self'",
    "img-src 'self' blob: data:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "require-trusted-types-for 'script'",
  ]) {
    assert.ok(csp.includes(directive), `CSP is missing \`${directive}\``);
  }
  assert.ok(
    !/img-src[^;]*https:/.test(csp),
    "img-src must stay narrowed without wildcard https:",
  );
  for (const perm of ["usb=()", "serial=()", "hid=()", "payment=()", "display-capture=()"]) {
    assert.ok(headers.includes(perm), `Permissions-Policy must deny ${perm}`);
  }

  assert.ok(
    !/script-src[^;]*'unsafe-inline'/.test(csp),
    "script-src must not allow 'unsafe-inline'",
  );
  assert.ok(
    !/script-src[^;]*\*/.test(csp),
    "script-src must not allow a wildcard origin",
  );

  assert.ok(
    headers.includes("Strict-Transport-Security:"),
    "public/_headers must send HSTS",
  );
  assert.ok(
    headers.includes("Cross-Origin-Resource-Policy: same-origin"),
    "public/_headers must send a CORP header",
  );
});

test("security: every line in public/_headers fits within Cloudflare Pages 2,000-character limit", async () => {
  const headers = await readFile(HEADERS_URL, "utf-8");
  for (const [idx, line] of headers.split(/\r?\n/).entries()) {
    assert.ok(
      line.length <= 2000,
      `public/_headers line ${idx + 1} is ${line.length} chars (Cloudflare Pages limit is 2,000)`,
    );
  }
});
