import type { CompressResult } from "./types";
import { optimizeSvgCoreWasmSync } from "./wasm/coreWasm";

/**
 * Parse an SVG dimension value with units into user-unit numbers (CSS pixels).
 * Converts absolute units (pt, in, cm, mm, pc, px, unitless).
 * Rejects percentages (%) and relative font-relative units (em, rem, etc.) whose
 * user-unit equivalent cannot be established without an external context.
 */
export function parseSvgLength(value: string): number | null {
  const match = value.trim().match(/^([\d.]+)\s*(px|pt|in|cm|mm|pc)?$/i);
  if (!match) return null;
  const num = Number.parseFloat(match[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = (match[2] ?? "px").toLowerCase();
  let px: number;
  switch (unit) {
    case "px":
      px = num;
      break;
    case "pt":
      px = (num * 4) / 3;
      break;
    case "in":
      px = num * 96;
      break;
    case "cm":
      px = (num * 96) / 2.54;
      break;
    case "mm":
      px = (num * 96) / 25.4;
      break;
    case "pc":
      px = num * 16;
      break;
    default:
      return null;
  }
  return Number.isFinite(px) && px > 0 ? px : null;
}

/**
 * Deterministic, linear-time path data compactor (O(N) with zero regex backtracking).
 * Strips whitespace around path commands (M, L, C, etc.) and commas without ReDoS risk.
 */
function compactPathData(d: string): string {
  let out = "";
  let pendingSpace = false;
  for (let i = 0; i < d.length; i++) {
    const ch = d[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      pendingSpace = true;
      continue;
    }
    if (ch === ",") {
      out += ",";
      pendingSpace = false;
      continue;
    }
    const isCmd = (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z");
    if (isCmd) {
      out += ch;
      pendingSpace = false;
      continue;
    }
    if (pendingSpace) {
      const last = out[out.length - 1];
      if (
        last &&
        last !== "," &&
        !((last >= "A" && last <= "Z") || (last >= "a" && last <= "z"))
      ) {
        out += " ";
      }
      pendingSpace = false;
    }
    out += ch;
  }
  return out;
}

/**
 * Decode the HTML/XML character references that can hide a URI scheme from a
 * plain-text check. Numeric forms were already handled; named forms such as
 * `&colon;`, `&Tab;` and `&NewLine;` were not, so `javascript&colon;…` slipped
 * through as a live link.
 */
const NAMED_ENTITIES: Record<string, string> = {
  colon: ":",
  tab: "\t",
  newline: "\n",
  sol: "/",
  bsol: "\\",
  lpar: "(",
  rpar: ")",
  num: "#",
  quest: "?",
  equals: "=",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  period: ".",
  comma: ",",
  semi: ";",
  excl: "!",
  lowbar: "_",
  hyphen: "-",
  plus: "+",
  percnt: "%",
  ast: "*",
  commat: "@",
  grave: "`",
  lsqb: "[",
  rsqb: "]",
  lbrack: "[",
  rbrack: "]",
  lcub: "{",
  rcub: "}",
  verbar: "|",
};

function safeCodePoint(n: number): string {
  return Number.isInteger(n) && n >= 0 && n <= 0x10FFFF
    ? String.fromCodePoint(n)
    : "\uFFFD";
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_m: string, hex: string) =>
      safeCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);?/g, (_m: string, dec: string) =>
      safeCodePoint(Number(dec)),
    )
    .replace(/&([a-z][a-z0-9]+);?/gi, (match: string, name: string) => {
      const decoded = NAMED_ENTITIES[name.toLowerCase()];
      return decoded === undefined ? match : decoded;
    });
}

/**
 * Clean element attributes strictly on tag headers, preserving text nodes.
 * Strips event handlers, unwanted editor namespaces, and neutralizes javascript: URIs.
 * Uses a single-pass deterministic scanner with zero regular expression backtracking.
 */
