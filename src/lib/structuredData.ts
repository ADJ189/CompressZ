/**
 * structuredData.ts — Client-side Structured Data Formatter, Converter & Diff Engine.
 *
 * Supports JSON, CSV, safe-subset YAML, and XML formatting/minification/cross-conversion,
 * plus Rust WASM-accelerated line diffing (`cz_diff_lines`) with TypeScript fallback.
 */

import { diffLinesCoreWasm } from "./wasm/coreWasm";

export type DataFormat = "json" | "csv" | "yaml" | "xml";

export interface FormatDataResult {
  output: string;
  detectedFormat: DataFormat;
  valid: boolean;
  error?: string;
}

export interface DataDiffLine {
  kind: "eq" | "add" | "del";
  aLineNum: number | null;
  bLineNum: number | null;
  text: string;
}

export interface DataDiffReport {
  lines: DataDiffLine[];
  added: number;
  removed: number;
  unchanged: number;
}

export function sniffDataFormat(raw: string): DataFormat {
  const s = raw.trim();
  if (!s) return "json";
  if (s.startsWith("{") || s.startsWith("[")) return "json";
  if (s.startsWith("<")) return "xml";
  const firstLine = s.split(/\r?\n/)[0] ?? "";
  if (firstLine.includes(",") && !firstLine.includes(":")) return "csv";
  if (/^[a-zA-Z0-9_.-]+\s*:/m.test(s) || /^-\s+/m.test(s)) return "yaml";
  return "json";
}

