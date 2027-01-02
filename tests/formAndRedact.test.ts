/**
 * formAndRedact.test.ts — Unit tests for PDF AcroForms and true redaction calculations.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  groupRedactionsByPage,
  purgeRedactedPageNodes,
  REDACTED_PAGE_DELETED_KEYS,
  transformVisualRectToPdf,
  type RedactionRegion,
} from "../src/lib/pdfTools/redactPdf.ts";

test("redactPdf: groupRedactionsByPage filters out-of-bounds regions and groups by page", () => {
  const regions: RedactionRegion[] = [
    { pageIndex: 0, x: 50, y: 500, width: 200, height: 30, reason: "PII" },
    { pageIndex: 0, x: 50, y: 400, width: 150, height: 25 },
    { pageIndex: 2, x: 100, y: 200, width: 80, height: 20, reason: "CONFIDENTIAL" },
    { pageIndex: 8, x: 50, y: 500, width: 200, height: 30 }, // Out of bounds for 4-page doc
    { pageIndex: 1, x: 50, y: 500, width: 0, height: 30 }, // Zero width
  ];

  const grouped = groupRedactionsByPage(regions, 4);

  assert.deepStrictEqual(grouped.size, 2);
  assert.deepStrictEqual(grouped.has(0), true);
  assert.deepStrictEqual(grouped.has(2), true);
  assert.deepStrictEqual(grouped.has(8), false); // Filtered out
  assert.deepStrictEqual(grouped.has(1), false); // Zero width filtered out

  const page0Redactions = grouped.get(0)!;
  assert.deepStrictEqual(page0Redactions.length, 2);
  assert.deepStrictEqual(page0Redactions[0].reason, "PII");
});

test("redactPdf: transformVisualRectToPdf properly sizes non-square regions at 90 and 270 degrees", () => {
  const pageWidth = 612;
  const pageHeight = 792;
  const visualX = 50;
  const visualY = 100;
  const visualWidth = 200; // non-square: width 200, height 40
  const visualHeight = 40;

  // 0 degrees: width stays 200, height stays 40
  const box0 = transformVisualRectToPdf(visualX, visualY, visualWidth, visualHeight, pageWidth, pageHeight, 0);
  assert.deepStrictEqual(box0.width, 200);
  assert.deepStrictEqual(box0.height, 40);
  assert.deepStrictEqual(box0.x, 50);
  assert.deepStrictEqual(box0.y, 652);

  // 90 degrees: quarter-turned, dimensions swap
  const box90 = transformVisualRectToPdf(visualX, visualY, visualWidth, visualHeight, pageWidth, pageHeight, 90);
  assert.deepStrictEqual(box90.width, 40);
  assert.deepStrictEqual(box90.height, 200);
  assert.deepStrictEqual(box90.x, 100);
  assert.deepStrictEqual(box90.y, 50);

  // 180 degrees: upside-down, dimensions remain
  const box180 = transformVisualRectToPdf(visualX, visualY, visualWidth, visualHeight, pageWidth, pageHeight, 180);
  assert.deepStrictEqual(box180.width, 200);
  assert.deepStrictEqual(box180.height, 40);
  assert.deepStrictEqual(box180.x, 362);
  assert.deepStrictEqual(box180.y, 100);

  // 270 degrees: quarter-turned, dimensions swap
  const box270 = transformVisualRectToPdf(visualX, visualY, visualWidth, visualHeight, pageWidth, pageHeight, 270);
  assert.deepStrictEqual(box270.width, 40);
  assert.deepStrictEqual(box270.height, 200);
  assert.deepStrictEqual(box270.x, 472);
  assert.deepStrictEqual(box270.y, 542);
});

test("redactPdf: purgeRedactedPageNodes strips secrets before copyPages follows cross-page links", async () => {
  const secret = "TOP_SECRET_SSN_123_45_6789";
  const page1Dict = new Map<string, unknown>([
    ["Type", "Page"],
    ["Contents", { stream: secret }],
    ["Resources", { Font: { F1: secret } }],
    ["Annots", [{ text: secret }]],
    ["Thumb", { image: secret }],
    ["PieceInfo", { app: secret }],
    ["Metadata", { xml: secret }],
    ["AA", { action: secret }],
    ["B", [{ bead: secret }]],
    ["AF", [{ file: secret }]],
    ["StructParents", 42],
  ]);
  const page2Dict = new Map<string, unknown>([
    ["Type", "Page"],
    ["Contents", { stream: "Public index page" }],
    // Cross-page link pointing directly at page 1's dictionary object
    ["Annots", [{ Subtype: "Link", A: { S: "GoTo", D: [page1Dict, "Fit"] } }]],
  ]);
  const pages = [page1Dict, page2Dict];
  const srcDoc = {
    getPage: (idx: number) => ({
      node: {
        set: (key: unknown, value: unknown) => { pages[idx].set(String(key), value); },
        delete: (key: unknown) => { pages[idx].delete(String(key)); },
      },
    }),
    context: { obj: (v: Record<string, never>) => ({ ...v }) },
  };

  purgeRedactedPageNodes(srcDoc, [0], { of: (n: string) => n });

  assert.deepStrictEqual(page1Dict.get("Resources"), {});
  for (const key of REDACTED_PAGE_DELETED_KEYS) {
    assert.deepStrictEqual(page1Dict.has(key), false, `Expected ${key} deleted from redacted page`);
  }

  // Transitive serialization starting from untouched page 2 (which links to page 1) must contain zero secret bytes
  const serialize = (val: unknown): string => {
    if (val instanceof Map) return JSON.stringify([...val.entries()].map(([k, v]) => [k, serialize(v)]));
    if (Array.isArray(val)) return `[${val.map(serialize).join(",")}]`;
    if (val && typeof val === "object") return JSON.stringify(val);
    return String(val);
  };
  assert.ok(!serialize(page2Dict).includes(secret), "Secret survived via page-2 link to redacted page 1");
  assert.ok(serialize(page2Dict).includes("Public index page"));

  // Guard invariant: applyTrueRedaction must purge redacted page nodes BEFORE calling copyPages
  const src = await readFile(new URL("../src/lib/pdfTools/redactPdf.ts", import.meta.url), "utf-8");
  const fnStart = src.indexOf("export async function applyTrueRedaction");
  const fnBody = src.slice(fnStart);
  const purgeIdx = fnBody.indexOf("purgeRedactedPageNodes(");
  const copyIdx = fnBody.indexOf("outDoc.copyPages(");
  assert.ok(purgeIdx > 0 && copyIdx > 0 && purgeIdx < copyIdx, "purgeRedactedPageNodes must run before copyPages");
});