function cleanElementAttributes(tagAttrs: string): string {
  let out = "";
  let i = 0;
  const len = tagAttrs.length;

  while (i < len) {
    const loopStart = i;

    if (tagAttrs[i] === " " || tagAttrs[i] === "\t" || tagAttrs[i] === "\n" || tagAttrs[i] === "\r") {
      out += tagAttrs[i];
      i++;
      continue;
    }

    if (tagAttrs[i] === "/" || tagAttrs[i] === ">") {
      out += tagAttrs[i];
      i++;
      continue;
    }

    const nameStart = i;
    while (
      i < len &&
      tagAttrs[i] !== "=" &&
      tagAttrs[i] !== " " &&
      tagAttrs[i] !== "\t" &&
      tagAttrs[i] !== "\n" &&
      tagAttrs[i] !== "\r" &&
      tagAttrs[i] !== "/" &&
      tagAttrs[i] !== ">"
    ) {
      i++;
    }
    const rawAttrName = tagAttrs.slice(nameStart, i);
    const lowerAttrName = rawAttrName.toLowerCase();

    if (rawAttrName.length === 0 && (i >= len || tagAttrs[i] !== "=")) {
      if (i < len) {
        out += tagAttrs[i];
        i++;
      }
      continue;
    }

    let spacingAfterName = "";
    while (i < len && (tagAttrs[i] === " " || tagAttrs[i] === "\t" || tagAttrs[i] === "\n" || tagAttrs[i] === "\r")) {
      spacingAfterName += tagAttrs[i];
      i++;
    }

    let hasEquals = false;
    let spacingAfterEquals = "";
    let rawVal = "";
    let quoteChar: '"' | "'" | "" = "";

    if (i < len && tagAttrs[i] === "=") {
      hasEquals = true;
      i++;
      while (i < len && (tagAttrs[i] === " " || tagAttrs[i] === "\t" || tagAttrs[i] === "\n" || tagAttrs[i] === "\r")) {
        spacingAfterEquals += tagAttrs[i];
        i++;
      }
      if (i < len && (tagAttrs[i] === '"' || tagAttrs[i] === "'")) {
        quoteChar = tagAttrs[i] as '"' | "'";
        i++;
        const valStart = i;
        while (i < len && tagAttrs[i] !== quoteChar) {
          i++;
        }
        rawVal = tagAttrs.slice(valStart, i);
        if (i < len && tagAttrs[i] === quoteChar) {
          i++;
        }
      } else {
        const valStart = i;
        while (
          i < len &&
          tagAttrs[i] !== " " &&
          tagAttrs[i] !== "\t" &&
          tagAttrs[i] !== "\n" &&
          tagAttrs[i] !== "\r" &&
          !(tagAttrs[i] === "/" && (i + 1 === len || tagAttrs[i + 1] === ">")) &&
          tagAttrs[i] !== ">"
        ) {
          i++;
        }
        rawVal = tagAttrs.slice(valStart, i);
      }
    }

    // Strip inline event-handler attributes (onload, onclick, onmouseover, …)
    if (lowerAttrName.startsWith("on") && lowerAttrName.length > 2) {
      continue;
    }

    // Strip editor namespace declarations
    if (
      lowerAttrName === "xmlns:inkscape" ||
      lowerAttrName === "xmlns:sodipodi" ||
      lowerAttrName === "xmlns:sketch" ||
      lowerAttrName === "xmlns:dc" ||
      lowerAttrName === "xmlns:cc" ||
      lowerAttrName === "xmlns:rdf" ||
      lowerAttrName === "xmlns:xlink"
    ) {
      continue;
    }

    // Strip editor attributes (inkscape:*, sodipodi:*)
    if (lowerAttrName.startsWith("inkscape:") || lowerAttrName.startsWith("sodipodi:")) {
      continue;
    }

    // Allow only #fragments, relative paths without a scheme, safe http(s) URLs,
    // or safe raster data:image/(png|jpeg|webp|gif) URIs in href/xlink:href.
    // Blocks javascript:, vbscript:, data:image/svg+xml, data:text/html, etc.
    if (lowerAttrName === "href" || lowerAttrName === "xlink:href") {
      const decoded = decodeEntities(rawVal);
      let stripped = "";
      for (let c = 0; c < decoded.length; c++) {
        if (decoded.charCodeAt(c) > 32) {
          stripped += decoded[c];
        }
      }
      const hasUnresolvedEntity = /&[a-z][a-z0-9_.-]*;/i.test(decoded);
      const schemeMatch = stripped.match(/^([a-z][a-z0-9+.-]*):/i);
      const isSafeDataImage = /^data:image\/(?:png|jpe?g|webp|gif)[;,]/i.test(stripped);
      const isSafeScheme =
        !schemeMatch ||
        schemeMatch[1].toLowerCase() === "http" ||
        schemeMatch[1].toLowerCase() === "https" ||
        isSafeDataImage;
      if (hasUnresolvedEntity || !isSafeScheme) {
        out += `${rawAttrName}="#"`;
        continue;
      }
    }

    // Sanitize inline style attributes using the same allowlist as <style> blocks
    if (lowerAttrName === "style") {
      const sanitized = sanitizeInlineStyle(rawVal);
      if (sanitized !== null) {
        out += `${rawAttrName}="${sanitized}"`;
      }
      continue;
    }

    // Compact path data inside d attributes deterministically without backtracking
    if (lowerAttrName === "d" && quoteChar) {
      out += `${rawAttrName}=${quoteChar}${compactPathData(rawVal)}${quoteChar}`;
      continue;
    }

    if (hasEquals) {
      if (quoteChar) {
        out += `${rawAttrName}${spacingAfterName}=${spacingAfterEquals}${quoteChar}${rawVal}${quoteChar}`;
      } else {
        out += `${rawAttrName}${spacingAfterName}=${spacingAfterEquals}${rawVal}`;
      }
    } else {
      out += rawAttrName;
    }

    if (i <= loopStart) {
      if (i < len) {
        out += tagAttrs[i];
        i++;
      } else {
        break;
      }
    }
  }

  return out;
}

/**
 * Finds the matching '>' closing a DOCTYPE declaration, respecting quotes and internal subsets [...].
 */
function findDocTypeEnd(str: string, startIndex: number): number {
  let inQuote: '"' | "'" | null = null;
  let inBracket = false;
  for (let i = startIndex; i < str.length; i++) {
    const ch = str[i];
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "[" && !inBracket) {
      inBracket = true;
    } else if (ch === "]" && inBracket) {
      inBracket = false;
    } else if (ch === ">" && !inBracket) {
      return i;
    }
  }
  return -1;
}

/**
 * Finds the matching '>' closing a tag, respecting quoted attribute values.
 */
