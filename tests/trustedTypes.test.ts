import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createHtmlSafetyChecker,
  createTrustedWorkerBlobUrl,
  isTrustedScriptUrl,
  scanHtmlTagsForUnsafeContent,
  WORKER_TRUSTED_TYPES_SHIM,
} from "../src/lib/trustedTypesGuard.ts";

test("trustedTypesGuard: scanHtmlTagsForUnsafeContent blocks script and event handlers without false positives on text", () => {
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent("<p>Safe onclick=1 script text</p>"), false);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent('<button class="btn" data-action="save">Save</button>'), false);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent("<script>alert(1)</script>"), true);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent("<SCRIPT src=\"x.js\"></SCRIPT>"), true);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent('<img src="x" onerror="alert(1)">'), true);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent("<svg/onload=alert(1)>"), true);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent('<div title="a>b" onclick="alert(1)"></div>'), true);
  // HTML5 comment terminators (`<!-->`, `<!--->`, `--!>`)
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent("<!--><script>alert(1)</script>"), true);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent("<!---><script>alert(1)</script>"), true);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent("<!--x--!><script>alert(1)</script>"), true);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent("<!-- safe --!><p>ok</p>"), false);
  // Invalid tag openers (`<<`, `< `, `</`) must not skip following tags
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent("<<script>alert(1)</script>"), true);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent('1 < 2 "<script>alert(1)</script>'), true);
  // Unclosed quote before `>` in unquoted attribute value must fail closed without stalling
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent('<div a=b"c>'), true);
  // Comment-heavy markup without `--!>` must complete linearly without timing out
  const manyComments = "<!-- safe comment -->".repeat(25_000);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent(manyComments), false);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent(`${manyComments}<script>alert(1)</script>`), true);
});

test("trustedTypesGuard: prevents infinite recursion when DOMParser re-enters createHTML", () => {
  let parseCalls = 0;
  const check = createHtmlSafetyChecker({
    hasTrustedTypes: () => true,
    getDomParserPolicy: () => ({ createHTML: (s: string) => s }),
    parseHtml: (input: string) => {
      parseCalls++;
      // Simulate a browser DOMParser.parseFromString that triggers default.createHTML again
      if (check(input)) {
        throw new TypeError("Blocked potentially unsafe HTML sink under Trusted Types policy.");
      }
      return {
        querySelectorAll: () => [],
      } as unknown as Document;
    },
  });

  // Must terminate cleanly instead of throwing RangeError: Maximum call stack size exceeded
  assert.deepStrictEqual(check("<div><button>Click</button></div>"), false);
  // Unsafe HTML must still be caught both on re-entry fallback and subsequent latched calls
  assert.deepStrictEqual(check('<img src="x" onerror="alert(1)">'), true);
  assert.deepStrictEqual(check("<script>evil()</script>"), true);
  // Once re-entry is detected, DOMParser must stay latched off for the session
  assert.deepStrictEqual(parseCalls, 1);
});

test("trustedTypesGuard: inspects DOMParser elements and nested <template> content when no re-entry occurs", () => {
  const safeDoc = {
    querySelectorAll: () => [
      { localName: "div", attributes: [{ name: "class" }] },
      {
        localName: "template",
        attributes: [],
        content: {
          querySelectorAll: () => [
            { localName: "span", attributes: [{ name: "data-id" }] },
          ],
        },
      },
    ],
  } as unknown as Document;

  const unsafeTemplateDoc = {
    querySelectorAll: () => [
      {
        localName: "template",
        attributes: [],
        content: {
          querySelectorAll: () => [
            { localName: "img", attributes: [{ name: "onerror" }] },
          ],
        },
      },
    ],
  } as unknown as Document;

  const safeCheck = createHtmlSafetyChecker({
    hasTrustedTypes: () => true,
    getDomParserPolicy: () => ({ createHTML: (s: string) => s }),
    parseHtml: () => safeDoc,
  });
  assert.deepStrictEqual(safeCheck("<div></div>"), false);

  const unsafeCheck = createHtmlSafetyChecker({
    hasTrustedTypes: () => true,
    getDomParserPolicy: () => ({ createHTML: (s: string) => s }),
    parseHtml: () => unsafeTemplateDoc,
  });
  assert.deepStrictEqual(unsafeCheck("<template><img onerror=1></template>"), true);
});

