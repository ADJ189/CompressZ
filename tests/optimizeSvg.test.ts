import { assert, assertEquals } from "./assert.ts";
import { optimizeSvg } from "../src/lib/optimizeSvg.ts";

type TextAssertion = readonly [needle: string, message: string];

async function optimize(svg: string, fileName = "test.svg") {
  const file = new File([svg], fileName, { type: "image/svg+xml" });
  const start = performance.now();
  const result = await optimizeSvg(file);
  const duration = performance.now() - start;
  const text = await result.blob.text();
  return { result, text, duration };
}

function assertContainsAll(text: string, expected: readonly TextAssertion[]) {
  for (const [needle, message] of expected) {
    assert(text.includes(needle), message);
  }
}

function assertOmitsAll(text: string, forbidden: readonly TextAssertion[]) {
  for (const [needle, message] of forbidden) {
    assert(!text.includes(needle), message);
  }
}

async function assertOptimizeRejects(
  svg: string,
  fileName: string,
  expectedErrorSubstring: string,
  message: string,
) {
  let threw = false;
  try {
    await optimize(svg, fileName);
  } catch (err: unknown) {
    threw = true;
    const msg = err instanceof Error ? err.message : String(err);
    assert(msg.includes(expectedErrorSubstring), message);
  }
  assertEquals(threw, true);
}

Deno.test("optimizeSvg: strips scripts and XSS inline handlers", async () => {
  const dirtySvg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:script="http://www.w3.org/2000/svg" width="100" height="100">
    <!-- comment to strip -->
    <script>alert(1);</script>
    <script:rect x="10" y="10" width="80" height="80">valid content</script:rect>
    <circle cx="50" cy="50" r="40" onclick="alert('xss')" onload="evil()" fill="red"/>
    <a href="javascript:alert(2)"><text x="10" y="20">Click</text></a>
  </svg>`;

  const { text } = await optimize(dirtySvg);

  assert(!text.match(/<script(?=[\s/>])/i), "Must strip <script> tags");
  assertOmitsAll(text, [
    ["alert(1);", "Must strip script body"],
    ["onclick", "Must strip onclick attribute"],
    ["onload", "Must strip onload attribute"],
    ["javascript:", "Must strip javascript: pseudo-protocol"],
    ["<!-- comment", "Must strip comments"],
  ]);
  assertContainsAll(text, [
    ["<script:rect", "Must preserve valid namespace-qualified script:rect element"],
    ["</script:rect>", "Must preserve closing tag of namespace-qualified script:rect element"],
    ["<circle", "Must preserve valid SVG circle geometry"],
  ]);
});

Deno.test("optimizeSvg: strips unquoted javascript: href, entity-encoded javascript:, and foreignObject tags", async () => {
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

  assert(!/href\s*=\s*javascript:/i.test(text), "Must strip unquoted javascript: href");
  assert(!/href\s*=\s*['"]?&#(?:106|x6a);/i.test(text), "Must strip entity-encoded javascript: href");
  assertOmitsAll(text, [
    ["foreignObject", "Must strip <foreignObject> tags"],
    ["<iframe", "Must strip child HTML tags in foreignObject"],
  ]);
});

Deno.test("optimizeSvg: rounds long decimals and preserves clean structure", async () => {
  const rawSvg = `<svg width="200" height="200" xmlns="http://www.w3.org/2000/svg">
    <path d="M 12.345678 45.678912 L 89.123456 99.888888" stroke="black"/>
  </svg>`;

  const { result, text } = await optimize(rawSvg, "path.svg");

  assert(!text.includes("12.345678"), "Should round long floating point values");
  assert(text.includes("12.35"), "Should format rounded numbers cleanly");
  assert(result.format.includes("SVG"), "Format note should describe SVG output");
});

Deno.test("optimizeSvg: trims trailing zeros from rounded decimals without regex backtracking", async () => {
  const rawSvg = `<svg width="200" height="200" xmlns="http://www.w3.org/2000/svg">
    <path d="M 10.0001 20.3004 L 30.2501 40.0000" stroke="black"/>
  </svg>`;

  const { text } = await optimize(rawSvg, "zeros.svg");

  // 10.0001 -> 10, 20.3004 -> 20.3, 30.2501 -> 30.25, 40.0000 -> 40
  // Path data compactor strips whitespace around commands (M10 20.3L30.25 40)
  assert(text.includes('d="M10 20.3L30.25 40"'), "Should cleanly strip trailing zeros without leaving .00 or trailing dot");
});

Deno.test("optimizeSvg: creates valid unitless viewBox from dimensions with units", async () => {
  const rawSvg = `<svg width="150px" height="250pt" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="blue"/>
  </svg>`;

  const { text } = await optimize(rawSvg, "units.svg");

  // 150px -> 150, 250pt -> 250 * 4/3 = 333.33
  assert(text.includes('viewBox="0 0 150 333.33"'), "viewBox must convert pt to CSS pixels (approx 333.33)");
  assertOmitsAll(text, [
    ['viewBox="0 0 150 250"', "viewBox must not naively strip units without conversion"],
    ['viewBox="0 0 150px 250pt"', "viewBox must not contain raw CSS unit strings"],
  ]);
});

Deno.test("optimizeSvg: does not invent viewBox for percentage or em dimensions", async () => {
  for (const [w, h, fileName, label] of [
    ["100%", "100%", "percent.svg", "percentage"],
    ["10em", "5em", "em.svg", "em"],
  ] as const) {
    const svg = `<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg">
      <circle cx="50" cy="50" r="40" fill="green"/>
    </svg>`;
    const { text } = await optimize(svg, fileName);
    assert(!text.includes("viewBox="), `Must not invent a viewBox for ${label} dimensions`);
  }
});

Deno.test("optimizeSvg: extracts dimensions strictly from root svg element attributes", async () => {
  // 1. Root svg with data-width/data-height only (and child rect with width/height) must NOT generate a viewBox
  const dataSvg = `<svg data-width="200" data-height="200" xmlns="http://www.w3.org/2000/svg">
    <rect width="100" height="100" fill="red"/>
  </svg>`;
  const { text: dataText } = await optimize(dataSvg, "data.svg");
  assert(!dataText.includes("viewBox="), "Must not extract dimensions from data-width/data-height or descendant elements");

  // 2. Root svg with single quotes width/height should generate viewBox
  const singleQuoteSvg = `<svg width='120' height='80' xmlns="http://www.w3.org/2000/svg">
    <circle cx="60" cy="40" r="20" fill="blue"/>
  </svg>`;
  const { text: singleText } = await optimize(singleQuoteSvg, "single.svg");
  assert(singleText.includes('viewBox="0 0 120 80"'), "Must extract dimensions from single-quoted root svg attributes");
});

Deno.test("optimizeSvg: handles long unterminated script closing tag without quadratic backtracking", async () => {
  const longWhitespaceClosingTag = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <rect width="50" height="50" fill="blue"/>
    </script${" ".repeat(50000)}
  </svg>`;

  const { duration, text } = await optimize(longWhitespaceClosingTag, "unterminated.svg");

  assert(duration < 1000, `Processing must be linear (<1000ms), took ${duration.toFixed(1)}ms`);
  assert(text.includes("<rect"), "Must preserve valid SVG rect geometry");
});