function sortJsonKeys(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(sortJsonKeys);
  if (val && typeof val === "object") {
    const src = val as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(src).sort((a, b) => a.localeCompare(b))) {
      Object.defineProperty(out, k, {
        value: sortJsonKeys(src[k]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return val;
}

export function parseCsvRows(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (inQuotes) {
    throw new Error("Unclosed quoted CSV field");
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

const RESERVED_MAPPING_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function assertSafeMappingKey(key: string, context: string): string {
  if (RESERVED_MAPPING_KEYS.has(key)) {
    throw new Error(`Reserved property key "${key}" is disallowed in ${context}.`);
  }
  return key;
}

export function csvToJsonRecords(input: string): Record<string, unknown>[] {
  const rows = parseCsvRows(input);
  if (rows.length === 0) return [];
  const headers = rows[0].map((h, i) =>
    assertSafeMappingKey(h.trim() || `col_${i + 1}`, "CSV headers"),
  );
  const records: Record<string, unknown>[] = [];
  for (let r = 1; r < rows.length; r++) {
    const rec = Object.create(null) as Record<string, unknown>;
    for (let c = 0; c < headers.length; c++) {
      const raw = rows[r][c] ?? "";
      const trimmed = raw.trim();
      if (raw === "true") rec[headers[c]] = true;
      else if (raw === "false") rec[headers[c]] = false;
      else if (
        trimmed !== "" &&
        /^-?\d+(\.\d+)?$/.test(trimmed) &&
        !/^-?0\d/.test(trimmed)
      ) {
        const num = Number(trimmed);
        const isSafe = trimmed.includes(".")
          ? Number.isFinite(num) && String(num) === trimmed
          : Number.isSafeInteger(num);
        rec[headers[c]] = isSafe ? num : raw;
      } else {
        rec[headers[c]] = raw;
      }
    }
    records.push(rec);
  }
  return records;
}

function escapeCsvCell(val: unknown, sanitizeFormulas = true): string {
  const isFiniteNum = typeof val === "number" && Number.isFinite(val);
  let s =
    val === null || val === undefined
      ? ""
      : typeof val === "object"
        ? JSON.stringify(val)
        : String(val);
  if (sanitizeFormulas && !isFiniteNum && /^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function jsonRecordsToCsv(data: unknown, sanitizeFormulas = true): string {
  const arr = Array.isArray(data) ? data : [data];
  if (arr.length === 0) return "";
  if (arr.every((item) => item && typeof item === "object" && !Array.isArray(item))) {
    const headerSet = new Set<string>();
    for (const obj of arr as Record<string, unknown>[]) {
      for (const k of Object.keys(obj)) headerSet.add(k);
    }
    const headers = Array.from(headerSet);
    const lines = [headers.map((h) => escapeCsvCell(h, sanitizeFormulas)).join(",")];
    for (const obj of arr as Record<string, unknown>[]) {
      lines.push(headers.map((h) => escapeCsvCell(obj[h], sanitizeFormulas)).join(","));
    }
    return lines.join("\n");
  }
  return arr
    .map((row) =>
      Array.isArray(row)
        ? row.map((cell) => escapeCsvCell(cell, sanitizeFormulas)).join(",")
        : escapeCsvCell(row, sanitizeFormulas),
    )
    .join("\n");
}

function decodeDoubleQuotedYaml(raw: string): string {
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === "string") return parsed;
  } catch {
    /* fallback to escape-sequence scan below */
  }
  return raw.slice(1, -1).replace(/\\(["\\/bfnrt])/g, (_m, ch: string) => {
    switch (ch) {
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      default:
        return ch;
    }
  });
}

function parseYamlScalar(raw: string): unknown {
  const t = raw.trim();
  if (t === "" || t === "null" || t === "~") return null;
  if (t === "true") return true;
  if (t === "false") return false;
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    return decodeDoubleQuotedYaml(t);
  }
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) {
    return t.slice(1, -1).replace(/''/g, "'");
  }
  if (t === "[]") return [];
  if (t === "{}") return {};
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return t;
}

function findYamlMappingColon(s: string): number {
  let quote: '"' | "'" | null = null;
  const keyStart = s.search(/\S/);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i++;
      } else if (quote === "'" && ch === "'" && s[i + 1] === "'") {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if ((ch === '"' || ch === "'") && i === keyStart) {
      quote = ch;
    } else if (ch === ":") {
      return i;
    }
  }
  return -1;
}

function unquoteYamlKey(rawKey: string): string {
  const t = rawKey.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    return decodeDoubleQuotedYaml(t);
  }
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) {
    return t.slice(1, -1).replace(/''/g, "'");
  }
  return t;
}

export function parseSimpleYaml(input: string): unknown {
  const lines = input
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((l) => l.trim().length > 0 && !l.trim().startsWith("#"));
  if (lines.length === 0) return Object.create(null);

  interface StackFrame {
    indent: number;
    container: Record<string, unknown> | unknown[];
  }
  const firstTrim = lines[0].trim();
  const root: Record<string, unknown> | unknown[] = firstTrim.startsWith("- ")
    ? []
    : (Object.create(null) as Record<string, unknown>);
  const stack: StackFrame[] = [{ indent: -1, container: root }];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const indent = line.search(/\S/);
    const trimmed = line.trim();

    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1].container;

    if (trimmed.startsWith("- ")) {
      const rest = trimmed.slice(2).trim();
      const targetArr = Array.isArray(parent) ? parent : null;
      if (!targetArr) throw new Error(`Invalid YAML list item at line ${i + 1}`);
      const colonIdx = findYamlMappingColon(rest);
      if (colonIdx > 0) {
        const key = assertSafeMappingKey(unquoteYamlKey(rest.slice(0, colonIdx)), "YAML mappings");
        const valRaw = rest.slice(colonIdx + 1).trim();
        const itemObj = Object.create(null) as Record<string, unknown>;
        targetArr.push(itemObj);
        stack.push({ indent, container: itemObj });
        if (valRaw) {
          itemObj[key] = parseYamlScalar(valRaw);
        } else {
          const nextLine = lines[i + 1];
          const nextIndent = nextLine ? nextLine.search(/\S/) : -1;
          const nextIsList = nextLine ? nextLine.trim().startsWith("- ") : false;
          const nested: Record<string, unknown> | unknown[] = nextIsList
            ? []
            : (Object.create(null) as Record<string, unknown>);
          itemObj[key] = nested;
          const keyOffset = trimmed.slice(2).search(/\S/);
          const keyIndent = indent + 2 + (keyOffset >= 0 ? keyOffset : 0);
          if (nextIndent > keyIndent) {
            stack.push({ indent: keyIndent, container: nested });
          } else if (nextIsList && nextIndent === keyIndent) {
            stack.push({ indent: Math.max(indent, keyIndent - 1), container: nested });
          }
        }
      } else {
        targetArr.push(parseYamlScalar(rest));
      }
      continue;
    }

    const colonIdx = findYamlMappingColon(trimmed);
    if (colonIdx <= 0) {
      throw new Error(`Expected key: value at YAML line ${i + 1}`);
    }
    const key = assertSafeMappingKey(unquoteYamlKey(trimmed.slice(0, colonIdx)), "YAML mappings");
    const valRaw = trimmed.slice(colonIdx + 1).trim();
    if (Array.isArray(parent)) {
      throw new Error(`Unexpected object mapping inside sequence at line ${i + 1}`);
    }

    if (valRaw) {
      parent[key] = parseYamlScalar(valRaw);
    } else {
      const nextLine = lines[i + 1];
      const nextIsList = nextLine ? nextLine.trim().startsWith("- ") : false;
      const child: Record<string, unknown> | unknown[] = nextIsList
        ? []
        : (Object.create(null) as Record<string, unknown>);
      parent[key] = child;
      stack.push({ indent, container: child });
    }
  }
  return root;
}

