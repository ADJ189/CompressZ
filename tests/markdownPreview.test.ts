import { test } from "node:test";
import assert from "node:assert/strict";
import { renderMarkdownToHtml } from "../src/lib/markdownPreview.ts";

type RenderCase = readonly [input: string, includes: readonly string[], excludes?: readonly string[], label?: string];

function assertRenderedCases(cases: readonly RenderCase[]): void {
  for (const [input, includes, excludes = [], label] of cases) {
    const html = renderMarkdownToHtml(input);
    const prefix = label ? `${label}: ` : "";
    for (const needle of includes) {
      assert.ok(html.includes(needle), `${prefix}Missing '${needle}' in ${html}`);
    }
    for (const forbidden of excludes) {
      assert.ok(!html.includes(forbidden), `${prefix}Unexpected '${forbidden}' in ${html}`);
    }
  }
}

test("markdownPreview: escapes raw HTML to prevent XSS", () => {
  assertRenderedCases([["<script>alert('xss')</script>", ["&lt;script&gt;"], ["<script>"]]]);
});

test("markdownPreview: renders headings and inline formatting", () => {
  assertRenderedCases([
    [
      "# Title\n## Subtitle\n\n**bold** and *italic* and `code`",
      ["<h1>Title</h1>", "<h2>Subtitle</h2>", "<strong>bold</strong>", "<em>italic</em>", "<code>code</code>"],
    ],
  ]);
});

test("markdownPreview: renders LaTeX math, code blocks, and GFM tables", () => {
  assertRenderedCases([
    [
      "$$ E = mc^2 $$\n\nThe equation is $x = 1$.",
      ['<div class="cz-rendered-math-block"><code>E = mc^2</code></div>', '<code class="cz-math-inline">x = 1</code>'],
    ],
    [
      "```typescript\nconst x: number = 42;\n```",
      ['<pre class="cz-code-block" data-lang="typescript"><code>const x: number = 42;</code></pre>'],
    ],
    [
      "| Col 1 | Col 2 |\n| --- | --- |\n| Val A | Val B |",
      ['<table class="cz-rendered-table">', "<th>Col 1</th>", "<td>Val A</td>"],
    ],
  ]);
});

test("markdownPreview: sanitizes link protocols", () => {
  assertRenderedCases([
    ["[Google](https://google.com)", ['href="https://google.com"']],
    ["[Exploit](javascript:alert(1))", ['href="#"'], ["javascript:"]],
  ]);
});

