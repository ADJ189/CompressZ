import { test } from "node:test";
import { assert, assertEquals } from "./assert.ts";
import {
  diffStructuredText,
  formatAndConvertStructuredData,
  sniffDataFormat,
} from "../src/lib/structuredData.ts";

test("structuredData: formats JSON, sorts keys, and flags invalid JSON", () => {
  const res = formatAndConvertStructuredData('{"b":1,"a":{"d":4,"c":3}}', {
    outputFormat: "json",
    sortKeys: true,
  });
  assertEquals(res.valid, true);
  assertEquals(res.detectedFormat, "json");
  assert(res.output.indexOf('"a"') < res.output.indexOf('"b"'));

  const bad = formatAndConvertStructuredData('{"a": ', { inputFormat: "json" });
  assertEquals(bad.valid, false);
  assert(Boolean(bad.error));
});

test("structuredData: round-trips CSV <-> JSON and YAML <-> JSON cleanly", () => {
  const csv = 'name,score,note\nAlice,98,"Hello, world"\nBob,87,"Line""Quote"';
  assertEquals(sniffDataFormat(csv), "csv");

  const toJson = formatAndConvertStructuredData(csv, {
    inputFormat: "csv",
    outputFormat: "json",
  });
  assertEquals(toJson.valid, true);
  const parsed = JSON.parse(toJson.output);
  assertEquals(parsed.length, 2);
  assertEquals(parsed[0].name, "Alice");
  assertEquals(parsed[0].score, 98);
  assertEquals(parsed[0].note, "Hello, world");

  const toYaml = formatAndConvertStructuredData(toJson.output, {
    inputFormat: "json",
    outputFormat: "yaml",
  });
  assertEquals(toYaml.valid, true);
  assert(toYaml.output.includes("Alice"));

  const backToCsv = formatAndConvertStructuredData(toJson.output, {
    inputFormat: "json",
    outputFormat: "csv",
  });
  assertEquals(backToCsv.valid, true);
  assert(backToCsv.output.includes('"Hello, world"'));
});

test("structuredData: formats XML and computes text diff counts", async () => {
  const xml = formatAndConvertStructuredData("<root><item>One</item><item>Two</item></root>", {
    inputFormat: "xml",
    outputFormat: "xml",
  });
  assertEquals(xml.valid, true);
  assert(xml.output.includes("\n  <item>One</item>"));

  const singleLetter = formatAndConvertStructuredData("<a><b>1</b><c/></a>", {
    inputFormat: "xml",
    outputFormat: "xml",
  });
  assertEquals(singleLetter.valid, true);
  assertEquals(singleLetter.output, "<a>\n  <b>1</b>\n  <c/>\n</a>");

  const withCommentsAndPi = formatAndConvertStructuredData(
    '<?xml version="1.0"?><!-- top --><root><!-- c --><k>v</k></root>',
    { inputFormat: "xml", outputFormat: "json" },
  );
  assertEquals(withCommentsAndPi.valid, true);
  assertEquals(JSON.parse(withCommentsAndPi.output), { root: { k: "v" } });

  const nestedMarkers = formatAndConvertStructuredData(
    "<!<!--x-->--secret--><root><a>1</a></root>",
    { inputFormat: "xml", outputFormat: "json" },
  );
  assertEquals(nestedMarkers.valid, false);

  const unclosedComment = formatAndConvertStructuredData("<root><!-- oops</root>", {
    inputFormat: "xml",
    outputFormat: "json",
  });
  assertEquals(unclosedComment.valid, false);

  const longUnclosedTag = formatAndConvertStructuredData(`<${"a".repeat(2000)}`, {
    inputFormat: "xml",
    outputFormat: "json",
  });
  assertEquals(longUnclosedTag.valid, false);

  const diff = await diffStructuredText("a\nb\nc", "a\nx\nc\nd");
  assertEquals(diff.unchanged, 2);
  assertEquals(diff.removed, 1);
  assertEquals(diff.added, 2);
});