export function serializeSimpleYaml(val: unknown, indent = 0): string {
  const pad = "  ".repeat(indent);
  if (val === null || val === undefined) return "null";
  if (typeof val === "boolean" || typeof val === "number") return String(val);
  if (typeof val === "string") {
    if (
      val === "" ||
      val === "~" ||
      /^\s|\s$/.test(val) ||
      /[:#\-\r\n\t"{}[\],]/.test(val) ||
      /^(true|false|null|\d)/.test(val)
    ) {
      return JSON.stringify(val);
    }
    return val;
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return "[]";
    return val
      .map((item) => {
        if (item && typeof item === "object") {
          const inner = serializeSimpleYaml(item, indent + 1);
          const stripped = inner.replace(new RegExp(`^${pad}  `), "");
          return `${pad}- ${stripped}`;
        }
        return `${pad}- ${serializeSimpleYaml(item, indent + 1)}`;
      })
      .join("\n");
  }
  const entries = Object.entries(val as Record<string, unknown>);
  if (entries.length === 0) return "{}";
  return entries
    .map(([k, v]) => {
      const safeKey = /[:\s#]/.test(k) ? JSON.stringify(k) : k;
      if (v && typeof v === "object") {
        const empty = Array.isArray(v) ? v.length === 0 : Object.keys(v).length === 0;
        if (empty) return `${pad}${safeKey}: ${Array.isArray(v) ? "[]" : "{}"}`;
        return `${pad}${safeKey}:\n${serializeSimpleYaml(v, indent + 1)}`;
      }
      return `${pad}${safeKey}: ${serializeSimpleYaml(v, indent + 1)}`;
    })
    .join("\n");
}

function findXmlTagClose(src: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (m, ent: string) => {
    switch (ent) {
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "amp":
        return "&";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        const cp = ent.startsWith("#x") ? Number.parseInt(ent.slice(2), 16) : Number.parseInt(ent.slice(1), 10);
        if (Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
          return String.fromCodePoint(cp);
        }
        return m;
      }
    }
  });
}

function parseXmlAttributes(attrRaw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  while (i < attrRaw.length) {
    while (i < attrRaw.length && /\s/.test(attrRaw[i])) i++;
    if (i >= attrRaw.length) break;
    const nameStart = i;
    while (i < attrRaw.length && /[a-zA-Z0-9_.:-]/.test(attrRaw[i])) i++;
    const name = attrRaw.slice(nameStart, i);
    if (!name || !/^[a-zA-Z_:]/.test(name)) {
      throw new Error(`Invalid XML attribute near "${attrRaw.slice(i, i + 16)}"`);
    }
    while (i < attrRaw.length && /\s/.test(attrRaw[i])) i++;
    if (attrRaw[i] !== "=") {
      throw new Error(`Expected '=' after XML attribute "${name}"`);
    }
    i++;
    while (i < attrRaw.length && /\s/.test(attrRaw[i])) i++;
    const quote = attrRaw[i];
    if (quote !== '"' && quote !== "'") {
      throw new Error(`Expected quoted value for XML attribute "${name}"`);
    }
    i++;
    const valStart = i;
    const valEnd = attrRaw.indexOf(quote, valStart);
    if (valEnd === -1) {
      throw new Error(`Unclosed quote for XML attribute "${name}"`);
    }
    attrs[`@${name}`] = decodeXmlEntities(attrRaw.slice(valStart, valEnd));
    i = valEnd + 1;
  }
  return attrs;
}

