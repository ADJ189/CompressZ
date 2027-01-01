/**
 * pageNumbersPdf.test.ts — Unit tests for PDF page numbering and Bates stamping logic.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  toRomanNumeral,
  formatPageNumber,
  calculateNumberPosition,
  calculateRotatedNumberPlacement,
  parseTargetPages,
  applyPdfPageNumbers,
  MAX_PAGE_NUMBER_START,
  MAX_ROMAN_NUMERAL,
  MAX_BATES_DIGITS,
} from "../src/lib/pdfTools/pageNumbersPdf.ts";
import { setPdfLibForTesting, resetPdfLibForTesting } from "../src/lib/pdfLibs.ts";

test("pageNumbers: toRomanNumeral converts integers accurately and bounds out-of-range values", () => {
  assert.deepStrictEqual(toRomanNumeral(1), "I");
  assert.deepStrictEqual(toRomanNumeral(3), "III");
  assert.deepStrictEqual(toRomanNumeral(4), "IV");
  assert.deepStrictEqual(toRomanNumeral(9), "IX");
  assert.deepStrictEqual(toRomanNumeral(14), "XIV");
  assert.deepStrictEqual(toRomanNumeral(42), "XLII");
  assert.deepStrictEqual(toRomanNumeral(99), "XCIX");
  assert.deepStrictEqual(toRomanNumeral(2026), "MMXXVI");
  assert.deepStrictEqual(toRomanNumeral(MAX_ROMAN_NUMERAL), "MMMCMXCIX");
  assert.deepStrictEqual(toRomanNumeral(MAX_ROMAN_NUMERAL + 1), String(MAX_ROMAN_NUMERAL + 1));
  assert.deepStrictEqual(toRomanNumeral(0), "0");
  assert.deepStrictEqual(toRomanNumeral(-5), "-5");
  assert.deepStrictEqual(toRomanNumeral(10_000_000), "10000000");
});

test("pageNumbers: formatPageNumber generates standard formats", () => {
  assert.deepStrictEqual(formatPageNumber(1, 10, "page-n-of-total"), "Page 1 of 10");
  assert.deepStrictEqual(formatPageNumber(2, 5, "n-of-total"), "2 of 5");
  assert.deepStrictEqual(formatPageNumber(3, 8, "n-slash-total"), "3 / 8");
  assert.deepStrictEqual(formatPageNumber(4, 12, "page-n"), "Page 4");
  assert.deepStrictEqual(formatPageNumber(5, 20, "n"), "5");
  assert.deepStrictEqual(formatPageNumber(4, 10, "roman-lower"), "iv");
  assert.deepStrictEqual(formatPageNumber(9, 10, "roman-upper"), "IX");
});

test("pageNumbers: formatPageNumber generates Bates stamping with prefixes and padding", () => {
  assert.deepStrictEqual(
    formatPageNumber(1, 100, "bates", undefined, "BATES-", 6, ""),
    "BATES-000001",
  );
  assert.deepStrictEqual(
    formatPageNumber(42, 100, "bates", undefined, "CASE-2026-", 8, "-CONFIDENTIAL"),
    "CASE-2026-00000042-CONFIDENTIAL",
  );
});

test("pageNumbers: formatPageNumber supports custom pattern tokens", () => {
  assert.deepStrictEqual(
    formatPageNumber(3, 10, "custom", "Doc #{n} of {total} (Part {ROMAN})"),
    "Doc #3 of 10 (Part III)",
  );
  assert.deepStrictEqual(
    formatPageNumber(5, 12, "custom", "Draft p.{roman}"),
    "Draft p.v",
  );
});

test("pageNumbers: calculateNumberPosition computes correct anchor points", () => {
  const width = 600;
  const height = 800;
  const textWidth = 60;
  const textHeight = 10;
  const marginX = 40;
  const marginY = 30;

  // Bottom Center: centered horizontally, marginY from bottom
  const bCenter = calculateNumberPosition(
    width,
    height,
    textWidth,
    textHeight,
    "bottom-center",
    marginX,
    marginY,
    0,
    0,
  );
  assert.deepStrictEqual(bCenter.x, (600 - 60) / 2); // 270
  assert.deepStrictEqual(bCenter.y, 30);

  // Bottom Left
  const bLeft = calculateNumberPosition(
    width,
    height,
    textWidth,
    textHeight,
    "bottom-left",
    marginX,
    marginY,
    0,
    0,
  );
  assert.deepStrictEqual(bLeft.x, 40);
  assert.deepStrictEqual(bLeft.y, 30);

  // Bottom Right
  const bRight = calculateNumberPosition(
    width,
    height,
    textWidth,
    textHeight,
    "bottom-right",
    marginX,
    marginY,
    0,
    0,
  );
  assert.deepStrictEqual(bRight.x, 600 - 40 - 60); // 500
  assert.deepStrictEqual(bRight.y, 30);

  // Top Center: centered horizontally, marginY from top
  const tCenter = calculateNumberPosition(
    width,
    height,
    textWidth,
    textHeight,
    "top-center",
    marginX,
    marginY,
    0,
    0,
  );
  assert.deepStrictEqual(tCenter.x, 270);
  assert.deepStrictEqual(tCenter.y, 800 - 30 - 10); // 760

  // Top Left
  const tLeft = calculateNumberPosition(
    width,
    height,
    textWidth,
    textHeight,
    "top-left",
    marginX,
    marginY,
    0,
    0,
  );
  assert.deepStrictEqual(tLeft.x, 40);
  assert.deepStrictEqual(tLeft.y, 760);

  // With CropBox offset (originX = 50, originY = 100)
  const offsetPos = calculateNumberPosition(
    width,
    height,
    textWidth,
    textHeight,
    "bottom-center",
    marginX,
    marginY,
    50,
    100,
  );
  assert.deepStrictEqual(offsetPos.x, 50 + 270); // 320
  assert.deepStrictEqual(offsetPos.y, 100 + 30); // 130
});

test("pageNumbers: parseTargetPages resolves ranges and keywords", () => {
  // All pages
  assert.deepStrictEqual(parseTargetPages("all", 5), [0, 1, 2, 3, 4]);
  assert.deepStrictEqual(parseTargetPages("", 3), [0, 1, 2]);

  // Odd / Even (0-based: odd pages in 1-based are 1, 3, 5 -> 0, 2, 4)
  assert.deepStrictEqual(parseTargetPages("odd", 5), [0, 2, 4]);
  assert.deepStrictEqual(parseTargetPages("even", 5), [1, 3]);

  // Range syntax: "2-" (pages 2 to 5 -> 1, 2, 3, 4)
  assert.deepStrictEqual(parseTargetPages("2-", 5), [1, 2, 3, 4]);

  // Specific range: "2-4" -> 1, 2, 3
  assert.deepStrictEqual(parseTargetPages("2-4", 6), [1, 2, 3]);

  // Discrete list: "1, 3, 5" -> 0, 2, 4
  assert.deepStrictEqual(parseTargetPages("1, 3, 5", 6), [0, 2, 4]);

  // Out of bounds clamped
  assert.deepStrictEqual(parseTargetPages("1-99", 3), [0, 1, 2]);
  assert.deepStrictEqual(parseTargetPages("99", 3), []);

  // Invalid / non-positive tokens throw visibly (both wholly invalid and mixed)
  assert.throws(() => parseTargetPages("0", 3), /Page numbers must be 1 or greater/);
  assert.throws(() => parseTargetPages("abc", 5), /Unrecognized page range token/);
  assert.throws(() => parseTargetPages("-3", 5), /Unrecognized page range token/);
  assert.throws(() => parseTargetPages("1, abc, 3", 5), /Unrecognized page range token/);
  assert.throws(() => parseTargetPages("2-4, xyz", 5), /Unrecognized page range token/);
  assert.throws(() => parseTargetPages("5-2", 5), /start page cannot exceed end page/);
});

test("pageNumbers: calculateRotatedNumberPlacement maps visual anchors and text angles for 0, 90, 180, 270", () => {
  const box = { x: 10, y: 20, width: 600, height: 800 };
  const textW = 50;
  const textH = 10;
  const mx = 30;
  const my = 40;

  // 0 degrees
  const p0 = calculateRotatedNumberPlacement(box, 0, textW, textH, "bottom-center", mx, my);
  assert.deepStrictEqual(p0, { x: 10 + (600 - 50) / 2, y: 20 + 40, textAngle: 0 });

  // 90 degrees CW: visual width is 800, visual height is 600
  const p90BottomCenter = calculateRotatedNumberPlacement(box, 90, textW, textH, "bottom-center", mx, my);
  assert.deepStrictEqual(p90BottomCenter, {
    x: 10 + 600 - 40,
    y: 20 + (800 - 50) / 2,
    textAngle: 90,
  });
  const p90TopLeft = calculateRotatedNumberPlacement(box, 90, textW, textH, "top-left", mx, my);
  assert.deepStrictEqual(p90TopLeft, {
    x: 10 + 600 - (600 - 40 - 10),
    y: 20 + 30,
    textAngle: 90,
  });

  // 180 degrees CW
  const p180BottomCenter = calculateRotatedNumberPlacement(box, 180, textW, textH, "bottom-center", mx, my);
  assert.deepStrictEqual(p180BottomCenter, {
    x: 10 + 600 - (600 - 50) / 2,
    y: 20 + 800 - 40,
    textAngle: 180,
  });
  const p180TopRight = calculateRotatedNumberPlacement(box, 180, textW, textH, "top-right", mx, my);
  assert.deepStrictEqual(p180TopRight, {
    x: 10 + 600 - (600 - 30 - 50),
    y: 20 + 800 - (800 - 40 - 10),
    textAngle: 180,
  });

  // 270 degrees CW: visual width is 800, visual height is 600
  const p270BottomCenter = calculateRotatedNumberPlacement(box, 270, textW, textH, "bottom-center", mx, my);
  assert.deepStrictEqual(p270BottomCenter, {
    x: 10 + 40,
    y: 20 + 800 - (800 - 50) / 2,
    textAngle: 270,
  });
  const p270BottomRight = calculateRotatedNumberPlacement(box, 270, textW, textH, "bottom-right", mx, my);
  assert.deepStrictEqual(p270BottomRight, {
    x: 10 + 40,
    y: 20 + 800 - (800 - 30 - 50),
    textAngle: 270,
  });
});

test("pageNumbers: applyPdfPageNumbers rejects invalid/empty ranges and passes rotation to drawText", async () => {
  const drawn: Array<{ text: string; x: number; y: number; rotate?: number }> = [];
  const mockLib = {
    StandardFonts: { Helvetica: "Helvetica", TimesRoman: "TimesRoman", Courier: "Courier" },
    rgb: (r: number, g: number, b: number) => ({ r, g, b }),
    degrees: (a: number) => ({ angle: a }),
    PDFDocument: {
      load: async () => ({
        isEncrypted: false,
        getPageCount: () => 2,
        embedFont: async () => ({
          widthOfTextAtSize: () => 40,
          heightAtSize: () => 10,
        }),
        getPage: (idx: number) => ({
          getCropBox: () => ({ x: 0, y: 0, width: 600, height: 800 }),
          getRotation: () => ({ angle: idx === 0 ? 90 : 270 }),
          drawText: (text: string, opts: { x: number; y: number; rotate?: { angle: number } }) => {
            drawn.push({ text, x: opts.x, y: opts.y, rotate: opts.rotate?.angle });
          },
        }),
        save: async () => new Uint8Array([1, 2, 3]),
      }),
    },
  };

  setPdfLibForTesting(mockLib);
  try {
    await assert.rejects(() => applyPdfPageNumbers(new Uint8Array([1]), { pageRange: "invalid" }), /Unrecognized page range token/);
    await assert.rejects(() => applyPdfPageNumbers(new Uint8Array([1]), { pageRange: "1, bad" }), /Unrecognized page range token/);
    await assert.rejects(() => applyPdfPageNumbers(new Uint8Array([1]), { pageRange: "99" }), /No valid pages matched/);

    await applyPdfPageNumbers(new Uint8Array([1]), { pageRange: "all", position: "bottom-center" });
    assert.deepStrictEqual(drawn.length, 2);
    assert.deepStrictEqual(drawn[0].rotate, 90);
    assert.deepStrictEqual(drawn[1].rotate, 270);

    // Enforces startNumber bounds before processing pages
    await assert.rejects(() => applyPdfPageNumbers(new Uint8Array([1]), { startNumber: 0 }), /Start number must be a whole number/);
    await assert.rejects(() => applyPdfPageNumbers(new Uint8Array([1]), { startNumber: MAX_PAGE_NUMBER_START + 1 }), /Start number must be a whole number/);

    // Custom pattern without Roman tokens works at high startNumber cleanly
    drawn.length = 0;
    await applyPdfPageNumbers(new Uint8Array([1]), {
      format: "custom",
      customPattern: "Doc #{n}",
      startNumber: 5000,
    });
    assert.deepStrictEqual(drawn[0].text, "Doc #5000");

    // Enforces MAX_BATES_DIGITS bounds when format is "bates"
    for (const badDigits of [0, -2, 1.5, Number.NaN, MAX_BATES_DIGITS + 1]) {
      await assert.rejects(() => applyPdfPageNumbers(new Uint8Array([1]), { format: "bates", batesDigits: badDigits }), /Bates digits must be a whole number/);
    }

    // Valid Bates digits (default 6, boundary 1, and MAX_BATES_DIGITS) succeed
    drawn.length = 0;
    await applyPdfPageNumbers(new Uint8Array([1]), { format: "bates", batesPrefix: "B-" });
    assert.deepStrictEqual(drawn[0].text, "B-000001");

    drawn.length = 0;
    await applyPdfPageNumbers(new Uint8Array([1]), {
      format: "bates",
      batesPrefix: "B-",
      batesDigits: MAX_BATES_DIGITS,
    });
    assert.deepStrictEqual(drawn[0].text, `B-${"0".repeat(MAX_BATES_DIGITS - 1)}1`);
  } finally {
    resetPdfLibForTesting();
  }
});