test("structuredData: handles edge cases across JSON, CSV, YAML, XML, and large diffs", async () => {
  // 1. __proto__ preserved as own property on key sort
  const protoSorted = formatAndConvertStructuredData('{"z":1,"__proto__":{"a":2}}', {
    inputFormat: "json",
    outputFormat: "json",
    sortKeys: true,
  });
  assertEquals(protoSorted.valid, true);
  assert(protoSorted.output.includes('"__proto__"'));

  // 2. CSV unclosed quote rejects, leading zero & unsafe int stay strings
  const badCsv = formatAndConvertStructuredData('a,b\n"unclosed', {
    inputFormat: "csv",
    outputFormat: "json",
  });
  assertEquals(badCsv.valid, false);

  const csvTypes = formatAndConvertStructuredData(
    "code,big,score\n007,9007199254740993,98",
    { inputFormat: "csv", outputFormat: "json" },
  );
  assertEquals(csvTypes.valid, true);
  assertEquals(JSON.parse(csvTypes.output), [
    { code: "007", big: "9007199254740993", score: 98 },
  ]);

  // 3. YAML escapes, empty containers, quoted colon keys, nested sequence objects, ~ & whitespace round-trip
  const yamlInput = [
    '"a:b": "line1\\nline2\\t\\\\ok"',
    "emptyArr: []",
    "emptyObj: {}",
    'quotedArr: "[]"',
    'tilde: "~"',
    'padded: " hi "',
    "items:",
    "  - user:",
    "      name: Alice",
    "    role: admin",
  ].join("\n");
  const yamlJson = formatAndConvertStructuredData(yamlInput, {
    inputFormat: "yaml",
    outputFormat: "json",
  });
  assertEquals(yamlJson.valid, true);
  assertEquals(JSON.parse(yamlJson.output), {
    "a:b": "line1\nline2\t\\ok",
    emptyArr: [],
    emptyObj: {},
    quotedArr: "[]",
    tilde: "~",
    padded: " hi ",
    items: [{ user: { name: "Alice" }, role: "admin" }],
  });

  // 4. XML attributes, quoted '>', entity decoding, repeated self-closing, mixed content, xml:space, root arrays
  const xmlAttrs = formatAndConvertStructuredData(
    '<root><item title="a > b">x &amp; &#65;</item><tag k="1"/><tag k="2"/></root>',
    { inputFormat: "xml", outputFormat: "json" },
  );
  assertEquals(xmlAttrs.valid, true);
  assertEquals(JSON.parse(xmlAttrs.output), {
    root: {
      item: { "@title": "a > b", "#text": "x & A" },
      tag: [{ "@k": "1" }, { "@k": "2" }],
    },
  });

  const xmlMixed = formatAndConvertStructuredData("<p>Hello <b>world</b></p>", {
    inputFormat: "xml",
    outputFormat: "json",
  });
  assertEquals(xmlMixed.valid, false);

  const xmlSpace = formatAndConvertStructuredData(
    '<p xml:space="preserve"><span>A</span> <span>B</span></p>',
    { inputFormat: "xml", outputFormat: "xml", minify: true },
  );
  assertEquals(xmlSpace.valid, true);
  assertEquals(xmlSpace.output, '<p xml:space="preserve"><span>A</span> <span>B</span></p>');

  const csvToXml = formatAndConvertStructuredData("123,name\n1,Ada\n2,Bob", {
    inputFormat: "csv",
    outputFormat: "xml",
    minify: true,
  });
  assertEquals(csvToXml.valid, true);
  assert(csvToXml.output.startsWith("<data><item><_123>1</_123>"));

  // 5. Large diff with 1-line prefix shift preserves remaining unchanged lines, and lone \r aligns
  const baseLines = Array.from({ length: 1600 }, (_, i) => `line_${i}`);
  const largeShift = await diffStructuredText(baseLines.join("\n"), ["header", ...baseLines].join("\n"));
  assertEquals(largeShift.unchanged, 1600);
  assertEquals(largeShift.added, 1);
  assertEquals(largeShift.removed, 0);

  const crDiff = await diffStructuredText("a\rb\rc", "a\nx\nc");
  assertEquals(crDiff.unchanged, 2);
  assertEquals(crDiff.removed, 1);
  assertEquals(crDiff.added, 1);

  // 6. Multiple XML roots rejected, declaration + comment before single root allowed
  assertEquals(
    formatAndConvertStructuredData("<a/><a/>", { inputFormat: "xml", outputFormat: "json" }).valid,
    false,
  );
  assertEquals(
    formatAndConvertStructuredData("<a/><b/>", { inputFormat: "xml", outputFormat: "xml" }).valid,
    false,
  );
  assertEquals(
    formatAndConvertStructuredData("<?xml version=\"1.0\"?><!-- c --><root/>", {
      inputFormat: "xml",
      outputFormat: "json",
    }).valid,
    true,
  );

  // 7. CSV decimals preserve precision/representation when converting
  const csvDecimals = formatAndConvertStructuredData(
    "score,half,padded,precise\n98,0.5,1.20,0.1234567890123456789",
    { inputFormat: "csv", outputFormat: "json" },
  );
  assertEquals(csvDecimals.valid, true);
  assertEquals(JSON.parse(csvDecimals.output), [
    {
      score: 98,
      half: 0.5,
      padded: "1.20",
      precise: "0.1234567890123456789",
    },
  ]);

  // 8. YAML apostrophe in plain key + sibling mapping at key column after '-'
  const yamlEdge = formatAndConvertStructuredData(
    ["owner's: Alice", "items:", "  - user:", "    role: admin", "  -   item:", "      role: guest"].join("\n"),
    { inputFormat: "yaml", outputFormat: "json" },
  );
  assertEquals(yamlEdge.valid, true);
  assertEquals(JSON.parse(yamlEdge.output), {
    "owner's": "Alice",
    items: [
      { user: {}, role: "admin" },
      { item: {}, role: "guest" },
    ],
  });

  // 9. XML CDATA, xml:space attribute precision, and Object.prototype-named tags
  const xmlCdata = formatAndConvertStructuredData(
    `<root><constructor>one</constructor><item><![CDATA[a > b & "c']]></item></root>`,
    { inputFormat: "xml", outputFormat: "json" },
  );
  assertEquals(xmlCdata.valid, true);
  assertEquals(JSON.parse(xmlCdata.output), {
    root: {
      constructor: "one",
      item: `a > b & "c'`,
    },
  });

  const xmlCdataFmt = formatAndConvertStructuredData(
    `<root><item><![CDATA[a > b & "c']]></item></root>`,
    { inputFormat: "xml", outputFormat: "xml", minify: true },
  );
  assertEquals(xmlCdataFmt.valid, true);
  assertEquals(xmlCdataFmt.output, `<root><item><![CDATA[a > b & "c']]></item></root>`);

  const xmlSpaceAttrOnly = formatAndConvertStructuredData(
    `<p title='xml:space="preserve"'><span>A</span> <span>B</span></p>`,
    { inputFormat: "xml", outputFormat: "xml", minify: true },
  );
  assertEquals(xmlSpaceAttrOnly.valid, true);
  assertEquals(
    xmlSpaceAttrOnly.output,
    `<p title='xml:space="preserve"'><span>A</span><span>B</span></p>`,
  );

  const xmlSpaceDefaultOverride = formatAndConvertStructuredData(
    `<p xml:space="preserve"><span xml:space="default"><a>1</a> <b>2</b></span></p>`,
    { inputFormat: "xml", outputFormat: "xml", minify: true },
  );
  assertEquals(xmlSpaceDefaultOverride.valid, true);
  assertEquals(
    xmlSpaceDefaultOverride.output,
    `<p xml:space="preserve"><span xml:space="default"><a>1</a><b>2</b></span></p>`,
  );
});

