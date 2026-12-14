import { assert, assertEquals } from "./assert.ts";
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

Deno.test("odf: ODT encodes uncompressed mimetype #1 and round-trips text, lists, and tables", async () => {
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
  assert(rawAscii.includes(`mimetype${MIME_ODT}`), "Expected stored mimetype entry at container start");
  assertEquals(identifyHeader(bytes.subarray(0, 128)), "odt");
  assertEquals(extensionForMime(MIME_ODT), "odt");

  const parsed = await parseOdt(bytes);
  assertEquals(parsed.title, "Q4 Report");
  assert(parsed.plainText.includes("Quarterly Summary"));
  assert(parsed.plainText.includes("Zero server uploads"));
  assert(parsed.plainText.includes("CompressZ\tReady"));

  const mdBlob = await odtToMarkdown(bytes);
  const mdText = await mdBlob.text();
  assert(mdText.includes("# Quarterly Summary"));
  assert(mdText.includes("- Zero server uploads"));

  const htmlBlob = await odtToHtml(bytes);
  const html = await htmlBlob.text();
  assert(html.includes("<h1>Quarterly Summary</h1>"));

  const txtBlob = await odtToText(bytes);
  assert((await txtBlob.text()).includes("All metrics computed locally."));
});

Deno.test("odf: ODS skips sparse repeated empty padding and CSV neutralizes formulas", async () => {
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

  assertEquals(identifyHeader(sparseOds.subarray(0, 128)), "ods");
  const sheets = await parseOds(sparseOds);
  assertEquals(sheets.length, 1);
  assertEquals(sheets[0].grid, [
    ["Name", "Formula"],
    ["Total", "=SUM(A1:A2)"],
  ]);

  const csvBlob = await odsToCsv(sparseOds);
  const csv = await csvBlob.text();
  assert(csv.includes("'=SUM(A1:A2)"), "Expected CSV formula injection guard");

  const reencodedOdsBlob = await csvToOds(te.encode("A,B\n1,2\n"));
  const reencodedSheets = await parseOds(new Uint8Array(await reencodedOdsBlob.arrayBuffer()));
  assertEquals(reencodedSheets[0].grid, [
    ["A", "B"],
    ["1", "2"],
  ]);
});

Deno.test("odf: cross-conversions DOCX<->ODT, XLSX<->ODS, and PPTX<->ODP preserve content", async () => {
  const docxBytes = await packageDocx([[
    makeDocBlock("heading", "Cross Doc Title", 1, { level: 1 }),
    makeDocBlock("paragraph", "Converted between DOCX and ODT.", 2),
  ]]);
  const odtBlob = await docxToOdt(docxBytes);
  const odtParsed = await parseOdt(new Uint8Array(await odtBlob.arrayBuffer()));
  assert(odtParsed.plainText.includes("Cross Doc Title"));
  assert(odtParsed.plainText.includes("Converted between DOCX and ODT."));

  const backDocx = await odtToDocx(new Uint8Array(await odtBlob.arrayBuffer()));
  const backDocxEntries = await readZip(await backDocx.arrayBuffer());
  assert(backDocxEntries.has("word/document.xml"));
  assert(new TextDecoder().decode(backDocxEntries.get("word/document.xml")).includes("Cross Doc Title"));

  const xlsxBytes = await packageXlsx([["Month", "Revenue"], ["Jan", "4200"]]);
  const odsBlob = await xlsxToOds(new File([new Uint8Array(xlsxBytes)], "rev.xlsx"));
  const odsBytes = new Uint8Array(await odsBlob.arrayBuffer());
  const odsSheets = await parseOds(odsBytes);
  assertEquals(odsSheets[0].grid, [["Month", "Revenue"], ["Jan", "4200"]]);
  const backXlsx = await odsToXlsx(odsBytes);
  const backXlsxEntries = await readZip(await backXlsx.arrayBuffer());
  assert(new TextDecoder().decode(backXlsxEntries.get("xl/worksheets/sheet1.xml")).includes("4200"));

  const pptxBytes = await packagePptx([[
    makeDocBlock("heading", "Deck Heading", 1, { level: 1 }),
    makeDocBlock("paragraph", "Slide bullet point", 2),
  ]]);
  const odpBlob = await pptxToOdp(pptxBytes);
  const odpBytes = await odpBlob.arrayBuffer();
  const odpUint8 = new Uint8Array(odpBytes);
  assertEquals(identifyHeader(odpUint8.subarray(0, 128)), "odp");
  assertEquals(extensionForMime(MIME_ODP), "odp");
  const customOds = await encodeOdsFromSheets([{ name: "Sheet1", grid: [["K", "V"], ["1", "2"]] }]);
  assertEquals((await parseOds(customOds))[0].grid, [["K", "V"], ["1", "2"]]);
  const odpParsed = await parseOdp(odpUint8);
  assert(odpParsed.allTexts.includes("Deck Heading"));
  const odpTxt = await (await odpToText(odpUint8)).text();
  assert(odpTxt.includes("Slide bullet point"));
  const backPptx = await odpToPptx(odpUint8);
  const backPptxEntries = await readZip(await backPptx.arrayBuffer());
  assert(backPptxEntries.has("ppt/slides/slide1.xml"));
});

