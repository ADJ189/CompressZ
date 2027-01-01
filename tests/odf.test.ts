import { test } from "node:test";
import assert from "node:assert/strict";
import { readZip, writeZip } from "../src/lib/zip.ts";
import { identifyHeader, detectFileTypeAndActions } from "../src/lib/fileRouter.ts";
import { extensionForMime } from "../src/lib/types.ts";
import {
  MIME_ODP,
  MIME_ODS,
  MIME_ODT,
  csvToOds,
  docxToOdt,
  encodeOdpFromSlides,
  encodeOdsFromSheets,
  encodeOdtFromBlocks,
  makeDocBlock,
  odpToPptx,
  odpToText,
  odsToCsv,
  odsToXlsx,
  odtToDocx,
  odtToHtml,
  odtToMarkdown,
  odtToText,
  parseOdp,
  parseOds,
  parseOdt,
  pptxToOdp,
  xlsxToOds,
} from "../src/lib/conversions/odf.ts";
import {
  MIME_RTF,
  docxToRtf,
  encodeRtfFromPages,
  odtToRtf,
  parseRtf,
  rtfToDocx,
  rtfToHtml,
  rtfToOdt,
  rtfToText,
} from "../src/lib/conversions/rtf.ts";
import {
  MIME_EPUB,
  docxToEpub,
  encodeEpubFromPages,
  epubToMarkdown,
  epubToText,
  odtToEpub,
  parseEpub,
  stripMarkupToText,
} from "../src/lib/conversions/epub.ts";
import { packageDocx } from "../src/lib/conversions/pdfToWord.ts";
import { packageXlsx } from "../src/lib/conversions/pdfToExcel.ts";
import { packagePptx } from "../src/lib/conversions/pdfToPpt.ts";
import { gridToCsv } from "../src/lib/conversions/excelToPdf.ts";

test("odf: ODT encodes uncompressed mimetype #1 and round-trips text, lists, and tables", async () => {
  const bytes = await encodeOdtFromBlocks(
    [
      [
        { type: "heading", level: 1, text: "Quarterly Summary" },
        { type: "paragraph", text: "All metrics computed locally." },
        { type: "list-item", text: "Zero server uploads" },
        { type: "table", rows: [["Engine", "Status"], ["CompressZ", "Ready"]] },
      ],
    ],
    { title: "Q4 Report" },
  );

  // Per OASIS ODF spec, local header #1 starts at byte 0, filename "mimetype" at 30, data at 38 uncompressed.
  const rawAscii = new TextDecoder("latin1").decode(bytes.subarray(0, 128));
  assert.ok(rawAscii.includes(`mimetype${MIME_ODT}`), "Expected stored mimetype entry at container start");
  assert.deepStrictEqual(identifyHeader(bytes.subarray(0, 128)), "odt");
  assert.deepStrictEqual(extensionForMime(MIME_ODT), "odt");

  const parsed = await parseOdt(bytes);
  assert.deepStrictEqual(parsed.title, "Q4 Report");
  assert.ok(parsed.plainText.includes("Quarterly Summary"));
  assert.ok(parsed.plainText.includes("Zero server uploads"));
  assert.ok(parsed.plainText.includes("CompressZ\tReady"));

  const mdBlob = await odtToMarkdown(bytes);
  const mdText = await mdBlob.text();
  assert.ok(mdText.includes("# Quarterly Summary"));
  assert.ok(mdText.includes("- Zero server uploads"));

  const htmlBlob = await odtToHtml(bytes);
  const html = await htmlBlob.text();
  assert.ok(html.includes("<h1>Quarterly Summary</h1>"));

  const txtBlob = await odtToText(bytes);
  assert.ok((await txtBlob.text()).includes("All metrics computed locally."));
});

