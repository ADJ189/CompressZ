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
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(val as Record<string, unknown>).sort((a, b) => a.localeCompare(b))) {
      out[k] = sortJsonKeys((val as Record<string, unknown>)[k]);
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
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

export function csvToJsonRecords(input: string): Record<string, unknown>[] {
  const rows = parseCsvRows(input);
  if (rows.length === 0) return [];
  const headers = rows[0].map((h, i) => h.trim() || `col_${i + 1}`);
  const records: Record<string, unknown>[] = [];
  for (let r = 1; r < rows.length; r++) {
    const rec: Record<string, unknown> = {};
    for (let c = 0; c < headers.length; c++) {
      const raw = rows[r][c] ?? "";
      if (raw === "true") rec[headers[c]] = true;
      else if (raw === "false") rec[headers[c]] = false;
      else if (raw !== "" && !Number.isNaN(Number(raw)) && /^-?\d+(\.\d+)?$/.test(raw.trim())) {
        rec[headers[c]] = Number(raw);
      } else {
        rec[headers[c]] = raw;
      }
    }
    records.push(rec);
  }
  return records;
}

function escapeCsvCell(val: unknown): string {
  const s =
    val === null || val === undefined
      ? ""
      : typeof val === "object"
        ? JSON.stringify(val)
        : String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function jsonRecordsToCsv(data: unknown): string {
  const arr = Array.isArray(data) ? data : [data];
  if (arr.length === 0) return "";
  if (arr.every((item) => item && typeof item === "object" && !Array.isArray(item))) {
    const headerSet = new Set<string>();
    for (const obj of arr as Record<string, unknown>[]) {
      for (const k of Object.keys(obj)) headerSet.add(k);
    }
    const headers = Array.from(headerSet);
    const lines = [headers.map(escapeCsvCell).join(",")];
    for (const obj of arr as Record<string, unknown>[]) {
      lines.push(headers.map((h) => escapeCsvCell(obj[h])).join(","));
    }
    return lines.join("\n");
  }
  return arr.map((row) => (Array.isArray(row) ? row.map(escapeCsvCell).join(",") : escapeCsvCell(row))).join("\n");
}

function parseYamlScalar(raw: string): unknown {
  const t = raw.trim();
  if (t === "" || t === "null" || t === "~") return null;
  if (t === "true") return true;
  if (t === "false") return false;
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).replace(/\\"/g, '"');
  }
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return t;
}

export function parseSimpleYaml(input: string): unknown {
  const lines = input
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((l) => l.trim().length > 0 && !l.trim().startsWith("#"));
  if (lines.length === 0) return {};

  interface StackFrame {
    indent: number;
    container: Record<string, unknown> | unknown[];
  }
  const firstTrim = lines[0].trim();
  const root: Record<string, unknown> | unknown[] = firstTrim.startsWith("- ") ? [] : {};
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
      const colonIdx = rest.indexOf(":");
      if (colonIdx > 0 && !rest.startsWith('"') && !rest.startsWith("'")) {
        const key = rest.slice(0, colonIdx).trim();
        const valRaw = rest.slice(colonIdx + 1).trim();
        const itemObj: Record<string, unknown> = {};
        if (valRaw) {
          itemObj[key] = parseYamlScalar(valRaw);
        } else {
          itemObj[key] = {};
        }
        targetArr.push(itemObj);
        stack.push({ indent, container: itemObj });
      } else {
        targetArr.push(parseYamlScalar(rest));
      }
      continue;
    }

    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) {
      throw new Error(`Expected key: value at YAML line ${i + 1}`);
    }
    const key = trimmed.slice(0, colonIdx).trim().replace(/^["']|["']$/g, "");
    const valRaw = trimmed.slice(colonIdx + 1).trim();
    if (Array.isArray(parent)) {
      throw new Error(`Unexpected object mapping inside sequence at line ${i + 1}`);
    }

    if (valRaw) {
      parent[key] = parseYamlScalar(valRaw);
    } else {
      const nextLine = lines[i + 1];
      const nextIsList = nextLine ? nextLine.trim().startsWith("- ") : false;
      const child: Record<string, unknown> | unknown[] = nextIsList ? [] : {};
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
    if (val === "" || /[:#\-\n"{}[\],]/.test(val) || /^(true|false|null|\d)/.test(val)) {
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

function isXmlOpenOnlyToken(trimmed: string): boolean {
  if (
    !trimmed.startsWith("<") ||
    !trimmed.endsWith(">") ||
    trimmed.startsWith("</") ||
    trimmed.startsWith("<!") ||
    trimmed.startsWith("<?") ||
    trimmed.endsWith("/>")
  ) {
    return false;
  }
  const firstGt = trimmed.indexOf(">");
  if (firstGt <= 1) return false;
  const header = trimmed.slice(1, firstGt);
  const tagName = header.split(/\s/, 1)[0];
  if (!tagName) return false;
  const closeTag = `</${tagName}>`;
  return !(trimmed.length >= firstGt + 1 + closeTag.length && trimmed.endsWith(closeTag));
}

function formatXml(xml: string, minify: boolean): string {
  const compact = xml.replace(/>\s+</g, "><").trim();
  if (!compact.startsWith("<")) {
    throw new Error("XML input must start with '<'");
  }
  if (minify) return compact;
  const tokens = compact.replace(/(>)(<)(\/*)/g, "$1\n$2$3").split("\n");
  let depth = 0;
  const out: string[] = [];
  for (const tok of tokens) {
    const trimmed = tok.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("</")) {
      depth = Math.max(0, depth - 1);
    }
    out.push(`${"  ".repeat(depth)}${trimmed}`);
    if (isXmlOpenOnlyToken(trimmed)) {
      depth++;
    }
  }
  return out.join("\n");
}

function stripXmlCommentsAndProcessing(xml: string): string {
  let out = xml;
  while (true) {
    const piStart = out.indexOf("<?");
    const commentStart = out.indexOf("<!--");
    if (piStart === -1 && commentStart === -1) break;
    if (piStart !== -1 && (commentStart === -1 || piStart < commentStart)) {
      const piEnd = out.indexOf("?>", piStart + 2);
      if (piEnd === -1) {
        throw new Error("Unclosed XML processing instruction");
      }
      out = out.slice(0, piStart) + out.slice(piEnd + 2);
    } else {
      const commentEnd = out.indexOf("-->", commentStart + 4);
      if (commentEnd === -1) {
        throw new Error("Unclosed XML comment");
      }
      out = out.slice(0, commentStart) + out.slice(commentEnd + 3);
    }
  }
  return out.trim();
}

function xmlToPlainObject(xml: string): unknown {
  const cleaned = stripXmlCommentsAndProcessing(xml);
  const stack: Array<{ tag: string; children: Record<string, unknown>; text: string }> = [
    { tag: "__root", children: {}, text: "" },
  ];
  let lastIndex = 0;
  let scanFrom = 0;
  while (scanFrom < cleaned.length) {
    const openIdx = cleaned.indexOf("<", scanFrom);
    if (openIdx === -1) break;
    const closeIdx = cleaned.indexOf(">", openIdx + 1);
    if (closeIdx === -1) break;

    const inside = cleaned.slice(openIdx + 1, closeIdx);
    const isClose = inside.startsWith("/");
    const body = isClose ? inside.slice(1) : inside;
    const nameMatch = /^[a-zA-Z0-9_:-]+/.exec(body);
    if (!nameMatch) {
      scanFrom = openIdx + 1;
      continue;
    }

    const textChunk = cleaned.slice(lastIndex, openIdx).trim();
    if (textChunk && stack.length > 0) {
      stack[stack.length - 1].text += textChunk;
    }
    lastIndex = closeIdx + 1;
    scanFrom = closeIdx + 1;

    const tag = nameMatch[0];
    const rest = body.slice(tag.length);
    const selfClosing = !isClose && rest.trim().endsWith("/");
    if (!isClose) {
      const node = { tag, children: {}, text: "" };
      if (selfClosing) {
        const parent = stack[stack.length - 1];
        parent.children[tag] = "";
      } else {
        stack.push(node);
      }
    } else {
      const node = stack.pop();
      if (!node || node.tag !== tag) {
        throw new Error(`Mismatched XML closing tag </${tag}>`);
      }
      const value = Object.keys(node.children).length > 0 ? node.children : node.text;
      const parent = stack[stack.length - 1];
      const existing = parent.children[tag];
      if (existing !== undefined) {
        parent.children[tag] = Array.isArray(existing) ? [...existing, value] : [existing, value];
      } else {
        parent.children[tag] = value;
      }
    }
  }
  if (stack.length !== 1) {
    throw new Error(`Unclosed XML tag <${stack[stack.length - 1].tag}>`);
  }
  return stack[0].children;
}

function escapeXmlText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function jsonToXml(val: unknown, rootName = "root", minify = false): string {
  function renderNode(key: string, v: unknown): string {
    const tag = key.replace(/[^a-zA-Z0-9_:-]/g, "_") || "item";
    if (Array.isArray(v)) {
      return v.map((item) => renderNode(tag, item)).join("");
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
      // Validate structure and format
      xmlToPlainObject(input);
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
        output = jsonRecordsToCsv(parsed);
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

export async function diffStructuredText(
  textA: string,
  textB: string,
): Promise<DataDiffReport> {
  const aLines = textA === "" ? [] : textA.replace(/\r\n?/g, "\n").split("\n");
  const bLines = textB === "" ? [] : textB.replace(/\r\n?/g, "\n").split("\n");

  const wasmOps = await diffLinesCoreWasm(textA, textB);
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
  } else {
    const n = aLines.length;
    const m = bLines.length;
    if (n * m <= 2_500_000) {
      const stride = m + 1;
      const dp = new Uint32Array((n + 1) * stride);
      for (let i = n - 1; i >= 0; i--) {
        const row = i * stride;
        const nextRow = (i + 1) * stride;
        for (let j = m - 1; j >= 0; j--) {
          if (aLines[i] === bLines[j]) {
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
      while (i < n && j < m) {
        if (aLines[i] === bLines[j]) {
          lines.push({ kind: "eq", aLineNum: i + 1, bLineNum: j + 1, text: aLines[i] });
          i++;
          j++;
        } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
          lines.push({ kind: "del", aLineNum: i + 1, bLineNum: null, text: aLines[i] });
          i++;
        } else {
          lines.push({ kind: "add", aLineNum: null, bLineNum: j + 1, text: bLines[j] });
          j++;
        }
      }
      while (i < n) {
        lines.push({ kind: "del", aLineNum: i + 1, bLineNum: null, text: aLines[i] });
        i++;
      }
      while (j < m) {
        lines.push({ kind: "add", aLineNum: null, bLineNum: j + 1, text: bLines[j] });
        j++;
      }
    } else {
      const len = Math.max(n, m);
      for (let k = 0; k < len; k++) {
        if (k < n && k < m && aLines[k] === bLines[k]) {
          lines.push({ kind: "eq", aLineNum: k + 1, bLineNum: k + 1, text: aLines[k] });
        } else {
          if (k < n) lines.push({ kind: "del", aLineNum: k + 1, bLineNum: null, text: aLines[k] });
          if (k < m) lines.push({ kind: "add", aLineNum: null, bLineNum: k + 1, text: bLines[k] });
        }
      }
    }
  }

  return {
    lines,
    added: lines.filter((l) => l.kind === "add").length,
    removed: lines.filter((l) => l.kind === "del").length,
    unchanged: lines.filter((l) => l.kind === "eq").length,
  };
}