test("structuredData: escapes CSV formula prefixes by default (L-5) and rejects reserved prototype keys in CSV/YAML (L-6)", () => {
  const formulaJson = JSON.stringify([
    { name: "Alice", eq: '=HYPERLINK("http://x","click")', plus: "+1+1", minus: "-2+3", at: "@SUM(A1)", tab: "\tcmd", cr: "\rcmd" },
  ]);

  const sanitized = formatAndConvertStructuredData(formulaJson, {
    inputFormat: "json",
    outputFormat: "csv",
  });
  assertEquals(sanitized.valid, true);
  assert(sanitized.output.includes("'=HYPERLINK"), `Expected escaped '=', got: ${sanitized.output}`);
  assert(sanitized.output.includes("'+1+1"), "Expected escaped '+'");
  assert(sanitized.output.includes("'-2+3"), "Expected escaped '-'");
  assert(sanitized.output.includes("'@SUM(A1)"), "Expected escaped '@'");

  // Finite negative numbers must round-trip without formula-prefix escaping
  const numericJson = JSON.stringify([{ temp: -42, delta: -3.14, formulaStr: "-2+3" }]);
  const numericCsv = formatAndConvertStructuredData(numericJson, {
    inputFormat: "json",
    outputFormat: "csv",
  });
  assertEquals(numericCsv.valid, true);
  assert(numericCsv.output.includes("-42,-3.14,'-2+3"), `Expected unescaped negative numbers, got: ${numericCsv.output}`);
  const numericBack = formatAndConvertStructuredData(numericCsv.output, {
    inputFormat: "csv",
    outputFormat: "json",
  });
  assertEquals(numericBack.valid, true);
  assertEquals(JSON.parse(numericBack.output), [{ temp: -42, delta: -3.14, formulaStr: "'-2+3" }]);

  const verbatim = formatAndConvertStructuredData(formulaJson, {
    inputFormat: "json",
    outputFormat: "csv",
    sanitizeFormulas: false,
  });
  assertEquals(verbatim.valid, true);
  assert(!verbatim.output.includes("'=HYPERLINK"), "sanitizeFormulas: false must preserve raw formulas");

  for (const reserved of ["__proto__", "constructor", "prototype"]) {
    const csvProto = formatAndConvertStructuredData(`${reserved},val\nx,1`, {
      inputFormat: "csv",
      outputFormat: "json",
    });
    assertEquals(csvProto.valid, false, `CSV header '${reserved}' must be rejected`);

    const yamlProto = formatAndConvertStructuredData(`${reserved}: test`, {
      inputFormat: "yaml",
      outputFormat: "json",
    });
    assertEquals(yamlProto.valid, false, `YAML key '${reserved}' must be rejected`);
  }
});