type XmlTok =
  | { kind: "open"; raw: string; tag: string; preserveSpace: boolean }
  | { kind: "self"; raw: string; preserveSpace: boolean }
  | { kind: "close"; raw: string; tag: string }
  | { kind: "decl"; raw: string }
  | { kind: "cdata"; raw: string }
  | { kind: "text"; raw: string };

function tokenizeXmlForFormat(xml: string): XmlTok[] {
  const tokens: XmlTok[] = [];
  let i = 0;
  let preserveStack: boolean[] = [false];
  while (i < xml.length) {
    const open = xml.indexOf("<", i);
    if (open === -1) {
      const tail = xml.slice(i);
      if (tail) tokens.push({ kind: "text", raw: tail });
      break;
    }
    if (open > i) {
      tokens.push({ kind: "text", raw: xml.slice(i, open) });
    }
    if (xml.startsWith("<!--", open)) {
      const end = xml.indexOf("-->", open + 4);
      if (end === -1) throw new Error("Unclosed XML comment");
      tokens.push({ kind: "decl", raw: xml.slice(open, end + 3) });
      i = end + 3;
      continue;
    }
    if (xml.startsWith("<?", open)) {
      const end = xml.indexOf("?>", open + 2);
      if (end === -1) throw new Error("Unclosed XML processing instruction");
      tokens.push({ kind: "decl", raw: xml.slice(open, end + 2) });
      i = end + 2;
      continue;
    }
    if (xml.startsWith("<![CDATA[", open)) {
      const end = xml.indexOf("]]>", open + 9);
      if (end === -1) throw new Error("Unclosed XML CDATA section");
      tokens.push({ kind: "cdata", raw: xml.slice(open, end + 3) });
      i = end + 3;
      continue;
    }
    const close = findXmlTagClose(xml, open + 1);
    if (close === -1) throw new Error("Unclosed XML tag");
    const raw = xml.slice(open, close + 1);
    const curPreserve = preserveStack[preserveStack.length - 1];
    if (raw.startsWith("</")) {
      const tag = raw.slice(2, -1).trim();
      if (preserveStack.length > 1) preserveStack.pop();
      tokens.push({ kind: "close", raw, tag });
    } else if (raw.startsWith("<!")) {
      tokens.push({ kind: "decl", raw });
    } else {
      const inner = raw.slice(1, -1);
      const tagMatch = /^[a-zA-Z0-9_:-]+/.exec(inner);
      const tag = tagMatch ? tagMatch[0] : "";
      const rest = inner.slice(tag.length);
      const selfClosing = rest.trim().endsWith("/");
      const attrSlice = selfClosing ? rest.trim().slice(0, -1) : rest;
      let nextPreserve = curPreserve;
      if (tag) {
        const attrs = parseXmlAttributes(attrSlice);
        const xmlSpace = attrs["@xml:space"];
        if (xmlSpace === "preserve") nextPreserve = true;
        else if (xmlSpace === "default") nextPreserve = false;
      }
      if (selfClosing) {
        tokens.push({ kind: "self", raw, preserveSpace: nextPreserve });
      } else {
        preserveStack.push(nextPreserve);
        tokens.push({ kind: "open", raw, tag, preserveSpace: nextPreserve });
      }
    }
    i = close + 1;
  }
  return tokens;
}