Deno.test("optimizeSvg: preserves paired script:rect namespace-qualified element while stripping script", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:script="http://www.w3.org/2000/svg">
    <script>alert("evil");</script>
    <script:rect id="target" x="5" y="5" width="50" height="50">Drawing</script:rect>
    <script:rect id="self-closing" x="60" y="60" width="20" height="20"/>
  </svg>`;

  const { text } = await optimize(svg, "ns.svg");

  assert(!text.match(/<script(?=[\s/>])/i), "Must strip genuine <script> tag");
  assert(!text.includes('alert("evil")'), "Must strip script content");
  assertContainsAll(text, [
    ['<script:rect id="target"', "Must preserve paired <script:rect>"],
    ['Drawing</script:rect>', "Must preserve paired <script:rect> body and close tag"],
    ['<script:rect id="self-closing"', "Must preserve self-closing <script:rect/>"],
  ]);
});

Deno.test("optimizeSvg: removes hidden elements without regex backtracking", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <rect width="10" height="10" style="display:none"/>
    <g style="visibility:hidden"><circle cx="20" cy="20" r="10"/></g>
    <path d="M0 0 L10 10" fill="none"/>
    <text>display:none</text>
  </svg>`;

  const { text } = await optimize(svg, "hidden.svg");

  assertOmitsAll(text, [
    ["<rect", "Should remove self-closing element with display:none"],
    ["<circle", "Should remove element inside group with visibility:hidden"],
    ["<g", "Should remove group with visibility:hidden"],
  ]);
  assertContainsAll(text, [
    ["<path", "Should preserve visible path"],
    ["<text>display:none</text>", "Should preserve text node containing literal 'display:none'"],
  ]);
});

