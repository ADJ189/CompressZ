export interface TrustedTypesPolicyLike {
  createHTML: (s: string) => unknown;
}

export interface HtmlSafetyCheckerOptions {
  getDomParserPolicy?: () => TrustedTypesPolicyLike | null;
  hasTrustedTypes?: () => boolean;
  parseHtml?: (input: string) => Document;
}

const MAX_TEMPLATE_DEPTH = 32;

/**
 * Quote-aware HTML tag and attribute scanner that inspects `<...>` markup
 * without touching DOM sinks (`DOMParser` / `innerHTML`).
 */
export function scanHtmlTagsForUnsafeContent(html: string): boolean {
  const len = html.length;
  let i = 0;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;

    if (html.startsWith("<!--", lt)) {
      if (html[lt + 4] === ">") {
        i = lt + 5;
      } else if (html.startsWith("->", lt + 4)) {
        i = lt + 6;
      } else {
        let c = lt + 4;
        let closeEnd = len;
        while (c < len) {
          const dash = html.indexOf("--", c);
          if (dash < 0) break;
          if (html[dash + 2] === ">") {
            closeEnd = dash + 3;
            break;
          }
          if (html[dash + 2] === "!" && html[dash + 3] === ">") {
            closeEnd = dash + 4;
            break;
          }
          c = dash + 1;
        }
        i = closeEnd;
      }
      continue;
    }

    const nextCh = html[lt + 1];
    if (!nextCh) break;
    if (nextCh === "!" || nextCh === "?") {
      const endDecl = html.indexOf(">", lt + 2);
      i = endDecl >= 0 ? endDecl + 1 : len;
      continue;
    }
    const nameStartCh = nextCh === "/" ? html[lt + 2] : nextCh;
    if (!nameStartCh || !/[a-zA-Z]/.test(nameStartCh)) {
      i = lt + 1;
      continue;
    }

    let j = lt + 1;
    let quote: '"' | "'" | null = null;
    while (j < len) {
      const ch = html[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      j++;
    }

    const rawTag = html.slice(lt + 1, j).trim();
    i = j < len ? j + 1 : len;
    if (!rawTag) continue;

    // Split tag name from attributes (supports `<svg/onload=...>` and `</script>`).
    let nameEnd = 0;
    while (nameEnd < rawTag.length && !/[\s/>]/.test(rawTag[nameEnd])) {
      nameEnd++;
    }
    const tagName = rawTag.slice(0, nameEnd).replace(/^\//, "").toLowerCase();
    if (tagName === "script") return true;

    // Scan attributes outside quotes for `on*` event handler names.
    let k = nameEnd;
    while (k < rawTag.length) {
      const iterStart = k;
      while (k < rawTag.length && /[\s/]/.test(rawTag[k])) k++;
      if (k >= rawTag.length) break;
      if (rawTag[k] === ">") return true;

      const attrStart = k;
      while (k < rawTag.length && !/[\s=/>]/.test(rawTag[k])) k++;
      if (k === attrStart) return true;
      const attrName = rawTag.slice(attrStart, k).toLowerCase();
      if (/^on[a-z]+/.test(attrName)) {
        // Confirm it has an `=` assignment (or is followed by whitespace/`=` in HTML).
        let look = k;
        while (look < rawTag.length && /\s/.test(rawTag[look])) look++;
        if (rawTag[look] === "=") return true;
      }

      while (k < rawTag.length && /\s/.test(rawTag[k])) k++;
      if (rawTag[k] === "=") {
        k++;
        while (k < rawTag.length && /\s/.test(rawTag[k])) k++;
        const q = rawTag[k];
        if (q === '"' || q === "'") {
          k++;
          const closeQ = rawTag.indexOf(q, k);
          k = closeQ >= 0 ? closeQ + 1 : rawTag.length;
        } else {
          while (k < rawTag.length && !/[\s>]/.test(rawTag[k])) k++;
          if (rawTag[k] === ">") return true;
        }
      }
      if (k <= iterStart) return true;
    }
  }

  return false;
}

function checkParsedDocument(root: ParentNode, depth = 0): boolean {
  if (depth > MAX_TEMPLATE_DEPTH) return true;
  const elements = root.querySelectorAll("*");
  for (const el of elements) {
    const local = el.localName.toLowerCase();
    if (local === "script") return true;
    for (const attr of el.attributes) {
      if (attr.name.toLowerCase().startsWith("on")) return true;
    }
    if (local === "template" && "content" in el) {
      if (checkParsedDocument((el as HTMLTemplateElement).content, depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Create a reentrancy-safe HTML safety predicate for Trusted Types `default.createHTML`.
 * If `DOMParser.parseFromString` re-enters the default policy (causing `RangeError`
 * mutual recursion in some browsers), it immediately falls back to the non-DOM scanner
 * and latches `DOMParser` inspection off for the remainder of the session.
 */
export function createHtmlSafetyChecker(
  options: HtmlSafetyCheckerOptions = {},
): (html: string) => boolean {
  let inspectingDom = false;
  let domParserReentered = false;

  const getPolicy = options.getDomParserPolicy ?? (() => null);
  const checkHasTrustedTypes =
    options.hasTrustedTypes ??
    (() =>
      typeof window !== "undefined" &&
      Boolean((window as unknown as { trustedTypes?: unknown }).trustedTypes));
  const parseHtml =
    options.parseHtml ??
    (typeof DOMParser !== "undefined"
      ? (input: string) => new DOMParser().parseFromString(input, "text/html")
      : undefined);

  return (html: string): boolean => {
    if (inspectingDom) {
      // `DOMParser.parseFromString` triggered `default.createHTML` recursively.
      domParserReentered = true;
      return scanHtmlTagsForUnsafeContent(html);
    }

    const policy = getPolicy();
    const hasTrustedTypes = checkHasTrustedTypes();

    if (!domParserReentered && parseHtml && (policy || !hasTrustedTypes)) {
      inspectingDom = true;
      try {
        const input = policy ? (policy.createHTML(html) as string) : html;
        const doc = parseHtml(input);
        return checkParsedDocument(doc);
      } catch {
        return scanHtmlTagsForUnsafeContent(html);
      } finally {
        inspectingDom = false;
      }
    }

    return scanHtmlTagsForUnsafeContent(html);
  };
}