test("trustedTypesGuard: isTrustedScriptUrl allowlists only blob, same-origin, and pinned CDN package paths", () => {
  assert.deepStrictEqual(isTrustedScriptUrl("blob:https://compressz.pages.dev/abc#.js", "https://compressz.pages.dev"), true);
  assert.deepStrictEqual(isTrustedScriptUrl("/cf-cdn/cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js", "https://compressz.pages.dev"), true);
  assert.deepStrictEqual(isTrustedScriptUrl("https://compressz.pages.dev/assets/app.js", "https://compressz.pages.dev"), true);
  assert.deepStrictEqual(isTrustedScriptUrl("https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js", "https://compressz.pages.dev"), true);
  assert.deepStrictEqual(isTrustedScriptUrl("https://esm.sh/@ffmpeg/ffmpeg@0.12.10", "https://compressz.pages.dev"), true);
  assert.deepStrictEqual(isTrustedScriptUrl("https://cdn.jsdelivr.net/gh/attacker/repo@main/evil.js", "https://compressz.pages.dev"), false);
  assert.deepStrictEqual(isTrustedScriptUrl("https://cdn.jsdelivr.net/npm/arbitrary-pkg@1.0.0/index.js", "https://compressz.pages.dev"), false);
  assert.deepStrictEqual(isTrustedScriptUrl("https://esm.sh/arbitrary-pkg@1.0.0", "https://compressz.pages.dev"), false);
  assert.deepStrictEqual(isTrustedScriptUrl("https://esm.sh/v135/arbitrary-pkg@1.0.0/es2022/evil.mjs", "https://compressz.pages.dev"), false);
  assert.deepStrictEqual(isTrustedScriptUrl("https://cdn.jsdelivr.net/npm/@pdf-lib/standard-fonts@1.0.0/+esm", "https://compressz.pages.dev"), true);
  assert.deepStrictEqual(isTrustedScriptUrl("https://cdn.jsdelivr.net/npm/@pdf-lib/upng@1.0.1/+esm", "https://compressz.pages.dev"), true);
  assert.deepStrictEqual(isTrustedScriptUrl("https://cdn.jsdelivr.net/npm/pako@1.0.11/+esm", "https://compressz.pages.dev"), true);
  assert.deepStrictEqual(isTrustedScriptUrl("https://cdn.jsdelivr.net/npm/tslib@1.14.1/+esm", "https://compressz.pages.dev"), true);
  assert.deepStrictEqual(isTrustedScriptUrl("https://esm.sh/node/process.mjs", "https://compressz.pages.dev"), true);
  assert.deepStrictEqual(isTrustedScriptUrl("//evil.example/a.js", "https://compressz.pages.dev"), false);
  assert.deepStrictEqual(isTrustedScriptUrl("https://evil.example/a.js", "https://compressz.pages.dev"), false);
  assert.deepStrictEqual(isTrustedScriptUrl("http://cdn.jsdelivr.net/a.js", "https://compressz.pages.dev"), false);
  assert.deepStrictEqual(isTrustedScriptUrl("javascript:alert(1)", "https://compressz.pages.dev"), false);
});

