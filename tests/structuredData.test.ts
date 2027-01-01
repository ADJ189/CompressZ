import { test } from "node:test";
import assert from "node:assert/strict";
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
  assert.deepStrictEqual(res.valid, true);
  assert.deepStrictEqual(res.detectedFormat, "json");
  assert.ok(res.output.indexOf('"a"') < res.output.indexOf('"b"'));

  const bad = formatAndConvertStructuredData('{"a": ', { inputFormat: "json" });
  assert.deepStrictEqual(bad.valid, false);
  assert.ok(Boolean(bad.error));
});

test("structuredData: round-trips CSV <-> JSON and YAML <-> JSON cleanly", () => {
  const csv = 'name,score,note\nAlice,98,"Hello, world"\nBob,87,"Line""Quote"';
  assert.deepStrictEqual(sniffDataFormat(csv), "csv");

  const toJson = formatAndConvertStructuredData(csv, {
    inputFormat: "csv",
    outputFormat: "json",
  });
  assert.deepStrictEqual(toJson.valid, true);
  const parsed = JSON.parse(toJson.output);
  assert.deepStrictEqual(parsed.length, 2);
  assert.deepStrictEqual(parsed[0].name, "Alice");
  assert.deepStrictEqual(parsed[0].score, 98);
  assert.deepStrictEqual(parsed[0].note, "Hello, world");

  const toYaml = formatAndConvertStructuredData(toJson.output, {
    inputFormat: "json",
    outputFormat: "yaml",
  });
  assert.deepStrictEqual(toYaml.valid, true);
  assert.ok(toYaml.output.includes("Alice"));

  const backToCsv = formatAndConvertStructuredData(toJson.output, {
    inputFormat: "json",
    outputFormat: "csv",
  });
  assert.deepStrictEqual(backToCsv.valid, true);
  assert.ok(backToCsv.output.includes('"Hello, world"'));
});

test("structuredData: formats XML and computes text diff counts", async () => {
  const xml = formatAndConvertStructuredData("<root><item>One</item><item>Two</item></root>", {
    inputFormat: "xml",
    outputFormat: "xml",
  });
  assert.deepStrictEqual(xml.valid, true);
  assert.ok(xml.output.includes("\n  <item>One</item>"));

  const singleLetter = formatAndConvertStructuredData("<a><b>1</b><c/></a>", {
    inputFormat: "xml",
    outputFormat: "xml",
  });
  assert.deepStrictEqual(singleLetter.valid, true);
  assert.deepStrictEqual(singleLetter.output, "<a>\n  <b>1</b>\n  <c/>\n</a>");

  const withCommentsAndPi = formatAndConvertStructuredData(
    '<?xml version="1.0"?><!-- top --><root><!-- c --><k>v</k></root>',
    { inputFormat: "xml", outputFormat: "json" },
  );
  assert.deepStrictEqual(withCommentsAndPi.valid, true);
  assert.deepStrictEqual(JSON.parse(withCommentsAndPi.output), { root: { k: "v" } });

  const nestedMarkers = formatAndConvertStructuredData(
    "<!<!--x-->--secret--><root><a>1</a></root>",
    { inputFormat: "xml", outputFormat: "json" },
  );
  assert.deepStrictEqual(nestedMarkers.valid, false);

  const unclosedComment = formatAndConvertStructuredData("<root><!-- oops</root>", {
    inputFormat: "xml",
    outputFormat: "json",
  });
  assert.deepStrictEqual(unclosedComment.valid, false);

  const longUnclosedTag = formatAndConvertStructuredData(`<${"a".repeat(2000)}`, {
    inputFormat: "xml",
    outputFormat: "json",
  });
  assert.deepStrictEqual(longUnclosedTag.valid, false);

  const diff = await diffStructuredText("a\nb\nc", "a\nx\nc\nd");
  assert.deepStrictEqual(diff.unchanged, 2);
  assert.deepStrictEqual(diff.removed, 1);
  assert.deepStrictEqual(diff.added, 2);
});

