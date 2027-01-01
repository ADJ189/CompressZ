import { test } from "node:test";
import assert from "node:assert/strict";
import { optimizeSvg, parseSvgLength } from "../src/lib/optimizeSvg.ts";

async function optimize(svg: string, fileName = "test.svg") {
  const file = new File([svg], fileName, { type: "image/svg+xml" });
  const result = await optimizeSvg(file);
  const text = await result.blob.text();
  return { result, text };
}

async function optimizeWithTiming(svg: string, fileName = "perf.svg") {
  const file = new File([svg], fileName, { type: "image/svg+xml" });
  const start = performance.now();
  const result = await optimizeSvg(file);
  const duration = performance.now() - start;
  const text = await result.blob.text();
  return { duration, text };
}

test("optimizeSvg: strips scripts and XSS inline handlers", async () => {
  const dirtySvg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:script="http://www.w3.org/2000/svg" width="100" height="100">
    <!-- comment to strip -->
    <script>alert(1);</script>
    <script:rect x="10" y="10" width="80" height="80">valid content</script:rect>
    <circle cx="50" cy="50" r="40" onclick="alert('xss')" onload="evil()" fill="red"/>
    <a href="javascript:alert(2)"><text x="10" y="20">Click</text></a>
  </svg>`;

  const { text } = await optimize(dirtySvg);

  assert.ok(!text.match(/<script(?=[\s/>])/i), "Must strip <script> tags");
  assert.ok(!text.includes("alert(1);"), "Must strip script body");
  assert.ok(text.includes("<script:rect"), "Must preserve valid namespace-qualified script:rect element");
  assert.ok(text.includes("</script:rect>"), "Must preserve closing tag of namespace-qualified script:rect element");
  assert.ok(!text.includes("onclick"), "Must strip onclick attribute");
  assert.ok(!text.includes("onload"), "Must strip onload attribute");
  assert.ok(!text.includes("javascript:"), "Must strip javascript: pseudo-protocol");
  assert.ok(!text.includes("<!-- comment"), "Must strip comments");
  assert.ok(text.includes("<circle"), "Must preserve valid SVG circle geometry");
});

test("optimizeSvg: strips unquoted javascript: href, entity-encoded javascript:, and foreignObject tags", async () => {
  const hostileSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <a href=javascript:alert('unquoted')><text x="10" y="20">Unquoted</text></a>
    <a xlink:href=javascript:alert('unquoted-xlink')><text x="10" y="40">Unquoted Xlink</text></a>
    <a href="&#106;avascript:alert('entity')"><text x="10" y="60">Entity</text></a>
    <a href="&#x6a;avascript:alert('hex-entity')"><text x="10" y="80">Hex Entity</text></a>
    <foreignObject width="100" height="100">
      <iframe src="https://evil.com"></iframe>
    </foreignObject>
  </svg>`;

  const { text } = await optimize(hostileSvg, "hostile.svg");

  assert.ok(!/href\s*=\s*javascript:/i.test(text), "Must strip unquoted javascript: href");
  assert.ok(!/href\s*=\s*['"]?&#(?:106|x6a);/i.test(text), "Must strip entity-encoded javascript: href");
  assert.ok(!text.includes("foreignObject"), "Must strip <foreignObject> tags");
  assert.ok(!text.includes("<iframe"), "Must strip child HTML tags in foreignObject");
});

test("optimizeSvg: rounds long decimals and preserves clean structure", async () => {
  const rawSvg = `<svg width="200" height="200" xmlns="http://www.w3.org/2000/svg">
    <path d="M 12.345678 45.678912 L 89.123456 99.888888" stroke="black"/>
  </svg>`;

  const { result, text } = await optimize(rawSvg, "path.svg");

  assert.ok(!text.includes("12.345678"), "Should round long floating point values");
  assert.ok(text.includes("12.35"), "Should format rounded numbers cleanly");
  assert.ok(result.format.includes("SVG"), "Format note should describe SVG output");
});

test("optimizeSvg: trims trailing zeros from rounded decimals without regex backtracking", async () => {
  const rawSvg = `<svg width="200" height="200" xmlns="http://www.w3.org/2000/svg">
    <path d="M 10.0001 20.3004 L 30.2501 40.0000" stroke="black"/>
  </svg>`;

  const { text } = await optimize(rawSvg, "zeros.svg");

  // 10.0001 -> 10, 20.3004 -> 20.3, 30.2501 -> 30.25, 40.0000 -> 40
  // Path data compactor strips whitespace around commands (M10 20.3L30.25 40)
  assert.ok(text.includes('d="M10 20.3L30.25 40"'), "Should cleanly strip trailing zeros without leaving .00 or trailing dot");
});

test("optimizeSvg: creates valid unitless viewBox from dimensions with units", async () => {
  const rawSvg = `<svg width="150px" height="250pt" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="blue"/>
  </svg>`;

  const { text } = await optimize(rawSvg, "units.svg");

  // 150px -> 150, 250pt -> 250 * 4/3 = 333.33
  assert.ok(text.includes('viewBox="0 0 150 333.33"'), "viewBox must convert pt to CSS pixels (approx 333.33)");
  assert.ok(!text.includes('viewBox="0 0 150 250"'), "viewBox must not naively strip units without conversion");
  assert.ok(!text.includes('viewBox="0 0 150px 250pt"'), "viewBox must not contain raw CSS unit strings");
});

test("optimizeSvg: does not invent viewBox for percentage or em dimensions", async () => {
  const percentSvg = `<svg width="100%" height="100%" xmlns="http://www.w3.org/2000/svg">
    <circle cx="50" cy="50" r="40" fill="green"/>
  </svg>`;

  const { text: percentText } = await optimize(percentSvg, "percent.svg");
  assert.ok(!percentText.includes("viewBox="), "Must not invent a viewBox for percentage dimensions");

  const emSvg = `<svg width="10em" height="5em" xmlns="http://www.w3.org/2000/svg">
    <circle cx="50" cy="50" r="40" fill="green"/>
  </svg>`;
  const { text: emText } = await optimize(emSvg, "em.svg");
  assert.ok(!emText.includes("viewBox="), "Must not invent a viewBox for em dimensions");
});

test("optimizeSvg: extracts dimensions strictly from root svg element attributes", async () => {
  // 1. Root svg with data-width/data-height only (and child rect with width/height) must NOT generate a viewBox
  const dataSvg = `<svg data-width="200" data-height="200" xmlns="http://www.w3.org/2000/svg">
    <rect width="100" height="100" fill="red"/>
  </svg>`;
  const { text: dataText } = await optimize(dataSvg, "data.svg");
  assert.ok(!dataText.includes("viewBox="), "Must not extract dimensions from data-width/data-height or descendant elements");

  // 2. Root svg with single quotes width/height should generate viewBox
  const singleQuoteSvg = `<svg width='120' height='80' xmlns="http://www.w3.org/2000/svg">
    <circle cx="60" cy="40" r="20" fill="blue"/>
  </svg>`;
  const { text: singleText } = await optimize(singleQuoteSvg, "single.svg");
  assert.ok(singleText.includes('viewBox="0 0 120 80"'), "Must extract dimensions from single-quoted root svg attributes");
});

test("optimizeSvg: handles long unterminated script closing tag without quadratic backtracking", async () => {
  const longWhitespaceClosingTag = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <rect width="50" height="50" fill="blue"/>
    </script${" ".repeat(50000)}
  </svg>`;

  const { duration, text } = await optimizeWithTiming(longWhitespaceClosingTag, "unterminated.svg");

  assert.ok(duration < 1000, `Processing must be linear (<1000ms), took ${duration.toFixed(1)}ms`);
  assert.ok(text.includes("<rect"), "Must preserve valid SVG rect geometry");
});

test("optimizeSvg: preserves paired script:rect namespace-qualified element while stripping script", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:script="http://www.w3.org/2000/svg">
    <script>alert("evil");</script>
    <script:rect id="target" x="5" y="5" width="50" height="50">Drawing</script:rect>
    <script:rect id="self-closing" x="60" y="60" width="20" height="20"/>
  </svg>`;

  const { text } = await optimize(svg, "ns.svg");

  assert.ok(!text.match(/<script(?=[\s/>])/i), "Must strip genuine <script> tag");
  assert.ok(!text.includes('alert("evil")'), "Must strip script content");
  assert.ok(text.includes('<script:rect id="target"'), "Must preserve paired <script:rect>");
  assert.ok(text.includes('Drawing</script:rect>'), "Must preserve paired <script:rect> body and close tag");
  assert.ok(text.includes('<script:rect id="self-closing"'), "Must preserve self-closing <script:rect/>");
});

test("optimizeSvg: removes hidden elements without regex backtracking", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <rect width="10" height="10" style="display:none"/>
    <g style="visibility:hidden"><circle cx="20" cy="20" r="10"/></g>
    <path d="M0 0 L10 10" fill="none"/>
    <text>display:none</text>
  </svg>`;

  const { text } = await optimize(svg, "hidden.svg");

  assert.ok(!text.includes("<rect"), "Should remove self-closing element with display:none");
  assert.ok(!text.includes("<circle"), "Should remove element inside group with visibility:hidden");
  assert.ok(!text.includes("<g"), "Should remove group with visibility:hidden");
  assert.ok(text.includes("<path"), "Should preserve visible path");
  assert.ok(text.includes("<text>display:none</text>"), "Should preserve text node containing literal 'display:none'");
});

test("optimizeSvg: preserves text nodes beginning with onload= and editor namespace strings", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100">
    <circle cx="50" cy="50" r="40" fill="blue" onload="evilHandler()"/>
    <text x="10" y="30">onload=executeUserFormula();</text>
    <text x="10" y="60">xmlns:inkscape="http://inkscape.org" and inkscape:label="User Diagram"</text>
  </svg>`;

  const { text } = await optimize(svg, "text-nodes.svg");

  // Attribute onload handler on circle must be stripped
  assert.ok(!text.includes('onload="evilHandler()"'), "Must strip onload attribute from element tag");
  // Visible text node content starting with onload= must be untouched
  assert.ok(text.includes("<text x=\"10\" y=\"30\">onload=executeUserFormula();</text>"), "Must preserve visible text starting with onload=");
  // Visible text node content containing namespace and editor attribute names must be untouched
  assert.ok(text.includes('xmlns:inkscape="http://inkscape.org" and inkscape:label="User Diagram"'), "Must preserve editor namespace strings inside text nodes");
});

test("optimizeSvg: linear single-pass parser processes large sequence of hidden siblings in linear time", async () => {
  const hiddenSiblings: string[] = [];
  for (let i = 0; i < 500; i++) {
    hiddenSiblings.push(`<rect id="hidden_${i}" x="${i}" y="${i}" width="10" height="10" style="display:none" />`);
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000">
    <circle cx="100" cy="100" r="50" fill="green" />
    ${hiddenSiblings.join("\n")}
    <path d="M 10 10 L 90 90" stroke="black" />
  </svg>`;

  const { duration: elapsed, text } = await optimizeWithTiming(svg, "large-hidden.svg");

  assert.ok(elapsed < 1000, `Large sequence of hidden siblings must be parsed in linear time (<1000ms), took ${elapsed.toFixed(1)}ms`);
  assert.ok(!text.includes("<rect"), "All 500 hidden sibling rects must be removed");
  assert.ok(text.includes("<circle"), "Visible circle must be preserved");
  assert.ok(text.includes("<path"), "Visible path must be preserved");
});

test("optimizeSvg: retains complete CDATA section containing script token without removing CDATA terminator", async () => {
  const cdataSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <text><![CDATA[<script ]]></text>
  </svg>`;

  const { text } = await optimize(cdataSvg, "cdata.svg");

  assert.ok(text.includes("<text><![CDATA[<script ]]></text>"), "Output must retain the complete CDATA section including CDATA terminator");
});

test("optimizeSvg: handles SVG with URL-bearing DOCTYPE without infinite loop", async () => {
  const svgWithDoctype = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
  <circle cx="50" cy="50" r="40" fill="red"/>
</svg>`;

  const { duration, text } = await optimizeWithTiming(svgWithDoctype, "doctype.svg");

  assert.ok(duration < 1000, `Processing SVG with DOCTYPE must be fast (<1000ms), took ${duration.toFixed(1)}ms`);
  assert.ok(text.includes("<!DOCTYPE svg PUBLIC"), "Must preserve DOCTYPE declaration");
  assert.ok(text.includes("http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"), "Must preserve DOCTYPE URL");
  assert.ok(text.includes("<circle"), "Must preserve circle element");
});

test("optimizeSvg: attribute scanner handles slashes in unquoted and standalone attributes without looping", async () => {
  const svgWithSlashes = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <a href=http://example.com/test/pic.svg><text x="10" y="20">Link</text></a>
    <rect width="50" height="50" / >
  </svg>`;

  const { duration, text } = await optimizeWithTiming(svgWithSlashes, "slashes.svg");

  assert.ok(duration < 1000, `Processing SVG with attribute slashes must be fast (<1000ms), took ${duration.toFixed(1)}ms`);
  assert.ok(text.includes("http://example.com/test/pic.svg"), "Must preserve unquoted URL containing slashes");
  assert.ok(text.includes("<rect"), "Must preserve rect element");
});

test("optimizeSvg: does not copy entity declarations and neutralizes entity-defined javascript href", async () => {
  const entitySvg = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg [
  <!ENTITY js "javascript:alert(1)">
]>
<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
  <a href="&js;"><circle cx="50" cy="50" r="40" fill="red"/></a>
</svg>`;

  const { text } = await optimize(entitySvg, "entity-js.svg");

  assert.ok(!text.includes("<!ENTITY"), "Must not copy entity declarations into optimized SVG");
  assert.ok(!text.includes("javascript:alert"), "Must not contain executable javascript URL");
  assert.ok(text.includes('href="#"'), "Must neutralize unresolved entity href to #");
  assert.ok(text.includes("<circle"), "Must preserve circle element");
});

test("optimizeSvg: does not delete visible element whose aria-label contains display none", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <circle cx="50" cy="50" r="40" fill="red" aria-label='display="none" '/>
  </svg>`;

  const { text } = await optimize(svg, "aria-display.svg");

  assert.ok(text.includes("<circle"), "Must not delete element whose aria-label mentions display none");
});

test("optimizeSvg: resolves DOCTYPE entities before stripping definitions so SVG remains valid XML", async () => {
  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg [
  <!ENTITY label "Hello">
  <!ENTITY author "CompressZ">
]>
<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
  <text>&label;</text>
  <circle cx="50" cy="50" r="40" fill="blue" aria-label="&author;"/>
</svg>`;

  const { text } = await optimize(svg, "entity-resolve.svg");

  assert.ok(!text.includes("<!ENTITY"), "Entity declarations must be stripped from DOCTYPE");
  assert.ok(text.includes("<text>Hello</text>"), "Supported entity &label; must resolve to Hello");
  assert.ok(text.includes('aria-label="CompressZ"'), "Entity in attribute &author; must resolve to CompressZ");
  assert.ok(!text.includes("&label;"), "No unresolved &label; entity should remain");
  assert.ok(!text.includes("&author;"), "No unresolved &author; entity should remain");
});

test("optimizeSvg: rejects external SYSTEM/PUBLIC DTD entities to prevent XXE", async () => {
  const xxeSvg = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg [
  <!ENTITY % dtd SYSTEM "http://example.com/evil.dtd">
]>
<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"></svg>`;

  let threw = false;
  try {
    await optimize(xxeSvg, "xxe.svg");
  } catch (err: any) {
    threw = true;
    assert.ok(err.message.includes("SYSTEM/PUBLIC"), "Must reject external DTD entities");
  }
  assert.deepStrictEqual(threw, true);
});

test("optimizeSvg: rejects short document with repeated entity references exceeding projected expansion budget", async () => {
  // A small document (~1.5 MB with references), but repeated &blob; references
  // project to >5 MiB expansion, exceeding the 4 MiB limit before allocation.
  const payloadChunk = "A".repeat(1000); // 1,000 bytes per entity replacement
  const repeatedRefs = "&chunk;".repeat(5000); // 5000 * 1000 = 5,000,000 bytes > 4 MiB
  const boomSvg = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg [
  <!ENTITY chunk "${payloadChunk}">
]>
<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
  <text>${repeatedRefs}</text>
</svg>`;

  let threw = false;
  try {
    await optimize(boomSvg, "boom.svg");
  } catch (err: any) {
    threw = true;
    assert.ok(err.message.includes("exceeded safety limit"), "Must reject aggregate entity expansion");
  }
  assert.deepStrictEqual(threw, true);
});

test("optimizeSvg: expands repeated references to permitted entity within budget", async () => {
  const item = "CompressZ";
  const repeatedRefs = "&item; ".repeat(10);
  const safeSvg = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg [
  <!ENTITY item "${item}">
]>
<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
  <text>${repeatedRefs}</text>
</svg>`;

  const { text } = await optimize(safeSvg, "safe-repeat.svg");
  assert.ok(!text.includes("<!ENTITY"), "Entities must be stripped from DTD");
  assert.ok(!text.includes("&item;"), "All occurrences of &item; must be replaced");
  assert.ok(text.includes("CompressZ CompressZ"), "Entity replacements must be present in output");
});

test("optimizeSvg: out-of-range numeric character reference &#x110000; does not throw RangeError", async () => {
  const chaosSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <a href="&#x110000;"><circle cx="50" cy="50" r="40" fill="green"/></a>
  </svg>`;

  const { text } = await optimize(chaosSvg, "chaos-codepoint.svg");
  assert.ok(text.includes("<circle"), "Circle must be preserved");
  assert.ok(text.includes("<a "), "Link must be preserved without throwing RangeError");
});

function assertSvgOutput(
  text: string,
  expected: readonly string[],
  forbidden: readonly string[] = [],
) {
  assert.deepStrictEqual(expected.filter((s) => !text.includes(s)), []);
  assert.deepStrictEqual(forbidden.filter((s) => text.includes(s)), []);
}

test("optimizeSvg: strips data:image/svg+xml, vbscript:, style, and SMIL tags while preserving IDs", async () => {
  const dirty = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <style>circle { fill: url(https://evil.example/track); }</style>
    <a id="item_1.2345" href="vbscript:msgbox(1)"><circle cx="50" cy="50" r="40" fill="green"/></a>
    <a xlink:href="data:image/svg+xml;base64,PHN2Zy8+"><rect x="0" y="0" width="10" height="10"/></a>
    <set attributeName="href" to="javascript:alert(1)"/>
    <animate attributeName="xlink:href" values="javascript:alert(2)"/>
  </svg>`;
  const { text } = await optimize(dirty, "smil-style.svg");
  assertSvgOutput(text, ['id="item_1.2345"'], ["<style", "vbscript:", "data:image/svg+xml", "<set", "<animate"]);
});

test("optimizeSvg: returns finite compressionRatio when output is empty", async () => {
  const { result } = await optimize(`<script>alert(1)</script>`, "empty.svg");
  assert.ok(Number.isFinite(result.compressionRatio), "compressionRatio must be finite when blob.size is 0");
});

test("optimizeSvg: preserves url(#id) references with long decimals across paint/style attrs while rounding geometry", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <defs>
      <linearGradient id="paint_1.2345"><stop offset="0" stop-color="#000"/></linearGradient>
      <filter id="filt_2.3456"><feGaussianBlur stdDeviation="1.2345"/></filter>
      <clipPath id="clip_3.4567"><rect x="0" y="0" width="50.12345" height="50"/></clipPath>
    </defs>
    <circle cx="50.12345" cy="50" r="20.9876" fill="url(#paint_1.2345)" stroke="url(#paint_1.2345)" filter="url(#filt_2.3456)" clip-path="url(#clip_3.4567)" style="fill:url(#paint_1.2345);stroke-width:1.2345"/>
  </svg>`;
  const { text } = await optimize(svg, "url-refs.svg");
  assertSvgOutput(text, [
    'id="paint_1.2345"',
    'fill="url(#paint_1.2345)"',
    'stroke="url(#paint_1.2345)"',
    'filter="url(#filt_2.3456)"',
    'clip-path="url(#clip_3.4567)"',
    "fill:url(#paint_1.2345)",
    'cx="50.12"',
    "stroke-width:1.23",
  ]);
});

test("optimizeSvg: preserves markup-like text inside CDATA while still removing real empty groups", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <g>   </g>
    <text><![CDATA[<g></g><defs></defs><g/>]]></text>
  </svg>`;
  const { text } = await optimize(svg, "cdata-groups.svg");
  assertSvgOutput(text, ["<![CDATA[<g></g><defs></defs><g/>]]>"], ["<g>   </g>"]);
});

test("optimizeSvg: inlines safe <style> declarations onto matching elements before stripping <style>", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <style>
      .cls-1 { fill: #0b6e4f !important; stroke-width: 2px; }
      #accent { opacity: 0.75; }
      circle { fill: #123456; }
      .evil { fill: url(https://evil.example/steal); behavior: url(evil.htc); }
    </style>
    <circle id="accent" class="cls-1" cx="50" cy="50" r="20" style="opacity:0.9"/>
    <rect class="evil" x="0" y="0" width="10" height="10"/>
    <text class="cls-1" style='font-family:"$1 Mono"'>Hi</text>
  </svg>`;
  const { text } = await optimize(svg, "styled.svg");
  assertSvgOutput(
    text,
    ["fill:#0b6e4f", "stroke-width:2px", "opacity:0.9", "font-family:'$1 Mono'"],
    ["<style", "evil.example", "behavior:", "!important"],
  );
});

test("optimizeSvg: strips !important and handles huge whitespace in CSS values in linear time", async () => {
  const paddedValue = `red${" ".repeat(40000)}x`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <style>.slow { fill: ${paddedValue}; stroke: #112233 !IMPORTANT; }</style>
    <rect class="slow" x="0" y="0" width="10" height="10"/>
  </svg>`;
  const { duration, text } = await optimizeWithTiming(svg, "css-whitespace.svg");
  assert.ok(duration < 1000, `CSS declaration parsing must be linear (<1000ms), took ${duration.toFixed(1)}ms`);
  assert.ok(text.includes("stroke:#112233"), "Must strip case-insensitive !IMPORTANT suffix");
});

test("optimizeSvg: self-closing <g/> with attributes does not consume parent </g>", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <g id="outer"><circle cx="20" cy="20" r="10"/><g id="keep"/></g>
  </svg>`;
  const { text } = await optimize(svg, "nested-self-closing-g.svg");
  assertSvgOutput(text, ['<g id="outer">', "</g>"]);
});

test("optimizeSvg: strips namespace-qualified script, foreignObject, and style tags (H-1)", async () => {
  const nsHostile = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg" width="10" height="10">
    <svg:script>alert(1)</svg:script>
    <svg:foreignObject><iframe xmlns="http://www.w3.org/1999/xhtml" src="https://evil.example/"></iframe></svg:foreignObject>
    <svg:style>@import url(https://evil.example/x.css);</svg:style>
    <script:rect id="keep-ns" x="1" y="1" width="5" height="5"/>
  </svg>`;
  const { text } = await optimize(nsHostile, "ns-bypass.svg");
  assertSvgOutput(
    text,
    ['<script:rect id="keep-ns"'],
    ["svg:script", "alert(1)", "svg:foreignObject", "<iframe", "svg:style", "@import", "evil.example"],
  );
});

test("optimizeSvg: entity expansion preserves CDATA/comments and allows SYSTEM inside entity values (H-2)", async () => {
  const cdataSvg = `<!DOCTYPE svg [
    <!ENTITY x "EXPANDED">
    <!ENTITY breakout "]]><g id='pwn'/>">
    <!ENTITY label "SYSTEM">
    <!ENTITY pub "PUBLIC note">
  ]>
  <svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">
    <text><![CDATA[&x;&breakout;]]></text>
    <!-- &x; &breakout; -->
    <text>&label; - &pub;</text>
  </svg>`;
  const { text } = await optimize(cdataSvg, "entity-cdata.svg");
  assertSvgOutput(
    text,
    ["<![CDATA[&x;&breakout;]]>", "<text>SYSTEM - PUBLIC note</text>"],
    ["EXPANDED", "pwn"],
  );

  // Real external entity and parameter entity must still throw
  for (const bad of [
    `<!DOCTYPE svg [<!ENTITY ext SYSTEM "file:///etc/passwd">]><svg/>`,
    `<!DOCTYPE svg [<!ENTITY ext PUBLIC "-//a//b" "http://evil.example/x">]><svg/>`,
    `<!DOCTYPE svg [<!ENTITY % pe "test">]><svg/>`,
  ]) {
    let threw = false;
    try {
      await optimize(bad, "bad-dtd.svg");
    } catch {
      threw = true;
    }
    assert.deepStrictEqual(threw, true);
  }
});

test("optimizeSvg: sanitizes inline style attributes and merged stylesheet declarations (H-3)", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <style>.c { stroke-width: 2px; }</style>
    <rect id="r1" width="10" height="10" style="fill:url(https://evil.example/x.svg#g)"/>
    <rect id="r2" width="10" height="10" style="fill:red;filter:url(https://evil.example/x);background:data:text/html,hi;width:expression(alert(1));stroke:url(#grad)"/>
    <rect id="r3" class="c" width="10" height="10" style="fill:url(https://evil.example/y.svg#g);opacity:0.5"/>
    <rect id="r4" width="10" height="10" style=fill:url(https://evil.example/u.svg#g)>
  </svg>`;
  const { text } = await optimize(svg, "inline-style.svg");
  assertSvgOutput(
    text,
    ['id="r1"', "fill:red", "stroke:url(#grad)", "stroke-width:2px", "opacity:0.5"],
    ["evil.example", "expression(", "data:text/html", "background:"],
  );
  // r1 and r4 had only unsafe inline styles, so style attr must be dropped
  assert.ok(!/id="r1"[^>]*style=/i.test(text), "r1 style attribute must be dropped");
  assert.ok(!/id="r4"[^>]*style=/i.test(text), "r4 unquoted style attribute must be dropped");
});

test("optimizeSvg: decodes entities and strips comments in inline styles and merge path", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <style>.m { opacity: 0.8; }</style>
    <rect id="enc1" width="10" height="10" style="fill:&#x75;rl(https://evil.example/a);stroke:url(&#104;ttps://evil.example/b)"/>
    <rect id="enc2" class="m" width="10" height="10" style="fill:url(&quot;https://evil.example/c&quot;);filter:u/*x*/rl(https://evil.example/d)"/>
    <rect id="ok1" width="10" height="10" style="/* lead */fill:url(&quot;#grad&quot;);/* mid */stroke:#112233"/>
    <rect id="ok2" class="m" width="10" height="10" style="/* lead */fill:url(&quot;#grad2&quot;);/* mid */stroke:#445566"/>
    <text id="amp1" style="font-family:&quot;A &amp; B&quot;">Hi</text>
    <text id="amp2" class="m" style="font-family:&quot;C &amp; D&quot;">Hi</text>
  </svg>`;
  const { text } = await optimize(svg, "inline-entities-comments.svg");
  assertSvgOutput(
    text,
    [
      'id="enc1"',
      'id="enc2"',
      "fill:url('#grad')",
      "stroke:#112233",
      "fill:url('#grad2')",
      "stroke:#445566",
      "opacity:0.8",
      "font-family:'A &amp; B'",
      "font-family:'C &amp; D'",
    ],
    ["evil.example", "&#x75;", "&#104;", "/* lead */", "/* mid */", "u/*x*/rl"],
  );
  assert.ok(!/id="enc1"[^>]*style=/i.test(text), "enc1 style attribute must be dropped");
});

test("optimizeSvg: repeated CDATA sections in DOCTYPE SVG scan in linear time", async () => {
  const cdataBlocks = Array.from({ length: 4000 }, (_, i) => `<![CDATA[block-${i} &ent;]]>`).join("");
  const svg = `<!DOCTYPE svg [<!ENTITY ent "VAL">]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><text>${cdataBlocks}&ent;</text></svg>`;
  const { duration, text } = await optimizeWithTiming(svg, "many-cdata.svg");
  assert.ok(duration < 1000, `Scanning 4000 CDATA sections must be linear (<1000ms), took ${duration.toFixed(1)}ms`);
  assert.ok(text.includes("<![CDATA[block-0 &ent;]]>"), "CDATA content must stay untouched");
  assert.ok(text.includes("]]>VAL</text>"), "Entity outside CDATA must still expand");
});

test("parseSvgLength: rejects values that overflow to Infinity after unit conversion", () => {
  assert.deepStrictEqual(parseSvgLength(`${"9".repeat(308)}in`), null);
  assert.deepStrictEqual(parseSvgLength("100in"), 9600);
});
