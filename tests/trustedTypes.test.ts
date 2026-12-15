import { assertEquals } from "./assert.ts";
import {
  createHtmlSafetyChecker,
  scanHtmlTagsForUnsafeContent,
} from "../src/lib/trustedTypesGuard.ts";

Deno.test("trustedTypesGuard: scanHtmlTagsForUnsafeContent blocks script and event handlers without false positives on text", () => {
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

Deno.test("trustedTypesGuard: prevents infinite recursion when DOMParser re-enters createHTML", () => {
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

Deno.test("trustedTypesGuard: inspects DOMParser elements and nested <template> content when no re-entry occurs", () => {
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