test("trustedTypesGuard: blocks srcdoc and dangerous URL schemes in scanner and DOMParser checks", () => {
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent('<iframe srcdoc="<script>alert(1)</script>"></iframe>'), true);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent('<iframe srcdoc="safe text"></iframe>'), true);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent('<a href="javascript:alert(1)">x</a>'), true);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent('<a href="java&#x09;script:alert(1)">x</a>'), true);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent('<a href="vbscript:msgbox(1)">x</a>'), true);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent('<iframe src="data:text/html,<p>x</p>"></iframe>'), true);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent('<img src="data:image/svg+xml;base64,PHN2Zz4=">'), true);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent('<script src="data:text/javascript,alert(1)"></script>'), true);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent('<a href="data:application/xml,<x/>">x</a>'), true);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent('<a href="data:image/png;base64,AAAA">x</a>'), true);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent('<a href="https://example.com">ok</a>'), false);
  assert.deepStrictEqual(scanHtmlTagsForUnsafeContent('<img src="data:image/png;base64,AAAA">'), false);

  const srcdocDoc = {
    querySelectorAll: () => [
      { localName: "iframe", attributes: [{ name: "srcdoc", value: "<p>hi</p>" }] },
    ],
  } as unknown as Document;
  const checkSrcdoc = createHtmlSafetyChecker({
    hasTrustedTypes: () => true,
    getDomParserPolicy: () => ({ createHTML: (s: string) => s }),
    parseHtml: () => srcdocDoc,
  });
  assert.deepStrictEqual(checkSrcdoc("<iframe></iframe>"), true);

  const jsHrefDoc = {
    querySelectorAll: () => [
      { localName: "a", attributes: [{ name: "href", value: "javascript:alert(1)" }] },
    ],
  } as unknown as Document;
  const checkJsHref = createHtmlSafetyChecker({
    hasTrustedTypes: () => true,
    getDomParserPolicy: () => ({ createHTML: (s: string) => s }),
    parseHtml: () => jsHrefDoc,
  });
  assert.deepStrictEqual(checkJsHref("<a></a>"), true);
});

test("trustedTypesGuard: worker shim registers default TrustedScriptURL policy and blocks untrusted URLs", async () => {
  let registeredName = "";
  let registeredRules: {
    createScriptURL: (u: string) => string;
    createScript: () => string;
  } | null = null;
  const fakeSelf = {
    location: { origin: "https://compressz.pages.dev" },
    trustedTypes: {
      defaultPolicy: null as unknown,
      createPolicy: (
        name: string,
        rules: { createScriptURL: (u: string) => string; createScript: () => string },
      ) => {
        registeredName = name;
        registeredRules = rules;
        fakeSelf.trustedTypes.defaultPolicy = rules;
        return rules;
      },
    },
  };
  new Function("self", WORKER_TRUSTED_TYPES_SHIM)(fakeSelf);
  assert.deepStrictEqual(registeredName, "default");
  assert.deepStrictEqual(registeredRules !== null, true);
  assert.deepStrictEqual(
    registeredRules!.createScriptURL("blob:https://compressz.pages.dev/123#.js"),
    "blob:https://compressz.pages.dev/123#.js",
  );
  assert.deepStrictEqual(
    registeredRules!.createScriptURL("https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0/tesseract-core-lstm.wasm.js"),
    "https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0/tesseract-core-lstm.wasm.js",
  );
  let blockedUrl = false;
  try {
    registeredRules!.createScriptURL("https://evil.example/x.js");
  } catch {
    blockedUrl = true;
  }
  assert.deepStrictEqual(blockedUrl, true);
  let blockedScript = false;
  try {
    registeredRules!.createScript();
  } catch {
    blockedScript = true;
  }
  assert.deepStrictEqual(blockedScript, true);

  // Verify createTrustedWorkerBlobUrl prepends the shim without altering payload bytes
  let capturedBlob: Blob | null = null;
  const origCreate = URL.createObjectURL;
  URL.createObjectURL = (obj: Blob | MediaSource) => {
    capturedBlob = obj as Blob;
    return "blob:https://compressz.pages.dev/worker";
  };
  try {
    const out = createTrustedWorkerBlobUrl(new TextEncoder().encode("/*worker*/"));
    assert.deepStrictEqual(out, "blob:https://compressz.pages.dev/worker");
    const text = await capturedBlob!.text();
    assert.deepStrictEqual(text.startsWith(WORKER_TRUSTED_TYPES_SHIM), true);
    assert.deepStrictEqual(text.endsWith("/*worker*/"), true);
  } finally {
    URL.createObjectURL = origCreate;
  }
});