test("odf: ODS skips sparse repeated empty padding and CSV neutralizes formulas", async () => {
  const te = new TextEncoder();
  const sparseOds = await writeZip([
    { name: "mimetype", data: te.encode(MIME_ODS), store: true },
    {
      name: "content.xml",
      data: te.encode(`<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0">
  <office:body><office:spreadsheet>
    <table:table table:name="Calc">
      <table:table-row>
        <table:table-cell office:value-type="string"><text:p>Name</text:p></table:table-cell>
        <table:table-cell office:value-type="string"><text:p>Formula</text:p></table:table-cell>
        <table:table-cell table:number-columns-repeated="16382"/>
      </table:table-row>
      <table:table-row>
        <table:table-cell office:value-type="string"><text:p>Total</text:p></table:table-cell>
        <table:table-cell office:value-type="string"><text:p>=SUM(A1:A2)</text:p></table:table-cell>
      </table:table-row>
    </table:table>
  </office:spreadsheet></office:body>
</office:document-content>`),
    },
  ]);

  assert.deepStrictEqual(identifyHeader(sparseOds.subarray(0, 128)), "ods");
  const sheets = await parseOds(sparseOds);
  assert.deepStrictEqual(sheets.length, 1);
  assert.deepStrictEqual(sheets[0].grid, [
    ["Name", "Formula"],
    ["Total", "=SUM(A1:A2)"],
  ]);

  const csvBlob = await odsToCsv(sparseOds);
  const csv = await csvBlob.text();
  assert.ok(csv.includes("'=SUM(A1:A2)"), "Expected CSV formula injection guard");

  const reencodedOdsBlob = await csvToOds(te.encode("A,B\n1,2\n"));
  const reencodedSheets = await parseOds(new Uint8Array(await reencodedOdsBlob.arrayBuffer()));
  assert.deepStrictEqual(reencodedSheets[0].grid, [
    ["A", "B"],
    ["1", "2"],
  ]);
});

test("odf: cross-conversions DOCX<->ODT, XLSX<->ODS, and PPTX<->ODP preserve content", async () => {
  const docxBytes = await packageDocx([[
    makeDocBlock("heading", "Cross Doc Title", 1, { level: 1 }),
    makeDocBlock("paragraph", "Converted between DOCX and ODT.", 2),
  ]]);
  const odtBlob = await docxToOdt(docxBytes);
  const odtParsed = await parseOdt(new Uint8Array(await odtBlob.arrayBuffer()));
  assert.ok(odtParsed.plainText.includes("Cross Doc Title"));
  assert.ok(odtParsed.plainText.includes("Converted between DOCX and ODT."));

  const backDocx = await odtToDocx(new Uint8Array(await odtBlob.arrayBuffer()));
  const backDocxEntries = await readZip(await backDocx.arrayBuffer());
  assert.ok(backDocxEntries.has("word/document.xml"));
  assert.ok(new TextDecoder().decode(backDocxEntries.get("word/document.xml")).includes("Cross Doc Title"));

  const xlsxBytes = await packageXlsx([["Month", "Revenue"], ["Jan", "4200"]]);
  const odsBlob = await xlsxToOds(new File([new Uint8Array(xlsxBytes)], "rev.xlsx"));
  const odsBytes = new Uint8Array(await odsBlob.arrayBuffer());
  const odsSheets = await parseOds(odsBytes);
  assert.deepStrictEqual(odsSheets[0].grid, [["Month", "Revenue"], ["Jan", "4200"]]);
  const backXlsx = await odsToXlsx(odsBytes);
  const backXlsxEntries = await readZip(await backXlsx.arrayBuffer());
  assert.ok(new TextDecoder().decode(backXlsxEntries.get("xl/worksheets/sheet1.xml")).includes("4200"));

  const pptxBytes = await packagePptx([[
    makeDocBlock("heading", "Deck Heading", 1, { level: 1 }),
    makeDocBlock("paragraph", "Slide bullet point", 2),
  ]]);
  const odpBlob = await pptxToOdp(pptxBytes);
  const odpBytes = await odpBlob.arrayBuffer();
  const odpUint8 = new Uint8Array(odpBytes);
  assert.deepStrictEqual(identifyHeader(odpUint8.subarray(0, 128)), "odp");
  assert.deepStrictEqual(extensionForMime(MIME_ODP), "odp");
  const customOds = await encodeOdsFromSheets([{ name: "Sheet1", grid: [["K", "V"], ["1", "2"]] }]);
  assert.deepStrictEqual((await parseOds(customOds))[0].grid, [["K", "V"], ["1", "2"]]);
  const odpParsed = await parseOdp(odpUint8);
  assert.ok(odpParsed.allTexts.includes("Deck Heading"));
  const odpTxt = await (await odpToText(odpUint8)).text();
  assert.ok(odpTxt.includes("Slide bullet point"));
  const backPptx = await odpToPptx(odpUint8);
  const backPptxEntries = await readZip(await backPptx.arrayBuffer());
  assert.ok(backPptxEntries.has("ppt/slides/slide1.xml"));
});