test("markdownPreview: rejects scheme smuggling and protocol-relative hrefs", () => {
  const mdAttacks = [
    "[smuggle](javascript:alert('http://x'))",
    "[netloc](//evil.com/path)",
    "[triple-slash](///evil.com/path)",
    "[raw-data](data:text/html,<b>)",
    "[mixed-case](JaVaScRiPt:void(0))",
    "[vbs](vbscript:msgbox(1))",
    "[spaces](java script:alert(1))",
  ];
  for (const attack of mdAttacks) {
    const html = renderMarkdownToHtml(attack);
    assert.ok(!/href="(?:javascript|data|vbscript|[/][/])/i.test(html), `Unsafe href: ${html}`);
  }
});

test("markdownPreview: escapes href ampersands exactly once", () => {
  assertRenderedCases([["[q](https://a.test/?b=1&c=2)", ['href="https://a.test/?b=1&amp;c=2"'], ["&amp;amp;"]]]);
});

test("markdownPreview: allows mailto and site-relative links", () => {
  assertRenderedCases([
    [
      "[contact](mailto:support@compressz.test)\n[docs](/guide/overview)\n[top](#summary)",
      ['href="mailto:support@compressz.test"', 'href="/guide/overview"', 'href="#summary"'],
    ],
  ]);
});

test("markdownPreview: F4 handles multi-line math, escaped tables, images, and code spans", () => {
  assertRenderedCases([
    ["$$\n\\int_{0}^{\\infty} e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}\n$$", ['<div class="cz-rendered-math-block">', "int_{0}"]],
    [
      "| Header 1 | Header 2 | Header 3 |\n| --- | --- | --- |\n| Cell \\| with pipe | Second |\n| Only One |",
      ['<table class="cz-rendered-table">', "<td>Cell | with pipe</td>", "<td>Second</td>", "<td></td>"],
    ],
    [
      "![Preview](data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7)",
      ['<img src="data:image/gif;base64,', 'alt="Preview"'],
    ],
    ["![Blocked](javascript:alert(1))", ["<!-- [image: Blocked] -->"], ["<img"]],
    ["Use `foo * bar * baz` in your code.", ["<code>foo * bar * baz</code>"], ["<em>bar</em>"]],
  ]);
});

test("markdownPreview: safeHref rejects tokens preventing event handler injection", () => {
  assertRenderedCases([["[t](https://a/![x](https://onmouseover=alert//))", [], ["onmouseover"]]]);
});

test("markdownPreview: renders converter HTML table and MathML with strict sanitization", () => {
  assertRenderedCases([
    [
      "<table><thead><tr><th>Col 1</th><th>Col 2</th></tr></thead><tbody><tr><td>Val 1</td><td>Val 2</td></tr></tbody></table>",
      ["<table", "<th>Col 1</th>", "<td>Val 1</td>"],
      ["&lt;table"],
      "HTML table structure",
    ],
    [
      '<math display="block"><mrow><mtext>E = mc^2</mtext></mrow></math>',
      ["<math", 'display="block"', "E = mc^2"],
      ["&lt;math"],
      "MathML block equation",
    ],
    [
      '<math><mtext href="&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&#58;alert(1)">foo</mtext></math>',
      ["<math>", "<mtext>foo</mtext>"],
      ["javascript:", "<mtext href=", "alert(1)"],
      "Hostile MathML attributes",
    ],
    [
      '<table><tr><td title=">" onmouseover="alert(1)">Cell</td></tr></table>',
      ["<table", "<td>Cell</td>"],
      ["onmouseover", "alert(1)", "title="],
      "Hostile HTML table attributes",
    ],
  ]);
});

test("markdownPreview: preserves URLs containing asterisks and avoids swallowing doc after unclosed table/math", () => {
  assertRenderedCases([
    [
      "[**Docs**](https://example.com/*a*/*b*) ![alt *tag*](javascript:alert(1))",
      ['href="https://example.com/*a*/*b*"', "<strong>Docs</strong>", "<!-- [image: alt *tag*] -->"],
      ["<em>a</em>"],
    ],
    ["<table><tr><td>broken\n\n# Real Heading", ["<h1>Real Heading</h1>"]],
    ["<math><mi>x</mi>\n\nAfter math paragraph", ["<p>After math paragraph</p>"]],
  ]);
});

test("markdownPreview: handles many unclosed html blocks linearly without swallowing trailing markdown", () => {
  const repeatedUnclosed = Array.from({ length: 1200 }, (_, idx) =>
    idx % 2 === 0 ? `<table>row-${idx}` : `<math>expr-${idx}`,
  ).join("\n");
  const md = `${repeatedUnclosed}\n\n# Final Section\n\nTrailing content stays intact.`;
  const start = Date.now();
  const html = renderMarkdownToHtml(md);
  const elapsedMs = Date.now() - start;

  assert.ok(elapsedMs < 1500, `Expected linear runtime (<1500ms), took ${elapsedMs}ms`);
  assert.ok(html.includes("<h1>Final Section</h1>"), "Trailing heading must render");
  assert.ok(html.includes("<p>Trailing content stays intact.</p>"), "Trailing paragraph must render");
});

test("markdownPreview: does not inject inline math markup inside image alt or link href attributes", () => {
  const imgHtml = renderMarkdownToHtml("![cost $x$](https://example.com/chart.png)");
  assert.ok(imgHtml.includes('alt="cost $x$"'), `Expected literal math in alt attribute, got: ${imgHtml}`);
  assert.ok(!imgHtml.includes("<code"), `Unexpected <code> inside image markup: ${imgHtml}`);

  const imgSrcHtml = renderMarkdownToHtml("![ok](https://example.com/$a$.png)");
  assert.ok(imgSrcHtml.includes('src="https://example.com/$a$.png"'), `Expected intact src URL, got: ${imgSrcHtml}`);

  const linkHtml = renderMarkdownToHtml("[cost $x$](https://example.com/$a$)");
  assert.ok(linkHtml.includes('href="https://example.com/$a$"'), `Expected intact link href, got: ${linkHtml}`);
  assert.ok(linkHtml.includes('<code class="cz-math-inline">x</code>'), `Expected math rendered in link label, got: ${linkHtml}`);

  const mathWithBrackets = renderMarkdownToHtml("$[a,b](x)$");
  assert.ok(
    mathWithBrackets.includes('<code class="cz-math-inline">[a,b](x)</code>'),
    `Expected literal math formula without link parsing, got: ${mathWithBrackets}`,
  );
  assert.ok(!mathWithBrackets.includes("<a "), `Unexpected anchor inside inline math: ${mathWithBrackets}`);
});

test("markdownPreview: preserves links/code with stray dollar signs and renders code or images inside links", () => {
  assertRenderedCases([
    [
      "Price $5 and [link](https://example.com/a$b)",
      ['href="https://example.com/a$b"', ">link</a>", "Price $5 and "],
      ["cz-math-inline"],
      "stray $ before link with $ in URL",
    ],
    [
      "Price $5 and `a$b`",
      ["Price $5 and ", "<code>a$b</code>"],
      ["cz-math-inline"],
      "stray $ before code span with $",
    ],
    [
      "Price $5 and [cost $x$](https://example.com/item)",
      ["Price $5 and ", 'href="https://example.com/item"', '<code class="cz-math-inline">x</code>'],
      [],
      "stray $ before link with math in label",
    ],
    [
      "[`code`](https://example.com)",
      ['href="https://example.com"', "<code>code</code>"],
      ["`code`"],
      "code span inside link label",
    ],
    [
      "[![alt](https://example.com/img.png)](https://example.com/target)",
      ['href="https://example.com/target"', '<img src="https://example.com/img.png" alt="alt" class="cz-rendered-img" />'],
      ["!["],
      "linked image",
    ],
    [
      "![`code`](https://example.com/img.png)",
      ['alt="`code`"'],
      ["<code>"],
      "code syntax inside image alt stays plain text",
    ],
    [
      "CZTOK0_ and `x` and [y](https://example.com)",
      ["CZTOK0_", "<code>x</code>", 'href="https://example.com"'],
      [],
      "input containing default sentinel prefix does not collide",
    ],
    [
      "CZTOK CZTOKX CZTOKXXX and `x` and [y](https://example.com)",
      ["CZTOK CZTOKX CZTOKXXX", "<code>x</code>", 'href="https://example.com"'],
      [],
      "single-pass sentinel skips longest CZTOKX* prefix",
    ],
    [
      "$![alt](https://example.com/img.png)$ and $x + ![a](b) + y$",
      [
        '<code class="cz-math-inline">![alt](https://example.com/img.png)</code>',
        '<code class="cz-math-inline">x + ![a](b) + y</code>',
      ],
      ["<img", "<!-- [image:"],
      "image syntax enclosed by inline math stays literal math",
    ],
    [
      "Price $5 and ![cost $x$](https://example.com/img.png) and ![ok](https://example.com/a$b)",
      ['alt="cost $x$"', 'src="https://example.com/a$b"'],
      ["cz-math-inline"],
      "stray $ does not swallow image attributes or math in alt",
    ],
  ]);
});

test("markdownPreview: repeated unmatched delimiters and single-line formulas complete linearly", () => {
  const unmatched = "[".repeat(15_000) + "![".repeat(15_000) + "$a".repeat(10_000);
  const start = Date.now();
  const htmlUnmatched = renderMarkdownToHtml(unmatched);
  const elapsedUnmatched = Date.now() - start;
  assert.ok(elapsedUnmatched < 1500, `Expected linear delimiter scan (<1500ms), took ${elapsedUnmatched}ms`);
  assert.ok(htmlUnmatched.length > 0);

  const manyFormulas = Array.from({ length: 5000 }, (_, i) => `$x_${i}$`).join(" ");
  const startMath = Date.now();
  const htmlMath = renderMarkdownToHtml(manyFormulas);
  const elapsedMath = Date.now() - startMath;
  assert.ok(elapsedMath < 1500, `Expected linear single-line math scan (<1500ms), took ${elapsedMath}ms`);
  assert.ok(htmlMath.includes('<code class="cz-math-inline">x_0</code>'));
  assert.ok(htmlMath.includes('<code class="cz-math-inline">x_4999</code>'));
});