Deno.test("rtf: parser decodes Unicode/hex escapes, skips fonttbl/pict, and cross-converts safely", async () => {
  const sampleRtf =
    "{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}{\\*\\generator IgnoreMe}" +
    "{\\b\\fs36 Header Title}\\par Caf\\'e9 cost \\u8364?10 & <script>alert(1)</script>\\par" +
    "\\page Next Page\\par}";

  const rtfBytes = new TextEncoder().encode(sampleRtf);
  assertEquals(identifyHeader(rtfBytes), "rtf");
  assertEquals(extensionForMime(MIME_RTF), "rtf");

  const parsed = parseRtf(rtfBytes);
  assert(!parsed.plainText.includes("Arial"));
  assert(!parsed.plainText.includes("IgnoreMe"));
  assert(parsed.plainText.includes("Header Title"));
  assert(parsed.plainText.includes("Café cost €10"));

  const html = await (await rtfToHtml(rtfBytes)).text();
  assert(!html.includes("<script>"), "RTF to HTML must escape HTML tags");
  assert(html.includes("&lt;script&gt;"));

  const docx = await rtfToDocx(rtfBytes);
  const rtfFromDocx = await docxToRtf(new Uint8Array(await docx.arrayBuffer()));
  assert((await (await rtfToText(new Uint8Array(await rtfFromDocx.arrayBuffer()))).text()).includes("Header Title"));

  const odt = await rtfToOdt(rtfBytes);
  const backRtf = await odtToRtf(new Uint8Array(await odt.arrayBuffer()));
  assert(parseRtf(new Uint8Array(await backRtf.arrayBuffer())).plainText.includes("Header Title"));

  const encodedRtf = encodeRtfFromPages([[{ type: "paragraph", text: "Zürich" }]]);
  assert(parseRtf(encodedRtf).plainText.includes("Zürich"));
});

Deno.test("epub: OCF container encodes stored mimetype #1, honors spine order, and routes cleanly", async () => {
  const epubBytes = await encodeEpubFromPages("Test Novel", [
    [{ type: "heading", level: 1, text: "Chapter One" }, { type: "paragraph", text: "Opening line." }],
    [{ type: "heading", level: 1, text: "Chapter Two" }, { type: "list-item", text: "Point A" }],
  ]);

  const rawAscii = new TextDecoder("latin1").decode(epubBytes.subarray(0, 128));
  assert(rawAscii.includes(`mimetype${MIME_EPUB}`));
  assertEquals(identifyHeader(epubBytes.subarray(0, 128)), "epub");
  assertEquals(extensionForMime(MIME_EPUB), "epub");

  const parsed = await parseEpub(epubBytes);
  assertEquals(parsed.title, "Test Novel");
  assertEquals(parsed.chapters.length, 2);
  assert(parsed.plainText.includes("Opening line."));
  assert((await (await epubToMarkdown(epubBytes)).text()).includes("# Chapter Two"));
  assert((await (await epubToText(epubBytes)).text()).includes("Point A"));

  // Cross-conversion DOCX -> EPUB & ODT -> EPUB
  const odtBytes = await encodeOdtFromBlocks([[{ type: "heading", level: 1, text: "ODT Chapter" }]]);
  const epubFromOdt = await odtToEpub(odtBytes);
  assert((await parseEpub(new Uint8Array(await epubFromOdt.arrayBuffer()))).plainText.includes("ODT Chapter"));

  const docxBytes = await packageDocx([[makeDocBlock("paragraph", "DOCX Chapter", 1)]]);
  const epubFromDocx = await docxToEpub(docxBytes, "Docx Book");
  assert((await parseEpub(new Uint8Array(await epubFromDocx.arrayBuffer()))).title === "Docx Book");

  // fileRouter detection works even with extensionless blob + header bytes
  const epubDet = detectFileTypeAndActions(new File([new Uint8Array(epubBytes)], "book.bin"), epubBytes.subarray(0, 128));
  assertEquals(epubDet.category, "epub");

  const odpDet = detectFileTypeAndActions(
    new File([new Uint8Array(await encodeOdpFromSlides([[{ type: "paragraph", text: "Hi" }]]))], "deck.odp"),
  );
  assertEquals(odpDet.category, "odp");

  // Fallback XHTML/HTML stripping must safely drop <script>/<style> even with spaces in closing tags
  const stripped = stripMarkupToText(
    "<div>Hello<script>evil()</script > <style type='text/css'>a{}</style\t\nfoo='>'>World</div>",
  );
  assertEquals(stripped, "Hello World");
});