test("rtf: parser decodes Unicode/hex escapes, skips fonttbl/pict, and cross-converts safely", async () => {
  const sampleRtf =
    "{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}{\\*\\generator IgnoreMe}" +
    "{\\pict\\pngblip\\bin4 }}}}SentinelPictData}" +
    "{\\b\\fs36 Header Title}\\par Caf\\'e9 cost \\u8364?10 & <script>alert(1)</script>\\line KeptLine\\par" +
    "\\u55357?\\u56832?\\par" +
    "\\page Next Page\\par}";

  const rtfBytes = new TextEncoder().encode(sampleRtf);
  assert.deepStrictEqual(identifyHeader(rtfBytes), "rtf");
  assert.deepStrictEqual(extensionForMime(MIME_RTF), "rtf");

  const parsed = parseRtf(rtfBytes);
  assert.ok(!parsed.plainText.includes("Arial"));
  assert.ok(!parsed.plainText.includes("IgnoreMe"));
  assert.ok(!parsed.plainText.includes("SentinelPictData"));
  assert.ok(parsed.plainText.includes("Header Title"));
  assert.ok(parsed.plainText.includes("Café cost €10"));
  assert.ok(parsed.plainText.includes("KeptLine"));
  assert.ok(parsed.plainText.includes("\u{1F600}"), "RTF \\u surrogate pairs should combine to emoji");

  // Codepage 1251 raw & hex bytes must decode using \ansicpg1251
  const cp1251Bytes = new Uint8Array([
    ...new TextEncoder().encode("{\\rtf1\\ansi\\ansicpg1251 \\'cf\\'f0\\'e8\\'e2\\'e5\\'f2 "),
    0xec, 0xe8, 0xf0,
    ...new TextEncoder().encode("}"),
  ]);
  assert.ok(parseRtf(cp1251Bytes).plainText.includes("Привет мир"));

  // Codepage 932 raw DBCS bytes with 0x5c trail byte ('ソ' = 0x83 0x5c) + \pc / \pca code pages
  const cp932Raw = new Uint8Array([
    ...new TextEncoder().encode("{\\rtf1\\ansi\\ansicpg932 {\\fonttbl{\\f0 "),
    0x83, 0x5c,
    ...new TextEncoder().encode(";}}"),
    0x83, 0x5c, 0x20, 0x95, 0x5c,
    ...new TextEncoder().encode("}"),
  ]);
  assert.ok(parseRtf(cp932Raw).plainText.includes("ソ 表"));

  const pcBytes = new TextEncoder().encode("{\\rtf1\\pc \\'80\\'9b}");
  assert.ok(parseRtf(pcBytes).plainText.includes("Ç¢"));
  const pcaBytes = new TextEncoder().encode("{\\rtf1\\pca \\'80\\'9b}");
  assert.ok(parseRtf(pcaBytes).plainText.includes("Çø"));

  // Non-RTF plain text must be rejected
  let rejectedPlain = false;
  try {
    parseRtf(new TextEncoder().encode("plain text pretending to be rtf"));
  } catch {
    rejectedPlain = true;
  }
  assert.ok(rejectedPlain, "Expected parseRtf to reject plain text without RTF header");

  const html = await (await rtfToHtml(rtfBytes)).text();
  assert.ok(!html.includes("<script>"), "RTF to HTML must escape HTML tags");
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(html.includes("<br>"), "RTF \\line should preserve inline line break in HTML");
  assert.ok(html.includes("<h1>Header Title</h1>"));

  const docx = await rtfToDocx(rtfBytes);
  const rtfFromDocx = await docxToRtf(new Uint8Array(await docx.arrayBuffer()));
  assert.ok((await (await rtfToText(new Uint8Array(await rtfFromDocx.arrayBuffer()))).text()).includes("Header Title"));

  const odt = await rtfToOdt(rtfBytes);
  const backRtf = await odtToRtf(new Uint8Array(await odt.arrayBuffer()));
  assert.ok(parseRtf(new Uint8Array(await backRtf.arrayBuffer())).plainText.includes("Header Title"));

  const encodedRtf = encodeRtfFromPages([[{ type: "paragraph", text: "Zürich" }]]);
  assert.ok(parseRtf(encodedRtf).plainText.includes("Zürich"));
});

