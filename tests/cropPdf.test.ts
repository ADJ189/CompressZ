/**
 * cropPdf.test.ts — Unit tests for PDF crop calculations.
 */

import { test } from "node:test";
import { assertEquals, assertThrows } from "./assert.ts";
import {
  calculateCroppedBox,
  normalizedRectToPdfBox,
} from "../src/lib/pdfTools/cropPdf.ts";

test("cropPdf: calculateCroppedBox calculates margin-based bounds", () => {
  const orig = { x: 0, y: 0, width: 600, height: 800 };
  const cropped = calculateCroppedBox(orig, {
    mode: "margins",
    margins: { top: 50, bottom: 40, left: 30, right: 20 },
  });

  assertEquals(cropped.x, 30);
  assertEquals(cropped.y, 40);
  assertEquals(cropped.width, 550); // 600 - 30 - 20
  assertEquals(cropped.height, 710); // 800 - 50 - 40
});

test("cropPdf: calculateCroppedBox rejects excessive margins", () => {
  const orig = { x: 0, y: 0, width: 200, height: 200 };
  assertThrows(() =>
    calculateCroppedBox(orig, {
      mode: "margins",
      margins: { top: 100, bottom: 100, left: 10, right: 10 },
    })
  );
});

test("cropPdf: calculateCroppedBox clamps explicit box within original bounds", () => {
  const orig = { x: 0, y: 0, width: 500, height: 500 };
  const cropped = calculateCroppedBox(orig, {
    mode: "box",
    box: { x: 50, y: 50, width: 300, height: 300 },
  });

  assertEquals(cropped.x, 50);
  assertEquals(cropped.y, 50);
  assertEquals(cropped.width, 300);
  assertEquals(cropped.height, 300);
});

test("cropPdf: normalizedRectToPdfBox maps top-left drag coordinates across 0/90/180/270 rotations", () => {
  const orig = { x: 0, y: 0, width: 600, height: 800 };
  // Visual crop: top-left quarter [x: 0.1..0.6, y: 0.1..0.6]
  const norm = { x: 0.1, y: 0.1, width: 0.5, height: 0.5 };

  const r0 = normalizedRectToPdfBox(orig, norm, 0);
  assertEquals(Math.round(r0.x), 60);
  assertEquals(Math.round(r0.y), 320); // bottom-up: (1 - 0.1 - 0.5)*800
  assertEquals(Math.round(r0.width), 300);
  assertEquals(Math.round(r0.height), 400);

  const r90 = normalizedRectToPdfBox(orig, norm, 90);
  assertEquals(Math.round(r90.x), 60);
  assertEquals(Math.round(r90.y), 80);
  assertEquals(Math.round(r90.width), 300);
  assertEquals(Math.round(r90.height), 400);

  const r180 = normalizedRectToPdfBox(orig, norm, 180);
  assertEquals(Math.round(r180.x), 240);
  assertEquals(Math.round(r180.y), 80);

  const r270 = normalizedRectToPdfBox(orig, norm, 270);
  assertEquals(Math.round(r270.x), 240);
  assertEquals(Math.round(r270.y), 320);

  // Small normalized crop frame preserves dimensions instead of inflating to 20pt
  const smallPage = { x: 0, y: 0, width: 100, height: 100 };
  const thinCrop = normalizedRectToPdfBox(smallPage, { x: 0.1, y: 0.2, width: 0.5, height: 0.1 }, 0);
  assertEquals(thinCrop.width, 50);
  assertEquals(thinCrop.height, 10);
});