function formatXml(xml: string, minify: boolean): string {
  const trimmedInput = xml.trim();
  if (!trimmedInput.startsWith("<")) {
    throw new Error("XML input must start with '<'");
  }
  const tokens = tokenizeXmlForFormat(trimmedInput);

  interface FmtFrame {
    openTok?: XmlTok;
    preserve: boolean;
    hasNonWsText: boolean;
    items: Array<XmlTok | FmtFrame>;
  }
  const rootFrame: FmtFrame = { preserve: false, hasNonWsText: false, items: [] };
  const stack: FmtFrame[] = [rootFrame];
  for (const tok of tokens) {
    const top = stack[stack.length - 1];
    if (tok.kind === "open") {
      const child: FmtFrame = { openTok: tok, preserve: tok.preserveSpace, hasNonWsText: false, items: [] };
      top.items.push(child);
      stack.push(child);
    } else if (tok.kind === "close") {
      if (stack.length > 1) {
        const closed = stack.pop()!;
        closed.items.push(tok);
      } else {
        top.items.push(tok);
      }
    } else {
      if (tok.kind === "cdata" || (tok.kind === "text" && tok.raw.trim().length > 0)) {
        top.hasNonWsText = true;
      }
      top.items.push(tok);
    }
  }

  function renderFrameInline(frame: FmtFrame, stripWsNodes: boolean): string {
    let s = frame.openTok ? frame.openTok.raw : "";
    for (const item of frame.items) {
      if ("items" in item) {
        s += renderFrameInline(item, !item.preserve && !item.hasNonWsText);
      } else if (item.kind === "text") {
        if (!stripWsNodes || item.raw.trim().length > 0) s += item.raw;
      } else {
        s += item.raw;
      }
    }
    return s;
  }

  function renderFramePretty(frame: FmtFrame, depth: number): string[] {
    if (frame.preserve || frame.hasNonWsText) {
      return [`${"  ".repeat(depth)}${renderFrameInline(frame, false)}`];
    }
    const closeTok =
      frame.items.length > 0 && !("items" in frame.items[frame.items.length - 1])
        ? (frame.items[frame.items.length - 1] as XmlTok)
        : null;
    const hasClose = closeTok?.kind === "close";
    const innerItems = hasClose ? frame.items.slice(0, -1) : frame.items;
    const meaningful = innerItems.filter(
      (it) => "items" in it || it.kind !== "text" || it.raw.trim().length > 0,
    );
    if (!frame.openTok) {
      return meaningful.flatMap((it) =>
        "items" in it ? renderFramePretty(it, depth) : [`${"  ".repeat(depth)}${it.raw.trim()}`],
      );
    }
    if (meaningful.length === 0) {
      return [`${"  ".repeat(depth)}${frame.openTok.raw}${hasClose ? closeTok!.raw : ""}`];
    }
    if (
      meaningful.length === 1 &&
      !("items" in meaningful[0]) &&
      meaningful[0].kind === "text"
    ) {
      return [
        `${"  ".repeat(depth)}${frame.openTok.raw}${meaningful[0].raw.trim()}${hasClose ? closeTok!.raw : ""}`,
      ];
    }
    const lines = [`${"  ".repeat(depth)}${frame.openTok.raw}`];
    for (const it of meaningful) {
      if ("items" in it) {
        lines.push(...renderFramePretty(it, depth + 1));
      } else {
        lines.push(`${"  ".repeat(depth + 1)}${it.raw.trim()}`);
      }
    }
    if (hasClose) lines.push(`${"  ".repeat(depth)}${closeTok!.raw}`);
    return lines;
  }

  if (minify) {
    return rootFrame.items
      .map((it) =>
        "items" in it
          ? renderFrameInline(it, !it.preserve && !it.hasNonWsText)
          : it.kind === "text" && it.raw.trim().length === 0
            ? ""
            : it.raw,
      )
      .join("")
      .trim();
  }
  return renderFramePretty(rootFrame, 0).join("\n");
}

interface XmlParseNode {
  tag: string;
  attrs: Record<string, string>;
  children: Record<string, unknown>;
  text: string;
  hasElementChildren: boolean;
}

function appendXmlChild(parent: XmlParseNode, tag: string, value: unknown): void {
  parent.hasElementChildren = true;
  if (Object.prototype.hasOwnProperty.call(parent.children, tag)) {
    const existing = parent.children[tag];
    if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      parent.children[tag] = [existing, value];
    }
  } else {
    parent.children[tag] = value;
  }
}

function finalizeXmlNode(node: XmlParseNode, allowMixedContent: boolean): unknown {
  if (node.hasElementChildren && node.text.length > 0 && !allowMixedContent) {
    throw new Error(`Mixed XML text and child elements in <${node.tag}> are not supported`);
  }
  const hasAttrs = Object.keys(node.attrs).length > 0;
  if (!node.hasElementChildren && !hasAttrs) {
    return node.text;
  }
  const out: Record<string, unknown> = { ...node.attrs, ...node.children };
  if (!node.hasElementChildren && node.text.length > 0) {
    out["#text"] = node.text;
  }
  return out;
}

