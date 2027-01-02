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

  // Transitive serialization starting from untouched page 2 (which links to page 1)
  // traverses Map entries, arrays, and ordinary object properties with cycle protection.
  const serialize = (val: unknown, seen = new WeakSet<object>()): string => {
    if (val && typeof val === "object") {
      if (seen.has(val)) return "[Circular]";
      seen.add(val);
      if (val instanceof Map) {
        return JSON.stringify([...val.entries()].map(([k, v]) => [k, serialize(v, seen)]));
      }
      if (Array.isArray(val)) {
        return `[${val.map((item) => serialize(item, seen)).join(",")}]`;
      }
      const entries = Object.entries(val as Record<string, unknown>).map(([k, v]) => [k, serialize(v, seen)]);
      return JSON.stringify(entries);
    }
    return String(val);
  };

  // Negative control: an unpurged linked page MUST expose the secret through serialize()
  const unpurgedPage1 = new Map<string, unknown>([
    ["Type", "Page"],
    ["Contents", { stream: secret }],
  ]);
  const unpurgedPage2 = new Map<string, unknown>([
    ["Type", "Page"],
    ["Annots", [{ Subtype: "Link", A: { S: "GoTo", D: [unpurgedPage1, "Fit"] } }]],
  ]);
  assert.ok(
    serialize(unpurgedPage2).includes(secret),
    "Negative control failed: serialize() must detect secret retained in linked page Contents",
  );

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

test("redactPdf: purgeRedactedPageNodes clears shared and intermediate parent form fields reachable from untouched pages", () => {
  const secret = "SECRET_TAX_ID_987_65_4321";

  class FakePdfRef {
    readonly id: number;
    constructor(id: number) {
      this.id = id;
    }
  }
  class FakePdfDict {
    readonly map = new Map<string, unknown>();
    get(key: unknown): unknown {
      return this.map.get(String(key));
    }
    has(key: unknown): boolean {
      return this.map.has(String(key));
    }
    set(key: unknown, value: unknown): void {
      this.map.set(String(key), value);
    }
    delete(key: unknown): void {
      this.map.delete(String(key));
    }
  }
  class FakePdfArray {
    readonly items: unknown[];
    constructor(items: unknown[]) {
      this.items = items;
    }
    size(): number {
      return this.items.length;
    }
    get(idx: number): unknown {
      return this.items[idx];
    }
    remove(idx: number): void {
      this.items.splice(idx, 1);
    }
  }

  const objects = new Map<number, unknown>();
  let nextId = 1;
  const register = (obj: unknown): FakePdfRef => {
    const ref = new FakePdfRef(nextId++);
    objects.set(ref.id, obj);
    return ref;
  };
  const lookup = (val: unknown): unknown => (val instanceof FakePdfRef ? objects.get(val.id) : val);

  // Build indirect object graph:
  // grandparent (with inherited /V secret) -> parent (with /V, /DV, /RV, /AP secret) -> [widgetP1, widgetP2]
  const page1Dict = new FakePdfDict();
  const page1Ref = register(page1Dict);
  const page2Dict = new FakePdfDict();
  const page2Ref = register(page2Dict);

  const grandparentDict = new FakePdfDict();
  const grandparentRef = register(grandparentDict);

  const parentDict = new FakePdfDict();
  const parentRef = register(parentDict);

  const widgetP1 = new FakePdfDict();
  const widgetP1Ref = register(widgetP1);
  const widgetP2 = new FakePdfDict();
  const widgetP2Ref = register(widgetP2);

  // Unrelated public field on page 2 with its own /T and /V must stay intact
  const publicField = new FakePdfDict();
  publicField.set("T", "publicTitle");
  publicField.set("V", "Annual Report");
  publicField.set("AP", { N: "Public Appearance" });
  const publicFieldRef = register(publicField);

  // Sibling field without its own /V inheriting from grandparent must lose /AP
  const inheritedSibling = new FakePdfDict();
  inheritedSibling.set("T", "echo");
  inheritedSibling.set("AP", { N: `Inherited ${secret}` });
  const inheritedSiblingRef = register(inheritedSibling);

  widgetP1.set("Subtype", "Widget");
  widgetP1.set("P", page1Ref);
  widgetP1.set("Parent", parentRef);
  widgetP1.set("AP", { N: `P1 ${secret}` });
  widgetP1.set("V", secret);

  widgetP2.set("Subtype", "Widget");
  widgetP2.set("P", page2Ref);
  widgetP2.set("Parent", parentRef);
  widgetP2.set("AP", { N: `P2 ${secret}` });

  parentDict.set("T", "ssn");
  parentDict.set("Parent", grandparentRef);
  parentDict.set("V", secret);
  parentDict.set("DV", secret);
  parentDict.set("RV", `<p>${secret}</p>`);
  parentDict.set("AP", { N: `Parent ${secret}` });
  parentDict.set("Kids", new FakePdfArray([widgetP1Ref, widgetP2Ref]));

  grandparentDict.set("T", "applicant");
  grandparentDict.set("V", secret);
  grandparentDict.set("Kids", new FakePdfArray([parentRef, publicFieldRef, inheritedSiblingRef]));

  page1Dict.set("Type", "Page");
  page1Dict.set("Contents", secret);
  page1Dict.set("Annots", new FakePdfArray([widgetP1Ref]));

  page2Dict.set("Type", "Page");
  page2Dict.set("Contents", "Public index page");
  page2Dict.set("Annots", new FakePdfArray([widgetP2Ref, publicFieldRef, inheritedSiblingRef]));

  const dumpReachable = (root: unknown, seen = new WeakSet<object>()): string => {
    const resolved = lookup(root);
    if (resolved && typeof resolved === "object") {
      if (seen.has(resolved)) return "";
      seen.add(resolved);
      if (resolved instanceof FakePdfDict) {
        return [...resolved.map.entries()].map(([k, v]) => `${k}:${dumpReachable(v, seen)}`).join(";");
      }
      if (resolved instanceof FakePdfArray) {
        return resolved.items.map((item) => dumpReachable(item, seen)).join(",");
      }
      return Object.entries(resolved as Record<string, unknown>)
        .map(([k, v]) => `${k}:${dumpReachable(v, seen)}`)
        .join(";");
    }
    return String(resolved);
  };

  // Negative control: before purging, page 2 reaches secret via shared parent/grandparent/siblings
  assert.ok(dumpReachable(page2Ref).includes(secret));

  const pages = [
    { node: page1Dict, ref: page1Ref },
    { node: page2Dict, ref: page2Ref },
  ];
  purgeRedactedPageNodes(
    {
      getPage: (idx: number) => pages[idx],
      context: { obj: (v) => ({ ...v }), lookup },
    },
    [0],
    { of: (name: string) => name },
  );

  const reachableFromPage2 = dumpReachable(page2Ref);
  assert.ok(!reachableFromPage2.includes(secret), `Secret leaked via page 2: ${reachableFromPage2}`);
  assert.ok(reachableFromPage2.includes("Public index page"));
  assert.ok(reachableFromPage2.includes("Annual Report"));
  assert.ok(reachableFromPage2.includes("Public Appearance"));
  // Redacted page widget must be detached from parent's Kids array
  assert.deepStrictEqual((parentDict.get("Kids") as FakePdfArray).size(), 1);
});
