import { test } from "node:test";
import assert from "node:assert/strict";
import { writeZip } from "../src/lib/zip.ts";
import { resetPdfLibForTesting, setPdfLibForTesting } from "../src/lib/pdfLibs.ts";
import type { EngineWarning } from "../src/lib/types.ts";
import {
  convertDocxToVectorPdf,
  convertPptxToVectorPdf,
  convertXlsxToVectorPdf,
  parseDocxToBlocks,
  parsePptxSlides,
  resetVectorOfficeFontCacheForTesting,
} from "../src/lib/conversions/vectorOfficePdf.ts";

interface DrawnTextCall {
  pageIndex: number;
  text: string;
  x: number;
  y: number;
  size: number;
}

function createFakePdfLib() {
  const pages: Array<{
    width: number;
    height: number;
    texts: DrawnTextCall[];
    rects: Array<{ x: number; y: number; width: number; height: number }>;
  }> = [];

  const fakeDoc = {
    registerFontkit() {},
    async embedFont() {
      return {
        widthOfTextAtSize(text: string, size: number) {
          return text.length * size * 0.55;
        },
      };
    },
    async embedPng() {
      return { width: 100, height: 50 };
    },
    async embedJpg() {
      return { width: 100, height: 50 };
    },
    addPage([width, height]: [number, number] = [612, 792]) {
      const pageIndex = pages.length;
      const pageState = {
        width,
        height,
        texts: [] as DrawnTextCall[],
        rects: [] as Array<{ x: number; y: number; width: number; height: number }>,
      };
      pages.push(pageState);
      return {
        drawText(text: string, opts: { x: number; y: number; size: number }) {
          pageState.texts.push({
            pageIndex,
            text,
            x: opts.x,
            y: opts.y,
            size: opts.size,
          });
        },
        drawRectangle(opts: { x: number; y: number; width: number; height: number }) {
          pageState.rects.push({ x: opts.x, y: opts.y, width: opts.width, height: opts.height });
        },
        drawImage() {},
      };
    },
    async save() {
      return new TextEncoder().encode("%PDF-1.7\n%%EOF");
    },
  };

  return {
    pages,
    lib: {
      StandardFonts: {
        Helvetica: "Helvetica",
        HelveticaBold: "HelveticaBold",
        HelveticaOblique: "HelveticaOblique",
        HelveticaBoldOblique: "HelveticaBoldOblique",
      },
      rgb: (r: number, g: number, b: number) => ({ r, g, b }),
      PDFDocument: {
        async create() {
          return fakeDoc;
        },
      },
    },
  };
}

test("vectorOfficePdf: parseDocxToBlocks works headlessly and preserves w:hyperlink runs & line breaks", async () => {
  const enc = new TextEncoder();
  const docXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    <w:p>
      <w:r><w:t>Visit </w:t></w:r>
      <w:hyperlink r:id="rId1"><w:r><w:t>CompressZ</w:t></w:r></w:hyperlink>
      <w:r><w:br/><w:t>Next line</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`;

  const entries = new Map<string, Uint8Array>([["word/document.xml", enc.encode(docXml)]]);
  const parsed = parseDocxToBlocks(entries);
  assert.deepStrictEqual(parsed.blocks.length, 1);
  const text = (parsed.blocks[0].runs ?? []).map((r) => r.text).join("");
  assert.deepStrictEqual(text, "Visit CompressZ\nNext line");

  const fake = createFakePdfLib();
  setPdfLibForTesting(fake.lib);
  try {
    const docx = await writeZip([{ name: "word/document.xml", data: enc.encode(docXml) }]);
    await convertDocxToVectorPdf(docx);
    const drawn = fake.pages.flatMap((p) => p.texts.map((t) => t.text));
    assert.deepStrictEqual(drawn.includes("Visit CompressZ"), true);
    assert.deepStrictEqual(drawn.includes("Next line"), true);
  } finally {
    resetPdfLibForTesting();
  }
});

test("vectorOfficePdf: wrapLines splits long uninterrupted words and paginates tall DOCX table rows", async () => {
  const enc = new TextEncoder();
  const longWord = "Supercalifragilisticexpialidocious".repeat(4);
  const tallCellParagraphs = Array.from({ length: 80 }, (_, idx) => `<w:p><w:r><w:t>RowLine${idx + 1}</w:t></w:r></w:p>`).join("");
  const docXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>${longWord}</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc>${tallCellParagraphs}</w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`;

  const fake = createFakePdfLib();
  setPdfLibForTesting(fake.lib);
  try {
    const docx = await writeZip([{ name: "word/document.xml", data: enc.encode(docXml) }]);
    await convertDocxToVectorPdf(docx);
    // Long uninterrupted word must be split across multiple drawn lines
    const firstPage = fake.pages[0];
    assert.ok(firstPage.texts.length >= 2, "Expected long uninterrupted word to wrap onto multiple lines");
    for (const t of firstPage.texts) {
      assert.ok(t.text.length < longWord.length, "Wrapped chunk must be shorter than full unbreakable word");
    }
    // Tall 80-line table row must split across multiple pages instead of overflowing bottom margin
    assert.ok(fake.pages.length >= 2, `Expected tall table row to paginate across >=2 pages, got ${fake.pages.length}`);
    for (const p of fake.pages) {
      for (const t of p.texts) {
        assert.ok(t.y >= 60, `Text y=${t.y} drew past bottom margin`);
      }
    }
  } finally {
    resetPdfLibForTesting();
  }
});