function findTagEnd(str: string, startIndex: number): number {
  let inQuote: '"' | "'" | null = null;
  for (let i = startIndex; i < str.length; i++) {
    const ch = str[i];
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

const DISCARD_TAGS = new Set([
  "script",
  "foreignobject",
  "metadata",
  "style",
  "animate",
  "set",
  "animatemotion",
  "animatetransform",
  "mpath",
]);

function localSvgName(tagName: string): string {
  const idx = tagName.indexOf(":");
  return (idx >= 0 ? tagName.slice(idx + 1) : tagName).toLowerCase();
}

function shouldDiscardElement(tagName: string): boolean {
  const lower = tagName.toLowerCase();
  const local = localSvgName(lower);
  return (
    DISCARD_TAGS.has(local) ||
    lower.startsWith("sodipodi:") ||
    lower.startsWith("inkscape:")
  );
}

/**
 * Strips internal subsets [...] containing entity declarations from DOCTYPE.
 */
function stripDocTypeInternalSubset(docType: string): string {
  let inQuote: '"' | "'" | null = null;
  let bracketStart = -1;
  let bracketEnd = -1;

  for (let i = 0; i < docType.length; i++) {
    const ch = docType[i];
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "[" && bracketStart === -1) {
      bracketStart = i;
    } else if (ch === "]" && bracketStart !== -1) {
      bracketEnd = i;
      break;
    }
  }

  if (bracketStart !== -1 && bracketEnd !== -1) {
    const before = docType.slice(0, bracketStart).trimEnd();
    const after = docType.slice(bracketEnd + 1).trimStart();
    const afterClean = after.startsWith(">") ? ">" : ` ${after}`;
    const joined = `${before}${afterClean}`.trim();
    return joined.endsWith(">") ? joined : `${joined}>`;
  }

  return docType;
}

const STANDARD_XML_ENTITIES = new Set(["amp", "lt", "gt", "quot", "apos"]);

export const MAX_EXPANDED_SVG_BYTES = 4 * 1024 * 1024; // 4 MiB safety ceiling

/**
 * Safely resolves supported entity definitions from DOCTYPE internal subsets
 * into document body and attributes before discarding the subset declarations,
 * ensuring the resulting SVG remains valid XML that can open without error.
 * Rejects external entities (SYSTEM/PUBLIC) to prevent XXE.
 */
/**
 * Detects external DTD declarations (SYSTEM/PUBLIC) or parameter entities
 * outside comments and quoted attribute/entity string literals.
 */
function hasExternalOrParamDtdDeclaration(internalSubset: string): "external" | "param" | null {
  let out = "";
  let i = 0;
  const len = internalSubset.length;
  while (i < len) {
    if (internalSubset.startsWith("<!--", i)) {
      const end = internalSubset.indexOf("-->", i + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    const ch = internalSubset[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < len && internalSubset[i] !== quote) i++;
      if (i < len) i++;
      out += '""';
      continue;
    }
    out += ch;
    i++;
  }
  if (/\b(?:SYSTEM|PUBLIC)\b/i.test(out)) return "external";
  if (/<!ENTITY\s+%/i.test(out)) return "param";
  return null;
}

/**
 * Runs a transform strictly outside XML comments, CDATA sections, and
 * processing instructions so protected spans stay byte-for-byte unchanged.
 */
function forEachUnprotectedSpan(
  input: string,
  fn: (segment: string, isProtected: boolean) => void,
): void {
  const len = input.length;
  let pos = 0;
  let scan = 0;
  while (scan < len) {
    const lt = input.indexOf("<", scan);
    if (lt === -1) break;
    let openLen: number;
    let endMarker: string;
    if (input.startsWith("<!--", lt)) {
      openLen = 4;
      endMarker = "-->";
    } else if (input.startsWith("<![CDATA[", lt)) {
      openLen = 9;
      endMarker = "]]>";
    } else if (input.startsWith("<?", lt)) {
      openLen = 2;
      endMarker = "?>";
    } else {
      scan = lt + 1;
      continue;
    }
    if (lt > pos) {
      fn(input.slice(pos, lt), false);
    }
    const endIdx = input.indexOf(endMarker, lt + openLen);
    const endPos = endIdx === -1 ? len : endIdx + endMarker.length;
    fn(input.slice(lt, endPos), true);
    pos = endPos;
    scan = endPos;
  }
  if (pos < len) {
    fn(input.slice(pos), false);
  }
}

function isAllowedStandardSvgDocType(headerBeforeBracket: string): boolean {
  const m = headerBeforeBracket
    .trim()
    .match(/^<!DOCTYPE\s+svg\s+PUBLIC\s+(['"])([^'"]+)\1\s+(['"])([^'"]+)\3(?:\s*\[|\s*>)$/i);
  if (!m) return false;
  const pubId = m[2].trim();
  const sysId = m[4].trim();
  return (
    /^-\/\/W3C\/\/DTD SVG\s+1\.[01](?:\s+Basic|\s+Tiny)?\/\/EN$/i.test(pubId) &&
    /^https?:\/\/www\.w3\.org\/Graphics\/SVG\/1\.[01]\/DTD\/svg1[01](?:-(?:basic|tiny))?\.dtd$/i.test(sysId)
  );
}

function findUnprotectedDocTypeStart(svg: string): number {
  let found = -1;
  let offset = 0;
  forEachUnprotectedSpan(svg, (segment, isProtected) => {
    if (found === -1 && !isProtected) {
      const m = segment.match(/<!doctype\b/i);
      if (m && m.index !== undefined) {
        found = offset + m.index;
      }
    }
    offset += segment.length;
  });
  return found;
}

export function resolveAndStripDocTypeEntities(svg: string): string {
  const tagStart = findUnprotectedDocTypeStart(svg);
  if (tagStart === -1) {
    return svg;
  }

  const docTypeEnd = findDocTypeEnd(svg, tagStart);
  if (docTypeEnd === -1) return svg;

  const rawDocType = svg.slice(tagStart, docTypeEnd + 1);

  // Check for internal subset [...]
  let inQuote: '"' | "'" | null = null;
  let bracketStart = -1;
  let bracketEnd = -1;

  for (let i = 0; i < rawDocType.length; i++) {
    const ch = rawDocType[i];
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "[" && bracketStart === -1) {
      bracketStart = i;
    } else if (ch === "]" && bracketStart !== -1) {
      bracketEnd = i;
      break;
    }
  }

  // Always check the DOCTYPE header (outside any internal subset) for SYSTEM/PUBLIC
  // so an internal subset cannot bypass external DTD validation.
  const docTypeHeader = bracketStart === -1 ? rawDocType : rawDocType.slice(0, bracketStart + 1);
  if (/\b(?:SYSTEM|PUBLIC)\b/i.test(docTypeHeader)) {
    if (!isAllowedStandardSvgDocType(docTypeHeader)) {
      throw new Error("External DTD declarations (SYSTEM/PUBLIC) are not supported in SVG");
    }
  }

  if (bracketStart === -1 || bracketEnd === -1) {
    return svg;
  }

  const internalSubset = rawDocType.slice(bracketStart + 1, bracketEnd);

  // Reject unsupported external entities (SYSTEM/PUBLIC) and parameter entities to prevent XXE
  const dtdDanger = hasExternalOrParamDtdDeclaration(internalSubset);
  if (dtdDanger === "external") {
    throw new Error("External DTD entities (SYSTEM/PUBLIC) are not supported in SVG");
  }
  if (dtdDanger === "param") {
    throw new Error("Parameter DTD entities are not supported in SVG");
  }

  // Parse supported internal <!ENTITY name "value">
  const entityRegex = /<!ENTITY\s+([a-zA-Z0-9_.-]+)\s*(?:"([^"]*)"|'([^']*)')\s*>/gi;
  const entities = new Map<string, string>();
  let match: RegExpExecArray | null;
  while ((match = entityRegex.exec(internalSubset)) !== null) {
    const name = match[1];
    const val = match[2] ?? match[3] ?? "";
    entities.set(name, val);
  }

  // Expand entity values that reference other entities (up to 3 levels, bounded size)
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const [name, val] of entities.entries()) {
      const newVal = val.replace(/&([a-zA-Z0-9_.-]+);/g, (ref, refName) => {
        if (STANDARD_XML_ENTITIES.has(refName)) return ref;
        if (refName === name) {
          throw new Error("Circular entity reference detected in SVG DTD");
        }
        if (entities.has(refName)) {
          changed = true;
          return entities.get(refName)!;
        }
        return ref;
      });
      if (newVal.length > 50_000) {
        throw new Error("Entity expansion exceeded safety limit in SVG DTD");
      }
      if (newVal !== val) {
        entities.set(name, newVal);
      }
    }
    if (!changed) break;
  }

  // Clean DOCTYPE of internal subset
  const cleanDocType = stripDocTypeInternalSubset(rawDocType);
  let before = svg.slice(0, tagStart);
  let after = svg.slice(docTypeEnd + 1);

  // Calculate projected total size of all entity reference replacements before allocating strings.
  // Rejects billion laughs and repeated reference expansion attacks before large memory allocations.
  // Only counts references outside comments, CDATA, and processing instructions.
  let projectedSize = before.length + cleanDocType.length + after.length;

  for (const text of [before, after]) {
    forEachUnprotectedSpan(text, (segment, isProtected) => {
      if (isProtected) return;
      for (const m of segment.matchAll(/&([a-zA-Z0-9_.-]+);/g)) {
        const refName = m[1];
        if (entities.has(refName) && !STANDARD_XML_ENTITIES.has(refName)) {
          const val = entities.get(refName)!;
          projectedSize += val.length - m[0].length;
        }
      }
    });
  }

  if (projectedSize > MAX_EXPANDED_SVG_BYTES) {
    throw new Error(
      `Projected entity expansion (${projectedSize} bytes) exceeded safety limit (${MAX_EXPANDED_SVG_BYTES} bytes)`,
    );
  }

  // Resolve supported entity references in a single pass outside comments, CDATA, and PIs
  const replaceRefs = (text: string): string => {
    let result = "";
    forEachUnprotectedSpan(text, (segment, isProtected) => {
      if (isProtected) {
        result += segment;
        return;
      }
      result += segment.replace(/&([a-zA-Z0-9_.-]+);/g, (ref, refName) => {
        if (STANDARD_XML_ENTITIES.has(refName)) return ref;
        if (entities.has(refName)) {
          return entities.get(refName)!;
        }
        return ref;
      });
    });
    return result;
  };

  before = replaceRefs(before);
  after = replaceRefs(after);

  return `${before}${cleanDocType}${after}`;
}

function isElementHidden(tagAttrs: string): boolean {
  // Parse actual attribute names and values with an attribute scanner,
  // never the whole tag string: an unrelated attribute such as
  // aria-label='display="none" ' must not match and delete the element.
  let i = 0;
  const len = tagAttrs.length;

  while (i < len) {
    while (
      i < len &&
      (tagAttrs[i] === " " ||
        tagAttrs[i] === "\t" ||
        tagAttrs[i] === "\n" ||
        tagAttrs[i] === "\r" ||
        tagAttrs[i] === "/")
    ) {
      i++;
    }
    if (i >= len || tagAttrs[i] === ">") break;

    const start = i;
    while (
      i < len &&
      tagAttrs[i] !== " " &&
      tagAttrs[i] !== "\t" &&
      tagAttrs[i] !== "\n" &&
      tagAttrs[i] !== "\r" &&
      tagAttrs[i] !== "=" &&
      tagAttrs[i] !== "/" &&
      tagAttrs[i] !== ">"
    ) {
      i++;
    }
    const rawAttrName = tagAttrs.slice(start, i);
    const lowerAttrName = rawAttrName.toLowerCase();

    while (
      i < len &&
      (tagAttrs[i] === " " ||
        tagAttrs[i] === "\t" ||
        tagAttrs[i] === "\n" ||
        tagAttrs[i] === "\r")
    ) {
      i++;
    }

    let rawVal = "";
    if (i < len && tagAttrs[i] === "=") {
      i++;
      while (
        i < len &&
        (tagAttrs[i] === " " ||
          tagAttrs[i] === "\t" ||
          tagAttrs[i] === "\n" ||
          tagAttrs[i] === "\r")
      ) {
        i++;
      }
      if (i < len && (tagAttrs[i] === '"' || tagAttrs[i] === "'")) {
        const q = tagAttrs[i];
        i++;
        const valStart = i;
        while (i < len && tagAttrs[i] !== q) {
          i++;
        }
        rawVal = tagAttrs.slice(valStart, i);
        if (i < len && tagAttrs[i] === q) {
          i++;
        }
      } else {
        const valStart = i;
        while (
          i < len &&
          tagAttrs[i] !== " " &&
          tagAttrs[i] !== "\t" &&
          tagAttrs[i] !== "\n" &&
          tagAttrs[i] !== "\r" &&
          !(tagAttrs[i] === "/" && (i + 1 === len || tagAttrs[i + 1] === ">")) &&
          tagAttrs[i] !== ">"
        ) {
          i++;
        }
        rawVal = tagAttrs.slice(valStart, i);
      }
    }

    if (lowerAttrName === "display" && rawVal.trim().toLowerCase() === "none") {
      return true;
    }
    if (lowerAttrName === "visibility" && rawVal.trim().toLowerCase() === "hidden") {
      return true;
    }
    if (lowerAttrName === "style") {
      for (const decl of rawVal.split(";")) {
        const colon = decl.indexOf(":");
        if (colon <= 0) continue;
        const prop = decl.slice(0, colon).trim().toLowerCase();
        const val = stripImportantSuffix(decl.slice(colon + 1)).toLowerCase();
        if ((prop === "display" && val === "none") || (prop === "visibility" && val === "hidden")) {
          return true;
        }
      }
    }
  }

  return false;
}

const SAFE_CSS_PROPERTIES = new Set([
  "alignment-baseline",
  "baseline-shift",
  "clip-path",
  "clip-rule",
  "color",
  "color-interpolation",
  "color-interpolation-filters",
  "cursor",
  "direction",
  "display",
  "dominant-baseline",
  "fill",
  "fill-opacity",
  "fill-rule",
  "filter",
  "flood-color",
  "flood-opacity",
  "font-family",
  "font-size",
  "font-style",
  "font-variant",
  "font-weight",
  "image-rendering",
  "isolation",
  "letter-spacing",
  "lighting-color",
  "marker",
  "marker-end",
  "marker-mid",
  "marker-start",
  "mask",
  "mix-blend-mode",
  "opacity",
  "overflow",
  "paint-order",
  "shape-rendering",
  "stop-color",
  "stop-opacity",
  "stroke",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-opacity",
  "stroke-width",
  "text-anchor",
  "text-decoration",
  "transform",
  "transform-box",
  "transform-origin",
  "unicode-bidi",
  "vector-effect",
  "visibility",
  "word-spacing",
  "writing-mode",
]);

interface ParsedCssSelector {
  tag: string | null;
  id: string | null;
  classes: string[];
  specificity: number;
}

interface ParsedCssRule {
  selector: ParsedCssSelector;
  order: number;
  declarations: Map<string, string>;
}

function stripCssComments(css: string): string {
  let out = "";
  let i = 0;
  while (i < css.length) {
    if (css[i] === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    out += css[i++];
  }
  return out;
}

function isSafeCssValue(val: string): boolean {
  if (!val || val.includes("\\") || val.includes("<") || val.includes(">")) {
    return false;
  }
  const compact = val.replace(/\s+/g, "").toLowerCase();
  if (
    compact.includes("expression(") ||
    compact.includes("javascript:") ||
    compact.includes("vbscript:") ||
    compact.includes("data:") ||
    compact.includes("-moz-binding") ||
    compact.includes("behavior:")
  ) {
    return false;
  }
  // Allow url(#local-id) fragment references; reject all external or scheme URLs.
  let pos = 0;
  const lower = val.toLowerCase();
  while (pos < lower.length) {
    const urlIdx = lower.indexOf("url(", pos);
    if (urlIdx === -1) break;
    const closeIdx = val.indexOf(")", urlIdx + 4);
    if (closeIdx === -1) return false;
    const inner = val
      .slice(urlIdx + 4, closeIdx)
      .trim()
      .replace(/^["']|["']$/g, "")
      .trim();
    if (!inner.startsWith("#") || inner.length < 2) {
      return false;
    }
    pos = closeIdx + 1;
  }
  return true;
}

function stripImportantSuffix(value: string): string {
  const trimmed = value.trim();
  return trimmed.toLowerCase().endsWith("!important")
    ? trimmed.slice(0, -10).trim()
    : trimmed;
}

function parseCssDeclarations(block: string): Map<string, string> {
  const decls = new Map<string, string>();
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < block.length; i++) {
    const ch = block[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      parenDepth++;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth--;
    } else if (ch === ";" && parenDepth === 0) {
      parts.push(block.slice(start, i));
      start = i + 1;
    }
  }
  if (start < block.length) parts.push(block.slice(start));

  for (const rawDecl of parts) {
    const colonIdx = rawDecl.indexOf(":");
    if (colonIdx <= 0) continue;
    const prop = rawDecl.slice(0, colonIdx).trim().toLowerCase();
    if (!SAFE_CSS_PROPERTIES.has(prop)) continue;
    const rawVal = rawDecl.slice(colonIdx + 1).trim().replace(/"/g, "'");
    const cleanVal = stripImportantSuffix(rawVal);
    if (!isSafeCssValue(cleanVal)) continue;
    decls.set(prop, cleanVal);
  }
  return decls;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function parseInlineCssDeclarations(raw: string): Map<string, string> {
  return parseCssDeclarations(stripCssComments(decodeEntities(raw)));
}

function sanitizeInlineStyle(raw: string): string | null {
  const decls = parseInlineCssDeclarations(raw);
  if (decls.size === 0) return null;
  const serialized = Array.from(decls.entries())
    .map(([k, v]) => `${k}:${v}`)
    .join(";");
  return escapeXmlAttr(serialized);
}

function parseSimpleSelector(rawSel: string): ParsedCssSelector | null {
  const sel = rawSel.trim();
  if (!sel || /[\s>+~:,[\]*]/.test(sel)) return null;
  let i = 0;
  let tag: string | null = null;
  let id: string | null = null;
  const classes: string[] = [];

  if (sel[0] !== "." && sel[0] !== "#") {
    while (i < sel.length && sel[i] !== "." && sel[i] !== "#") i++;
    const rawTag = sel.slice(0, i).toLowerCase();
    if (!/^[a-z][a-z0-9:-]*$/.test(rawTag)) return null;
    tag = rawTag;
  }

  while (i < sel.length) {
    const prefix = sel[i++];
    const start = i;
    while (i < sel.length && sel[i] !== "." && sel[i] !== "#") i++;
    const token = sel.slice(start, i);
    if (!/^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(token)) return null;
    if (prefix === "#") {
      if (id !== null) return null;
      id = token;
    } else if (prefix === ".") {
      classes.push(token);
    } else {
      return null;
    }
  }

  if (!tag && !id && classes.length === 0) return null;
  const specificity = (id ? 100 : 0) + classes.length * 10 + (tag ? 1 : 0);
  return { tag, id, classes, specificity };
}

function parseStyleRulesFromBlocks(styleBodies: string[]): ParsedCssRule[] {
  const rules: ParsedCssRule[] = [];
  let order = 0;

  for (const rawBody of styleBodies) {
    let body = rawBody.trim();
    if (body.startsWith("<![CDATA[")) {
      body = body.slice(9);
      const cdataEnd = body.lastIndexOf("]]>");
      if (cdataEnd !== -1) body = body.slice(0, cdataEnd);
    }
    const css = stripCssComments(body);
    let pos = 0;
    while (pos < css.length) {
      while (pos < css.length && /\s/.test(css[pos])) pos++;
      if (pos >= css.length) break;

      // Skip @at-rules safely (including @import, @media, @keyframes)
      if (css[pos] === "@") {
        let depth = 0;
        let quote: '"' | "'" | null = null;
        while (pos < css.length) {
          const ch = css[pos++];
          if (quote) {
            if (ch === quote) quote = null;
          } else if (ch === '"' || ch === "'") {
            quote = ch;
          } else if (ch === "{") {
            depth++;
          } else if (ch === "}") {
            if (depth <= 1) break;
            depth--;
          } else if (ch === ";" && depth === 0) {
            break;
          }
        }
        continue;
      }

      const braceOpen = css.indexOf("{", pos);
      if (braceOpen === -1) break;
      const selectorText = css.slice(pos, braceOpen).trim();
      let depth = 1;
      let quote: '"' | "'" | null = null;
      let j = braceOpen + 1;
      while (j < css.length && depth > 0) {
        const ch = css[j++];
        if (quote) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "{") {
          depth++;
        } else if (ch === "}") {
          depth--;
        }
      }
      const declText = css.slice(braceOpen + 1, depth === 0 ? j - 1 : j);
      pos = j;

      const declarations = parseCssDeclarations(declText);
      if (declarations.size === 0) continue;

      for (const part of selectorText.split(",")) {
        const selector = parseSimpleSelector(part);
        if (selector) {
          rules.push({ selector, order: order++, declarations });
        }
      }
    }
  }
  return rules;
}

function collectStyleBodies(svg: string): string[] {
  const bodies: string[] = [];
  let pos = 0;
  const len = svg.length;
  while (pos < len) {
    const lt = svg.indexOf("<", pos);
    if (lt === -1) break;
    if (svg.startsWith("<!--", lt)) {
      const end = svg.indexOf("-->", lt + 4);
      pos = end === -1 ? len : end + 3;
      continue;
    }
    if (svg.startsWith("<![CDATA[", lt)) {
      const end = svg.indexOf("]]>", lt + 9);
      pos = end === -1 ? len : end + 3;
      continue;
    }
    const tagEnd = findTagEnd(svg, lt);
    if (tagEnd === -1) break;
    const rawTag = svg.slice(lt + 1, tagEnd);
    const isClose = rawTag.startsWith("/");
    const isSelfClosing = !isClose && rawTag.trimEnd().endsWith("/");
    const nameMatch = rawTag.match(/^([a-z0-9:-]+)/i);
    if (!isClose && !isSelfClosing && nameMatch && localSvgName(nameMatch[1]) === "style") {
      const openLower = nameMatch[1].toLowerCase();
      const closeToken = `</${openLower}>`;
      const lowerRest = svg.slice(tagEnd + 1).toLowerCase();
      const closeRel = lowerRest.indexOf(closeToken);
      if (closeRel !== -1) {
        bodies.push(svg.slice(tagEnd + 1, tagEnd + 1 + closeRel));
        pos = tagEnd + 1 + closeRel + closeToken.length;
        continue;
      }
    }
    pos = tagEnd + 1;
  }
  return bodies;
}

function extractAttrValue(tagAttrs: string, attrName: string): string | null {
  const rx = new RegExp(`(?:^|\\s)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s/>]+))`, "i");
  const m = tagAttrs.match(rx);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? "";
}

function applyStyleRulesToTagAttrs(
  lowerTagName: string,
  tagAttrs: string,
  rules: ParsedCssRule[],
): string {
  if (rules.length === 0) return tagAttrs;
  const id = extractAttrValue(tagAttrs, "id");
  const classRaw = extractAttrValue(tagAttrs, "class");
  const classSet = classRaw ? new Set(classRaw.trim().split(/\s+/).filter(Boolean)) : null;

  const matched = rules.filter((r) => {
    const s = r.selector;
    if (s.tag && s.tag !== lowerTagName) return false;
    if (s.id && s.id !== id) return false;
    for (const cls of s.classes) {
      if (!classSet || !classSet.has(cls)) return false;
    }
    return true;
  });

  if (matched.length === 0) return tagAttrs;

  matched.sort((a, b) => a.selector.specificity - b.selector.specificity || a.order - b.order);
  const merged = new Map<string, string>();
  for (const rule of matched) {
    for (const [k, v] of rule.declarations) {
      merged.set(k, v);
    }
  }

  // Preserve inline style precedence over stylesheet rules, enforcing CSS allowlist
  const existingStyle = extractAttrValue(tagAttrs, "style");
  if (existingStyle) {
    for (const [prop, val] of parseInlineCssDeclarations(existingStyle)) {
      merged.set(prop, val);
    }
  }

  if (merged.size === 0) return tagAttrs;
  const serialized = escapeXmlAttr(
    Array.from(merged.entries())
      .map(([k, v]) => `${k}:${v}`)
      .join(";"),
  );

  const styleAttrRx = /(\sstyle\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s/>]+)/i;
  if (styleAttrRx.test(tagAttrs)) {
    return tagAttrs.replace(styleAttrRx, (_m, prefix: string) => `${prefix}"${serialized}"`);
  }
  return `${tagAttrs} style="${serialized}"`;
}

/**
 * Linear-pass SVG parser and optimizer (O(N) single pass).
 * - Collects surviving ranges into chunks and joins once, eliminating quadratic string copies.
 * - Leaves text nodes completely untouched, protecting user visible text (e.g. onload=).
 * - Inlines safe presentation declarations from <style> blocks before stripping <style>.
 * - Discards <script>, <foreignObject>, <metadata>, editor tags, and hidden elements.
 */
function processSvgLinear(rawSvg: string): string {
  const svg = resolveAndStripDocTypeEntities(rawSvg);
  const styleRules = parseStyleRulesFromBlocks(collectStyleBodies(svg));
  const chunks: string[] = [];
  let pos = 0;
  const len = svg.length;

  let discardDepth = 0;
  let discardTag = "";

  while (pos < len) {
    const tagStart = svg.indexOf("<", pos);
    if (tagStart === -1) {
      // Remaining trailing text node
      if (discardDepth === 0) {
        chunks.push(svg.slice(pos));
      }
      break;
    }

    // Text before the tag
    if (tagStart > pos && discardDepth === 0) {
      chunks.push(svg.slice(pos, tagStart));
    }

    // Handle XML comments <!-- ... -->
    if (svg.startsWith("<!--", tagStart)) {
      const commentEnd = svg.indexOf("-->", tagStart + 4);
      pos = commentEnd === -1 ? len : commentEnd + 3;
      continue;
    }

    // Handle XML declaration <?xml ... ?>
    if (svg.startsWith("<?", tagStart)) {
      const declEnd = svg.indexOf("?>", tagStart + 2);
      pos = declEnd === -1 ? len : declEnd + 2;
      continue;
    }

    // Handle CDATA <![CDATA[ ... ]]>
    if (svg.startsWith("<![CDATA[", tagStart)) {
      const cdataEnd = svg.indexOf("]]>", tagStart + 9);
      const endPos = cdataEnd === -1 ? len : cdataEnd + 3;
      if (discardDepth === 0) {
        chunks.push(svg.slice(tagStart, endPos));
      }
      pos = endPos;
      continue;
    }

    // Handle DOCTYPE <!DOCTYPE ... >
    if (/^<!doctype\b/i.test(svg.slice(tagStart, tagStart + 10))) {
      const docTypeEnd = findDocTypeEnd(svg, tagStart);
      const endPos = docTypeEnd === -1 ? len : docTypeEnd + 1;
      if (discardDepth === 0) {
        const rawDocType = svg.slice(tagStart, endPos);
        const cleanDocType = stripDocTypeInternalSubset(rawDocType);
        if (cleanDocType) {
          chunks.push(cleanDocType);
        }
      }
      pos = endPos;
      continue;
    }

    // Discard standalone <!ENTITY ... > declarations
    if (/^<!entity\b/i.test(svg.slice(tagStart, tagStart + 9))) {
      const tagEnd = findTagEnd(svg, tagStart);
      pos = tagEnd === -1 ? len : tagEnd + 1;
      continue;
    }

    const tagEnd = findTagEnd(svg, tagStart);
    if (tagEnd === -1) {
      // Unclosed tag at EOF
      break;
    }

    const isClose = svg[tagStart + 1] === "/";
    const rawTagContent = svg.slice(tagStart + (isClose ? 2 : 1), tagEnd);
    const isSelfClosing = !isClose && rawTagContent.trimEnd().endsWith("/");
    const tagContent = isSelfClosing
      ? rawTagContent.slice(0, rawTagContent.lastIndexOf("/")).trimEnd()
      : rawTagContent;

    const nameMatch = tagContent.match(/^([a-z0-9:-]+)/i);
    const tagName = nameMatch ? nameMatch[1] : "";
    const lowerName = tagName.toLowerCase();

    // If currently inside a discarded container element
    if (discardDepth > 0) {
      if (isClose && lowerName === discardTag) {
        discardDepth--;
      } else if (!isClose && !isSelfClosing && lowerName === discardTag) {
        discardDepth++;
      }
      pos = tagEnd + 1;
      continue;
    }

    // Check if element should be discarded (script, foreignObject, metadata, editor namespaces)
    if (shouldDiscardElement(tagName)) {
      if (!isClose && !isSelfClosing) {
        discardDepth = 1;
        discardTag = lowerName;
      }
      pos = tagEnd + 1;
      continue;
    }

    // Check if element is hidden (display:none or visibility:hidden)
    // Never discard the root <svg> container
    const rawTagAttrs = tagContent.slice(tagName.length);
    const tagAttrs =
      !isClose && styleRules.length > 0
        ? applyStyleRulesToTagAttrs(lowerName, rawTagAttrs, styleRules)
        : rawTagAttrs;
    if (!isClose && localSvgName(lowerName) !== "svg" && isElementHidden(tagAttrs)) {
      if (!isSelfClosing) {
        discardDepth = 1;
        discardTag = lowerName;
      }
      pos = tagEnd + 1;
      continue;
    }

    // Surviving tag: clean attributes only on opening/self-closing tags
    if (isClose) {
      chunks.push(`</${tagName}>`);
    } else {
      const cleanedAttrs = cleanElementAttributes(tagAttrs);
      // Rounding and whitespace compaction are applied to the tag markup only.
      // Running them over the joined document (as an earlier version did)
      // rewrote visible text nodes, so `<text>v1.2345</text>` came out as
      // `v1.23` and intentional spacing inside `<tspan>` was lost.
      const tagOut = `<${tagName}${cleanedAttrs}${isSelfClosing ? " /" : ""}>`;
      chunks.push(roundLongDecimalsOutsideProtectedAttrs(tagOut));
    }

    pos = tagEnd + 1;
  }

  let result = chunks.join("");

  // Remove empty groups and defs without matching `>` inside quoted attribute values or CDATA
  result = transformOutsideCdata(result, (segment) =>
    removeEmptyGroupTags(segment.replace(/<g\s*\/>/gi, ""))
      .replace(/<defs>\s*<\/defs>/gi, ""),
  );

  return result;
}

function transformOutsideCdata(input: string, fn: (segment: string) => string): string {
  let out = "";
  let pos = 0;
  while (pos < input.length) {
    const cdataStart = input.indexOf("<![CDATA[", pos);
    if (cdataStart === -1) {
      out += fn(input.slice(pos));
      break;
    }
    if (cdataStart > pos) {
      out += fn(input.slice(pos, cdataStart));
    }
    const cdataEnd = input.indexOf("]]>", cdataStart + 9);
    const endPos = cdataEnd === -1 ? input.length : cdataEnd + 3;
    out += input.slice(cdataStart, endPos);
    pos = endPos;
  }
  return out;
}

function removeEmptyGroupTags(input: string): string {
  let out = "";
  let i = 0;

  while (i < input.length) {
    if (
      i + 2 < input.length &&
      input[i] === "<" &&
      (input[i + 1] === "g" || input[i + 1] === "G") &&
      (input[i + 2] === ">" || /\s/.test(input[i + 2]))
    ) {
      let j = i + 2;
      let quote: '"' | "'" | null = null;
      let openTagEnd = -1;

      while (j < input.length) {
        const ch = input[j];
        if (quote) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch as '"' | "'";
        } else if (ch === ">") {
          openTagEnd = j;
          break;
        }
        j++;
      }

      if (openTagEnd === -1) {
        out += input.slice(i);
        break;
      }

      let lastNonWs = openTagEnd - 1;
      while (lastNonWs > i + 1 && /\s/.test(input[lastNonWs])) {
        lastNonWs--;
      }
      const isSelfClosing = input[lastNonWs] === "/";

      if (!isSelfClosing) {
        let k = openTagEnd + 1;
        while (k < input.length && /\s/.test(input[k])) k++;

        if (
          k + 3 < input.length &&
          input[k] === "<" &&
          input[k + 1] === "/" &&
          (input[k + 2] === "g" || input[k + 2] === "G") &&
          input[k + 3] === ">"
        ) {
          i = k + 4;
          continue;
        }
      }
    }

    out += input[i];
    i++;
  }

  return out;
}

/**
 * Round long decimals in tag markup while preserving string/URI/ID attributes verbatim.
 */
function roundLongDecimalsOutsideProtectedAttrs(tag: string): string {
  const PROTECTED_ATTR = /^(?:id|href|xlink:href|class|data-[a-z0-9_-]+|aria-[a-z0-9_-]+)$/i;
  let out = "";
  let i = 0;
  const len = tag.length;
  // Copy `<tagName` verbatim
  while (i < len && !/\s/.test(tag[i]) && tag[i] !== ">") {
    out += tag[i++];
  }
  while (i < len) {
    if (/\s/.test(tag[i])) {
      out += tag[i++];
      continue;
    }
    if (tag[i] === "/" || tag[i] === ">") {
      out += tag[i++];
      continue;
    }
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(tag[i])) i++;
    const attrName = tag.slice(nameStart, i);
    let eqPart = "";
    while (i < len && /\s/.test(tag[i])) eqPart += tag[i++];
    if (i < len && tag[i] === "=") {
      eqPart += tag[i++];
      while (i < len && /\s/.test(tag[i])) eqPart += tag[i++];
      if (i < len && (tag[i] === '"' || tag[i] === "'")) {
        const q = tag[i++];
        const valStart = i;
        while (i < len && tag[i] !== q) i++;
        const rawVal = tag.slice(valStart, i);
        if (i < len && tag[i] === q) i++;
        const valOut = PROTECTED_ATTR.test(attrName) ? rawVal : roundLongDecimalsPreservingUrlRefs(rawVal);
        out += `${attrName}${eqPart}${q}${valOut}${q}`;
        continue;
      }
      const valStart = i;
      while (i < len && !/[\s>]/.test(tag[i])) i++;
      const rawVal = tag.slice(valStart, i);
      const valOut = PROTECTED_ATTR.test(attrName) ? rawVal : roundLongDecimalsPreservingUrlRefs(rawVal);
      out += `${attrName}${eqPart}${valOut}`;
      continue;
    }
    out += attrName + eqPart;
  }
  return out;
}

/** Round decimals in attribute values while keeping `url(...)` paint/filter/clip-path references intact. */
function roundLongDecimalsPreservingUrlRefs(str: string): string {
  if (!/url\s*\(/i.test(str)) return roundLongDecimals(str);
  let out = "";
  let pos = 0;
  const rx = /url\s*\([^)]*\)/gi;
  for (const match of str.matchAll(rx)) {
    const start = match.index ?? 0;
    if (start > pos) {
      out += roundLongDecimals(str.slice(pos, start));
    }
    out += match[0];
    pos = start + match[0].length;
  }
  if (pos < str.length) {
    out += roundLongDecimals(str.slice(pos));
  }
  return out;
}

/**
 * Round long decimals (≥3 decimal places → 2), e.g. 12.345678 -> 12.35, 10.0001 -> 10.
 * Single-pass linear scan with zero regex backtracking.
 */
function roundLongDecimals(str: string): string {
  let out = "";
  let i = 0;
  const len = str.length;

  while (i < len) {
    const ch = str[i];
    if (ch >= "0" && ch <= "9") {
      const numStart = i;
      while (i < len && str[i] >= "0" && str[i] <= "9") {
        i++;
      }
      if (i < len && str[i] === ".") {
        i++;
        const fracStart = i;
        while (i < len && str[i] >= "0" && str[i] <= "9") {
          i++;
        }
        const fracLen = i - fracStart;
        if (fracLen >= 3) {
          const numStr = str.slice(numStart, i);
          const rounded = Number(Number.parseFloat(numStr).toFixed(2)).toString();
          out += rounded;
          continue;
        } else {
          out += str.slice(numStart, i);
          continue;
        }
      } else {
        out += str.slice(numStart, i);
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

export async function optimizeSvg(
  file: File,
  onProgress?: (pct: number) => void,
): Promise<CompressResult> {
  onProgress?.(5);
  let svg = await file.text();
  onProgress?.(15);

  // Linear-pass parser: removes comments, hidden elements, scripts, unwanted attributes, and namespaces
  // while strictly leaving text nodes untouched
  svg = processSvgLinear(svg);
  onProgress?.(55);

  const wasmCompacted = svg.length > 4096 ? optimizeSvgCoreWasmSync(svg) : null;
  if (wasmCompacted) {
    svg = wasmCompacted;
  }

  // Decimal rounding already happened inside the tag pass above, so visible
  // text nodes and CDATA sections keep their exact contents.
  onProgress?.(70);

  onProgress?.(80);

  // Add viewBox if missing from the root <svg> element (SVG viewBox coordinates must be unitless numbers in CSS pixels).
  // Read width and height only from exact attributes on the root svg element, avoiding data-width or descendant attributes.
  const rootSvgMatch = svg.match(/<svg\b([^>]*)>/i);
  if (rootSvgMatch) {
    const rootAttrs = rootSvgMatch[1];
    const hasViewBox = /(?<![a-zA-Z0-9_-])viewBox\s*=/i.test(rootAttrs);
    if (!hasViewBox) {
      const wMatch = rootAttrs.match(/(?<![a-zA-Z0-9_-])width\s*=\s*["']([^"']+)["']/i);
      const hMatch = rootAttrs.match(/(?<![a-zA-Z0-9_-])height\s*=\s*["']([^"']+)["']/i);
      if (wMatch && hMatch) {
        const numW = parseSvgLength(wMatch[1]);
        const numH = parseSvgLength(hMatch[1]);
        if (numW !== null && numH !== null) {
          const fmtW = Number(numW.toFixed(2));
          const fmtH = Number(numH.toFixed(2));
          svg = svg.replace(/<svg\b/i, `<svg viewBox="0 0 ${fmtW} ${fmtH}"`);
        }
      }
    }
  }

  onProgress?.(100);
  const blob = new Blob([svg], { type: "image/svg+xml" });

  return {
    blob,
    originalSize: file.size,
    compressedSize: blob.size,
    compressionRatio: blob.size > 0 ? file.size / blob.size : 1,
    format: wasmCompacted ? "SVG (optimised · Rust WASM)" : "SVG (optimised · pure TS)",
  };
}
