/**
 * conversions.test.ts — Unit tests for two-way Office conversion logic.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readZip, writeZip } from "../src/lib/zip.ts";
import {
  buildHeadingXml,
  buildParagraphXml,
  buildListItemXml,
  generateDocumentXml,
  packageDocx,
} from "../src/lib/conversions/pdfToWord.ts";
import {
  columnToLetter,
  clusterTextIntoGrid,
  generateWorksheetXml,
  packageXlsx,
  packageXlsxSheets,
} from "../src/lib/conversions/pdfToExcel.ts";
import {
  generateSlideXml,
  packagePptx,
} from "../src/lib/conversions/pdfToPpt.ts";
import {
  parseSharedStringsXml,
  parseWorksheetXml,
  gridToHtmlTable,
  gridToCsv,
  convertExcelToCsv,
  extractWorksheetGrids,
} from "../src/lib/conversions/excelToPdf.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  convertWithOfficeWasm,
  convertWithOfficeWasmDetailed,
  getOfficeWasmStatus,
  initOfficeWasmFromBytes,
  isOfficeWasmAvailable,
  isOfficeWasmLoaded,
  resetOfficeWasmForTesting,
} from "../src/lib/conversions/officeWasm.ts";
import {
  stripInvalidXml,
  escapeXml,
  normalizeOoxmlPartPath,
  selectWorkbookWorksheetTargets,
} from "../src/lib/conversions/common.ts";
import { parseBarcodePayload } from "../src/lib/barcodes.ts";

test("conversions: pdfToWord generates valid WordprocessingML tags and packages .docx", async () => {
  const heading = buildHeadingXml("Test Title", 1);
  assert.deepStrictEqual(heading.includes("Test Title"), true);
  assert.deepStrictEqual(heading.includes("Heading1"), true);

  const para = buildParagraphXml("This is paragraph content.");
  assert.deepStrictEqual(para.includes("This is paragraph content."), true);

  const bullet = buildListItemXml("- First item");
  assert.deepStrictEqual(bullet.includes("First item"), true);
  assert.deepStrictEqual(bullet.includes("&#8226;"), true);

  const docXml = generateDocumentXml([
    [
      { type: "heading" as const, text: "Doc Heading", readingOrder: 0, pageNumber: 1, source: "native" as const },
      { type: "paragraph" as const, text: "Body text", readingOrder: 1, pageNumber: 1, source: "native" as const },
    ],
  ]);
  assert.deepStrictEqual(docXml.includes("<w:document"), true);
  assert.deepStrictEqual(docXml.includes("Doc Heading"), true);

  // Package into binary OOXML DOCX
  const docxBytes = await packageDocx([
    [{ type: "paragraph" as const, text: "Hello Docx", readingOrder: 0, pageNumber: 1, source: "native" as const }],
  ]);
  // DOCX begins with PK\x03\x04 zip signature
  assert.deepStrictEqual(docxBytes[0], 0x50);
  assert.deepStrictEqual(docxBytes[1], 0x4b);
  assert.deepStrictEqual(docxBytes[2], 0x03);
  assert.deepStrictEqual(docxBytes[3], 0x04);
});

test("conversions: pdfToExcel column mapping, text clustering, and .xlsx packaging", async () => {
  assert.deepStrictEqual(columnToLetter(0), "A");
  assert.deepStrictEqual(columnToLetter(1), "B");
  assert.deepStrictEqual(columnToLetter(25), "Z");
  assert.deepStrictEqual(columnToLetter(26), "AA");

  const sampleItems = [
    { str: "Product", x: 50, y: 700, w: 60, h: 12 },
    { str: "Price", x: 200, y: 700, w: 40, h: 12 },
    { str: "Widget", x: 50, y: 680, w: 50, h: 12 },
    { str: "19.99", x: 200, y: 680, w: 30, h: 12 },
  ];

  const grid = clusterTextIntoGrid(sampleItems, 5);
  assert.deepStrictEqual(grid.length, 2);
  assert.deepStrictEqual(grid[0].includes("Product"), true);
  assert.deepStrictEqual(grid[0].includes("Price"), true);

  const sheetXml = generateWorksheetXml(grid);
  assert.deepStrictEqual(sheetXml.includes("<worksheet"), true);
  assert.deepStrictEqual(sheetXml.includes("<row r=\"1\">"), true);

  // Package into binary OOXML XLSX
  const xlsxBytes = await packageXlsx(grid);
  assert.deepStrictEqual(xlsxBytes[0], 0x50);
  assert.deepStrictEqual(xlsxBytes[1], 0x4b);
  assert.deepStrictEqual(xlsxBytes[2], 0x03);
  assert.deepStrictEqual(xlsxBytes[3], 0x04);
});

test("conversions: pdfToPpt slide generation and .pptx packaging", async () => {
  const slideBlocks = [
    [
      { type: "heading" as const, text: "Slide 1 Title", readingOrder: 0, pageNumber: 1, source: "native" as const },
      { type: "paragraph" as const, text: "Slide 1 body paragraph", readingOrder: 1, pageNumber: 1, source: "native" as const },
    ],
  ];

  const slideXml = generateSlideXml(slideBlocks[0], 1);
  assert.deepStrictEqual(slideXml.includes("<p:sld"), true);
  assert.deepStrictEqual(slideXml.includes("Slide 1 Title"), true);

  const pptxBytes = await packagePptx(slideBlocks);
  assert.deepStrictEqual(pptxBytes[0], 0x50);
  assert.deepStrictEqual(pptxBytes[1], 0x4b);
  assert.deepStrictEqual(pptxBytes[2], 0x03);
  assert.deepStrictEqual(pptxBytes[3], 0x04);

  // Validate PresentationML layout & master infrastructure
  const entries = await readZip(pptxBytes.buffer as ArrayBuffer);
  assert.deepStrictEqual(entries.has("ppt/slideMasters/slideMaster1.xml"), true);
  assert.deepStrictEqual(entries.has("ppt/slideMasters/_rels/slideMaster1.xml.rels"), true);
  assert.deepStrictEqual(entries.has("ppt/slideLayouts/slideLayout1.xml"), true);
  assert.deepStrictEqual(entries.has("ppt/slideLayouts/_rels/slideLayout1.xml.rels"), true);
  assert.deepStrictEqual(entries.has("ppt/slides/_rels/slide1.xml.rels"), true);
  assert.deepStrictEqual(entries.has("ppt/presentation.xml"), true);
  assert.deepStrictEqual(entries.has("ppt/_rels/presentation.xml.rels"), true);

  const presRelText = new TextDecoder().decode(entries.get("ppt/_rels/presentation.xml.rels")!);
  assert.deepStrictEqual(presRelText.includes("slideMasters/slideMaster1.xml"), true);
  assert.deepStrictEqual(presRelText.includes("slides/slide1.xml"), true);
});

test("conversions: excelToPdf shared strings, sheet parser, and XSS sanitization", () => {
  const sstXml = `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
    <si><t>Header 1</t></si>
    <si><t>Header 2</t></si>
    <si><t>&lt;script&gt;alert('xss')&lt;/script&gt;</t></si>
  </sst>`;
  const strings = parseSharedStringsXml(sstXml);
  assert.deepStrictEqual(strings, ["Header 1", "Header 2", "<script>alert('xss')</script>"]);

  const wsXml = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
    <sheetData>
      <row r="1">
        <c r="A1" t="s"><v>0</v></c>
        <c r="B1" t="s"><v>1</v></c>
      </row>
      <row r="2">
        <c r="A2"><v>100</v></c>
        <c r="B2" t="s"><v>2</v></c>
      </row>
      <row r="3">
        <c r="A3" t="inlineStr"><t>&lt;img src=x onerror=evil()&gt;</t></c>
        <c r="B3"><v>300</v></c>
      </row>
    </sheetData>
  </worksheet>`;

  const grid = parseWorksheetXml(wsXml, strings);
  assert.deepStrictEqual(grid.length, 3);
  assert.deepStrictEqual(grid[0], ["Header 1", "Header 2"]);
  assert.deepStrictEqual(grid[1], ["100", "<script>alert('xss')</script>"]);
  assert.deepStrictEqual(grid[2], ["<img src=x onerror=evil()>", "300"]);

  // Test with crafted malicious workbook title and cell values
  const tableHtml = gridToHtmlTable(grid, '<script>alert("title")</script>');
  assert.deepStrictEqual(tableHtml.includes("<table"), true);
  assert.deepStrictEqual(tableHtml.includes("Header 1"), true);
  assert.deepStrictEqual(tableHtml.includes("300"), true);

  // Assert NO executable script tags or unescaped onerror handlers exist in output HTML
  assert.deepStrictEqual(tableHtml.includes('<script>alert("title")</script>'), false);
  assert.deepStrictEqual(tableHtml.includes("&lt;script&gt;alert(&quot;title&quot;)&lt;/script&gt;"), true);
  assert.deepStrictEqual(tableHtml.includes("<script>alert('xss')</script>"), false);
  assert.deepStrictEqual(tableHtml.includes("&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;"), true);
  assert.deepStrictEqual(tableHtml.includes("<img src=x onerror=evil()>"), false);
  assert.deepStrictEqual(tableHtml.includes("&lt;img src=x onerror=evil()&gt;"), true);
});

test("conversions: officeWasm loads self-hosted compressz_office.wasm.gz and converts DOCX/XLSX/PPTX to PDF", async () => {
  // Runtimes with global Web Worker (e.g. Bun) would otherwise spawn officeWorker.ts
  // instead of using the in-process instance initialized below.
  const g = globalThis as { Worker?: typeof Worker };
  const savedWorker = g.Worker;
  g.Worker = undefined;
  try {
    resetOfficeWasmForTesting();
    assert.deepStrictEqual(isOfficeWasmAvailable(), typeof WebAssembly !== "undefined");
    assert.deepStrictEqual(isOfficeWasmLoaded(), false);
    const initial = getOfficeWasmStatus();
    assert.deepStrictEqual(initial.loaded, false);
    assert.deepStrictEqual(initial.loading, false);

    const gzBytes = await readFile(join(process.cwd(), "public", "wasm", "compressz_office.wasm.gz"));
    // Unlisted/tampered digest must be rejected by default (no allowUnlistedDigest bypass)
    const rejected = await initOfficeWasmFromBytes(gzBytes, true, "0".repeat(64));
    assert.deepStrictEqual(rejected, null);
    const exp = await initOfficeWasmFromBytes(gzBytes, true);
    if (!exp) {
      throw new Error("Expected compressz_office.wasm.gz to instantiate");
    }
    assert.deepStrictEqual(isOfficeWasmLoaded(), true);

    const enc = new TextEncoder();
    const docx = await writeZip([
      {
        name: "[Content_Types].xml",
        data: enc.encode(
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        ),
      },
      {
        name: "_rels/.rels",
        data: enc.encode(
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
        ),
      },
      {
        name: "word/document.xml",
        data: enc.encode(
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>CompressZ Typst Office WASM Test</w:t></w:r></w:p></w:body></w:document>',
        ),
      },
    ]);

    const pdfFromDocx = await convertWithOfficeWasm(docx, "docx", "pdf");
    const docxHdr = new TextDecoder().decode(pdfFromDocx.subarray(0, 5));
    assert.deepStrictEqual(docxHdr, "%PDF-");

    const xlsx = await packageXlsx([
      ["Product", "Qty"],
      ["Widget", "12"],
    ]);
    const pdfFromXlsx = await convertWithOfficeWasm(xlsx, "xlsx", "pdf");
    const xlsxHdr = new TextDecoder().decode(pdfFromXlsx.subarray(0, 5));
    assert.deepStrictEqual(xlsxHdr, "%PDF-");

    const pptx = await packagePptx([
      [{ type: "heading" as const, text: "Deck Title", readingOrder: 0, pageNumber: 1, source: "native" as const }],
    ]);
    const pdfFromPptx = await convertWithOfficeWasm(pptx, "pptx", "pdf");
    const pptxHdr = new TextDecoder().decode(pdfFromPptx.subarray(0, 5));
    assert.deepStrictEqual(pptxHdr, "%PDF-");

    // Warnings from office2pdf (e.g. unsupported section vertical justification) survive ABI with valid PDF
    const docxWithWarning = await writeZip([
      {
        name: "[Content_Types].xml",
        data: enc.encode(
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        ),
      },
      {
        name: "_rels/.rels",
        data: enc.encode(
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
        ),
      },
      {
        name: "word/document.xml",
        data: enc.encode(
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Warning ABI test</w:t></w:r></w:p><w:sectPr><w:vAlign w:val="both"/><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>',
        ),
      },
    ]);
    const detailed = await convertWithOfficeWasmDetailed(docxWithWarning, "docx", "pdf");
    assert.deepStrictEqual(new TextDecoder().decode(detailed.pdf.subarray(0, 5)), "%PDF-");
    assert.deepStrictEqual(detailed.warnings.length, 1);
    assert.deepStrictEqual(detailed.warnings[0].code, "office-wasm-partial");
    assert.deepStrictEqual(detailed.warnings[0].detail?.includes("vertical justification"), true);
  } finally {
    g.Worker = savedWorker;
  }
});

test("conversions: gridToCsv formats 2D grid into properly escaped CSV and neutralizes formulas", () => {
  const grid = [
    ["Name", "Notes", "Count", "FormulaText"],
    ["Widget A", 'Includes "quotes" and, commas', "42", "=1+1"],
    ["Widget B", "Multi\nline", "10", "+CMD|' /C calc'!A0"],
    ["Widget C", "Regular", "5", "@HYPERLINK('http://evil.com')"],
    ["Widget D", "Tabs", "1", "\t=SUM(A1:A10)"],
    ["Widget E", "Minus", "-15", "-10+5"],
  ];
  const csv = gridToCsv(grid);
  
  // Formula triggers must be prefixed with single quote to prevent spreadsheet execution
  assert.deepStrictEqual(csv.includes("'=1+1"), true);
  assert.deepStrictEqual(csv.includes("'+CMD"), true);
  assert.deepStrictEqual(csv.includes("'@HYPERLINK"), true);
  assert.deepStrictEqual(csv.includes("'\t=SUM"), true);
  assert.deepStrictEqual(csv.includes(",-15,"), true);
  assert.deepStrictEqual(csv.includes("'-10+5"), true);
  assert.deepStrictEqual(csv.includes('"Includes ""quotes"" and, commas"'), true);
});

test("conversions: F11 excelToPdf collects multi-run <t> in inlineStr", () => {
  const wsXml = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
    <sheetData>
      <row r="1">
        <c r="A1" t="inlineStr">
          <is>
            <r><t>Hello </t></r>
            <r><rPr><b/></rPr><t>Beautiful </t></r>
            <r><t>World</t></r>
          </is>
        </c>
      </row>
    </sheetData>
  </worksheet>`;

  const grid = parseWorksheetXml(wsXml, []);
  assert.deepStrictEqual(grid.length, 1);
  assert.deepStrictEqual(grid[0][0], "Hello Beautiful World");
});

test("conversions: F12 stripInvalidXml strips disallowed control chars from OOXML", async () => {
  // Disallowed: 0x00 through 0x08, 0x0B, 0x0C, 0x0E through 0x1F, 0xFFFE, 0xFFFF
  // Allowed: \t (\u0009), \n (\u000A), \r (\u000D)
  const input = "Valid text\twith tab\nand newline\r\u0000\u0001\u0008\u000B\u000C\u001F\uFFFE\uFFFFend";
  const stripped = stripInvalidXml(input);
  assert.deepStrictEqual(stripped, "Valid text\twith tab\nand newline\rend");

  const escaped = escapeXml("<test>\u0000&foo</test>");
  assert.deepStrictEqual(escaped, "&lt;test&gt;&amp;foo&lt;/test&gt;");

  // Validate that packageDocx, packageXlsx, packagePptx handle disallowed control characters safely
  const textWithControls = "Hello\u0000\u0008\u000B\u001F World";
  const docx = await packageDocx([[{ type: "paragraph", text: textWithControls, readingOrder: 0, pageNumber: 1, source: "native" }]]);
  const docxZip = await readZip(docx.buffer as ArrayBuffer);
  const docXml = new TextDecoder().decode(docxZip.get("word/document.xml")!);
  assert.deepStrictEqual(docXml.includes("Hello World"), true);
  // oxlint-disable-next-line no-control-regex
  assert.deepStrictEqual(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(docXml), false);

  const pptx = await packagePptx([[{ type: "paragraph", text: textWithControls, readingOrder: 0, pageNumber: 1, source: "native" }]]);
  const pptxZip = await readZip(pptx.buffer as ArrayBuffer);
  const sldXml = new TextDecoder().decode(pptxZip.get("ppt/slides/slide1.xml")!);
  assert.deepStrictEqual(sldXml.includes("Hello World"), true);
  // oxlint-disable-next-line no-control-regex
  assert.deepStrictEqual(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(sldXml), false);

  const xlsx = await packageXlsx([[textWithControls]]);
  const xlsxZip = await readZip(xlsx.buffer as ArrayBuffer);
  const sheetXml = new TextDecoder().decode(xlsxZip.get("xl/worksheets/sheet1.xml")!);
  assert.deepStrictEqual(sheetXml.includes("Hello World"), true);
  // oxlint-disable-next-line no-control-regex
  assert.deepStrictEqual(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(sheetXml), false);
});

test("conversions: parseWorksheetXml handles self-closing rows and cells", () => {
  const wsXml = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
    <sheetData>
      <row r="1">
        <c r="A1" s="1"/>
        <c r="B1" t="s"><v>0</v></c>
      </row>
      <row r="2"/>
      <row r="3">
        <c r="A3"><v>42</v></c>
      </row>
    </sheetData>
  </worksheet>`;

  const grid = parseWorksheetXml(wsXml, ["Shared String Value"]);
  assert.deepStrictEqual(grid.length, 3);
  assert.deepStrictEqual(grid[0][0], "");
  assert.deepStrictEqual(grid[0][1], "Shared String Value");
  assert.deepStrictEqual(grid[2][0], "42");
});

test("conversions: parseWorksheetXml enforces bounds on untrusted row and col indices", () => {
  const badRow = `<worksheet><sheetData><row r="9999999"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`;
  let msg = "";
  try {
    parseWorksheetXml(badRow, []);
  } catch (e) {
    msg = (e as Error).message;
  }
  assert.deepStrictEqual(/exceeds safety maximum/.test(msg), true);

  const badCol = `<worksheet><sheetData><row r="1"><c r="ZZZZZ1"><v>1</v></c></row></sheetData></worksheet>`;
  msg = "";
  try {
    parseWorksheetXml(badCol, []);
  } catch (e) {
    msg = (e as Error).message;
  }
  assert.deepStrictEqual(/exceeds safety maximum/.test(msg), true);
});

test("conversions: convertExcelToCsv respects workbook tab order and excludes hidden sheets", async () => {
  const enc = new TextEncoder();
  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/>
</Relationships>`;

  // Tab order in workbook.xml: Sheet2 (rId2) first, Sheet1 (rId1) hidden, Sheet3 (rId3) second
  const wbXml = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="TabTwo" sheetId="2" r:id="rId2"/>
    <sheet name="SecretHidden" sheetId="1" r:id="rId1" state="hidden"/>
    <sheet name="TabThree" sheetId="3" r:id="rId3"/>
  </sheets>
</workbook>`;

  const sheet1Xml = `<worksheet><sheetData><row r="1"><c r="A1"><v>HiddenData</v></c></row></sheetData></worksheet>`;
  const sheet2Xml = `<worksheet><sheetData><row r="1"><c r="A1"><v>SecondTabFirst</v></c></row></sheetData></worksheet>`;
  const sheet3Xml = `<worksheet><sheetData><row r="1"><c r="A1"><v>ThirdTabSecond</v></c></row></sheetData></worksheet>`;

  const zipData = await writeZip([
    { name: "xl/_rels/workbook.xml.rels", data: enc.encode(relsXml) },
    { name: "xl/workbook.xml", data: enc.encode(wbXml) },
    { name: "xl/worksheets/sheet1.xml", data: enc.encode(sheet1Xml) },
    { name: "xl/worksheets/sheet2.xml", data: enc.encode(sheet2Xml) },
    { name: "xl/worksheets/sheet3.xml", data: enc.encode(sheet3Xml) },
  ]);

  const file = new File([zipData as unknown as BlobPart], "test.xlsx", { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const csvBlob = await convertExcelToCsv(file);
  const csvText = await csvBlob.text();

  // Hidden sheet must NOT be present
  assert.deepStrictEqual(csvText.includes("HiddenData"), false);
  assert.deepStrictEqual(csvText.includes("SecretHidden"), false);

  // TabTwo must come before TabThree
  assert.deepStrictEqual(csvText.includes("SecondTabFirst"), true);
  assert.deepStrictEqual(csvText.includes("ThirdTabSecond"), true);
  const idx2 = csvText.indexOf("SecondTabFirst");
  const idx3 = csvText.indexOf("ThirdTabSecond");
  assert.deepStrictEqual(idx2 < idx3, true);
});

test("conversions: XML escaping strips invalid XML 1.0 control characters from OOXML output", () => {
  // Disallowed control chars: \u0000-\u0008, \u000B, \u000C, \u000E-\u001F, \uFFFE, \uFFFF
  // Allowed whitespace: \u0009 (tab), \u000A (LF), \u000D (CR)
  const hostileString = "Safe\u0000Text\u0007With\u0008Chars\u000BAnd\u000CMore\u001FEnd\uFFFE\uFFFF\t\n\r<>&'\"";
  const stripped = stripInvalidXml(hostileString);
  // oxlint-disable-next-line no-control-regex -- testing XML 1.0 disallowed control character stripping
  assert.deepStrictEqual(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/.test(stripped), false);
  assert.deepStrictEqual(stripped.includes("\t\n\r"), true);

  const escaped = escapeXml(hostileString);
  // oxlint-disable-next-line no-control-regex -- testing XML 1.0 disallowed control character stripping
  assert.deepStrictEqual(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/.test(escaped), false);
  assert.deepStrictEqual(escaped.includes("&lt;&gt;&amp;&apos;&quot;"), true);

  // Check Word XML builders
  const headingXml = buildHeadingXml("Heading\u0003Title", 1);
  assert.deepStrictEqual(headingXml.includes("\u0003"), false);
  const paraXml = buildParagraphXml("Para\u000CBody");
  assert.deepStrictEqual(paraXml.includes("\u000C"), false);
  const itemXml = buildListItemXml("- Bullet\u001BItem");
  assert.deepStrictEqual(itemXml.includes("\u001B"), false);

  // Check Excel XML builder with control chars in numbers and strings
  const sheetXml = generateWorksheetXml([["Cell\u0001Data", "Valid", "12\u000834", "\u000042"]]);
  assert.deepStrictEqual(sheetXml.includes("\u0001"), false);
  assert.deepStrictEqual(sheetXml.includes("\u0008"), false);
  assert.deepStrictEqual(sheetXml.includes("\u0000"), false);

  // Check null/undefined/empty handling
  assert.deepStrictEqual(stripInvalidXml(null), "");
  assert.deepStrictEqual(stripInvalidXml(undefined), "");
  assert.deepStrictEqual(escapeXml(null), "");
  assert.deepStrictEqual(escapeXml(undefined), "");

  // Check PPT XML builder
  const slideXml = generateSlideXml([
    { type: "heading", text: "Slide\u0005Title", readingOrder: 0, pageNumber: 1, source: "native" },
    { type: "paragraph", text: "Slide\u0007Body", readingOrder: 1, pageNumber: 1, source: "native" },
  ], 1);
  assert.deepStrictEqual(slideXml.includes("\u0005"), false);
  assert.deepStrictEqual(slideXml.includes("\u0007"), false);
});

test("conversions: pdfToExcel numeric detection handles decimals, thousands, commas, Infinity, and leading zeros", () => {
  const xml = generateWorksheetXml([
    [",", "Infinity", "-Infinity", "1e999", "0", "0.5", "-0.25", "1,234.56", "00123"],
  ]);
  assert.deepStrictEqual(xml.includes('<c r="A1" t="inlineStr"><is><t xml:space="preserve">,</t></is></c>'), true);
  assert.deepStrictEqual(xml.includes('<c r="B1" t="inlineStr"><is><t xml:space="preserve">Infinity</t></is></c>'), true);
  assert.deepStrictEqual(xml.includes('<c r="C1" t="inlineStr"><is><t xml:space="preserve">-Infinity</t></is></c>'), true);
  assert.deepStrictEqual(xml.includes('<c r="D1" t="inlineStr"><is><t xml:space="preserve">1e999</t></is></c>'), true);
  assert.deepStrictEqual(xml.includes('<c r="E1"><v>0</v></c>'), true);
  assert.deepStrictEqual(xml.includes('<c r="F1"><v>0.5</v></c>'), true);
  assert.deepStrictEqual(xml.includes('<c r="G1"><v>-0.25</v></c>'), true);
  assert.deepStrictEqual(xml.includes('<c r="H1"><v>1234.56</v></c>'), true);
  assert.deepStrictEqual(xml.includes('<c r="I1" t="inlineStr"><is><t xml:space="preserve">00123</t></is></c>'), true);
});

test("conversions: pdfToExcel sheet name sanitization replaces edge apostrophes without backtracking", async () => {
  const longInteriorApostrophes = `A'B${"'".repeat(40000)}C`;
  const longEdgeApostrophes = `${"'".repeat(40000)}A${"'".repeat(40000)}`;
  const xlsx = await packageXlsxSheets([
    { name: "'Quoted'", grid: [["ok"]] },
    { name: "'''", grid: [["only-quotes"]] },
    { name: longInteriorApostrophes, grid: [["interior"]] },
    { name: longEdgeApostrophes, grid: [["edges"]] },
  ]);
  const entries = await readZip(xlsx.buffer as ArrayBuffer);
  const wbXml = new TextDecoder().decode(entries.get("xl/workbook.xml")!);
  assert.deepStrictEqual(wbXml.includes('name="_Quoted_"'), true);
  assert.deepStrictEqual(wbXml.includes('name="_"'), true);
  assert.deepStrictEqual(wbXml.includes('name="A&apos;B_"'), true);
  assert.deepStrictEqual(wbXml.includes('name="_A_"'), true);
});

test("conversions: normalizeOoxmlPartPath trims slashes linearly and percent-decodes segments", () => {
  assert.deepStrictEqual(normalizeOoxmlPartPath("worksheets/sheet%31.xml", "//xl//"), "xl/worksheets/sheet1.xml");
  assert.deepStrictEqual(normalizeOoxmlPartPath("/worksheets/my%20sheet.xml", "xl"), "worksheets/my sheet.xml");
  assert.deepStrictEqual(normalizeOoxmlPartPath("worksheets/sheet%31.xml", ""), "worksheets/sheet1.xml");
  assert.deepStrictEqual(normalizeOoxmlPartPath("worksheets/100%.xml", "xl"), "xl/worksheets/100%.xml");
  assert.deepStrictEqual(normalizeOoxmlPartPath("../%78l/worksheets/sheet1.xml", "xl"), "xl/worksheets/sheet1.xml");
  assert.deepStrictEqual(normalizeOoxmlPartPath("worksheets/%2e%2e/other/sheet1.xml", "xl"), "xl/other/sheet1.xml");
  assert.deepStrictEqual(normalizeOoxmlPartPath("worksheets/my%20sheet.xml", "xl", false), "xl/worksheets/my%20sheet.xml");
  assert.deepStrictEqual(normalizeOoxmlPartPath("worksheets/%2e%2e/other/sheet1.xml", "xl", false), "xl/other/sheet1.xml");
});

test("conversions: selectWorkbookWorksheetTargets prefers exact percent-encoded entry and falls back to decoded", () => {
  const dummy = new Uint8Array([1]);
  const bothEntries = new Map<string, Uint8Array>([
    ["xl/worksheets/my%20sheet.xml", dummy],
    ["xl/worksheets/my sheet.xml", dummy],
  ]);
  const bothPicked = selectWorkbookWorksheetTargets(bothEntries, [
    { name: "Encoded", target: "worksheets/my%20sheet.xml" },
  ]);
  assert.deepStrictEqual(bothPicked, [{ key: "xl/worksheets/my%20sheet.xml", name: "Encoded" }]);

  const decodedOnly = new Map<string, Uint8Array>([["xl/worksheets/my sheet.xml", dummy]]);
  const decodedPicked = selectWorkbookWorksheetTargets(decodedOnly, [
    { name: "Decoded", target: "worksheets/my%20sheet.xml" },
  ]);
  assert.deepStrictEqual(decodedPicked, [{ key: "xl/worksheets/my sheet.xml", name: "Decoded" }]);

  const encodedOnly = new Map<string, Uint8Array>([["xl/worksheets/my%20sheet.xml", dummy]]);
  const encodedPicked = selectWorkbookWorksheetTargets(encodedOnly, [
    { name: "EncodedOnly", target: "worksheets/my%20sheet.xml" },
  ]);
  assert.deepStrictEqual(encodedPicked, [{ key: "xl/worksheets/my%20sheet.xml", name: "EncodedOnly" }]);

  const hiddenEntries = new Map<string, Uint8Array>([
    ["xl/worksheets/my%20sheet.xml", dummy],
    ["xl/worksheets/my sheet.xml", dummy],
  ]);
  assert.deepStrictEqual(
    selectWorkbookWorksheetTargets(hiddenEntries, [
      { name: "Secret", state: "hidden", target: "worksheets/my%20sheet.xml" },
    ]),
    [],
  );

  // Encoded dot-segment targets must prefer decoded path when both raw and decoded exist.
  const dotParentEntries = new Map<string, Uint8Array>([
    ["xl/my%20sheet.xml", dummy],
    ["xl/my sheet.xml", dummy],
  ]);
  assert.deepStrictEqual(
    selectWorkbookWorksheetTargets(dotParentEntries, [
      { name: "DotDot", target: "worksheets/%2e%2e/my%20sheet.xml" },
    ]),
    [{ key: "xl/my sheet.xml", name: "DotDot" }],
  );
  assert.deepStrictEqual(
    selectWorkbookWorksheetTargets(bothEntries, [
      { name: "SingleDot", target: "worksheets/%2E/my%20sheet.xml" },
    ]),
    [{ key: "xl/worksheets/my sheet.xml", name: "SingleDot" }],
  );
  const dotRawOnly = new Map<string, Uint8Array>([["xl/my%20sheet.xml", dummy]]);
  assert.deepStrictEqual(
    selectWorkbookWorksheetTargets(dotRawOnly, [
      { name: "DotDotFallback", target: "worksheets/%2e%2e/my%20sheet.xml" },
    ]),
    [{ key: "xl/my%20sheet.xml", name: "DotDotFallback" }],
  );

  // Visible encoded dot-segment fallback must NOT select a part declared hidden.
  assert.deepStrictEqual(
    selectWorkbookWorksheetTargets(dotRawOnly, [
      { name: "VisibleAlias", target: "worksheets/%2e%2e/my%20sheet.xml" },
      { name: "Secret", state: "hidden", target: "my%20sheet.xml" },
    ]),
    [],
  );
  assert.deepStrictEqual(
    selectWorkbookWorksheetTargets(encodedOnly, [
      { name: "Secret", state: "hidden", target: "worksheets/my%20sheet.xml" },
      { name: "VisibleDotAlias", target: "worksheets/%2E/my%20sheet.xml" },
    ]),
    [],
  );

  // When encoded and decoded ZIP entries are distinct, hiding the encoded entry
  // must NOT exclude the distinct visible decoded worksheet.
  assert.deepStrictEqual(
    selectWorkbookWorksheetTargets(bothEntries, [
      { name: "Secret", state: "hidden", target: "worksheets/my%20sheet.xml" },
      { name: "Visible", target: "worksheets/my sheet.xml" },
    ]),
    [{ key: "xl/worksheets/my sheet.xml", name: "Visible" }],
  );
  assert.deepStrictEqual(
    selectWorkbookWorksheetTargets(bothEntries, [
      { name: "Secret", state: "hidden", target: "worksheets/my%20sheet.xml" },
      { name: "VisibleDot", target: "worksheets/%2E/my%20sheet.xml" },
    ]),
    [{ key: "xl/worksheets/my sheet.xml", name: "VisibleDot" }],
  );
});

test("conversions: extractWorksheetGrids decodes XML char refs in hidden rels and preserves distinct visible sheet", async () => {
  const enc = new TextEncoder();
  const sheetXml = (val: string) =>
    enc.encode(
      `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${val}</t></is></c></row></sheetData></worksheet>`,
    );

  // 1. Hidden relationship spelled with XML numeric char ref (&#x25;) must block
  //    an encoded-dot fallback to the same percent-preserving ZIP key.
  const hiddenAliasZip = await writeZip([
    {
      name: "xl/workbook.xml",
      data: enc.encode(
        `<workbook><sheets><sheet name="VisibleAlias" r:id="rId1"/><sheet name="Secret" state="hidden" r:id="rId2"/></sheets></workbook>`,
      ),
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: enc.encode(
        `<Relationships><Relationship Id="rId1" Target="worksheets/%2e/my%20sheet.xml"/><Relationship Id="rId2" Target="worksheets/my&#x25;20sheet.xml"/></Relationships>`,
      ),
    },
    { name: "xl/worksheets/my%20sheet.xml", data: sheetXml("TOP_SECRET") },
  ]);
  let rejected = false;
  try {
    await extractWorksheetGrids(new File([hiddenAliasZip as BlobPart], "alias.xlsx"));
  } catch (err) {
    rejected = err instanceof Error && /No worksheet found/i.test(err.message);
  }
  assert.deepStrictEqual(rejected, true);

  // 2. When both encoded (hidden) and decoded (visible) entries exist, return only the visible sheet.
  const distinctZip = await writeZip([
    {
      name: "xl/workbook.xml",
      data: enc.encode(
        `<workbook><sheets><sheet name="Secret" state="hidden" r:id="rId1"/><sheet name="Public" r:id="rId2"/></sheets></workbook>`,
      ),
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: enc.encode(
        `<Relationships><Relationship Id="rId1" Target="worksheets/my%20sheet.xml"/><Relationship Id="rId2" Target="worksheets/my sheet.xml"/></Relationships>`,
      ),
    },
    { name: "xl/worksheets/my%20sheet.xml", data: sheetXml("TOP_SECRET") },
    { name: "xl/worksheets/my sheet.xml", data: sheetXml("PUBLIC_VALUE") },
  ]);
  const grids = await extractWorksheetGrids(new File([distinctZip as BlobPart], "distinct.xlsx"));
  assert.deepStrictEqual(grids.length, 1);
  assert.deepStrictEqual(grids[0].name, "Public");
  assert.deepStrictEqual(grids[0].grid, [["PUBLIC_VALUE"]]);
});

test("barcodes: parseBarcodePayload splits iCal SUMMARY at first colon outside quoted params", () => {
  const ical = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    'SUMMARY;ALTREP="https://example.com/event":Quarterly Review',
    'LOCATION;ALTREP="https://maps.example.com/a:b":Room 42: East',
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const parsed = parseBarcodePayload(ical);
  assert.deepStrictEqual(parsed.kind, "ical");
  assert.deepStrictEqual(parsed.fields.summary, "Quarterly Review");
  assert.deepStrictEqual(parsed.fields.location, "Room 42: East");
});