test("epub: OCF container encodes stored mimetype #1, honors spine order, and routes cleanly", async () => {
  const epubBytes = await encodeEpubFromPages("Test Novel", [
    [{ type: "heading", level: 1, text: "Chapter One" }, { type: "paragraph", text: "Opening line." }],
    [{ type: "heading", level: 1, text: "Chapter Two" }, { type: "list-item", text: "Point A" }],
  ]);
  const epubBytes2 = await encodeEpubFromPages("Test Novel", [
    [{ type: "paragraph", text: "Another export." }],
  ]);

  const rawAscii = new TextDecoder("latin1").decode(epubBytes.subarray(0, 128));
  assert.ok(rawAscii.includes(`mimetype${MIME_EPUB}`));
  assert.deepStrictEqual(identifyHeader(epubBytes.subarray(0, 128)), "epub");
  assert.deepStrictEqual(extensionForMime(MIME_EPUB), "epub");

  const opf1 = new TextDecoder().decode((await readZip(epubBytes.slice().buffer)).get("OEBPS/content.opf")!);
  const opf2 = new TextDecoder().decode((await readZip(epubBytes2.slice().buffer)).get("OEBPS/content.opf")!);
  assert.ok(opf1.includes('dcterms:modified'), "EPUB OPF should emit dcterms:modified");
  const id1 = opf1.match(/<dc:identifier[^>]*>([^<]+)<\/dc:identifier>/)?.[1];
  const id2 = opf2.match(/<dc:identifier[^>]*>([^<]+)<\/dc:identifier>/)?.[1];
  assert.ok(Boolean(id1) && Boolean(id2) && id1 !== id2, "Each EPUB export should get a unique dc:identifier");

  const parsed = await parseEpub(epubBytes);
  assert.deepStrictEqual(parsed.title, "Test Novel");
  assert.deepStrictEqual(parsed.chapters.length, 2);
  assert.ok(parsed.plainText.includes("Opening line."));
  assert.ok(
    parsed.plainText.indexOf("Opening line.") < parsed.plainText.indexOf("Point A"),
    "EPUB spine order must place Chapter One before Chapter Two",
  );
  const md = await (await epubToMarkdown(epubBytes)).text();
  assert.ok(md.includes("# Chapter Two"));
  assert.ok(md.indexOf("Opening line.") < md.indexOf("# Chapter Two"));
  assert.ok((await (await epubToText(epubBytes)).text()).includes("Point A"));

  // Mixed inline XHTML order + linear="no" exclusion + partial spine warning
  const customEpub = await writeZip([
    { name: "mimetype", data: new TextEncoder().encode(MIME_EPUB), store: true },
    {
      name: "META-INF/container.xml",
      data: new TextEncoder().encode(
        '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      ),
    },
    {
      name: "OEBPS/content.opf",
      data: new TextEncoder().encode(
        '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Partial</dc:title></metadata><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="missing.xhtml" media-type="application/xhtml+xml"/><item id="aux" href="aux.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/><itemref idref="aux" linear="no"/><itemref idref="c2"/></spine></package>',
      ),
    },
    {
      name: "OEBPS/ch1.xhtml",
      data: new TextEncoder().encode(
        '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>Before <em>middle</em> after</p></body></html>',
      ),
    },
    {
      name: "OEBPS/aux.xhtml",
      data: new TextEncoder().encode(
        '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>NonLinearAux</p></body></html>',
      ),
    },
  ]);
  const parsedPartial = await parseEpub(customEpub);
  assert.deepStrictEqual(parsedPartial.chapters.length, 1);
  assert.ok(parsedPartial.plainText.includes("Before middle after"));
  assert.ok(!parsedPartial.plainText.includes("NonLinearAux"));
  assert.deepStrictEqual(parsedPartial.warnings.length, 1);
  assert.deepStrictEqual(parsedPartial.warnings[0]?.code, "epub-missing-chapters");

  // Cross-conversion DOCX -> EPUB & ODT -> EPUB
  const odtBytes = await encodeOdtFromBlocks([[{ type: "heading", level: 1, text: "ODT Chapter" }]]);
  const epubFromOdt = await odtToEpub(odtBytes);
  assert.ok((await parseEpub(new Uint8Array(await epubFromOdt.arrayBuffer()))).plainText.includes("ODT Chapter"));

  const docxBytes = await packageDocx([[makeDocBlock("paragraph", "DOCX Chapter", 1)]]);
  const epubFromDocx = await docxToEpub(docxBytes, "Docx Book");
  assert.ok((await parseEpub(new Uint8Array(await epubFromDocx.arrayBuffer()))).title === "Docx Book");

  // fileRouter detection works even with extensionless blob + header bytes & MIME-only Office
  const epubDet = detectFileTypeAndActions(new File([new Uint8Array(epubBytes)], "book.bin"), epubBytes.subarray(0, 128));
  assert.deepStrictEqual(epubDet.category, "epub");
  const rtfMimeDet = detectFileTypeAndActions(new File([new TextEncoder().encode("{\\rtf1 hi}")], "doc.bin", { type: "text/rtf" }));
  assert.deepStrictEqual(rtfMimeDet.category, "rtf");
  assert.ok(
    Boolean(rtfMimeDet.conversionGroups?.some((g) => g.targets.some((t) => t.format === "HTML"))) &&
      rtfMimeDet.actions.some((a) => a.route.includes("to=html")),
  );

  const odpDet = detectFileTypeAndActions(
    new File([new Uint8Array(await encodeOdpFromSlides([[{ type: "paragraph", text: "Hi" }]]))], "deck.odp"),
  );
  assert.deepStrictEqual(odpDet.category, "odp");

  // ODT mixed inline order, table-header-rows, pipe escaping, and ODS sparse + identifier preservation + multi-sheet XLSX
  const odfMixedXml = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
  <office:body><office:text>
    <text:p>Hello <text:span>world</text:span>!</text:p>
    <table:table>
      <table:table-header-rows><table:table-row><table:table-cell><text:p>H|1</text:p></table:table-cell></table:table-row></table:table-header-rows>
      <table:table-row><table:table-cell><text:p>Body\\|Cell</text:p></table:table-cell></table:table-row>
    </table:table>
  </office:text></office:body>
</office:document-content>`;
  const mixedOdt = await writeZip([
    { name: "mimetype", data: new TextEncoder().encode(MIME_ODT), store: true },
    { name: "content.xml", data: new TextEncoder().encode(odfMixedXml) },
  ]);
  const parsedMixed = await parseOdt(mixedOdt);
  assert.ok(parsedMixed.plainText.includes("Hello world!"));
  const mixedMd = await (await odtToMarkdown(mixedOdt)).text();
  assert.ok(mixedMd.includes("H\\|1") && mixedMd.includes("Body\\\\\\|Cell"));

  const odsFromCsv = await csvToOds(new TextEncoder().encode("ID,Val\n007,42"));
  const parsedCsvOds = await parseOds(new Uint8Array(await odsFromCsv.arrayBuffer()));
  assert.deepStrictEqual(parsedCsvOds[0].grid[1][0], "007");
  const multiOds = await encodeOdsFromSheets([
    { name: "First", grid: [["A", "1"]] },
    { name: "Second", grid: [["B", "2"]] },
  ]);
  const xlsxBlob = await odsToXlsx(multiOds);
  const xlsxFiles = await readZip(await xlsxBlob.arrayBuffer());
  assert.ok(xlsxFiles.has("xl/worksheets/sheet1.xml") && xlsxFiles.has("xl/worksheets/sheet2.xml"));

  // Deeply nested ODT inline spans must traverse iteratively without stack overflow
  const deepDepth = 4000;
  const deepOdtXml = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
  <office:body><office:text><text:p>${"<text:span>".repeat(deepDepth)}DeepLeaf${"</text:span>".repeat(deepDepth)}</text:p></office:text></office:body>
</office:document-content>`;
  const deepOdt = await writeZip([
    { name: "mimetype", data: new TextEncoder().encode(MIME_ODT), store: true },
    { name: "content.xml", data: new TextEncoder().encode(deepOdtXml) },
  ]);
  assert.ok((await parseOdt(deepOdt)).plainText.includes("DeepLeaf"));

  // XLSX sheet names strip/replace edge apostrophes & CSV leaves negative scientific notation unquoted
  const quotedSheetOds = await encodeOdsFromSheets([
    { name: "'Report'", grid: [["Val"], ["-1E-5"]] },
  ]);
  const quotedXlsx = await readZip(await (await odsToXlsx(quotedSheetOds)).arrayBuffer());
  const wbXml = new TextDecoder().decode(quotedXlsx.get("xl/workbook.xml")!);
  const sheetNameMatch = wbXml.match(/<sheet[^>]*name="([^"]+)"/);
  assert.ok(sheetNameMatch !== null);
  assert.ok(!sheetNameMatch[1].startsWith("'") && !sheetNameMatch[1].endsWith("'"));

  assert.deepStrictEqual(
    gridToCsv([["-1E-5", "-1.25e+3", "-1+2", "=SUM(A1:A2)"]]),
    "-1E-5,-1.25e+3,'-1+2,'=SUM(A1:A2)",
  );

  // Fallback XHTML/HTML stripping must safely drop <script>/<style> even with spaces in closing tags
  const stripped = stripMarkupToText(
    "<div>Hello<script>evil()</script > <style type='text/css'>a{}</style\t\nfoo='>'>World</div>",
  );
  assert.deepStrictEqual(stripped, "Hello World");
});
