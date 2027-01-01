import { test } from "node:test";
import assert from "node:assert/strict";
import {
  naturalCompare,
  naturalOrder,
  isNaturallySorted,
  recommendFor,
} from "../src/lib/recommendations.ts";
import { defaultSettings } from "../src/lib/settings.ts";

const settings = defaultSettings();

test("natural filename ordering: compares digit runs numerically", () => {
  assert.ok(naturalCompare("page2.png", "page10.png") < 0);
  assert.ok(naturalCompare("page10.png", "page2.png") > 0);
  assert.deepStrictEqual(naturalCompare("page7.png", "page7.jpg"), 0);
});

test("natural filename ordering: case-insensitive & zero-padding aware", () => {
  assert.ok(naturalCompare("Page 2.PNG", "page 10.jpg") < 0);
  assert.ok(naturalCompare("scan007.png", "scan7.png") > 0);
});

test("natural filename ordering: naturalOrder returns stable indices", () => {
  const messy = ["p10.jpg", "p2.jpg", "p1.jpg"];
  assert.deepStrictEqual(naturalOrder(messy), [2, 1, 0]);
  assert.deepStrictEqual(isNaturallySorted(messy), false);
  assert.deepStrictEqual(isNaturallySorted(["p1.jpg", "p2.jpg", "p10.jpg"]), true);
  assert.deepStrictEqual(naturalOrder(["b.jpg", "a.jpg", "a.jpg"]), [1, 2, 0]);
});

test("recommendation rules: suggests natural reorder for 3+ numbered files", () => {
  const recs = recommendFor(
    {
      scope: "images",
      files: [
        { name: "p10.jpg", size: 1000, type: "image/jpeg" },
        { name: "p2.jpg", size: 1000, type: "image/jpeg" },
        { name: "p1.jpg", size: 1000, type: "image/jpeg" },
      ],
    },
    settings,
  );
  const order = recs.find((r) => r.id === "order/natural");
  assert.deepStrictEqual(order?.action, { type: "reorder", order: [2, 1, 0] });
  assert.deepStrictEqual(order?.reversible, true);
});

test("recommendation rules: suggests WebP for photo inputs targeting PNG", () => {
  const recs = recommendFor(
    {
      scope: "images",
      files: [{ name: "photo.jpeg", size: 900, type: "image/jpeg" }],
      imageFormat: "image/png",
      imageQuality: 92,
    },
    settings,
  );
  assert.ok(recs.some((r) => r.id === "images/photo-to-png"));
  const match = recs.find((r) => r.id === "images/photo-to-png");
  assert.deepStrictEqual(match?.action, {
    type: "image-format",
    format: "image/webp",
    quality: 90,
  });
});

test("recommendation rules: suggests quality 82 only when quality is 96+", () => {
  const high = recommendFor(
    {
      scope: "images",
      files: [{ name: "graphic.png", size: 900, type: "image/png" }],
      imageFormat: "image/webp",
      imageQuality: 98,
    },
    settings,
  );
  assert.ok(high.some((r) => r.id === "images/quality-high"));

  const normal = recommendFor(
    {
      scope: "images",
      files: [{ name: "graphic.png", size: 900, type: "image/png" }],
      imageFormat: "image/webp",
      imageQuality: 85,
    },
    settings,
  );
  assert.deepStrictEqual(normal.some((r) => r.id === "images/quality-high"), false);
});
