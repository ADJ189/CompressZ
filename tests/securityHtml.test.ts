/**
 * securityHtml.test.ts — URL policies used before untrusted HTML reaches the
 * live DOM (see `sanitizeHtmlForRender` in `src/lib/convertOffice.ts`).
 *
 * The DOM-walking part of the sanitiser needs a real `DOMParser`, so it is
 * exercised end-to-end in the browser (and by the Playwright suite); the
 * policy predicates it relies on are pure and pinned here.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isSafeElementId,
  isSafeImageSource,
  isSafeLinkTarget,
  wrapExportedHtmlDocument,
} from "../src/lib/convertOffice.ts";

test("html sanitizer: link targets allow only web, mail and relative URLs", () => {
  const allowed = [
    "https://example.test/a?b=1",
    "http://example.test",
    "mailto:a@b.test",
    "/docs/privacy",
    "#section",
  ];
  const blocked = [
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "data:text/html,<b>",
    "vbscript:msgbox(1)",
    "//evil.test/x",
    "///evil.test/x",
    "file:///C:/Windows",
    "",
  ];

  for (const url of allowed) {
    assert.ok(isSafeLinkTarget(url), `Expected link target to be allowed: ${url}`);
  }
  for (const url of blocked) {
    assert.ok(!isSafeLinkTarget(url), `Expected link target to be blocked: ${url}`);
  }
});

test("html sanitizer: only inline data images are allowed to render", () => {
  const png =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
  assert.ok(isSafeImageSource(png), "Inline PNG data URL must be allowed");
  assert.ok(
    isSafeImageSource("data:image/jpeg;base64,/9j/4AAQSkZJRg=="),
    "Inline JPEG data URL must be allowed",
  );

  const blocked = [
    "https://tracker.test/pixel.png",
    "http://tracker.test/pixel.png",
    "//tracker.test/pixel.png",
    "data:text/html;base64,PHNjcmlwdD4=",
    "javascript:alert(1)",
    "",
  ];
  for (const src of blocked) {
    assert.ok(!isSafeImageSource(src), `Expected image source to be blocked: ${src}`);
  }
});

test("html export: wrapExportedHtmlDocument includes doctype, charset, and restrictive CSP (M-4)", () => {
  const doc = wrapExportedHtmlDocument("<p>Hello</p>");
  assert.ok(doc.startsWith("<!doctype html>"), "Exported HTML must start with doctype");
  assert.ok(doc.includes('<meta charset="utf-8">'), "Exported HTML must declare UTF-8 charset");
  assert.ok(doc.includes("default-src 'none'"), "Exported HTML must include restrictive CSP meta tag");
  assert.ok(doc.includes("<body><p>Hello</p></body>"), "Exported HTML must wrap sanitized body");
});

test("html sanitizer: isSafeElementId keeps safe bookmark/note targets and blocks unsafe IDs", () => {
  const allowed = [
    "_Toc12345",
    "footnote-1",
    "footnote-ref-1",
    "endnote-2",
    "endnote-ref-2",
    "section.1:intro",
  ];
  const blocked = [
    "",
    " leading-space",
    "has space",
    'x"onclick="1',
    "a<script>",
    "__proto__",
    "constructor",
    "location",
    "document",
    "a".repeat(129),
  ];
  for (const id of allowed) {
    assert.ok(isSafeElementId(id), `Expected element id to be allowed: ${id}`);
  }
  for (const id of blocked) {
    assert.ok(!isSafeElementId(id), `Expected element id to be blocked: ${id}`);
  }
});