function createXmlNode(tag: string, attrs: Record<string, string> = {}): XmlParseNode {
  return {
    tag,
    attrs,
    children: Object.create(null) as Record<string, unknown>,
    text: "",
    hasElementChildren: false,
  };
}

function xmlToPlainObject(xml: string, allowMixedContent = false): unknown {
  const stack: XmlParseNode[] = [createXmlNode("__root")];
  let topLevelCount = 0;
  let lastIndex = 0;
  let scanFrom = 0;
  while (scanFrom < xml.length) {
    const openIdx = xml.indexOf("<", scanFrom);
    if (openIdx === -1) break;

    const preText = decodeXmlEntities(xml.slice(lastIndex, openIdx).trim());
    if (preText) {
      if (stack.length <= 1) {
        throw new Error("Unexpected text outside XML root element");
      }
      stack[stack.length - 1].text += preText;
    }

    if (xml.startsWith("<!--", openIdx)) {
      const end = xml.indexOf("-->", openIdx + 4);
      if (end === -1) throw new Error("Unclosed XML comment");
      lastIndex = end + 3;
      scanFrom = end + 3;
      continue;
    }
    if (xml.startsWith("<?", openIdx)) {
      const end = xml.indexOf("?>", openIdx + 2);
      if (end === -1) throw new Error("Unclosed XML processing instruction");
      lastIndex = end + 2;
      scanFrom = end + 2;
      continue;
    }
    if (xml.startsWith("<![CDATA[", openIdx)) {
      const end = xml.indexOf("]]>", openIdx + 9);
      if (end === -1) throw new Error("Unclosed XML CDATA section");
      if (stack.length <= 1) {
        throw new Error("CDATA section outside XML root element");
      }
      stack[stack.length - 1].text += xml.slice(openIdx + 9, end);
      lastIndex = end + 3;
      scanFrom = end + 3;
      continue;
    }
    if (xml.startsWith("<!", openIdx)) {
      if (/^<!DOCTYPE(?:\s|>)/i.test(xml.slice(openIdx))) {
        const closeDecl = findXmlTagClose(xml, openIdx + 2);
        if (closeDecl === -1) throw new Error("Unclosed XML DOCTYPE declaration");
        lastIndex = closeDecl + 1;
        scanFrom = closeDecl + 1;
        continue;
      }
      throw new Error("Invalid XML declaration or comment");
    }

    const closeIdx = findXmlTagClose(xml, openIdx + 1);
    if (closeIdx === -1) {
      throw new Error("Unclosed XML tag");
    }

    const inside = xml.slice(openIdx + 1, closeIdx);
    const isClose = inside.startsWith("/");
    const body = isClose ? inside.slice(1) : inside;
    const nameMatch = /^[a-zA-Z0-9_:-]+/.exec(body);
    if (!nameMatch) {
      throw new Error("Invalid XML tag name");
    }

    lastIndex = closeIdx + 1;
    scanFrom = closeIdx + 1;

    const tag = nameMatch[0];
    const rest = body.slice(tag.length);
    const selfClosing = !isClose && rest.trim().endsWith("/");
    const attrSlice = selfClosing ? rest.trim().slice(0, -1) : rest;
    const attrs = isClose ? {} : parseXmlAttributes(attrSlice);
    if (!isClose) {
      if (stack.length === 1) {
        topLevelCount++;
        if (topLevelCount > 1) {
          throw new Error("XML document must contain a single root element");
        }
      }
      const node = createXmlNode(tag, attrs);
      if (selfClosing) {
        const parent = stack[stack.length - 1];
        appendXmlChild(parent, tag, finalizeXmlNode(node, allowMixedContent));
      } else {
        stack.push(node);
      }
    } else {
      if (stack.length <= 1) {
        throw new Error(`Mismatched XML closing tag </${tag}>`);
      }
      const node = stack.pop()!;
      if (node.tag !== tag) {
        throw new Error(`Mismatched XML closing tag </${tag}>`);
      }
      const parent = stack[stack.length - 1];
      appendXmlChild(parent, tag, finalizeXmlNode(node, allowMixedContent));
    }
  }
  const trailingText = decodeXmlEntities(xml.slice(lastIndex).trim());
  if (trailingText) {
    if (stack.length <= 1) {
      throw new Error("Unexpected text outside XML root element");
    }
    stack[stack.length - 1].text += trailingText;
  }
  if (stack.length !== 1) {
    throw new Error(`Unclosed XML tag <${stack[stack.length - 1].tag}>`);
  }
  if (topLevelCount !== 1) {
    throw new Error("XML document must contain a single root element");
  }
  return { ...stack[0].children };
}