Deno.test("optimizeSvg: preserves text nodes beginning with onload= and editor namespace strings", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100">
    <circle cx="50" cy="50" r="40" fill="blue" onload="evilHandler()"/>
    <text x="10" y="30">onload=executeUserFormula();</text>
    <text x="10" y="60">xmlns:inkscape="http://inkscape.org" and inkscape:label="User Diagram"</text>
  </svg>`;

  const { text } = await optimize(svg, "text-nodes.svg");

  assert(!text.includes('onload="evilHandler()"'), "Must strip onload attribute from element tag");
  assertContainsAll(text, [
    ['<text x="10" y="30">onload=executeUserFormula();</text>', "Must preserve visible text starting with onload="],
    ['xmlns:inkscape="http://inkscape.org" and inkscape:label="User Diagram"', "Must preserve editor namespace strings inside text nodes"],
  ]);
});

Deno.test("optimizeSvg: linear single-pass parser processes large sequence of hidden siblings in linear time", async () => {
  const hiddenSiblings: string[] = [];
  for (let i = 0; i < 500; i++) {
    hiddenSiblings.push(`<rect id="hidden_${i}" x="${i}" y="${i}" width="10" height="10" style="display:none" />`);
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000">
    <circle cx="100" cy="100" r="50" fill="green" />
    ${hiddenSiblings.join("\n")}
    <path d="M 10 10 L 90 90" stroke="black" />
  </svg>`;

  const { duration: elapsed, text } = await optimize(svg, "large-hidden.svg");

  assert(elapsed < 1000, `Large sequence of hidden siblings must be parsed in linear time (<1000ms), took ${elapsed.toFixed(1)}ms`);
  assert(!text.includes("<rect"), "All 500 hidden sibling rects must be removed");
  assertContainsAll(text, [
    ["<circle", "Visible circle must be preserved"],
    ["<path", "Visible path must be preserved"],
  ]);
});

Deno.test("optimizeSvg: retains complete CDATA section containing script token without removing CDATA terminator", async () => {
  const cdataSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <text><![CDATA[<script ]]></text>
  </svg>`;

  const { text } = await optimize(cdataSvg, "cdata.svg");

  assert(text.includes("<text><![CDATA[<script ]]></text>"), "Output must retain the complete CDATA section including CDATA terminator");
});

Deno.test("optimizeSvg: handles SVG with URL-bearing DOCTYPE without infinite loop", async () => {
  const svgWithDoctype = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
  <circle cx="50" cy="50" r="40" fill="red"/>
</svg>`;

  const { duration, text } = await optimize(svgWithDoctype, "doctype.svg");

  assert(duration < 1000, `Processing SVG with DOCTYPE must be fast (<1000ms), took ${duration.toFixed(1)}ms`);
  assertContainsAll(text, [
    ["<!DOCTYPE svg PUBLIC", "Must preserve DOCTYPE declaration"],
    ["http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd", "Must preserve DOCTYPE URL"],
    ["<circle", "Must preserve circle element"],
  ]);
});

Deno.test("optimizeSvg: attribute scanner handles slashes in unquoted and standalone attributes without looping", async () => {
  const svgWithSlashes = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <a href=http://example.com/test/pic.svg><text x="10" y="20">Link</text></a>
    <rect width="50" height="50" / >
  </svg>`;

  const { duration, text } = await optimize(svgWithSlashes, "slashes.svg");

  assert(duration < 1000, `Processing SVG with attribute slashes must be fast (<1000ms), took ${duration.toFixed(1)}ms`);
  assertContainsAll(text, [
    ["http://example.com/test/pic.svg", "Must preserve unquoted URL containing slashes"],
    ["<rect", "Must preserve rect element"],
  ]);
});

Deno.test("optimizeSvg: does not copy entity declarations and neutralizes entity-defined javascript href", async () => {
  const entitySvg = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg [
  <!ENTITY js "javascript:alert(1)">
]>
<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
  <a href="&js;"><circle cx="50" cy="50" r="40" fill="red"/></a>
</svg>`;

  const { text } = await optimize(entitySvg, "entity-js.svg");

  assertOmitsAll(text, [
    ["<!ENTITY", "Must not copy entity declarations into optimized SVG"],
    ["javascript:alert", "Must not contain executable javascript URL"],
  ]);
  assertContainsAll(text, [
    ['href="#"', "Must neutralize unresolved entity href to #"],
    ["<circle", "Must preserve circle element"],
  ]);
});

