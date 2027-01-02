/**
 * markdownPreview.ts — Safe, deterministic, zero-dependency Markdown to HTML renderer.
 *
 * Implements strict HTML escaping to guarantee XSS prevention while rendering
 * structured typography, tables, LaTeX math equations, code blocks, and lists.
 */

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/**
 * Validate a link target that has already been HTML-escaped by `renderInline`.
 *
 * Only explicit web/mail schemes, single-slash site-relative paths and in-page
 * anchors are accepted. Everything else — `javascript:`, `data:`,
 * protocol-relative `//host`, bare words — is rejected. The URL must NOT be
 * escaped again here: it already went through `escapeHtml`, so escaping twice
 * turns `&` into `&amp;amp;` and breaks legitimate query strings.
 */
function safeHref(escapedUrl: string): string | null {
  const url = escapedUrl.trim();
  // Reject placeholder tokens or delimiters
  if (url.includes("\u0000") || url.includes("%%") || url.includes("CZ_TOKEN_")) {
    return null;
  }
  if (/^https?:\/\/[^\s]+/i.test(url)) return url;
  if (/^mailto:[^\s@]+@[^\s@]+/i.test(url)) return url;
  if (/^\/(?!\/)/.test(url)) return url; // "/x" but not "//evil.com"
  if (/^#[^\s]*$/.test(url)) return url;
  return null;
}

function safeImgSrc(escapedUrl: string): string | null {
  const url = escapedUrl.trim();
  // Reject placeholder tokens or delimiters
  if (url.includes("\u0000") || url.includes("%%") || url.includes("CZ_TOKEN_")) {
    return null;
  }
  if (
    /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(
      url,
    )
  ) {
    return url;
  }
  if (/^https?:\/\/[^\s]+/i.test(url)) return url;
  if (/^(?:\.\/|\/)?assets\/[^\s]+/i.test(url)) return url;
  return null;
}

const allowedTableTags = new Set(["table", "thead", "tbody", "tfoot", "tr", "th", "td"]);
const allowedMathTags = new Set([
  "math", "mrow", "mtext", "mo", "mi", "mn", "msup", "msub", "msubsup",
  "mfrac", "msqrt", "mroot", "mtable", "mtr", "mtd", "mspace",
]);

function tableAttrChecker(tagName: string, attr: string, val: string): string | null {
  if (tagName === "th" || tagName === "td") {
    if (attr === "colspan" || attr === "rowspan") {
      if (/^\d{1,3}$/.test(val) && Number.parseInt(val, 10) > 0) {
        return `${attr}="${val}"`;
      }
      return null;
    }
  }
  return null;
}

function mathAttrChecker(tagName: string, attr: string, val: string): string | null {
  if (tagName === "math") {
    if (attr === "display") {
      const lower = val.toLowerCase();
      if (lower === "block" || lower === "inline") {
        return `display="${lower}"`;
      }
      return null;
    }
    if (attr === "xmlns" && val === "http://www.w3.org/1998/Math/MathML") {
      return `xmlns="${val}"`;
    }
  }
  if (tagName === "mspace") {
    if (attr === "width" || attr === "height" || attr === "depth") {
      if (/^[\d.]+(?:px|em|ex|pt)?$/i.test(val)) {
        return `${attr}="${val}"`;
      }
      return null;
    }
  }
  return null;
}

/**
 * Tokenize and sanitize HTML markup into safe elements without echoing raw strings.
 * Disallows all unallowed tags, scripts, event handlers, and executable URLs.
 */
function sanitizeMarkup(
  raw: string,
  allowedTags: Set<string>,
  allowedAttrChecker: (tagName: string, attr: string, val: string) => string | null,
): string | null {
  let pos = 0;
  const len = raw.length;
  let out = "";
  const openTags: string[] = [];

  while (pos < len) {
    const nextTag = raw.indexOf("<", pos);
    if (nextTag === -1) {
      out += escapeHtml(raw.slice(pos));
      break;
    }

    if (nextTag > pos) {
      out += escapeHtml(raw.slice(pos, nextTag));
      pos = nextTag;
    }

    if (raw.startsWith("<!--", pos)) {
      return null;
    }

    pos++; // skip '<'
    const isClosing = raw[pos] === "/";
    if (isClosing) pos++;

    const tagMatch = /^[a-zA-Z0-9_-]+/.exec(raw.slice(pos));
    if (!tagMatch) return null;
    const tagName = tagMatch[0].toLowerCase();
    pos += tagName.length;

    if (!allowedTags.has(tagName)) {
      return null;
    }

    if (isClosing) {
      while (pos < len && /\s/.test(raw[pos])) pos++;
      if (raw[pos] !== ">") return null;
      pos++;
      if (openTags.length === 0 || openTags[openTags.length - 1] !== tagName) {
        return null;
      }
      openTags.pop();
      out += `</${tagName}>`;
      continue;
    }

    const attrs: string[] = [];
    let isSelfClosing = false;

    while (pos < len) {
      while (pos < len && /\s/.test(raw[pos])) pos++;
      if (pos >= len) return null;

      if (raw[pos] === ">") {
        pos++;
        break;
      }
      if (raw[pos] === "/" && raw[pos + 1] === ">") {
        isSelfClosing = true;
        pos += 2;
        break;
      }

      const attrMatch = /^[a-zA-Z0-9_:-]+/.exec(raw.slice(pos));
      if (!attrMatch) return null;
      const attrName = attrMatch[0].toLowerCase();
      pos += attrName.length;

      let attrVal = "";
      while (pos < len && /\s/.test(raw[pos])) pos++;
      if (pos < len && raw[pos] === "=") {
        pos++;
        while (pos < len && /\s/.test(raw[pos])) pos++;
        if (pos >= len) return null;

        const quote = raw[pos];
        if (quote === '"' || quote === "'") {
          pos++;
          const quoteEnd = raw.indexOf(quote, pos);
          if (quoteEnd === -1) return null;
          attrVal = raw.slice(pos, quoteEnd);
          pos = quoteEnd + 1;
        } else {
          const valMatch = /^[^\s>]+/.exec(raw.slice(pos));
          if (!valMatch) return null;
          attrVal = valMatch[0];
          pos += attrVal.length;
        }
      }

      const safeAttr = allowedAttrChecker(tagName, attrName, attrVal);
      if (safeAttr && safeAttr.length > 0) {
        attrs.push(safeAttr);
      }
    }

    if (!isSelfClosing) {
      openTags.push(tagName);
    }
    const attrStr = attrs.length > 0 ? " " + attrs.join(" ") : "";
    out += isSelfClosing ? `<${tagName}${attrStr}/>` : `<${tagName}${attrStr}>`;
  }

  if (openTags.length > 0) {
    return null;
  }

  return out;
}

function renderSupportedHtmlTable(tableHtml: string): string | null {
  if (!/^<table\b/i.test(tableHtml.trim()) || !/<\/table>$/i.test(tableHtml.trim())) {
    return null;
  }
  const sanitized = sanitizeMarkup(tableHtml.trim(), allowedTableTags, tableAttrChecker);
  if (!sanitized) return null;

  const inner = sanitized.replace(/^<table\b[^>]*>/i, "").replace(/<\/table>$/i, "");
  return `<div class="cz-table-wrap"><table class="cz-rendered-table">${inner}</table></div>`;
}

function renderSupportedHtmlMath(mathHtml: string): string | null {
  if (!/^<math\b/i.test(mathHtml.trim()) || !/<\/math>$/i.test(mathHtml.trim())) {
    return null;
  }
  const sanitized = sanitizeMarkup(mathHtml.trim(), allowedMathTags, mathAttrChecker);
  if (!sanitized) return null;

  return `<div class="cz-rendered-math-block">${sanitized}</div>`;
}

function renderInline(text: string): string {
  let result = escapeHtml(text);

  // Pick a deterministic ASCII sentinel absent from the escaped input in a single
  // pass so we never rely on control characters (U+0000) or repeatedly rescan.
  let maxTrailingX = -1;
  let searchPos = 0;
  while (true) {
    const idx = result.indexOf("CZTOK", searchPos);
    if (idx === -1) break;
    let xEnd = idx + 5;
    while (xEnd < result.length && result.charCodeAt(xEnd) === 88 /* 'X' */) {
      xEnd++;
    }
    const trailingX = xEnd - (idx + 5);
    if (trailingX > maxTrailingX) maxTrailingX = trailingX;
    searchPos = xEnd;
  }
  const sentinel = maxTrailingX === -1 ? "CZTOK" : `CZTOK${"X".repeat(maxTrailingX + 1)}`;

  const tokens: string[] = [];
  const rawTokens: string[] = [];
  const stash = (html: string, raw = "") => {
    const idx = tokens.length;
    tokens.push(html);
    rawTokens.push(raw);
    return `${sentinel}${idx}_`;
  };
  const tokenRe = new RegExp(`${sentinel}(\\d+)_`, "g");
  const restoreRawText = (s: string) => {
    let out = s;
    for (let pass = 0; pass < rawTokens.length + 1 && out.includes(sentinel); pass++) {
      out = out.replace(tokenRe, (_m, idx) => rawTokens[Number(idx)] ?? "");
    }
    return out;
  };

  const applyEmphasis = (s: string) =>
    s
      .replace(/\*\*([^*\n]+?)\*\*/g, (_match, bold) => `<strong>${bold}</strong>`)
      .replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, (_match, italic) => `<em>${italic}</em>`);

  const applyInlineMath = (s: string) =>
    s.replace(/\$([^$\n]+?)\$/g, (_match, math) => {
      return stash(`<code class="cz-math-inline">${math}</code>`, `$${math}$`);
    });

  // Phase 1: Stash inline code spans first so `$`, `[`, `]`, and `*` inside code
  // never collide with links/math/emphasis (and code inside link labels works).
  let afterCode = "";
  for (let pos = 0; pos < result.length; ) {
    if (result[pos] === "`") {
      const close = result.indexOf("`", pos + 1);
      if (close > pos + 1) {
        const code = result.slice(pos + 1, close);
        afterCode += stash(`<code>${code}</code>`, `\`${code}\``);
        pos = close + 1;
        continue;
      }
    }
    afterCode += result[pos];
    pos++;
  }
  result = afterCode;

  const createDelimiterFinder = (s: string) => {
    const cache = new Map<string, { lastFrom: number; nextIdx: number }>();
    return (ch: string, from: number): number => {
      const entry = cache.get(ch);
      if (entry && from >= entry.lastFrom && (entry.nextIdx === -1 || from <= entry.nextIdx)) {
        return entry.nextIdx;
      }
      const idx = s.indexOf(ch, from);
      cache.set(ch, { lastFrom: from, nextIdx: idx });
      return idx;
    };
  };

  const mathSplitsLink = (s: string, pos: number, closeIdx: number, lineEnd: number): boolean => {
    const candidate = s.slice(pos + 1, closeIdx);
    const after = s.slice(closeIdx + 1, lineEnd);
    const destOpen = candidate.lastIndexOf("](");
    if (destOpen !== -1 && candidate.indexOf(")", destOpen + 2) === -1 && after.includes(")")) {
      return true;
    }
    const labelOpen = candidate.lastIndexOf("[");
    if (labelOpen !== -1 && candidate.indexOf("]", labelOpen + 1) === -1) {
      const afterDest = after.indexOf("](");
      if (afterDest !== -1 && after.indexOf(")", afterDest + 2) !== -1) {
        return true;
      }
    }
    return false;
  };

  // Phase 2: Stash inline images before links so `[![alt](img)](url)` works and
  // math/emphasis never alter image alt/src. Preserve inline math spans verbatim
  // so `![...](...)` inside `$...$` stays literal math text, and reject sentinel
  // tokens inside `src`.
  const findInImages = createDelimiterFinder(result);
  let imgLineEnd = findInImages("\n", 0);
  if (imgLineEnd === -1) imgLineEnd = result.length;
  let afterImages = "";
  for (let pos = 0; pos < result.length; ) {
    const ch = result[pos];
    if (ch === "\n") {
      afterImages += ch;
      pos++;
      imgLineEnd = findInImages("\n", pos);
      if (imgLineEnd === -1) imgLineEnd = result.length;
      continue;
    }
    if (ch === "$") {
      const closeDollar = findInImages("$", pos + 1);
      if (closeDollar > pos + 1 && closeDollar < imgLineEnd) {
        if (!mathSplitsLink(result, pos, closeDollar, imgLineEnd)) {
          afterImages += result.slice(pos, closeDollar + 1);
          pos = closeDollar + 1;
          continue;
        }
      }
    } else if (ch === "!" && result[pos + 1] === "[") {
      const closeBracket = findInImages("]", pos + 2);
      if (closeBracket >= pos + 2 && result[closeBracket + 1] === "(") {
        const closeParen = findInImages(")", closeBracket + 2);
        const alt = result.slice(pos + 2, closeBracket);
        const src = closeParen > closeBracket + 2 ? result.slice(closeBracket + 2, closeParen) : "";
        if (closeParen > closeBracket + 2 && !alt.includes("[") && !alt.includes("\n") && !src.includes("\n")) {
          const safeAlt = restoreRawText(alt);
          const safe = src.includes(sentinel) ? null : safeImgSrc(src);
          // `alt` was already HTML-escaped when `result` was built, so escaping it
          // again would render `&amp;` as `&amp;amp;` in the visible alt text.
          afterImages += safe
            ? stash(`<img src="${safe}" alt="${safeAlt}" class="cz-rendered-img" />`, result.slice(pos, closeParen + 1))
            : stash(`<!-- [image: ${safeAlt}] -->`, result.slice(pos, closeParen + 1));
          pos = closeParen + 1;
          continue;
        }
      }
    }
    afterImages += ch;
    pos++;
  }
  result = afterImages;

  // Phase 3: Single left-to-right scan for links and inline math so `$[a,b](x)$`
  // stays literal math while `Price $5 and [link](https://.../a$b)` preserves
  // the link and `[cost $x$](url-with-$a$)` keeps link URLs untouched.
  const findInInline = createDelimiterFinder(result);
  let lineEnd = findInInline("\n", 0);
  if (lineEnd === -1) lineEnd = result.length;
  let out = "";
  let pos = 0;
  const len = result.length;
  while (pos < len) {
    const ch = result[pos];
    if (ch === "\n") {
      out += ch;
      pos++;
      lineEnd = findInInline("\n", pos);
      if (lineEnd === -1) lineEnd = len;
      continue;
    }
    if (ch === "[") {
      const closeBracket = findInInline("]", pos + 1);
      if (closeBracket > pos + 1 && result[closeBracket + 1] === "(") {
        const closeParen = findInInline(")", closeBracket + 2);
        const label = result.slice(pos + 1, closeBracket);
        const href = closeParen > closeBracket + 2 ? result.slice(closeBracket + 2, closeParen) : "";
        if (closeParen > closeBracket + 2 && !label.includes("[") && !label.includes("\n") && !href.includes("\n")) {
          // Reject sentinel tokens inside `href` so stashed images/code cannot smuggle markup into URLs.
          const safeHrefValue = href.includes(sentinel) || href.includes("![") ? "#" : (safeHref(href) ?? "#");
          out += stash(
            `<a href="${safeHrefValue}" target="_blank" rel="noopener noreferrer">${applyEmphasis(applyInlineMath(label))}</a>`,
          );
          pos = closeParen + 1;
          continue;
        }
      }
    } else if (ch === "$") {
      const close = findInInline("$", pos + 1);
      if (close > pos + 1 && close < lineEnd) {
        const math = result.slice(pos + 1, close);
        if (!mathSplitsLink(result, pos, close, lineEnd)) {
          out += stash(`<code class="cz-math-inline">${math}</code>`);
          pos = close + 1;
          continue;
        }
      }
    }
    out += ch;
    pos++;
  }
  result = out;

  // Bold **...** and Italic *...* outside already-stashed tokens/URLs
  result = applyEmphasis(result);

  // Restore stashed tokens (loop handles tokens nested inside labels, e.g. [<code>](url) or [<img>](url))
  for (let pass = 0; pass < tokens.length + 1 && result.includes(sentinel); pass++) {
    result = result.replace(tokenRe, (_m, idx) => tokens[Number(idx)] ?? "");
  }

  return result;
}