function escapeXmlText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function jsonToXml(val: unknown, rootName = "root", minify = false): string {
  function renderNode(key: string, v: unknown): string {
    let tag = key.replace(/[^a-zA-Z0-9_:-]/g, "_") || "item";
    if (!/^[a-zA-Z_:]/.test(tag)) {
      tag = `_${tag}`;
    }
    if (Array.isArray(v)) {
      const body = v.map((item) => renderNode("item", item)).join("");
      return `<${tag}>${body}</${tag}>`;
    }
    if (v && typeof v === "object") {
      const body = Object.entries(v as Record<string, unknown>)
        .map(([k, child]) => renderNode(k, child))
        .join("");
      return `<${tag}>${body}</${tag}>`;
    }
    return `<${tag}>${escapeXmlText(v == null ? "" : String(v))}</${tag}>`;
  }
  const raw = renderNode(rootName, val);
  return formatXml(raw, minify);
}

export function formatAndConvertStructuredData(
  input: string,
  options: {
    inputFormat?: DataFormat | "auto";
    outputFormat?: DataFormat;
    minify?: boolean;
    sortKeys?: boolean;
    sanitizeFormulas?: boolean;
  } = {},
): FormatDataResult {
  const detectedFormat =
    options.inputFormat && options.inputFormat !== "auto"
      ? options.inputFormat
      : sniffDataFormat(input);
  const targetFormat = options.outputFormat ?? detectedFormat;
  const minify = Boolean(options.minify);

  try {
    if (detectedFormat === "xml" && targetFormat === "xml") {
      // Validate structure and format (preserving mixed content in XML->XML formatting)
      xmlToPlainObject(input, true);
      return { output: formatXml(input, minify), detectedFormat, valid: true };
    }

    let parsed: unknown;
    switch (detectedFormat) {
      case "json":
        parsed = JSON.parse(input);
        break;
      case "csv":
        parsed = csvToJsonRecords(input);
        break;
      case "yaml":
        parsed = parseSimpleYaml(input);
        break;
      case "xml":
        parsed = xmlToPlainObject(input);
        break;
    }

    if (options.sortKeys) {
      parsed = sortJsonKeys(parsed);
    }

    let output = "";
    switch (targetFormat) {
      case "json":
        output = minify ? JSON.stringify(parsed) : JSON.stringify(parsed, null, 2);
        break;
      case "csv":
        output = jsonRecordsToCsv(parsed, options.sanitizeFormulas ?? true);
        break;
      case "yaml":
        output = serializeSimpleYaml(parsed);
        break;
      case "xml":
        output = jsonToXml(parsed, "data", minify);
        break;
    }

    return { output, detectedFormat, valid: true };
  } catch (err) {
    return {
      output: "",
      detectedFormat,
      valid: false,
      error: err instanceof Error ? err.message : "Invalid structured data syntax",
    };
  }
}

/**
 * Shared LCS DP cell-count ceiling (matches `DIFF_LCS_MAX_CELLS` in
 * `crates/compressz-core/src/diff_text.rs`). 2,500,000 cells caps the
 * `Uint32Array` DP table at ~10 MB (vs ~25 MB at 6,250,000 cells) so
 * Rust/WASM and the TypeScript fallback emit identical diff ops.
 */
export const DIFF_LCS_MAX_CELLS = 2_500_000;