test("structuredData: handles edge cases across JSON, CSV, YAML, XML, and large diffs", async () => {
  // 1. __proto__ preserved as own property on key sort
  const protoSorted = formatAndConvertStructuredData('{"z":1,"__proto__":{"a":2}}', {
    inputFormat: "json",
    outputFormat: "json",
    sortKeys: true,
  });
  assert.deepStrictEqual(protoSorted.valid, true);
  assert.ok(protoSorted.output.includes('"__proto__"'));

  // 2. CSV unclosed quote rejects, leading zero & unsafe int stay strings
  const badCsv = formatAndConvertStructuredData('a,b\n"unclosed', {
    inputFormat: "csv",
    outputFormat: "json",
  });
  assert.deepStrictEqual(badCsv.valid, false);

  const csvTypes = formatAndConvertStructuredData(
    "code,big,score\n007,9007199254740993,98",
    { inputFormat: "csv", outputFormat: "json" },
  );
  assert.deepStrictEqual(csvTypes.valid, true);
  assert.deepStrictEqual(JSON.parse(csvTypes.output), [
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
  assert.deepStrictEqual(yamlJson.valid, true);
  assert.deepStrictEqual(JSON.parse(yamlJson.output), {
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
  assert.deepStrictEqual(xmlAttrs.valid, true);
  assert.deepStrictEqual(JSON.parse(xmlAttrs.output), {
    root: {
      item: { "@title": "a > b", "#text": "x & A" },
      tag: [{ "@k": "1" }, { "@k": "2" }],
    },
  });

  const xmlMixed = formatAndConvertStructuredData("<p>Hello <b>world</b></p>", {
    inputFormat: "xml",
    outputFormat: "json",
  });
  assert.deepStrictEqual(xmlMixed.valid, false);

  const xmlSpace = formatAndConvertStructuredData(
    '<p xml:space="preserve"><span>A</span> <span>B</span></p>',
    { inputFormat: "xml", outputFormat: "xml", minify: true },
  );
  assert.deepStrictEqual(xmlSpace.valid, true);
  assert.deepStrictEqual(xmlSpace.output, '<p xml:space="preserve"><span>A</span> <span>B</span></p>');

  const csvToXml = formatAndConvertStructuredData("123,name\n1,Ada\n2,Bob", {
    inputFormat: "csv",
    outputFormat: "xml",
    minify: true,
  });
  assert.deepStrictEqual(csvToXml.valid, true);
  assert.ok(csvToXml.output.startsWith("<data><item><_123>1</_123>"));

  // 5. Large diff with 1-line prefix shift preserves remaining unchanged lines, and lone \r aligns
  const baseLines = Array.from({ length: 1600 }, (_, i) => `line_${i}`);
  const largeShift = await diffStructuredText(baseLines.join("\n"), ["header", ...baseLines].join("\n"));
  assert.deepStrictEqual(largeShift.unchanged, 1600);
  assert.deepStrictEqual(largeShift.added, 1);
  assert.deepStrictEqual(largeShift.removed, 0);

  const crDiff = await diffStructuredText("a\rb\rc", "a\nx\nc");
  assert.deepStrictEqual(crDiff.unchanged, 2);
  assert.deepStrictEqual(crDiff.removed, 1);
  assert.deepStrictEqual(crDiff.added, 1);

  // 6. Multiple XML roots rejected, declaration + comment before single root allowed
  assert.deepStrictEqual(
    formatAndConvertStructuredData("<a/><a/>", { inputFormat: "xml", outputFormat: "json" }).valid,
    false,
  );
  assert.deepStrictEqual(
    formatAndConvertStructuredData("<a/><b/>", { inputFormat: "xml", outputFormat: "xml" }).valid,
    false,
  );
  assert.deepStrictEqual(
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
  assert.deepStrictEqual(csvDecimals.valid, true);
  assert.deepStrictEqual(JSON.parse(csvDecimals.output), [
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
  assert.deepStrictEqual(yamlEdge.valid, true);
  assert.deepStrictEqual(JSON.parse(yamlEdge.output), {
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
  assert.deepStrictEqual(xmlCdata.valid, true);
  assert.deepStrictEqual(JSON.parse(xmlCdata.output), {
    root: {
      constructor: "one",
      item: `a > b & "c'`,
    },
  });

  const xmlCdataFmt = formatAndConvertStructuredData(
    `<root><item><![CDATA[a > b & "c']]></item></root>`,
    { inputFormat: "xml", outputFormat: "xml", minify: true },
  );
  assert.deepStrictEqual(xmlCdataFmt.valid, true);
  assert.deepStrictEqual(xmlCdataFmt.output, `<root><item><![CDATA[a > b & "c']]></item></root>`);

  const xmlSpaceAttrOnly = formatAndConvertStructuredData(
    `<p title='xml:space="preserve"'><span>A</span> <span>B</span></p>`,
    { inputFormat: "xml", outputFormat: "xml", minify: true },
  );
  assert.deepStrictEqual(xmlSpaceAttrOnly.valid, true);
  assert.deepStrictEqual(
    xmlSpaceAttrOnly.output,
    `<p title='xml:space="preserve"'><span>A</span><span>B</span></p>`,
  );

  const xmlSpaceDefaultOverride = formatAndConvertStructuredData(
    `<p xml:space="preserve"><span xml:space="default"><a>1</a> <b>2</b></span></p>`,
    { inputFormat: "xml", outputFormat: "xml", minify: true },
  );
  assert.deepStrictEqual(xmlSpaceDefaultOverride.valid, true);
  assert.deepStrictEqual(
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
  assert.deepStrictEqual(sanitized.valid, true);
  assert.ok(sanitized.output.includes("'=HYPERLINK"), `Expected escaped '=', got: ${sanitized.output}`);
  assert.ok(sanitized.output.includes("'+1+1"), "Expected escaped '+'");
  assert.ok(sanitized.output.includes("'-2+3"), "Expected escaped '-'");
  assert.ok(sanitized.output.includes("'@SUM(A1)"), "Expected escaped '@'");

  // Finite negative numbers must round-trip without formula-prefix escaping
  const numericJson = JSON.stringify([{ temp: -42, delta: -3.14, formulaStr: "-2+3" }]);
  const numericCsv = formatAndConvertStructuredData(numericJson, {
    inputFormat: "json",
    outputFormat: "csv",
  });
  assert.deepStrictEqual(numericCsv.valid, true);
  assert.ok(numericCsv.output.includes("-42,-3.14,'-2+3"), `Expected unescaped negative numbers, got: ${numericCsv.output}`);
  const numericBack = formatAndConvertStructuredData(numericCsv.output, {
    inputFormat: "csv",
    outputFormat: "json",
  });
  assert.deepStrictEqual(numericBack.valid, true);
  assert.deepStrictEqual(JSON.parse(numericBack.output), [{ temp: -42, delta: -3.14, formulaStr: "'-2+3" }]);

  const verbatim = formatAndConvertStructuredData(formulaJson, {
    inputFormat: "json",
    outputFormat: "csv",
    sanitizeFormulas: false,
  });
  assert.deepStrictEqual(verbatim.valid, true);
  assert.ok(!verbatim.output.includes("'=HYPERLINK"), "sanitizeFormulas: false must preserve raw formulas");

  for (const reserved of ["__proto__", "constructor", "prototype"]) {
    const csvProto = formatAndConvertStructuredData(`${reserved},val\nx,1`, {
      inputFormat: "csv",
      outputFormat: "json",
    });
    assert.deepStrictEqual(csvProto.valid, false, `CSV header '${reserved}' must be rejected`);

    const yamlProto = formatAndConvertStructuredData(`${reserved}: test`, {
      inputFormat: "yaml",
      outputFormat: "json",
    });
    assert.deepStrictEqual(yamlProto.valid, false, `YAML key '${reserved}' must be rejected`);
  }
});