test("vectorOfficePdf: parsePptxSlides uses r:id all-or-fallback, nested grpSp transforms, and multi-line table warnings", async () => {
  const enc = new TextEncoder();
  const presXml = `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId2"/>
    <p:sldId id="257" r:id="rId1"/>
  </p:sldIdLst>
</p:presentation>`;
  const presRels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="/ppt/slides/slide2.xml"/>
</Relationships>`;
  const slide1Xml = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:txBody><a:p><a:r><a:t>SlideOneText</a:t></a:r></a:p></p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:sld>`;
  const slide2Xml = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:grpSp>
      <p:grpSpPr><a:xfrm>
        <a:off x="1270000" y="1270000"/><a:ext cx="2540000" cy="1270000"/>
        <a:chOff x="0" y="0"/><a:chExt cx="1270000" cy="1270000"/>
      </a:xfrm></p:grpSpPr>
      <p:sp>
        <p:spPr><a:xfrm><a:off x="127000" y="127000"/><a:ext cx="635000" cy="254000"/></a:xfrm></p:spPr>
        <p:txBody><a:p><a:r><a:t>GroupedChild</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:grpSp>
    <p:graphicFrame>
      <p:xfrm><a:off x="635000" y="635000"/><a:ext cx="1270000" cy="406400"/></p:xfrm>
      <a:tbl>
        <a:tr><a:tc><a:txBody><a:p><a:r><a:t>Cell word one two three four five six seven eight nine ten eleven twelve</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
      </a:tbl>
    </p:graphicFrame>
  </p:spTree></p:cSld>
</p:sld>`;

  const entries = new Map<string, Uint8Array>([
    ["ppt/presentation.xml", enc.encode(presXml)],
    ["ppt/_rels/presentation.xml.rels", enc.encode(presRels)],
    ["ppt/slides/slide1.xml", enc.encode(slide1Xml)],
    ["ppt/slides/slide2.xml", enc.encode(slide2Xml)],
  ]);

  const parsed = parsePptxSlides(entries);
  assert.deepStrictEqual(parsed.slides.length, 2);
  // Presentation order is slide2 (rId2) then slide1 (rId1)
  assert.deepStrictEqual(parsed.slides[0].shapes[0].paragraphs[0].text, "GroupedChild");
  // Group transform: offset 100pt + 10pt * 2x scale = 120pt
  assert.deepStrictEqual(parsed.slides[0].shapes[0].xPt, 120);
  assert.deepStrictEqual(parsed.slides[0].shapes[0].wPt, 100);
  assert.deepStrictEqual(parsed.slides[1].shapes[0].paragraphs[0].text, "SlideOneText");

  // Partial sldId resolution must fall back to filename order instead of dropping slide1
  const partialRels = presRels.replace('<Relationship Id="rId1"', '<Relationship Id="rIdMissing"');
  const partialParsed = parsePptxSlides(
    new Map([
      ["ppt/presentation.xml", enc.encode(presXml)],
      ["ppt/_rels/presentation.xml.rels", enc.encode(partialRels)],
      ["ppt/slides/slide1.xml", enc.encode(slide1Xml)],
      ["ppt/slides/slide2.xml", enc.encode(slide2Xml)],
    ]),
  );
  assert.deepStrictEqual(partialParsed.slides.length, 2);
  assert.deepStrictEqual(partialParsed.slides[0].shapes[0].paragraphs[0].text, "SlideOneText");

  const fake = createFakePdfLib();
  setPdfLibForTesting(fake.lib);
  try {
    const pptx = await writeZip([
      { name: "ppt/presentation.xml", data: enc.encode(presXml) },
      { name: "ppt/_rels/presentation.xml.rels", data: enc.encode(presRels) },
      { name: "ppt/slides/slide1.xml", data: enc.encode(slide1Xml) },
      { name: "ppt/slides/slide2.xml", data: enc.encode(slide2Xml) },
    ]);
    const warnings: EngineWarning[] = [];
    await convertPptxToVectorPdf(pptx, { onWarning: (w) => warnings.push(w) });
    // Table has height 32pt (406400 / 12700 = 32pt) -> 2 lines fit, and excess lines emit warning
    const tableLines = fake.pages[0].texts.filter((t) => t.text.includes("Cell") || t.text.includes("word") || t.text.includes("three") || t.text.includes("four"));
    assert.deepStrictEqual(tableLines.length, 2, `Expected 2 table lines to render in 32pt row, got ${tableLines.length}`);
    assert.deepStrictEqual(warnings.some((w) => w.code === "vector-pptx-table-truncated"), true);
  } finally {
    resetPdfLibForTesting();
  }
});

test("vectorOfficePdf: XLSX resolves xl/ baseDir targets without double-prefixing and guards sparse drawn area", async () => {
  const enc = new TextEncoder();
  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="xl/worksheets/sheet1.xml"/>
</Relationships>`;
  const wbXml = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="SparseSheet" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;
  const sparseSheetXml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Top</t></is></c></row>
    <row r="50000"><c r="AZ50000" t="inlineStr"><is><t>SparseFar</t></is></c></row>
  </sheetData>
</worksheet>`;
  const tallCellLines = Array.from({ length: 75 }, (_, i) => `XlsxLine${i + 1}`).join("\n");
  const tallRowSheetXml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Header</t></is></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>${tallCellLines}</t></is></c></row>
  </sheetData>
</worksheet>`;

  const fake = createFakePdfLib();
  setPdfLibForTesting(fake.lib);
  try {
    const xlsx = await writeZip([
      { name: "xl/_rels/workbook.xml.rels", data: enc.encode(relsXml) },
      { name: "xl/workbook.xml", data: enc.encode(wbXml) },
      { name: "xl/worksheets/sheet1.xml", data: enc.encode(sparseSheetXml) },
    ]);
    let msg = "";
    try {
      await convertXlsxToVectorPdf(xlsx);
    } catch (err) {
      msg = err instanceof Error ? err.message : String(err);
    }
    assert.deepStrictEqual(/drawn area .* exceeds safety limit/i.test(msg), true, `Unexpected message: ${msg}`);

    // Also verify xl/ target resolution and tall XLSX row splitting across pages
    const tallXlsx = await writeZip([
      { name: "xl/_rels/workbook.xml.rels", data: enc.encode(relsXml) },
      { name: "xl/workbook.xml", data: enc.encode(wbXml) },
      { name: "xl/worksheets/sheet1.xml", data: enc.encode(tallRowSheetXml) },
    ]);
    await convertXlsxToVectorPdf(tallXlsx);
    assert.ok(fake.pages.length >= 2, `Expected tall XLSX row to paginate across >=2 pages, got ${fake.pages.length}`);
    for (const p of fake.pages) {
      for (const t of p.texts) {
        assert.ok(t.y >= 36, `XLSX text y=${t.y} drew past bottom margin`);
      }
    }
  } finally {
    resetPdfLibForTesting();
  }
});