Deno.test("optimizeSvg: does not delete visible element whose aria-label contains display none", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <circle cx="50" cy="50" r="40" fill="red" aria-label='display="none" '/>
  </svg>`;

  const { text } = await optimize(svg, "aria-display.svg");

  assert(text.includes("<circle"), "Must not delete element whose aria-label mentions display none");
});

Deno.test("optimizeSvg: resolves DOCTYPE entities before stripping definitions so SVG remains valid XML", async () => {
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

  assertOmitsAll(text, [
    ["<!ENTITY", "Entity declarations must be stripped from DOCTYPE"],
    ["&label;", "No unresolved &label; entity should remain"],
    ["&author;", "No unresolved &author; entity should remain"],
  ]);
  assertContainsAll(text, [
    ["<text>Hello</text>", "Supported entity &label; must resolve to Hello"],
    ['aria-label="CompressZ"', "Entity in attribute &author; must resolve to CompressZ"],
  ]);
});

Deno.test("optimizeSvg: rejects external SYSTEM/PUBLIC DTD entities to prevent XXE", async () => {
  const xxeSvg = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg [
  <!ENTITY % dtd SYSTEM "http://example.com/evil.dtd">
]>
<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"></svg>`;

  await assertOptimizeRejects(xxeSvg, "xxe.svg", "SYSTEM/PUBLIC", "Must reject external DTD entities");
});

Deno.test("optimizeSvg: rejects short document with repeated entity references exceeding projected expansion budget", async () => {
  // A small document (~1.5 MB with references), but repeated &chunk; references
  // project to >5 MiB expansion, exceeding the 4 MiB limit before allocation.
  const payloadChunk = "A".repeat(1000);
  const repeatedRefs = "&chunk;".repeat(5000);
  const boomSvg = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg [
  <!ENTITY chunk "${payloadChunk}">
]>
<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
  <text>${repeatedRefs}</text>
</svg>`;

  await assertOptimizeRejects(boomSvg, "boom.svg", "exceeded safety limit", "Must reject aggregate entity expansion");
});

Deno.test("optimizeSvg: expands repeated references to permitted entity within budget", async () => {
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
  assertOmitsAll(text, [
    ["<!ENTITY", "Entities must be stripped from DTD"],
    ["&item;", "All occurrences of &item; must be replaced"],
  ]);
  assert(text.includes("CompressZ CompressZ"), "Entity replacements must be present in output");
});

Deno.test("optimizeSvg: out-of-range numeric character reference &#x110000; does not throw RangeError", async () => {
  const chaosSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <a href="&#x110000;"><circle cx="50" cy="50" r="40" fill="green"/></a>
  </svg>`;

  const { text } = await optimize(chaosSvg, "chaos-codepoint.svg");
  assertContainsAll(text, [
    ["<circle", "Circle must be preserved"],
    ["<a ", "Link must be preserved without throwing RangeError"],
  ]);
});

