import { test } from "node:test";
import assert from "node:assert/strict";
import {
  estimateRemainingMs,
  evaluateNativePageText,
  orderOcrBatchQueue,
  parsePageRange,
} from "../src/lib/ocrPipeline.ts";

test("ocrPipeline: parsePageRange handles ranges, singles, blanks & rejects invalid input", () => {
  assert.deepStrictEqual(parsePageRange("", 4), [1, 2, 3, 4]);
  assert.deepStrictEqual(parsePageRange("1-3, 5, 8-9", 10), [1, 2, 3, 5, 8, 9]);
  assert.deepStrictEqual(parsePageRange("5-3", 10), [3, 4, 5]);
  assert.deepStrictEqual(parsePageRange("8-20", 10), [8, 9, 10]);

  let threw = false;
  try {
    parsePageRange("abc", 10);
  } catch {
    threw = true;
  }
  assert.ok(threw, "Invalid token must throw");

  threw = false;
  try {
    parsePageRange("99", 10);
  } catch {
    threw = true;
  }
  assert.ok(threw, "Out-of-range page must throw");
});

test("ocrPipeline: evaluateNativePageText detects digital vs scanned pages", () => {
  const digital = evaluateNativePageText([
    { str: "This is a native digital PDF page with plenty of selectable text content." },
  ]);
  assert.deepStrictEqual(digital.isNative, true);
  assert.ok(digital.nonWsChars >= 40);

  const scanned = evaluateNativePageText([{ str: "  12  " }]);
  assert.deepStrictEqual(scanned.isNative, false);
});

test("ocrPipeline: orderOcrBatchQueue groups by preferred lang and small-first", () => {
  const ordered = orderOcrBatchQueue(
    [
      { id: "big-eng", originalSize: 5000, lang: "eng" },
      { id: "fra", originalSize: 100, lang: "fra" },
      { id: "small-eng", originalSize: 500, lang: "eng" },
    ],
    "eng",
  );
  assert.deepStrictEqual(ordered.map((x) => x.id), ["small-eng", "big-eng", "fra"]);
});

test("ocrPipeline: estimateRemainingMs returns sensible ETA", () => {
  assert.deepStrictEqual(estimateRemainingMs(0, 1, 5), undefined);
  assert.deepStrictEqual(estimateRemainingMs(1000, 5, 5), undefined);
  assert.deepStrictEqual(estimateRemainingMs(1000, 1, 5), 4000);
});
