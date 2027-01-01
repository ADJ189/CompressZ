import { test } from "node:test";
import { assertEquals } from "./assert.ts";
import {
  createHtmlSafetyChecker,
  createTrustedWorkerBlobUrl,
  isTrustedScriptUrl,
  scanHtmlTagsForUnsafeContent,
  WORKER_TRUSTED_TYPES_SHIM,
} from "../src/lib/trustedTypesGuard.ts";

test("trustedTypesGuard: scanHtmlTagsForUnsafeContent blocks script and event handlers without false positives on text", () => {
  assertEquals(scanHtmlTagsForUnsafeContent("<p>Safe onclick=1 script text</p>"), false);
  assertEquals(scanHtmlTagsForUnsafeContent('<button class="btn" data-action="save">Save</button>'), false);
  assertEquals(scanHtmlTagsForUnsafeContent("<script>alert(1)</script>"), true);
  assertEquals(scanHtmlTagsForUnsafeContent("<SCRIPT src=\"x.js\"></SCRIPT>"), true);
  assertEquals(scanHtmlTagsForUnsafeContent('<img src="x" onerror="alert(1)">'), true);
  assertEquals(scanHtmlTagsForUnsafeContent("<svg/onload=alert(1)>"), true);
  assertEquals(scanHtmlTagsForUnsafeContent('<div title="a>b" onclick="alert(1)"></div>'), true);
  // HTML5 comment terminators (`<!-->`, `<!--->`, `--!>`)
  assertEquals(scanHtmlTagsForUnsafeContent("<!--><script>alert(1)</script>"), true);
  assertEquals(scanHtmlTagsForUnsafeContent("<!---><script>alert(1)</script>"), true);
  assertEquals(scanHtmlTagsForUnsafeContent("<!--x--!><script>alert(1)</script>"), true);
  assertEquals(scanHtmlTagsForUnsafeContent("<!-- safe --!><p>ok</p>"), false);
  // Invalid tag openers (`<<`, `< `, `</`) must not skip following tags
  assertEquals(scanHtmlTagsForUnsafeContent("<<script>alert(1)</script>"), true);
  assertEquals(scanHtmlTagsForUnsafeContent('1 < 2 "<script>alert(1)</script>'), true);
  // Unclosed quote before `>` in unquoted attribute value must fail closed without stalling
  assertEquals(scanHtmlTagsForUnsafeContent('<div a=b"c>'), true);
  // Comment-heavy markup without `--!>` must complete linearly without timing out
  const manyComments = "<!-- safe comment -->".repeat(25_000);
  assertEquals(scanHtmlTagsForUnsafeContent(manyComments), false);
  assertEquals(scanHtmlTagsForUnsafeContent(`${manyComments}<script>alert(1)</script>`), true);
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
  assertEquals(check("<div><button>Click</button></div>"), false);
  // Unsafe HTML must still be caught both on re-entry fallback and subsequent latched calls
  assertEquals(check('<img src="x" onerror="alert(1)">'), true);
  assertEquals(check("<script>evil()</script>"), true);
  // Once re-entry is detected, DOMParser must stay latched off for the session
  assertEquals(parseCalls, 1);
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
  assertEquals(safeCheck("<div></div>"), false);

  const unsafeCheck = createHtmlSafetyChecker({
    hasTrustedTypes: () => true,
    getDomParserPolicy: () => ({ createHTML: (s: string) => s }),
    parseHtml: () => unsafeTemplateDoc,
  });
  assertEquals(unsafeCheck("<template><img onerror=1></template>"), true);
});

test("trustedTypesGuard: isTrustedScriptUrl allowlists only blob, same-origin, and pinned CDN hosts", () => {
  assertEquals(isTrustedScriptUrl("blob:https://compressz.pages.dev/abc#.js", "https://compressz.pages.dev"), true);
  assertEquals(isTrustedScriptUrl("/cf-cdn/cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js", "https://compressz.pages.dev"), true);
  assertEquals(isTrustedScriptUrl("https://compressz.pages.dev/assets/app.js", "https://compressz.pages.dev"), true);
  assertEquals(isTrustedScriptUrl("https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js", "https://compressz.pages.dev"), true);
  assertEquals(isTrustedScriptUrl("https://esm.sh/@ffmpeg/ffmpeg@0.12.10", "https://compressz.pages.dev"), true);
  assertEquals(isTrustedScriptUrl("//evil.example/a.js", "https://compressz.pages.dev"), false);
  assertEquals(isTrustedScriptUrl("https://evil.example/a.js", "https://compressz.pages.dev"), false);
  assertEquals(isTrustedScriptUrl("http://cdn.jsdelivr.net/a.js", "https://compressz.pages.dev"), false);
  assertEquals(isTrustedScriptUrl("javascript:alert(1)", "https://compressz.pages.dev"), false);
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
  assertEquals(registeredName, "default");
  assertEquals(registeredRules !== null, true);
  assertEquals(
    registeredRules!.createScriptURL("blob:https://compressz.pages.dev/123#.js"),
    "blob:https://compressz.pages.dev/123#.js",
  );
  assertEquals(
    registeredRules!.createScriptURL("https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0/tesseract-core-lstm.wasm.js"),
    "https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0/tesseract-core-lstm.wasm.js",
  );
  let blockedUrl = false;
  try {
    registeredRules!.createScriptURL("https://evil.example/x.js");
  } catch {
    blockedUrl = true;
  }
  assertEquals(blockedUrl, true);
  let blockedScript = false;
  try {
    registeredRules!.createScript();
  } catch {
    blockedScript = true;
  }
  assertEquals(blockedScript, true);

  // Verify createTrustedWorkerBlobUrl prepends the shim without altering payload bytes
  let capturedBlob: Blob | null = null;
  const origCreate = URL.createObjectURL;
  URL.createObjectURL = (obj: Blob | MediaSource) => {
    capturedBlob = obj as Blob;
    return "blob:https://compressz.pages.dev/worker";
  };
  try {
    const out = createTrustedWorkerBlobUrl(new TextEncoder().encode("/*worker*/"));
    assertEquals(out, "blob:https://compressz.pages.dev/worker");
    const text = await capturedBlob!.text();
    assertEquals(text.startsWith(WORKER_TRUSTED_TYPES_SHIM), true);
    assertEquals(text.endsWith("/*worker*/"), true);
  } finally {
    URL.createObjectURL = origCreate;
  }
});