Deno.test("optimizeSvg: strips data:image/svg+xml, vbscript:, style, and SMIL tags while preserving IDs", async () => {
  const dirty = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <style>circle { fill: url(https://evil.example/track); }</style>
    <a id="item_1.2345" href="vbscript:msgbox(1)"><circle cx="50" cy="50" r="40" fill="green"/></a>
    <a xlink:href="data:image/svg+xml;base64,PHN2Zy8+"><rect x="0" y="0" width="10" height="10"/></a>
    <set attributeName="href" to="javascript:alert(1)"/>
    <animate attributeName="xlink:href" values="javascript:alert(2)"/>
  </svg>`;

  const { text } = await optimize(dirty, "smil-style.svg");
  assertOmitsAll(text, [
    ["<style", "Must strip <style> elements"],
    ["vbscript:", "Must strip vbscript: URIs"],
    ["data:image/svg+xml", "Must strip data:image/svg+xml URIs"],
    ["<set", "Must strip SMIL <set> elements"],
    ["<animate", "Must strip SMIL <animate> elements"],
  ]);
  assert(text.includes('id="item_1.2345"'), "Must not round decimals inside id attributes");
});

Deno.test("optimizeSvg: returns finite compressionRatio when output is empty", async () => {
  const emptySvg = `<script>alert(1)</script>`;
  const { result } = await optimize(emptySvg, "empty.svg");
  assert(Number.isFinite(result.compressionRatio), "compressionRatio must be finite when blob.size is 0");
});

Deno.test("optimizeSvg: preserves url(#id) references with long decimals across paint/style attrs while rounding geometry", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <defs>
      <linearGradient id="paint_1.2345"><stop offset="0" stop-color="#000"/></linearGradient>
      <filter id="filt_2.3456"><feGaussianBlur stdDeviation="1.2345"/></filter>
      <clipPath id="clip_3.4567"><rect x="0" y="0" width="50.12345" height="50"/></clipPath>
    </defs>
    <circle cx="50.12345" cy="50" r="20.9876" fill="url(#paint_1.2345)" stroke="url(#paint_1.2345)" filter="url(#filt_2.3456)" clip-path="url(#clip_3.4567)" style="fill:url(#paint_1.2345);stroke-width:1.2345"/>
  </svg>`;

  const { text } = await optimize(svg, "url-refs.svg");
  assertContainsAll(text, [
    ['id="paint_1.2345"', "Target ID with long decimal must remain unchanged"],
    ['fill="url(#paint_1.2345)"', "fill url(#...) reference must remain unchanged"],
    ['stroke="url(#paint_1.2345)"', "stroke url(#...) reference must remain unchanged"],
    ['filter="url(#filt_2.3456)"', "filter url(#...) reference must remain unchanged"],
    ['clip-path="url(#clip_3.4567)"', "clip-path url(#...) reference must remain unchanged"],
    ["fill:url(#paint_1.2345)", "style url(#...) reference must remain unchanged"],
    ['cx="50.12"', "Numeric geometry values must still be rounded"],
    ["stroke-width:1.23", "Non-url style numbers must still be rounded"],
  ]);
});

Deno.test("optimizeSvg: preserves markup-like text inside CDATA while still removing real empty groups", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <g>   </g>
    <text><![CDATA[<g></g><defs></defs><g/>]]></text>
  </svg>`;

  const { text } = await optimize(svg, "cdata-groups.svg");
  assert(text.includes("<![CDATA[<g></g><defs></defs><g/>]]>"), "CDATA payload must remain intact");
  assert(!text.includes("<g>   </g>"), "Actual empty group outside CDATA must be removed");
});

Deno.test("optimizeSvg: inlines safe <style> declarations onto matching elements before stripping <style>", async () => {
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
  assertOmitsAll(text, [
    ["<style", "Must still strip <style> elements"],
    ["evil.example", "Must strip unsafe external stylesheet url()"],
    ["behavior:", "Must strip unsafe CSS behavior property"],
    ["!important", "Must strip !important suffix when inlining declarations"],
  ]);
  assertContainsAll(text, [
    ["fill:#0b6e4f", "Class rule must override lower-specificity tag rule"],
    ["stroke-width:2px", "Safe declaration from <style> must be retained inline"],
    ["opacity:0.9", "Inline style attribute must retain precedence over #id rule"],
    ["font-family:'$1 Mono'", "Inline style quotes must normalize to single quotes and preserve $1 verbatim"],
  ]);
});

Deno.test("optimizeSvg: strips !important and handles huge whitespace in CSS values in linear time", async () => {
  const paddedValue = `red${" ".repeat(40000)}x`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <style>.slow { fill: ${paddedValue}; stroke: #112233 !IMPORTANT; }</style>
    <rect class="slow" x="0" y="0" width="10" height="10"/>
  </svg>`;

  const { duration, text } = await optimize(svg, "css-whitespace.svg");
  assert(duration < 1000, `CSS declaration parsing must be linear (<1000ms), took ${duration.toFixed(1)}ms`);
  assert(text.includes("stroke:#112233"), "Must strip case-insensitive !IMPORTANT suffix");
});

Deno.test("optimizeSvg: self-closing <g/> with attributes does not consume parent </g>", async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <g id="outer"><circle cx="20" cy="20" r="10"/><g id="keep"/></g>
  </svg>`;

  const { text } = await optimize(svg, "nested-self-closing-g.svg");
  assertContainsAll(text, [
    ['<g id="outer">', "Outer group opening tag must remain"],
    ["</g>", "Parent closing </g> must not be consumed by self-closing child <g/>"],
  ]);
});