function scanClosedHtmlBlock(
  lines: string[],
  startNextIdx: number,
  openLine: string,
  closeTagLower: string,
  noClosingAhead: boolean,
): { closed: boolean; blockLines: string[]; nextIdx: number; reachedEofWithoutClose: boolean } {
  const openLower = openLine.toLowerCase();
  if (openLower.includes(closeTagLower)) {
    return {
      closed: true,
      blockLines: [openLine],
      nextIdx: startNextIdx,
      reachedEofWithoutClose: false,
    };
  }
  if (noClosingAhead) {
    return {
      closed: false,
      blockLines: [openLine],
      nextIdx: startNextIdx,
      reachedEofWithoutClose: true,
    };
  }
  let j = startNextIdx;
  while (j < lines.length) {
    if (lines[j].toLowerCase().includes(closeTagLower)) {
      return {
        closed: true,
        blockLines: [openLine, ...lines.slice(startNextIdx, j + 1)],
        nextIdx: j + 1,
        reachedEofWithoutClose: false,
      };
    }
    j++;
  }
  return {
    closed: false,
    blockLines: [openLine],
    nextIdx: startNextIdx,
    reachedEofWithoutClose: true,
  };
}

export function renderMarkdownToHtml(markdown: string): string {
  if (!markdown) return "";

  const lines = markdown.split(/\r?\n/);
  const out: string[] = [];

  let inCodeBlock = false;
  let codeBuffer: string[] = [];
  let codeLang = "";

  let inMathBlock = false;
  let mathBuffer: string[] = [];

  let inTable = false;
  let tableRows: string[][] = [];

  let inList: "ul" | "ol" | null = null;
  let noMoreTableClose = false;
  let noMoreMathClose = false;

  function closeList() {
    if (inList) {
      out.push(inList === "ul" ? "</ul>" : "</ol>");
      inList = null;
    }
  }

  function flushTable() {
    if (!inTable || tableRows.length === 0) {
      inTable = false;
      tableRows = [];
      return;
    }

    const header = tableRows[0];
    const dataRows = tableRows
      .slice(1)
      .filter((r) => !r.every((c) => /^:?-+:?$/.test(c.trim())));
    const maxCols = Math.max(1, ...tableRows.map((r) => r.length));

    let tableHtml =
      '<div class="cz-table-wrap"><table class="cz-rendered-table"><thead><tr>';
    for (let i = 0; i < maxCols; i++) {
      const col = header[i] ? header[i].trim() : "";
      tableHtml += `<th>${renderInline(col)}</th>`;
    }
    tableHtml += "</tr></thead><tbody>";

    for (const row of dataRows) {
      tableHtml += "<tr>";
      for (let i = 0; i < maxCols; i++) {
        const cell = row[i] ? row[i].trim() : "";
        tableHtml += `<td>${renderInline(cell)}</td>`;
      }
      tableHtml += "</tr>";
    }

    tableHtml += "</tbody></table></div>";
    out.push(tableHtml);

    inTable = false;
    tableRows = [];
  }

  let i = 0;
  while (i < lines.length) {
    const line = lines[i++];
    const trimmed = line.trim();

    // Code block toggle ```
    if (trimmed.startsWith("```")) {
      closeList();
      flushTable();
      if (!inCodeBlock) {
        inCodeBlock = true;
        codeLang = trimmed.slice(3).trim();
        codeBuffer = [];
      } else {
        inCodeBlock = false;
        const codeContent = escapeHtml(codeBuffer.join("\n"));
        const langAttr = codeLang
          ? ` data-lang="${escapeHtml(codeLang)}"`
          : "";
        out.push(
          `<pre class="cz-code-block"${langAttr}><code>${codeContent}</code></pre>`,
        );
        codeBuffer = [];
        codeLang = "";
      }
      continue;
    }

    if (inCodeBlock) {
      codeBuffer.push(line);
      continue;
    }

    // Multi-line LaTeX math block toggle/content
    if (inMathBlock) {
      if (
        trimmed === "$$" ||
        (trimmed.endsWith("$$") && !trimmed.startsWith("$$"))
      ) {
        if (trimmed !== "$$") {
          mathBuffer.push(trimmed.slice(0, -2).trim());
        }
        out.push(
          `<div class="cz-rendered-math-block"><code>${escapeHtml(mathBuffer.join("\n").trim())}</code></div>`,
        );
        inMathBlock = false;
        mathBuffer = [];
        continue;
      }
      mathBuffer.push(line);
      continue;
    }

    if (trimmed === "$$") {
      closeList();
      flushTable();
      inMathBlock = true;
      mathBuffer = [];
      continue;
    }

    // Single-line LaTeX Display math block $$ ... $$
    if (
      trimmed.startsWith("$$") &&
      trimmed.endsWith("$$") &&
      trimmed.length > 4
    ) {
      closeList();
      flushTable();
      const math = trimmed.slice(2, -2).trim();
      out.push(
        `<div class="cz-rendered-math-block"><code>${escapeHtml(math)}</code></div>`,
      );
      continue;
    }

    // Table rows | ... |
    if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
      closeList();
      inTable = true;
      const cells = trimmed
        .slice(1, -1)
        .split(/(?<!\\)\|/)
        .map((c) => c.replace(/\\\|/g, "|").trim());
      tableRows.push(cells);
      continue;
    } else if (inTable) {
      flushTable();
    }

    // Converter HTML Table
    if (trimmed.toLowerCase().startsWith("<table")) {
      closeList();
      flushTable();
      const scan = scanClosedHtmlBlock(lines, i, line, "</table>", noMoreTableClose);
      i = scan.nextIdx;
      if (scan.reachedEofWithoutClose) noMoreTableClose = true;
      if (scan.closed) {
        const renderedTable = renderSupportedHtmlTable(scan.blockLines.join("\n").trim());
        if (renderedTable) {
          out.push(renderedTable);
          continue;
        }
      }
      for (const tLine of scan.blockLines) {
        if (tLine.trim()) out.push(`<p>${renderInline(tLine.trim())}</p>`);
      }
      continue;
    }

    // Converter MathML Block
    if (trimmed.toLowerCase().startsWith("<math")) {
      closeList();
      flushTable();
      const scan = scanClosedHtmlBlock(lines, i, line, "</math>", noMoreMathClose);
      i = scan.nextIdx;
      if (scan.reachedEofWithoutClose) noMoreMathClose = true;
      if (scan.closed) {
        const renderedMath = renderSupportedHtmlMath(scan.blockLines.join("\n").trim());
        if (renderedMath) {
          out.push(renderedMath);
          continue;
        }
      }
      for (const mLine of scan.blockLines) {
        if (mLine.trim()) out.push(`<p>${renderInline(mLine.trim())}</p>`);
      }
      continue;
    }

    // Empty line
    if (!trimmed) {
      closeList();
      continue;
    }

    // Horizontal rule --- or ***
    if (/^(---|___|\*\*\*)$/.test(trimmed)) {
      closeList();
      out.push('<hr class="cz-rendered-hr" />');
      continue;
    }

    // Headings
    if (trimmed.startsWith("# ")) {
      closeList();
      out.push(`<h1>${renderInline(trimmed.slice(2))}</h1>`);
      continue;
    }
    if (trimmed.startsWith("## ")) {
      closeList();
      out.push(`<h2>${renderInline(trimmed.slice(3))}</h2>`);
      continue;
    }
    if (trimmed.startsWith("### ")) {
      closeList();
      out.push(`<h3>${renderInline(trimmed.slice(4))}</h3>`);
      continue;
    }
    if (trimmed.startsWith("#### ")) {
      closeList();
      out.push(`<h4>${renderInline(trimmed.slice(5))}</h4>`);
      continue;
    }

    // Blockquote
    if (trimmed.startsWith("> ")) {
      closeList();
      out.push(`<blockquote>${renderInline(trimmed.slice(2))}</blockquote>`);
      continue;
    }

    // Unordered List
    if (/^[-*+]\s+/.test(trimmed)) {
      if (inList !== "ul") {
        closeList();
        inList = "ul";
        out.push("<ul>");
      }
      const itemText = trimmed.replace(/^[-*+]\s+/, "");
      out.push(`<li>${renderInline(itemText)}</li>`);
      continue;
    }

    // Ordered List
    if (/^\d+\.\s+/.test(trimmed)) {
      if (inList !== "ol") {
        closeList();
        inList = "ol";
        out.push("<ol>");
      }
      const itemText = trimmed.replace(/^\d+\.\s+/, "");
      out.push(`<li>${renderInline(itemText)}</li>`);
      continue;
    }

    // Normal paragraph
    closeList();
    out.push(`<p>${renderInline(trimmed)}</p>`);
  }

  closeList();
  flushTable();

  if (inCodeBlock && codeBuffer.length > 0) {
    const codeContent = escapeHtml(codeBuffer.join("\n"));
    out.push(`<pre class="cz-code-block"><code>${codeContent}</code></pre>`);
  }

  if (inMathBlock && mathBuffer.length > 0) {
    out.push(
      `<div class="cz-rendered-math-block"><code>${escapeHtml(mathBuffer.join("\n").trim())}</code></div>`,
    );
  }

  return out.join("\n");
}