test("vectorOfficePdf: reports unsupported glyphs (e.g. 中文) and deduplicates concurrent Noto Sans fetches with retry", async () => {
  const enc = new TextEncoder();
  const docChinese = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>Hello 中文</w:t></w:r></w:p></w:body>
</w:document>`;
  const docGreek = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>Ohm Ω</w:t></w:r></w:p></w:body>
</w:document>`;

  const fake = createFakePdfLib();
  setPdfLibForTesting(fake.lib);
  const origFetch = globalThis.fetch;
  resetVectorOfficeFontCacheForTesting();

  try {
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount++;
      throw new Error("offline");
    }) as typeof fetch;

    const docxCn = await writeZip([{ name: "word/document.xml", data: enc.encode(docChinese) }]);
    // Calling without onWarning must throw rather than returning an unqualified success
    let threw = false;
    try {
      await convertDocxToVectorPdf(docxCn);
    } catch (err) {
      threw = /cannot preserve some characters/i.test((err as Error).message);
    }
    assert.deepStrictEqual(threw, true);

    // Calling with onWarning records the warning and identifies the unsupported characters
    const warnings: EngineWarning[] = [];
    await convertDocxToVectorPdf(docxCn, { onWarning: (w) => warnings.push(w) });
    assert.deepStrictEqual(warnings.length, 1);
    assert.deepStrictEqual(warnings[0].code, "vector-font-unsupported-glyphs");
    assert.deepStrictEqual(warnings[0].detail?.includes("中"), true);

    // Concurrent failed fetch allows subsequent retry once connectivity returns
    const docxGr = await writeZip([{ name: "word/document.xml", data: enc.encode(docGreek) }]);
    let resolveFetch!: (value: Response) => void;
    fetchCount = 0;
    globalThis.fetch = (() => {
      fetchCount++;
      return new Promise<Response>((res) => {
        resolveFetch = res;
      });
    }) as typeof fetch;

    const p1 = convertDocxToVectorPdf(docxGr, { onWarning: () => {} });
    const p2 = convertDocxToVectorPdf(docxGr, { onWarning: () => {} });
    // Let both reach fetchNotoSansBytes
    await new Promise((r) => setTimeout(r, 20));
    assert.deepStrictEqual(fetchCount, 1, "Concurrent conversions must share the pending Noto Sans fetch promise");
    resolveFetch(new Response(null, { status: 503 }));
    await Promise.all([p1, p2]);

    // After failure, promise cache is cleared so a subsequent conversion retries fetch
    globalThis.fetch = (async () => {
      fetchCount++;
      return new Response(null, { status: 503 });
    }) as typeof fetch;
    await convertDocxToVectorPdf(docxGr, { onWarning: () => {} });
    assert.deepStrictEqual(fetchCount, 2, "Failed Noto Sans fetch must allow a later retry");
  } finally {
    globalThis.fetch = origFetch;
    resetVectorOfficeFontCacheForTesting();
    resetPdfLibForTesting();
  }
});

test("vectorOfficePdf: XLSX resolves root-relative and percent-encoded worksheet targets without double-rebasing", async () => {
  const enc = new TextEncoder();
  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/worksheets/sheet%31.xml"/>
</Relationships>`;
  const wbXml = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="RootSheet" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;
  const sheetXml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>RootTargetFound</t></is></c></row>
  </sheetData>
</worksheet>`;

  const fake = createFakePdfLib();
  setPdfLibForTesting(fake.lib);
  try {
    const xlsx = await writeZip([
      { name: "xl/_rels/workbook.xml.rels", data: enc.encode(relsXml) },
      { name: "xl/workbook.xml", data: enc.encode(wbXml) },
      { name: "worksheets/sheet1.xml", data: enc.encode(sheetXml) },
    ]);
    await convertXlsxToVectorPdf(xlsx);
    const drawn = fake.pages.flatMap((p) => p.texts.map((t) => t.text));
    assert.deepStrictEqual(drawn.some((t) => t.includes("RootTargetFound")), true);
  } finally {
    resetPdfLibForTesting();
  }
});
