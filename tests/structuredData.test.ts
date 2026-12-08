import { assert, assertEquals } from "./assert.ts";
import {
  diffStructuredText,
  formatAndConvertStructuredData,
  sniffDataFormat,
} from "../src/lib/structuredData.ts";

Deno.test("structuredData: formats JSON, sorts keys, and flags invalid JSON", () => {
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

Deno.test("structuredData: round-trips CSV <-> JSON and YAML <-> JSON cleanly", () => {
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

Deno.test("structuredData: formats XML and computes text diff counts", async () => {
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
  assertEquals(nestedMarkers.valid, true);
  assertEquals(JSON.parse(nestedMarkers.output), { root: { a: "1" } });

  const unclosedComment = formatAndConvertStructuredData("<root><!-- oops</root>", {
    inputFormat: "xml",
    outputFormat: "json",
  });
  assertEquals(unclosedComment.valid, false);

  const longUnclosedTag = formatAndConvertStructuredData(`<${"a".repeat(2000)}`, {
    inputFormat: "xml",
    outputFormat: "json",
  });
  assertEquals(longUnclosedTag.valid, true);
  assertEquals(JSON.parse(longUnclosedTag.output), {});

  const diff = await diffStructuredText("a\nb\nc", "a\nx\nc\nd");
  assertEquals(diff.unchanged, 2);
  assertEquals(diff.removed, 1);
  assertEquals(diff.added, 2);
});