export async function diffStructuredText(
  textA: string,
  textB: string,
): Promise<DataDiffReport> {
  const normA = textA.replace(/\r(?!\n)/g, "\n");
  const normB = textB.replace(/\r(?!\n)/g, "\n");
  const aLines = normA === "" ? [] : normA.replace(/\r\n/g, "\n").split("\n");
  const bLines = normB === "" ? [] : normB.replace(/\r\n/g, "\n").split("\n");

  const wasmOps = await diffLinesCoreWasm(normA, normB);
  const lines: DataDiffLine[] = [];
  if (wasmOps) {
    for (const op of wasmOps) {
      if (op.op === "eq") {
        lines.push({
          kind: "eq",
          aLineNum: op.aLine + 1,
          bLineNum: op.bLine + 1,
          text: aLines[op.aLine] ?? "",
        });
      } else if (op.op === "del") {
        lines.push({
          kind: "del",
          aLineNum: op.aLine + 1,
          bLineNum: null,
          text: aLines[op.aLine] ?? "",
        });
      } else {
        lines.push({
          kind: "add",
          aLineNum: null,
          bLineNum: op.bLine + 1,
          text: bLines[op.bLine] ?? "",
        });
      }
    }
  } else if (aLines.length === bLines.length && aLines.every((l, idx) => l === bLines[idx])) {
    for (let k = 0; k < aLines.length; k++) {
      lines.push({ kind: "eq", aLineNum: k + 1, bLineNum: k + 1, text: aLines[k] });
    }
  } else {
    const n = aLines.length;
    const m = bLines.length;
    const minLen = Math.min(n, m);
    let prefix = 0;
    while (prefix < minLen && aLines[prefix] === bLines[prefix]) {
      prefix++;
    }
    let suffix = 0;
    while (suffix + prefix < minLen && aLines[n - 1 - suffix] === bLines[m - 1 - suffix]) {
      suffix++;
    }
    for (let k = 0; k < prefix; k++) {
      lines.push({ kind: "eq", aLineNum: k + 1, bLineNum: k + 1, text: aLines[k] });
    }
    const remN = n - prefix - suffix;
    const remM = m - prefix - suffix;
    if (remN * remM <= DIFF_LCS_MAX_CELLS) {
      const stride = remM + 1;
      const dp = new Uint32Array((remN + 1) * stride);
      for (let i = remN - 1; i >= 0; i--) {
        const row = i * stride;
        const nextRow = (i + 1) * stride;
        for (let j = remM - 1; j >= 0; j--) {
          if (aLines[prefix + i] === bLines[prefix + j]) {
            dp[row + j] = dp[nextRow + j + 1] + 1;
          } else {
            const down = dp[nextRow + j];
            const right = dp[row + j + 1];
            dp[row + j] = down >= right ? down : right;
          }
        }
      }
      let i = 0;
      let j = 0;
      while (i < remN && j < remM) {
        if (aLines[prefix + i] === bLines[prefix + j]) {
          lines.push({
            kind: "eq",
            aLineNum: prefix + i + 1,
            bLineNum: prefix + j + 1,
            text: aLines[prefix + i],
          });
          i++;
          j++;
        } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
          lines.push({ kind: "del", aLineNum: prefix + i + 1, bLineNum: null, text: aLines[prefix + i] });
          i++;
        } else {
          lines.push({ kind: "add", aLineNum: null, bLineNum: prefix + j + 1, text: bLines[prefix + j] });
          j++;
        }
      }
      while (i < remN) {
        lines.push({ kind: "del", aLineNum: prefix + i + 1, bLineNum: null, text: aLines[prefix + i] });
        i++;
      }
      while (j < remM) {
        lines.push({ kind: "add", aLineNum: null, bLineNum: prefix + j + 1, text: bLines[prefix + j] });
        j++;
      }
    } else {
      for (let i = 0; i < remN; i++) {
        lines.push({ kind: "del", aLineNum: prefix + i + 1, bLineNum: null, text: aLines[prefix + i] });
      }
      for (let j = 0; j < remM; j++) {
        lines.push({ kind: "add", aLineNum: null, bLineNum: prefix + j + 1, text: bLines[prefix + j] });
      }
    }
    for (let s = 0; s < suffix; s++) {
      const aIdx = n - suffix + s;
      const bIdx = m - suffix + s;
      lines.push({ kind: "eq", aLineNum: aIdx + 1, bLineNum: bIdx + 1, text: aLines[aIdx] });
    }
  }

  return {
    lines,
    added: lines.filter((l) => l.kind === "add").length,
    removed: lines.filter((l) => l.kind === "del").length,
    unchanged: lines.filter((l) => l.kind === "eq").length,
  };
}
