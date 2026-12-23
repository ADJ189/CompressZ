/**
 * vectorOfficePdf.ts — Cleanroom Vector OOXML (DOCX / XLSX / PPTX) → PDF engine.
 *
 * Converts modern Office archives directly into searchable, selectable vector
 * PDFs using CompressZ's in-memory `zip.ts` + `pdf-lib` (+ `fontkit` / Noto Sans
 * when non-WinAnsi characters are present). Zero HTML rasterisation, zero server
 * uploads, and works in browsers, Web Workers, Node, and Deno.
 */

import { readZip, zipSupported } from "../zip";
import { fetchViaPagesOrCdn, importCdnModule } from "../cfCdn";
import { FONTKIT_ESM, NOTO_SANS_UNICODE_FONT, getPdfLib } from "../pdfLibs";
import type { EngineWarning } from "../types";
import {
  MAX_WORKSHEET_CELLS,
  MAX_WORKSHEET_COLS,
  MAX_WORKSHEET_ROWS,
  parseSharedStringsXml,
} from "./excelToPdf";

const TWIPS_PER_PT = 20;
const EMU_PER_PT = 12_700;
const HALF_PTS_PER_PT = 2;

const MAX_OFFICE_ZIP_ENTRIES = 600;
const MAX_OFFICE_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_OFFICE_AGGREGATE_BYTES = 128 * 1024 * 1024;

export interface VectorPdfOptions {
  title?: string;
  onProgress?: (pct: number) => void;
  onWarning?: (warning: EngineWarning) => void;
}

export interface VectorPdfResult {
  blob: Blob;
  warnings: EngineWarning[];
}

let _cachedNotoBytes: Uint8Array | null = null;
let _notoPromise: Promise<Uint8Array | null> | null = null;

export function resetVectorOfficeFontCacheForTesting(): void {
  _cachedNotoBytes = null;
  _notoPromise = null;
}

async function fetchNotoSansBytes(): Promise<Uint8Array | null> {
  if (_cachedNotoBytes) return _cachedNotoBytes;
  if (typeof fetch !== "function") return null;
  if (!_notoPromise) {
    _notoPromise = (async () => {
      try {
        const res = await fetchViaPagesOrCdn(NOTO_SANS_UNICODE_FONT);
        if (!res.ok) {
          _notoPromise = null;
          return null;
        }
        _cachedNotoBytes = new Uint8Array(await res.arrayBuffer());
        return _cachedNotoBytes;
      } catch {
        _notoPromise = null;
        return null;
      }
    })();
  }
  return _notoPromise;
}

interface PdfFontLike {
  widthOfTextAtSize: (text: string, size: number) => number;
  encodeText?: (text: string) => unknown;
  embedder?: {
    font?: {
      hasGlyphForCodePoint?: (codePoint: number) => boolean;
    };
  };
}

interface PdfImageLike {
  width: number;
  height: number;
}

interface PdfDocLike {
  embedFont: (font: unknown, options?: { subset?: boolean }) => Promise<PdfFontLike>;
  registerFontkit: (fontkit: unknown) => void;
  embedPng: (bytes: Uint8Array) => Promise<PdfImageLike>;
  embedJpg: (bytes: Uint8Array) => Promise<PdfImageLike>;
}

interface FontSet {
  regular: PdfFontLike;
  bold: PdfFontLike;
  italic: PdfFontLike;
  boldItalic: PdfFontLike;
  isUnicode: boolean;
}

function measureTextWidth(font: PdfFontLike, text: string, size: number): number {
  try {
    return font.widthOfTextAtSize(text, size);
  } catch {
    return text.length * size * 0.55;
  }
}

function isWinAnsiCodePoint(code: number): boolean {
  return (
    (code >= 0x20 && code <= 0xff) ||
    code === 0x2013 ||
    code === 0x2014 ||
    code === 0x2018 ||
    code === 0x2019 ||
    code === 0x201c ||
    code === 0x201d ||
    code === 0x2022 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d
  );
}

function isLikelyNotoLatinSupported(code: number): boolean {
  // Noto Sans Regular covers Latin, Greek, Cyrillic, Armenian, IPA, punctuation, and general symbols;
  // it does not cover CJK, Hangul, Kana, Arabic, Hebrew, or Indic/Devanagari scripts.
  if (code <= 0x052f) return true;
  if (code >= 0x1e00 && code <= 0x2cff) return true;
  return false;
}

function fontSupportsCodePoint(
  font: PdfFontLike,
  code: number,
  isUnicode: boolean,
): boolean {
  if (!isUnicode) {
    return isWinAnsiCodePoint(code);
  }
  const fkFont = font.embedder?.font;
  if (fkFont && typeof fkFont.hasGlyphForCodePoint === "function") {
    try {
      return fkFont.hasGlyphForCodePoint(code);
    } catch {
      return false;
    }
  }
  if (typeof font.encodeText === "function") {
    try {
      font.encodeText(String.fromCodePoint(code));
      return isLikelyNotoLatinSupported(code);
    } catch {
      return false;
    }
  }
  return isLikelyNotoLatinSupported(code);
}

function needsUnicodeFont(texts: string[]): boolean {
  for (const t of texts) {
    for (const ch of t) {
      const code = ch.codePointAt(0) ?? 0;
      if (!isWinAnsiCodePoint(code)) {
        return true;
      }
    }
  }
  return false;
}

/** Replace characters not encodable by the active PDF font so pdf-lib never throws or draws tofu. */
function safePdfText(text: string, fontSet: FontSet): string {
  if (!text) return "";
  // Strip control characters except tab/newline/carriage-return
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
  let out = "";
  for (const ch of clean) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 0x09) {
      out += "  ";
    } else if (c === 0x0a || c === 0x0d) {
      out += ch;
    } else if (fontSupportsCodePoint(fontSet.regular, c, fontSet.isUnicode)) {
      out += ch;
    } else {
      out += " ";
    }
  }
  return out;
}

function collectUnsupportedGlyphs(
  sampleTexts: string[],
  fontSet: FontSet,
): { samples: string[]; count: number } {
  const seen = new Set<string>();
  const samples: string[] = [];
  let count = 0;

  for (const text of sampleTexts) {
    if (!text) continue;
    // eslint-disable-next-line no-control-regex
    const clean = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
    for (const ch of clean) {
      if (ch === "\t" || ch === "\n" || ch === "\r" || ch === " ") continue;
      const cp = ch.codePointAt(0) ?? 0;
      if (!fontSupportsCodePoint(fontSet.regular, cp, fontSet.isUnicode)) {
        count++;
        if (!seen.has(ch)) {
          seen.add(ch);
          if (samples.length < 8) samples.push(ch);
        }
      }
    }
  }

  return { samples, count };
}

async function createFontSet(
  pdfDoc: PdfDocLike,
  sampleTexts: string[],
  onWarning?: (warning: EngineWarning) => void,
): Promise<FontSet> {
  const { StandardFonts } = await getPdfLib();
  const regular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const italic = await pdfDoc.embedFont(StandardFonts.HelveticaOblique);
  const boldItalic = await pdfDoc.embedFont(StandardFonts.HelveticaBoldOblique);

  let fontSet: FontSet = { regular, bold, italic, boldItalic, isUnicode: false };

  if (needsUnicodeFont(sampleTexts)) {
    const notoBytes = await fetchNotoSansBytes();
    if (notoBytes) {
      try {
        const fkMod = await importCdnModule<{ default?: unknown }>(FONTKIT_ESM);
        const fontkit = fkMod.default ?? fkMod;
        pdfDoc.registerFontkit(fontkit);
        const unicodeFont = await pdfDoc.embedFont(notoBytes, { subset: true });
        fontSet = {
          regular: unicodeFont,
          bold: unicodeFont,
          italic: unicodeFont,
          boldItalic: unicodeFont,
          isUnicode: true,
        };
      } catch {
        // Fallback to StandardFonts if fontkit cannot load (e.g. offline)
      }
    }
  }

  const unsupported = collectUnsupportedGlyphs(sampleTexts, fontSet);
  if (unsupported.count > 0) {
    const preview = unsupported.samples.join(", ");
    const warning: EngineWarning = {
      code: "vector-font-unsupported-glyphs",
      engine: "vector-native",
      severity: "warn",
      message:
        "Fast Vector Native cannot preserve some characters because no suitable font glyph is available.",
      detail: `Unsupported characters omitted (${unsupported.count} occurrence(s)): ${preview}`,
    };
    if (onWarning) {
      onWarning(warning);
    } else {
      throw new Error(`${warning.message} ${warning.detail}`);
    }
  }

  return fontSet;
}

function parseHexColor(
  hex: string | null | undefined,
): { r: number; g: number; b: number } | null {
  if (!hex) return null;
  const clean = hex.replace(/^#/, "").trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return {
    r: Number.parseInt(clean.slice(0, 2), 16) / 255,
    g: Number.parseInt(clean.slice(2, 4), 16) / 255,
    b: Number.parseInt(clean.slice(4, 6), 16) / 255,
  };
}

function splitLongWord(
  word: string,
  font: PdfFontLike,
  size: number,
  maxWidth: number,
): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const ch of word) {
    const next = current + ch;
    if (current && measureTextWidth(font, next, size) > maxWidth) {
      chunks.push(current);
      current = ch;
    } else {
      current = next;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function wrapLines(
  text: string,
  font: PdfFontLike,
  size: number,
  maxWidth: number,
  fontSet: FontSet,
): string[] {
  // Split original line breaks BEFORE safePdfText so Helvetica sanitization cannot collapse \n
  const rawParagraphs = text.split(/\r?\n/);
  const sanitizedParagraphs = rawParagraphs.map((para) => safePdfText(para, fontSet));
  if (sanitizedParagraphs.every((para) => !para.trim())) return [];
  const out: string[] = [];

  for (const para of sanitizedParagraphs) {
    const words = para.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      out.push("");
      continue;
    }
    let line = "";
    for (const word of words) {
      const trial = line ? `${line} ${word}` : word;
      if (measureTextWidth(font, trial, size) <= maxWidth) {
        line = trial;
        continue;
      }
      if (line) {
        out.push(line);
      }
      if (measureTextWidth(font, word, size) <= maxWidth) {
        line = word;
      } else {
        const parts = splitLongWord(word, font, size, maxWidth);
        for (let i = 0; i < parts.length - 1; i++) {
          out.push(parts[i]);
        }
        line = parts[parts.length - 1] ?? "";
      }
    }
    if (line) out.push(line);
  }
  return out;
}

async function embedImageEntry(
  pdfDoc: PdfDocLike,
  bytes: Uint8Array,
  path: string,
): Promise<PdfImageLike | null> {
  const lower = path.toLowerCase();
  try {
    if (
      lower.endsWith(".png") ||
      (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
    ) {
      return await pdfDoc.embedPng(bytes);
    }
    if (
      lower.endsWith(".jpg") ||
      lower.endsWith(".jpeg") ||
      (bytes[0] === 0xff && bytes[1] === 0xd8)
    ) {
      return await pdfDoc.embedJpg(bytes);
    }
  } catch {
    return null;
  }
  return null;
}

// ── Headless-safe zero-dependency XML DOM-lite parser ────────────────────────

export type XmlChildNode = string | XmlElementNode;

export interface XmlElementNode {
  tagName: string;
  localName: string;
  attributes: Record<string, string>;
  children: XmlElementNode[];
  textParts: string[];
  nodes: XmlChildNode[];
  getAttribute: (name: string) => string | null;
  getElementsByTagName: (name: string) => XmlElementNode[];
  readonly textContent: string;
}

export interface XmlDocumentNode {
  children: XmlElementNode[];
  getElementsByTagName: (name: string) => XmlElementNode[];
}

function decodeXmlEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(
    /&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|apos|quot);/g,
    (_m, entity: string) => {
      if (entity === "lt") return "<";
      if (entity === "gt") return ">";
      if (entity === "amp") return "&";
      if (entity === "apos") return "'";
      if (entity === "quot") return '"';
      if (entity.startsWith("#x") || entity.startsWith("#X")) {
        const cp = Number.parseInt(entity.slice(2), 16);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : "\uFFFD";
      }
      if (entity.startsWith("#")) {
        const cp = Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : "\uFFFD";
      }
      return `&${entity};`;
    },
  );
}

function collectNodeText(node: XmlElementNode): string {
  if (node.children.length === 0) return node.textParts.join("");
  const out: string[] = [];
  const stack: Array<{ nodes: XmlChildNode[]; idx: number }> = [
    { nodes: node.nodes, idx: 0 },
  ];
  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    if (top.idx >= top.nodes.length) {
      stack.pop();
      continue;
    }
    const item = top.nodes[top.idx++];
    if (typeof item === "string") {
      out.push(item);
    } else {
      stack.push({ nodes: item.nodes, idx: 0 });
    }
  }
  return out.join("");
}

function queryElements(roots: XmlElementNode[], name: string): XmlElementNode[] {
  const result: XmlElementNode[] = [];
  const matchAll = name === "*";
  const stack: XmlElementNode[] = [];
  for (let i = roots.length - 1; i >= 0; i--) {
    stack.push(roots[i]);
  }
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (matchAll || cur.tagName === name || cur.localName === name) {
      result.push(cur);
    }
    for (let i = cur.children.length - 1; i >= 0; i--) {
      stack.push(cur.children[i]);
    }
  }
  return result;
}

function createXmlElement(
  tagName: string,
  attributes: Record<string, string>,
): XmlElementNode {
  const colon = tagName.indexOf(":");
  const lName = colon >= 0 ? tagName.slice(colon + 1) : tagName;
  const el: XmlElementNode = {
    tagName,
    localName: lName,
    attributes,
    children: [],
    textParts: [],
    nodes: [],
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(attributes, name)
        ? attributes[name]
        : null;
    },
    getElementsByTagName(name: string) {
      return queryElements(el.children, name);
    },
    get textContent() {
      return collectNodeText(el);
    },
  };
  return el;
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && /\s/.test(raw[i])) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(raw[i])) i++;
    const name = raw.slice(nameStart, i);
    if (!name) {
      i++;
      continue;
    }
    while (i < len && /\s/.test(raw[i])) i++;
    if (raw[i] !== "=") {
      attrs[name] = "";
      continue;
    }
    i++; // skip '='
    while (i < len && /\s/.test(raw[i])) i++;
    const quote = raw[i];
    if (quote === '"' || quote === "'") {
      i++;
      const valStart = i;
      const closeIdx = raw.indexOf(quote, i);
      const valEnd = closeIdx >= 0 ? closeIdx : len;
      attrs[name] = decodeXmlEntities(raw.slice(valStart, valEnd));
      i = closeIdx >= 0 ? closeIdx + 1 : len;
    } else {
      const valStart = i;
      while (i < len && !/[\s>]/.test(raw[i])) i++;
      attrs[name] = decodeXmlEntities(raw.slice(valStart, i));
    }
  }
  return attrs;
}

function skipDoctype(xml: string, start: number): number {
  let i = start;
  let bracketDepth = 0;
  while (i < xml.length) {
    const ch = xml[i];
    if (ch === '"' || ch === "'") {
      const endQ = xml.indexOf(ch, i + 1);
      i = endQ >= 0 ? endQ + 1 : xml.length;
      continue;
    }
    if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === ">" && bracketDepth === 0) return i + 1;
    i++;
  }
  return xml.length;
}

export function parseXmlDoc(bytes: Uint8Array): XmlDocumentNode {
  let xml = new TextDecoder("utf-8").decode(bytes);
  if (xml.charCodeAt(0) === 0xfeff) xml = xml.slice(1);

  const roots: XmlElementNode[] = [];
  const stack: XmlElementNode[] = [];
  let i = 0;
  const len = xml.length;

  while (i < len) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) {
      const tail = xml.slice(i);
      if (tail && stack.length > 0) {
        const decodedTail = decodeXmlEntities(tail);
        stack[stack.length - 1].textParts.push(decodedTail);
        stack[stack.length - 1].nodes.push(decodedTail);
      }
      break;
    }
    if (lt > i && stack.length > 0) {
      const decodedSegment = decodeXmlEntities(xml.slice(i, lt));
      stack[stack.length - 1].textParts.push(decodedSegment);
      stack[stack.length - 1].nodes.push(decodedSegment);
    }

    if (xml.startsWith("<!--", lt)) {
      const endComment = xml.indexOf("-->", lt + 4);
      i = endComment >= 0 ? endComment + 3 : len;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const endCdata = xml.indexOf("]]>", lt + 9);
      const textEnd = endCdata >= 0 ? endCdata : len;
      if (stack.length > 0) {
        const cdataText = xml.slice(lt + 9, textEnd);
        stack[stack.length - 1].textParts.push(cdataText);
        stack[stack.length - 1].nodes.push(cdataText);
      }
      i = endCdata >= 0 ? endCdata + 3 : len;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const endPi = xml.indexOf("?>", lt + 2);
      i = endPi >= 0 ? endPi + 2 : len;
      continue;
    }
    if (xml.startsWith("<!", lt)) {
      i = skipDoctype(xml, lt + 2);
      continue;
    }

    // Scan tag until '>' outside quotes
    let j = lt + 1;
    while (j < len) {
      const ch = xml[j];
      if (ch === '"' || ch === "'") {
        const endQ = xml.indexOf(ch, j + 1);
        j = endQ >= 0 ? endQ + 1 : len;
        continue;
      }
      if (ch === ">") break;
      j++;
    }
    if (j >= len) break;

    const rawTag = xml.slice(lt + 1, j).trim();
    i = j + 1;
    if (!rawTag) continue;

    if (rawTag.startsWith("/")) {
      const closeName = rawTag.slice(1).trim();
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].tagName === closeName) {
          stack.length = s;
          break;
        }
      }
      continue;
    }

    const selfClosing = rawTag.endsWith("/");
    const tagBody = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    let nameEnd = 0;
    while (nameEnd < tagBody.length && !/\s/.test(tagBody[nameEnd])) nameEnd++;
    const tagName = tagBody.slice(0, nameEnd);
    if (!tagName) continue;
    const attrStr = tagBody.slice(nameEnd);
    const el = createXmlElement(tagName, attrStr ? parseAttributes(attrStr) : {});

    if (stack.length > 0) {
      stack[stack.length - 1].children.push(el);
      stack[stack.length - 1].nodes.push(el);
    } else {
      roots.push(el);
    }
    if (!selfClosing) {
      stack.push(el);
    }
  }

  return {
    children: roots,
    getElementsByTagName(name: string) {
      return queryElements(roots, name);
    },
  };
}

function parseRelationships(bytes: Uint8Array | undefined, baseDir: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!bytes) return map;
  const doc = parseXmlDoc(bytes);
  const rels = doc.getElementsByTagName("Relationship");
  const normalizedSlashes = baseDir.replace(/\\/g, "/");
  let baseStart = 0;
  while (baseStart < normalizedSlashes.length && normalizedSlashes[baseStart] === "/") {
    baseStart++;
  }
  let baseEnd = normalizedSlashes.length;
  while (baseEnd > baseStart && normalizedSlashes[baseEnd - 1] === "/") {
    baseEnd--;
  }
  const normalizedBase = normalizedSlashes.slice(baseStart, baseEnd);
  for (const rel of rels) {
    const id = rel.getAttribute("Id");
    const target = rel.getAttribute("Target");
    if (!id || !target) continue;
    let clean = target.replace(/\\/g, "/").replace(/^\.\//, "");
    if (clean.startsWith("/")) {
      map.set(id, clean.slice(1));
    } else if (clean.startsWith("../")) {
      const parts = normalizedBase ? normalizedBase.split("/") : [];
      while (clean.startsWith("../")) {
        clean = clean.slice(3);
        parts.pop();
      }
      const prefix = parts.join("/");
      map.set(id, prefix ? `${prefix}/${clean}` : clean);
    } else if (
      normalizedBase &&
      (clean === normalizedBase || clean.startsWith(`${normalizedBase}/`))
    ) {
      map.set(id, clean);
    } else {
      map.set(id, normalizedBase ? `${normalizedBase}/${clean}` : clean);
    }
  }
  return map;
}

export function localName(el: XmlElementNode): string {
  return el.localName || el.tagName.split(":").pop() || el.tagName;
}

export function childElements(parent: XmlElementNode, name?: string): XmlElementNode[] {
  if (!name) return parent.children;
  const out: XmlElementNode[] = [];
  for (let i = 0; i < parent.children.length; i++) {
    const c = parent.children[i];
    if (localName(c) === name) out.push(c);
  }
  return out;
}

export function firstChild(parent: XmlElementNode, name: string): XmlElementNode | null {
  for (let i = 0; i < parent.children.length; i++) {
    const c = parent.children[i];
    if (localName(c) === name) return c;
  }
  return null;
}

function attrAny(el: XmlElementNode, name: string): string | null {
  return (
    el.getAttribute(name) ??
    el.getAttribute(`w:${name}`) ??
    el.getAttribute(`r:${name}`) ??
    el.getAttribute(`a:${name}`) ??
    el.getAttribute(`p:${name}`)
  );
}

export function elementsByLocalName(
  root: XmlElementNode | XmlDocumentNode,
  name: string,
): XmlElementNode[] {
  return root.getElementsByTagName("*").filter((e) => localName(e) === name);
}

export function firstElementByLocalName(
  root: XmlElementNode | XmlDocumentNode,
  name: string,
): XmlElementNode | null {
  const all = root.getElementsByTagName("*");
  for (let i = 0; i < all.length; i++) {
    if (localName(all[i]) === name) return all[i];
  }
  return null;
}

function normalizeVectorOptions(
  progressOrOpts?: ((pct: number) => void) | VectorPdfOptions,
): VectorPdfOptions {
  if (typeof progressOrOpts === "function") {
    return { onProgress: progressOrOpts };
  }
  return progressOrOpts ?? {};
}

export async function readOfficeZip(
  fileOrBytes: File | Uint8Array,
  ext: string,
  onProgress?: (pct: number) => void,
): Promise<Map<string, Uint8Array>> {
  if (!zipSupported()) {
    throw new Error(`Reading ${ext} needs ZIP support (CompressionStream).`);
  }
  onProgress?.(5);
  const raw =
    fileOrBytes instanceof Uint8Array
      ? fileOrBytes
      : new Uint8Array(await fileOrBytes.arrayBuffer());
  const zipBuf =
    raw.byteOffset === 0 &&
    raw.byteLength === raw.buffer.byteLength &&
    raw.buffer instanceof ArrayBuffer
      ? raw.buffer
      : (raw.slice().buffer as ArrayBuffer);
  return readZip(zipBuf, {
    maxEntries: MAX_OFFICE_ZIP_ENTRIES,
    maxEntryBytes: MAX_OFFICE_ENTRY_BYTES,
    maxAggregateBytes: MAX_OFFICE_AGGREGATE_BYTES,
  });
}

function selectFont(fonts: FontSet, bold: boolean, italic: boolean): PdfFontLike {
  if (bold && italic) return fonts.boldItalic;
  if (bold) return fonts.bold;
  if (italic) return fonts.italic;
  return fonts.regular;
}

function computeAlignedX(
  baseX: number,
  containerW: number,
  leftPad: number,
  edgePad: number,
  align: "left" | "center" | "right" | undefined,
  font: PdfFontLike,
  line: string,
  size: number,
): number {
  if (align !== "center" && align !== "right") {
    return baseX + leftPad;
  }
  const lw = measureTextWidth(font, line, size);
  if (align === "center") {
    return baseX + Math.max(0, (containerW - lw) / 2);
  }
  return baseX + Math.max(edgePad, containerW - lw - edgePad);
}

async function savePdfBlob(
  pdfDoc: { save: () => Promise<Uint8Array> },
  onProgress?: (pct: number) => void,
): Promise<Blob> {
  const pdfBytes = await pdfDoc.save();
  onProgress?.(100);
  return new Blob([new Uint8Array(pdfBytes)], { type: "application/pdf" });
}

interface PdfPageDrawTarget {
  drawRectangle: (opts: {
    x: number;
    y: number;
    width: number;
    height: number;
    color?: unknown;
    borderColor?: unknown;
    borderWidth?: number;
  }) => void;
  drawText: (
    text: string,
    opts: {
      x: number;
      y: number;
      size: number;
      font: PdfFontLike;
      color: unknown;
    },
  ) => void;
}

function drawTableCell(
  page: PdfPageDrawTarget,
  opts: {
    x: number;
    yTop: number;
    width: number;
    height: number;
    lines: string[];
    font: PdfFontLike;
    fontSize: number;
    lineH: number;
    cellPad: number;
    firstBaselineOffset?: number;
    fillColor?: unknown;
    borderColor: unknown;
    borderWidth: number;
    textColor: unknown;
    alignRight?: boolean;
  },
): void {
  page.drawRectangle({
    x: opts.x,
    y: opts.yTop - opts.height,
    width: opts.width,
    height: opts.height,
    color: opts.fillColor,
    borderColor: opts.borderColor,
    borderWidth: opts.borderWidth,
  });
  const firstOffset = opts.firstBaselineOffset ?? opts.cellPad + opts.fontSize;
  for (let li = 0; li < opts.lines.length; li++) {
    const line = opts.lines[li];
    const tx = opts.alignRight
      ? computeAlignedX(
          opts.x,
          opts.width,
          opts.cellPad,
          opts.cellPad,
          "right",
          opts.font,
          line,
          opts.fontSize,
        )
      : opts.x + opts.cellPad;
    page.drawText(line, {
      x: tx,
      y: opts.yTop - firstOffset - li * opts.lineH,
      size: opts.fontSize,
      font: opts.font,
      color: opts.textColor,
    });
  }
}

function drawPaginatedTableRow(opts: {
  getPage: () => PdfPageDrawTarget;
  addPage: () => PdfPageDrawTarget;
  getCursorY: () => number;
  setCursorY: (y: number) => void;
  marginTopY: number;
  marginBottomY: number;
  startX: number;
  colCount: number;
  colW: number;
  wrappedCells: string[][];
  cellPad: number;
  fontSize: number;
  lineH: number;
  getCellStyle: (colIdx: number) => {
    font: PdfFontLike;
    fillColor?: unknown;
    borderColor: unknown;
    borderWidth: number;
    textColor: unknown;
    alignRight?: boolean;
  };
}): void {
  const maxLines = Math.max(1, ...opts.wrappedCells.map((l) => l.length));
  const fullRowH = maxLines * opts.lineH + opts.cellPad * 2;
  const usableH = opts.marginTopY - opts.marginBottomY;

  if (fullRowH <= usableH) {
    if (opts.getCursorY() - fullRowH < opts.marginBottomY) {
      opts.addPage();
      opts.setCursorY(opts.marginTopY);
    }
    const yTop = opts.getCursorY();
    const page = opts.getPage();
    for (let c = 0; c < opts.colCount; c++) {
      const st = opts.getCellStyle(c);
      drawTableCell(page, {
        x: opts.startX + c * opts.colW,
        yTop,
        width: opts.colW,
        height: fullRowH,
        lines: opts.wrappedCells[c] ?? [],
        font: st.font,
        fontSize: opts.fontSize,
        lineH: opts.lineH,
        cellPad: opts.cellPad,
        fillColor: st.fillColor,
        borderColor: st.borderColor,
        borderWidth: st.borderWidth,
        textColor: st.textColor,
        alignRight: st.alignRight,
      });
    }
    opts.setCursorY(yTop - fullRowH);
    return;
  }

  // Row is taller than a single page: split into page-sized fragments across subsequent pages.
  let lineStart = 0;
  while (lineStart < maxLines) {
    let availableH = opts.getCursorY() - opts.marginBottomY;
    let linesFit = Math.floor((availableH - opts.cellPad * 2) / opts.lineH);
    if (linesFit < 1) {
      opts.addPage();
      opts.setCursorY(opts.marginTopY);
      availableH = opts.marginTopY - opts.marginBottomY;
      linesFit = Math.max(1, Math.floor((availableH - opts.cellPad * 2) / opts.lineH));
    }

    const sliceCount = Math.min(linesFit, maxLines - lineStart);
    const fragH = sliceCount * opts.lineH + opts.cellPad * 2;
    const yTop = opts.getCursorY();
    const page = opts.getPage();

    for (let c = 0; c < opts.colCount; c++) {
      const st = opts.getCellStyle(c);
      const cellLines = (opts.wrappedCells[c] ?? []).slice(lineStart, lineStart + sliceCount);
      drawTableCell(page, {
        x: opts.startX + c * opts.colW,
        yTop,
        width: opts.colW,
        height: fragH,
        lines: cellLines,
        font: st.font,
        fontSize: opts.fontSize,
        lineH: opts.lineH,
        cellPad: opts.cellPad,
        fillColor: st.fillColor,
        borderColor: st.borderColor,
        borderWidth: st.borderWidth,
        textColor: st.textColor,
        alignRight: st.alignRight,
      });
    }

    opts.setCursorY(yTop - fragH);
    lineStart += sliceCount;
    if (lineStart < maxLines) {
      opts.addPage();
      opts.setCursorY(opts.marginTopY);
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// 1. DOCX → Vector PDF
// ═══════════════════════════════════════════════════════════════════════════════

export interface VectorRun {
  text: string;
  bold: boolean;
  italic: boolean;
  sizePt?: number;
  color?: { r: number; g: number; b: number } | null;
  imageRelId?: string;
}

export interface VectorFlowBlock {
  kind: "paragraph" | "table" | "page-break";
  runs?: VectorRun[];
  headingLevel?: number;
  isBullet?: boolean;
  align?: "left" | "center" | "right";
  rows?: string[][];
}

export interface ParsedVectorFlowDocument {
  pageWidthPt: number;
  pageHeightPt: number;
  marginTopPt: number;
  marginRightPt: number;
  marginBottomPt: number;
  marginLeftPt: number;
  blocks: VectorFlowBlock[];
  allTexts: string[];
}

type DocxRun = VectorRun;
type DocxBlock = VectorFlowBlock;

function collectParagraphRuns(parent: XmlElementNode): XmlElementNode[] {
  const runs: XmlElementNode[] = [];
  for (const child of childElements(parent)) {
    const ln = localName(child);
    if (ln === "r") {
      runs.push(child);
    } else if (ln === "hyperlink" || ln === "smartTag" || ln === "ins" || ln === "sdtContent") {
      runs.push(...collectParagraphRuns(child));
    } else if (ln === "sdt") {
      const content = firstChild(child, "sdtContent");
      if (content) runs.push(...collectParagraphRuns(content));
    }
  }
  return runs;
}

export function parseDocxToBlocks(entries: Map<string, Uint8Array>): {
  pageWidthPt: number;
  pageHeightPt: number;
  marginTopPt: number;
  marginRightPt: number;
  marginBottomPt: number;
  marginLeftPt: number;
  blocks: DocxBlock[];
  allTexts: string[];
} {
  const docBytes = entries.get("word/document.xml");
  if (!docBytes) {
    throw new Error("Invalid .docx archive: missing word/document.xml");
  }
  const doc = parseXmlDoc(docBytes);

  // Parse style heading sizes if styles.xml exists
  const styleFontPt = new Map<string, number>();
  const styleBold = new Map<string, boolean>();
  const stylesBytes = entries.get("word/styles.xml");
  if (stylesBytes) {
    const sDoc = parseXmlDoc(stylesBytes);
    for (const st of elementsByLocalName(sDoc, "style")) {
      const id = attrAny(st, "styleId");
      if (!id) continue;
      const rPr = firstChild(st, "rPr");
      if (rPr) {
        const sz = firstChild(rPr, "sz");
        const val = sz ? Number(attrAny(sz, "val")) : Number.NaN;
        if (Number.isFinite(val) && val > 0) styleFontPt.set(id, val / HALF_PTS_PER_PT);
        if (firstChild(rPr, "b")) styleBold.set(id, true);
      }
    }
  }

  let pageWidthPt = 612;
  let pageHeightPt = 792;
  let marginTopPt = 64;
  let marginRightPt = 64;
  let marginBottomPt = 64;
  let marginLeftPt = 64;

  const body = firstElementByLocalName(doc, "body");
  if (!body) {
    return {
      pageWidthPt,
      pageHeightPt,
      marginTopPt,
      marginRightPt,
      marginBottomPt,
      marginLeftPt,
      blocks: [],
      allTexts: [],
    };
  }

  const sectPr = firstChild(body, "sectPr");
  if (sectPr) {
    const pgSz = firstChild(sectPr, "pgSz");
    if (pgSz) {
      const w = Number(attrAny(pgSz, "w"));
      const h = Number(attrAny(pgSz, "h"));
      if (Number.isFinite(w) && w > 0) pageWidthPt = w / TWIPS_PER_PT;
      if (Number.isFinite(h) && h > 0) pageHeightPt = h / TWIPS_PER_PT;
    }
    const pgMar = firstChild(sectPr, "pgMar");
    if (pgMar) {
      const t = Number(attrAny(pgMar, "top"));
      const r = Number(attrAny(pgMar, "right"));
      const b = Number(attrAny(pgMar, "bottom"));
      const l = Number(attrAny(pgMar, "left"));
      if (Number.isFinite(t) && t >= 0) marginTopPt = t / TWIPS_PER_PT;
      if (Number.isFinite(r) && r >= 0) marginRightPt = r / TWIPS_PER_PT;
      if (Number.isFinite(b) && b >= 0) marginBottomPt = b / TWIPS_PER_PT;
      if (Number.isFinite(l) && l >= 0) marginLeftPt = l / TWIPS_PER_PT;
    }
  }

  const blocks: DocxBlock[] = [];
  const allTexts: string[] = [];

  const parseParagraph = (p: XmlElementNode): DocxBlock[] => {
    const out: DocxBlock[] = [];
    const pPr = firstChild(p, "pPr");
    let headingLevel = 0;
    let isBullet = false;
    let align: "left" | "center" | "right" = "left";
    let styleId = "";

    if (pPr) {
      const pStyle = firstChild(pPr, "pStyle");
      if (pStyle) {
        styleId = attrAny(pStyle, "val") || "";
        const m = /^Heading([1-6])$/i.exec(styleId) || /^Title$/i.exec(styleId);
        if (m) headingLevel = m[1] ? Number(m[1]) : 1;
      }
      if (firstChild(pPr, "numPr")) isBullet = true;
      const jc = firstChild(pPr, "jc");
      if (jc) {
        const v = (attrAny(jc, "val") || "").toLowerCase();
        if (v === "center") align = "center";
        else if (v === "right" || v === "end") align = "right";
      }
    }

    const runs: DocxRun[] = [];
    for (const child of collectParagraphRuns(p)) {
      const rPr = firstChild(child, "rPr");
      const bold = Boolean((rPr && firstChild(rPr, "b")) || styleBold.get(styleId));
      const italic = Boolean(rPr && firstChild(rPr, "i"));
      let sizePt = styleFontPt.get(styleId);
      let color: { r: number; g: number; b: number } | null = null;
      if (rPr) {
        const sz = firstChild(rPr, "sz");
        const val = sz ? Number(attrAny(sz, "val")) : Number.NaN;
        if (Number.isFinite(val) && val > 0) sizePt = val / HALF_PTS_PER_PT;
        const col = firstChild(rPr, "color");
        if (col) color = parseHexColor(attrAny(col, "val"));
      }

      for (const rc of childElements(child)) {
        const ln = localName(rc);
        if (ln === "t") {
          const txt = rc.textContent ?? "";
          if (txt) {
            runs.push({ text: txt, bold, italic, sizePt, color });
            allTexts.push(txt);
          }
        } else if (ln === "delText") {
          // Tracked deletions must never appear in exported PDF/text output
          continue;
        } else if (ln === "tab") {
          runs.push({ text: "    ", bold, italic, sizePt, color });
        } else if (ln === "br") {
          const brType = attrAny(rc, "type");
          if (brType === "page") {
            if (runs.length > 0) {
              out.push({ kind: "paragraph", runs: [...runs], headingLevel, isBullet, align });
              runs.length = 0;
            }
            out.push({ kind: "page-break" });
          } else {
            runs.push({ text: "\n", bold, italic, sizePt, color });
          }
        } else if (ln === "drawing" || ln === "pict") {
          const blip = firstElementByLocalName(rc, "blip");
          const relId = blip ? (blip.getAttribute("r:embed") || blip.getAttribute("embed")) : null;
          if (relId) {
            runs.push({ text: "", bold: false, italic: false, imageRelId: relId });
          }
        }
      }
    }

    out.push({ kind: "paragraph", runs, headingLevel, isBullet, align });
    return out;
  };

  for (const el of childElements(body)) {
    const ln = localName(el);
    if (ln === "p") {
      blocks.push(...parseParagraph(el));
    } else if (ln === "tbl") {
      const rows: string[][] = [];
      for (const tr of childElements(el, "tr")) {
        const rowCells: string[] = [];
        for (const tc of childElements(tr, "tc")) {
          const paras = childElements(tc, "p");
          const cellText = paras
            .map((p) =>
              elementsByLocalName(p, "t")
                .map((n) => n.textContent ?? "")
                .join(""),
            )
            .filter(Boolean)
            .join("\n");
          rowCells.push(cellText);
          if (cellText) allTexts.push(cellText);
        }
        if (rowCells.length > 0) rows.push(rowCells);
      }
      if (rows.length > 0) blocks.push({ kind: "table", rows });
    }
  }

  return {
    pageWidthPt,
    pageHeightPt,
    marginTopPt,
    marginRightPt,
    marginBottomPt,
    marginLeftPt,
    blocks,
    allTexts,
  };
}

export async function renderFlowDocumentToVectorPdf(
  parsed: ParsedVectorFlowDocument,
  entries: Map<string, Uint8Array>,
  rels: Map<string, string>,
  progressOrOpts?: ((pct: number) => void) | VectorPdfOptions,
): Promise<Blob> {
  const opts = normalizeVectorOptions(progressOrOpts);
  const { PDFDocument, rgb } = await getPdfLib();
  const pdfDoc = await PDFDocument.create();
  const fonts = await createFontSet(pdfDoc, parsed.allTexts, opts.onWarning);
  opts.onProgress?.(45);

  const embeddedImages = new Map<string, PdfImageLike>();
  for (const [rId, target] of rels.entries()) {
    const imgBytes = entries.get(target);
    if (imgBytes) {
      const embedded = await embedImageEntry(pdfDoc, imgBytes, target);
      if (embedded) embeddedImages.set(rId, embedded);
    }
  }

  const pageW = parsed.pageWidthPt;
  const pageH = parsed.pageHeightPt;
  const contentW = Math.max(120, pageW - parsed.marginLeftPt - parsed.marginRightPt);

  let page = pdfDoc.addPage([pageW, pageH]);
  let cursorY = pageH - parsed.marginTopPt;

  const ensureSpace = (neededPt: number) => {
    if (cursorY - neededPt < parsed.marginBottomPt) {
      page = pdfDoc.addPage([pageW, pageH]);
      cursorY = pageH - parsed.marginTopPt;
    }
  };

  for (let i = 0; i < parsed.blocks.length; i++) {
    const block = parsed.blocks[i];
    if (block.kind === "page-break") {
      page = pdfDoc.addPage([pageW, pageH]);
      cursorY = pageH - parsed.marginTopPt;
      continue;
    }

    if (block.kind === "table" && block.rows && block.rows.length > 0) {
      const cols = Math.max(1, ...block.rows.map((r) => r.length));
      const colW = contentW / cols;
      const cellPad = 5;
      const fontSize = 9.5;
      const lineH = fontSize * 1.35;

      for (let r = 0; r < block.rows.length; r++) {
        const row = block.rows[r];
        const cellFont = r === 0 ? fonts.bold : fonts.regular;
        const wrappedCells = row.map((cell) =>
          wrapLines(cell, cellFont, fontSize, colW - cellPad * 2, fonts),
        );
        drawPaginatedTableRow({
          getPage: () => page,
          addPage: () => {
            page = pdfDoc.addPage([pageW, pageH]);
            return page;
          },
          getCursorY: () => cursorY,
          setCursorY: (y) => {
            cursorY = y;
          },
          marginTopY: pageH - parsed.marginTopPt,
          marginBottomY: parsed.marginBottomPt,
          startX: parsed.marginLeftPt,
          colCount: cols,
          colW,
          wrappedCells,
          cellPad,
          fontSize,
          lineH,
          getCellStyle: () => ({
            font: cellFont,
            fillColor: r === 0 ? rgb(0.94, 0.96, 0.98) : undefined,
            borderColor: rgb(0.78, 0.82, 0.87),
            borderWidth: 0.6,
            textColor: rgb(0.1, 0.12, 0.16),
          }),
        });
      }
      cursorY -= 8;
      continue;
    }

    if (block.kind === "paragraph") {
      const runs = block.runs ?? [];
      // Render embedded images if present
      for (const run of runs) {
        if (run.imageRelId) {
          const img = embeddedImages.get(run.imageRelId);
          if (!img) continue;
          const scale = Math.min(1, contentW / img.width, (pageH - parsed.marginTopPt - parsed.marginBottomPt) / img.height);
          const drawW = img.width * scale;
          const drawH = img.height * scale;
          ensureSpace(drawH + 8);
          page.drawImage(img, {
            x: parsed.marginLeftPt,
            y: cursorY - drawH,
            width: drawW,
            height: drawH,
          });
          cursorY -= drawH + 8;
        }
      }

      const textCombined = runs.map((r) => r.text).join("");
      if (!textCombined.trim()) {
        cursorY -= 8;
        continue;
      }

      const firstStyled = runs.find((r) => r.text.trim());
      const isHeading = (block.headingLevel ?? 0) > 0;
      const baseSize = isHeading
        ? block.headingLevel === 1
          ? 20
          : block.headingLevel === 2
            ? 15
            : 12.5
        : firstStyled?.sizePt ?? 11;
      const size = Math.max(7, Math.min(36, baseSize));
      const lineH = size * 1.38;
      const isBold = isHeading || Boolean(firstStyled?.bold);
      const isItalic = Boolean(firstStyled?.italic);
      const font = selectFont(fonts, isBold, isItalic);
      const col = firstStyled?.color ?? (isHeading ? { r: 0.08, g: 0.12, b: 0.2 } : { r: 0.12, g: 0.12, b: 0.14 });

      const prefix = block.isBullet ? "• " : "";
      const indent = block.isBullet ? 14 : 0;
      const lines = wrapLines(prefix + textCombined, font, size, contentW - indent, fonts);
      if (isHeading) cursorY -= 6;

      for (const line of lines) {
        ensureSpace(lineH);
        const drawX = computeAlignedX(
          parsed.marginLeftPt,
          contentW,
          indent,
          0,
          block.align,
          font,
          line,
          size,
        );
        page.drawText(line, {
          x: drawX,
          y: cursorY - size,
          size,
          font,
          color: rgb(col.r, col.g, col.b),
        });
        cursorY -= lineH;
      }
      cursorY -= isHeading ? 6 : 4;
    }

    opts.onProgress?.(45 + Math.round(((i + 1) / parsed.blocks.length) * 50));
  }

  return savePdfBlob(pdfDoc, opts.onProgress);
}

export async function convertDocxToVectorPdf(
  fileOrBytes: File | Uint8Array,
  progressOrOpts?: ((pct: number) => void) | VectorPdfOptions,
): Promise<Blob> {
  const opts = normalizeVectorOptions(progressOrOpts);
  const entries = await readOfficeZip(fileOrBytes, ".docx", opts.onProgress);
  opts.onProgress?.(25);
  const parsed = parseDocxToBlocks(entries);
  const rels = parseRelationships(entries.get("word/_rels/document.xml.rels"), "word");
  return renderFlowDocumentToVectorPdf(parsed, entries, rels, opts);
}

// ═══════════════════════════════════════════════════════════════════════════════
// 2. PPTX → Vector PDF
// ═══════════════════════════════════════════════════════════════════════════════

export interface VectorSlideShape {
  xPt: number;
  yPt: number;
  wPt: number;
  hPt: number;
  fill?: { r: number; g: number; b: number } | null;
  stroke?: { r: number; g: number; b: number } | null;
  paragraphs: {
    text: string;
    sizePt: number;
    bold: boolean;
    italic: boolean;
    color: { r: number; g: number; b: number };
    align: "left" | "center" | "right";
  }[];
  imageRelId?: string;
  tableRows?: string[][];
}

export interface VectorSlide {
  bg?: { r: number; g: number; b: number } | null;
  shapes: VectorSlideShape[];
  rels: Map<string, string>;
}

type PptxShape = VectorSlideShape;
type PptxSlide = VectorSlide;

interface GroupTransform {
  offsetX: number;
  offsetY: number;
  scaleX: number;
  scaleY: number;
}

function applyGroupTransform(
  box: { x: number; y: number; w: number; h: number },
  tf: GroupTransform,
): { x: number; y: number; w: number; h: number } {
  return {
    x: tf.offsetX + box.x * tf.scaleX,
    y: tf.offsetY + box.y * tf.scaleY,
    w: box.w * tf.scaleX,
    h: box.h * tf.scaleY,
  };
}

export function parsePptxSlides(entries: Map<string, Uint8Array>): {
  slideWidthPt: number;
  slideHeightPt: number;
  slides: PptxSlide[];
  allTexts: string[];
} {
  let slideWidthPt = 720; // 10 in
  let slideHeightPt = 405; // 16:9

  const presBytes = entries.get("ppt/presentation.xml");
  const slidePaths: string[] = [];
  if (presBytes) {
    const presDoc = parseXmlDoc(presBytes);
    const sldSz = firstElementByLocalName(presDoc, "sldSz");
    if (sldSz) {
      const cx = Number(sldSz.getAttribute("cx"));
      const cy = Number(sldSz.getAttribute("cy"));
      if (Number.isFinite(cx) && cx > 0) slideWidthPt = cx / EMU_PER_PT;
      if (Number.isFinite(cy) && cy > 0) slideHeightPt = cy / EMU_PER_PT;
    }
    const rels = parseRelationships(entries.get("ppt/_rels/presentation.xml.rels"), "ppt");
    const sldIds = elementsByLocalName(presDoc, "sldId");
    const resolvedPaths: string[] = [];
    for (const sldId of sldIds) {
      // Must read namespaced r:id (never plain `id`, which is the numeric slide ID)
      const rId = sldId.getAttribute("r:id");
      const target = rId ? rels.get(rId) : undefined;
      if (target && entries.has(target)) resolvedPaths.push(target);
    }
    // Use resolved presentation order only when EVERY listed sldId resolves; otherwise fall back.
    if (sldIds.length > 0 && resolvedPaths.length === sldIds.length) {
      slidePaths.push(...resolvedPaths);
    }
  }

  if (slidePaths.length === 0) {
    const fallback = [...entries.keys()]
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
      .sort((a, b) => {
        const na = Number(a.match(/slide(\d+)\.xml$/i)?.[1] ?? 0);
        const nb = Number(b.match(/slide(\d+)\.xml$/i)?.[1] ?? 0);
        return na - nb;
      });
    slidePaths.push(...fallback);
  }
  if (slidePaths.length === 0) {
    throw new Error("No slides found — this file may not be a valid .pptx");
  }

  const allTexts: string[] = [];
  const slides: PptxSlide[] = [];

  const readXfrm = (prEl: XmlElementNode | null) => {
    if (!prEl) return null;
    const xfrm = firstChild(prEl, "xfrm");
    if (!xfrm) return null;
    const off = firstChild(xfrm, "off");
    const ext = firstChild(xfrm, "ext");
    if (!off || !ext) return null;
    const x = Number(off.getAttribute("x") ?? 0) / EMU_PER_PT;
    const y = Number(off.getAttribute("y") ?? 0) / EMU_PER_PT;
    const w = Number(ext.getAttribute("cx") ?? 0) / EMU_PER_PT;
    const h = Number(ext.getAttribute("cy") ?? 0) / EMU_PER_PT;
    return { x, y, w, h };
  };

  const composeGroupTransform = (
    grpSp: XmlElementNode,
    parentTf: GroupTransform,
  ): GroupTransform => {
    const grpSpPr = firstChild(grpSp, "grpSpPr");
    const xfrm = grpSpPr ? firstChild(grpSpPr, "xfrm") : null;
    if (!xfrm) return parentTf;
    const off = firstChild(xfrm, "off");
    const ext = firstChild(xfrm, "ext");
    const chOff = firstChild(xfrm, "chOff");
    const chExt = firstChild(xfrm, "chExt");
    if (!off || !ext) return parentTf;

    const ox = Number(off.getAttribute("x") ?? 0) / EMU_PER_PT;
    const oy = Number(off.getAttribute("y") ?? 0) / EMU_PER_PT;
    const ew = Number(ext.getAttribute("cx") ?? 0) / EMU_PER_PT;
    const eh = Number(ext.getAttribute("cy") ?? 0) / EMU_PER_PT;
    const cx = chOff ? Number(chOff.getAttribute("x") ?? 0) / EMU_PER_PT : ox;
    const cy = chOff ? Number(chOff.getAttribute("y") ?? 0) / EMU_PER_PT : oy;
    const cw = chExt ? Number(chExt.getAttribute("cx") ?? 0) / EMU_PER_PT : ew;
    const ch = chExt ? Number(chExt.getAttribute("cy") ?? 0) / EMU_PER_PT : eh;

    const sx = cw > 0 && ew > 0 ? ew / cw : 1;
    const sy = ch > 0 && eh > 0 ? eh / ch : 1;
    return {
      scaleX: parentTf.scaleX * sx,
      scaleY: parentTf.scaleY * sy,
      offsetX: parentTf.offsetX + (ox - cx * sx) * parentTf.scaleX,
      offsetY: parentTf.offsetY + (oy - cy * sy) * parentTf.scaleY,
    };
  };

  const readSolidFill = (el: XmlElementNode | null) => {
    if (!el) return null;
    const sf = firstChild(el, "solidFill");
    if (!sf) return null;
    const srgb = firstChild(sf, "srgbClr");
    return srgb ? parseHexColor(srgb.getAttribute("val")) : null;
  };

  const visitNodes = (
    nodes: XmlElementNode[],
    tf: GroupTransform,
    shapes: PptxShape[],
  ) => {
    for (const node of nodes) {
      const ln = localName(node);
      if (ln === "grpSp") {
        const childTf = composeGroupTransform(node, tf);
        visitNodes(childElements(node), childTf, shapes);
      } else if (ln === "sp") {
        const spPr = firstChild(node, "spPr");
        const rawBox = readXfrm(spPr);
        const box = rawBox
          ? applyGroupTransform(rawBox, tf)
          : {
              x: 40,
              y: 40 + shapes.length * 60,
              w: slideWidthPt - 80,
              h: 120,
            };
        const fill = readSolidFill(spPr);
        const lnEl = spPr ? firstChild(spPr, "ln") : null;
        const stroke = readSolidFill(lnEl);

        const paragraphs: PptxShape["paragraphs"] = [];
        const txBody = firstChild(node, "txBody");
        if (txBody) {
          for (const p of childElements(txBody, "p")) {
            const pPr = firstChild(p, "pPr");
            const algnRaw = pPr?.getAttribute("algn");
            const align: "left" | "center" | "right" =
              algnRaw === "ctr" ? "center" : algnRaw === "r" ? "right" : "left";

            let runText = "";
            let sizePt = 16;
            let bold = false;
            let italic = false;
            let color = { r: 0.1, g: 0.1, b: 0.12 };

            for (const r of childElements(p, "r")) {
              const rPr = firstChild(r, "rPr");
              if (rPr) {
                const sz = Number(rPr.getAttribute("sz"));
                if (Number.isFinite(sz) && sz > 0) sizePt = sz / 100;
                if (rPr.getAttribute("b") === "1") bold = true;
                if (rPr.getAttribute("i") === "1") italic = true;
                const c = readSolidFill(rPr);
                if (c) color = c;
              }
              for (const t of childElements(r, "t")) {
                runText += t.textContent ?? "";
              }
            }
            if (runText.trim()) {
              paragraphs.push({ text: runText, sizePt, bold, italic, color, align });
              allTexts.push(runText);
            }
          }
        }
        if (paragraphs.length > 0 || fill || stroke) {
          shapes.push({
            xPt: box.x,
            yPt: box.y,
            wPt: Math.max(10, box.w),
            hPt: Math.max(10, box.h),
            fill,
            stroke,
            paragraphs,
          });
        }
      } else if (ln === "pic") {
        const spPr = firstChild(node, "spPr");
        const rawBox = readXfrm(spPr);
        const blip = firstElementByLocalName(node, "blip");
        const relId = blip ? (blip.getAttribute("r:embed") || blip.getAttribute("embed")) : null;
        if (rawBox && relId) {
          const box = applyGroupTransform(rawBox, tf);
          shapes.push({
            xPt: box.x,
            yPt: box.y,
            wPt: Math.max(8, box.w),
            hPt: Math.max(8, box.h),
            paragraphs: [],
            imageRelId: relId,
          });
        }
      } else if (ln === "graphicFrame") {
        const xfrm = firstChild(node, "xfrm");
        const off = xfrm ? firstChild(xfrm, "off") : null;
        const ext = xfrm ? firstChild(xfrm, "ext") : null;
        const tbl = firstElementByLocalName(node, "tbl");
        if (tbl) {
          const rawBox = {
            x: off ? Number(off.getAttribute("x") ?? 0) / EMU_PER_PT : 40,
            y: off ? Number(off.getAttribute("y") ?? 0) / EMU_PER_PT : 80,
            w: ext ? Number(ext.getAttribute("cx") ?? 0) / EMU_PER_PT : slideWidthPt - 80,
            h: ext ? Number(ext.getAttribute("cy") ?? 0) / EMU_PER_PT : 200,
          };
          const box = applyGroupTransform(rawBox, tf);
          const tableRows: string[][] = [];
          for (const tr of childElements(tbl, "tr")) {
            const row: string[] = [];
            for (const tc of childElements(tr, "tc")) {
              const txt = elementsByLocalName(tc, "t")
                .map((e) => e.textContent ?? "")
                .join(" ")
                .trim();
              row.push(txt);
              if (txt) allTexts.push(txt);
            }
            if (row.length > 0) tableRows.push(row);
          }
          if (tableRows.length > 0) {
            shapes.push({
              xPt: box.x,
              yPt: box.y,
              wPt: Math.max(40, box.w),
              hPt: Math.max(20, box.h),
              paragraphs: [],
              tableRows,
            });
          }
        }
      }
    }
  };

  for (const slidePath of slidePaths) {
    const sBytes = entries.get(slidePath);
    if (!sBytes) continue;
    const doc = parseXmlDoc(sBytes);
    const baseName = slidePath.split("/").pop()!;
    const rels = parseRelationships(entries.get(`ppt/slides/_rels/${baseName}.rels`), "ppt/slides");

    const bgEl = firstElementByLocalName(doc, "bg");
    const bgPr = bgEl ? firstChild(bgEl, "bgPr") : null;
    const bg = readSolidFill(bgPr);

    const shapes: PptxShape[] = [];
    const spTree = firstElementByLocalName(doc, "spTree");
    const nodes = spTree ? childElements(spTree) : doc.getElementsByTagName("*");
    visitNodes(nodes, { offsetX: 0, offsetY: 0, scaleX: 1, scaleY: 1 }, shapes);

    slides.push({ bg, shapes, rels });
  }

  return { slideWidthPt, slideHeightPt, slides, allTexts };
}

export async function renderSlidesToVectorPdf(
  parsed: { slideWidthPt: number; slideHeightPt: number; slides: VectorSlide[]; allTexts: string[] },
  entries: Map<string, Uint8Array>,
  progressOrOpts?: ((pct: number) => void) | VectorPdfOptions,
): Promise<Blob> {
  const opts = normalizeVectorOptions(progressOrOpts);
  const { PDFDocument, rgb } = await getPdfLib();
  const pdfDoc = await PDFDocument.create();
  const fonts = await createFontSet(pdfDoc, parsed.allTexts, opts.onWarning);
  const imageCache = new Map<string, PdfImageLike>();
  let omittedTableLines = 0;

  for (let s = 0; s < parsed.slides.length; s++) {
    const slide = parsed.slides[s];
    const page = pdfDoc.addPage([parsed.slideWidthPt, parsed.slideHeightPt]);
    if (slide.bg) {
      page.drawRectangle({
        x: 0,
        y: 0,
        width: parsed.slideWidthPt,
        height: parsed.slideHeightPt,
        color: rgb(slide.bg.r, slide.bg.g, slide.bg.b),
      });
    }

    for (const shape of slide.shapes) {
      const pdfYTop = parsed.slideHeightPt - shape.yPt;

      if (shape.fill || shape.stroke) {
        page.drawRectangle({
          x: shape.xPt,
          y: pdfYTop - shape.hPt,
          width: shape.wPt,
          height: shape.hPt,
          color: shape.fill ? rgb(shape.fill.r, shape.fill.g, shape.fill.b) : undefined,
          borderColor: shape.stroke ? rgb(shape.stroke.r, shape.stroke.g, shape.stroke.b) : undefined,
          borderWidth: shape.stroke ? 1 : 0,
        });
      }

      if (shape.imageRelId) {
        const target = slide.rels.get(shape.imageRelId);
        if (target && entries.has(target)) {
          let img = imageCache.get(target);
          if (!img) {
            const loaded = await embedImageEntry(pdfDoc, entries.get(target)!, target);
            if (loaded) {
              img = loaded;
              imageCache.set(target, loaded);
            }
          }
          if (img) {
            page.drawImage(img, {
              x: shape.xPt,
              y: pdfYTop - shape.hPt,
              width: shape.wPt,
              height: shape.hPt,
            });
          }
        }
      }

      if (shape.tableRows && shape.tableRows.length > 0) {
        const cols = Math.max(1, ...shape.tableRows.map((r) => r.length));
        const colW = shape.wPt / cols;
        const rowH = Math.max(18, shape.hPt / shape.tableRows.length);
        const cellPad = 4;
        const lineH = 12;
        const maxLinesFit = Math.max(1, Math.floor((rowH - cellPad * 2) / lineH));
        for (let r = 0; r < shape.tableRows.length; r++) {
          const yTop = pdfYTop - r * rowH;
          for (let c = 0; c < cols; c++) {
            const cell = shape.tableRows[r][c] ?? "";
            const cellFont = r === 0 ? fonts.bold : fonts.regular;
            const lines = wrapLines(cell, cellFont, 10, Math.max(8, colW - 8), fonts);
            if (lines.length > maxLinesFit) {
              omittedTableLines += lines.length - maxLinesFit;
            }
            drawTableCell(page, {
              x: shape.xPt + c * colW,
              yTop,
              width: colW,
              height: rowH,
              lines: lines.slice(0, maxLinesFit),
              font: cellFont,
              fontSize: 10,
              lineH,
              cellPad,
              firstBaselineOffset: 13,
              fillColor: r === 0 ? rgb(0.92, 0.94, 0.97) : undefined,
              borderColor: rgb(0.75, 0.78, 0.84),
              borderWidth: 0.6,
              textColor: rgb(0.1, 0.12, 0.16),
            });
          }
        }
      }

      let curY = pdfYTop - 6;
      for (const p of shape.paragraphs) {
        const font = selectFont(fonts, p.bold, p.italic);
        const sz = Math.max(6, Math.min(48, p.sizePt));
        const lines = wrapLines(p.text, font, sz, Math.max(20, shape.wPt - 10), fonts);
        const lh = sz * 1.28;
        for (const line of lines) {
          if (curY - sz < pdfYTop - shape.hPt - 4) break;
          const tx = computeAlignedX(shape.xPt, shape.wPt, 5, 5, p.align, font, line, sz);
          page.drawText(line, {
            x: tx,
            y: curY - sz,
            size: sz,
            font,
            color: rgb(p.color.r, p.color.g, p.color.b),
          });
          curY -= lh;
        }
        curY -= 4;
      }
    }

    opts.onProgress?.(30 + Math.round(((s + 1) / parsed.slides.length) * 65));
  }

  if (omittedTableLines > 0) {
    opts.onWarning?.({
      code: "vector-pptx-table-truncated",
      engine: "vector-native",
      severity: "warn",
      message: `${omittedTableLines} PowerPoint table line${omittedTableLines === 1 ? " was" : "s were"} omitted because cell content exceeded row height.`,
    });
  }

  return savePdfBlob(pdfDoc, opts.onProgress);
}

export async function convertPptxToVectorPdf(
  fileOrBytes: File | Uint8Array,
  progressOrOpts?: ((pct: number) => void) | VectorPdfOptions,
): Promise<Blob> {
  const opts = normalizeVectorOptions(progressOrOpts);
  const entries = await readOfficeZip(fileOrBytes, ".pptx", opts.onProgress);
  opts.onProgress?.(25);
  const parsed = parsePptxSlides(entries);
  return renderSlidesToVectorPdf(parsed, entries, opts);
}

// ═══════════════════════════════════════════════════════════════════════════════
// 3. XLSX → Vector PDF
// ═══════════════════════════════════════════════════════════════════════════════

export async function renderSheetsToVectorPdf(
  sheets: { name: string; grid: string[][] }[],
  options: VectorPdfOptions = {},
): Promise<Blob> {
  if (sheets.length === 0) {
    throw new Error("No worksheet found in spreadsheet.");
  }

  const allTexts = sheets.flatMap((s) => [s.name, ...s.grid.flat()]);
  const { PDFDocument, rgb } = await getPdfLib();
  const pdfDoc = await PDFDocument.create();
  const fonts = await createFontSet(pdfDoc, allTexts, options.onWarning);

  // Landscape A4 works best for tabular spreadsheets
  const pageW = 841.89;
  const pageH = 595.28;
  const margin = 36;
  const usableW = pageW - margin * 2;
  const fontSize = 8.5;
  const lineH = 11.5;
  const cellPad = 4;

  for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
    const sheet = sheets[sIdx];
    const maxCols = Math.max(1, ...sheet.grid.map((r) => r.length));
    const drawnArea = sheet.grid.length * maxCols;
    if (drawnArea > MAX_WORKSHEET_CELLS) {
      throw new Error(
        `Worksheet "${sheet.name}" drawn area (${sheet.grid.length}×${maxCols} = ${drawnArea} cells) exceeds safety limit (${MAX_WORKSHEET_CELLS}).`,
      );
    }
    // Split wide spreadsheets into horizontal bands of up to 10 columns
    const maxColsPerBand = Math.min(maxCols, 10);

    for (let colStart = 0; colStart < maxCols; colStart += maxColsPerBand) {
      const colEnd = Math.min(maxCols, colStart + maxColsPerBand);
      const bandCols = colEnd - colStart;
      const colW = usableW / bandCols;

      let page = pdfDoc.addPage([pageW, pageH]);
      let cursorY = pageH - margin;

      const heading = options.title ? `${options.title} — ${sheet.name}` : sheet.name;
      page.drawText(safePdfText(heading, fonts), {
        x: margin,
        y: cursorY - 14,
        size: 13,
        font: fonts.bold,
        color: rgb(0.08, 0.12, 0.2),
      });
      cursorY -= 24;

      for (let r = 0; r < sheet.grid.length; r++) {
        const row = sheet.grid[r];
        const cellFont = r === 0 ? fonts.bold : fonts.regular;
        const wrapped: string[][] = [];
        for (let c = colStart; c < colEnd; c++) {
          const val = row[c] ?? "";
          wrapped.push(wrapLines(val, cellFont, fontSize, colW - cellPad * 2, fonts));
        }

        const bg =
          r === 0
            ? rgb(0.92, 0.95, 0.98)
            : r % 2 === 1
              ? rgb(0.98, 0.99, 1)
              : rgb(1, 1, 1);

        drawPaginatedTableRow({
          getPage: () => page,
          addPage: () => {
            page = pdfDoc.addPage([pageW, pageH]);
            return page;
          },
          getCursorY: () => cursorY,
          setCursorY: (y) => {
            cursorY = y;
          },
          marginTopY: pageH - margin,
          marginBottomY: margin,
          startX: margin,
          colCount: bandCols,
          colW,
          wrappedCells: wrapped,
          cellPad,
          fontSize,
          lineH,
          getCellStyle: (i) => {
            const rawCell = (row[colStart + i] ?? "").trim();
            const isNum =
              r > 0 && /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?$/.test(rawCell);
            return {
              font: cellFont,
              fillColor: bg,
              borderColor: rgb(0.8, 0.84, 0.88),
              borderWidth: 0.5,
              textColor: rgb(0.1, 0.12, 0.16),
              alignRight: isNum,
            };
          },
        });
      }
    }

    options.onProgress?.(25 + Math.round(((sIdx + 1) / sheets.length) * 70));
  }

  return savePdfBlob(pdfDoc, options.onProgress);
}

export async function convertXlsxToVectorPdf(
  fileOrBytes: File | Uint8Array,
  options: VectorPdfOptions = {},
): Promise<Blob> {
  const entries = await readOfficeZip(fileOrBytes, ".xlsx", options.onProgress);
  options.onProgress?.(20);

  const sstBytes = entries.get("xl/sharedStrings.xml");
  const sharedStrings = sstBytes
    ? parseSharedStringsXml(new TextDecoder().decode(sstBytes))
    : [];

  const rels = parseRelationships(entries.get("xl/_rels/workbook.xml.rels"), "xl");
  const sheets: { name: string; grid: string[][] }[] = [];

  const wbBytes = entries.get("xl/workbook.xml");
  const explicitlyHiddenPaths = new Set<string>();
  if (wbBytes) {
    const wbXmlDoc = parseXmlDoc(wbBytes);
    const sheetEls = elementsByLocalName(wbXmlDoc, "sheet");
    for (const sEl of sheetEls) {
      const state = (sEl.getAttribute("state") || "visible").toLowerCase();
      const rId = sEl.getAttribute("r:id") ?? attrAny(sEl, "id");
      const target = rId ? rels.get(rId) : undefined;
      if (state === "hidden" || state === "veryhidden") {
        if (target) explicitlyHiddenPaths.add(target);
        continue;
      }
      if (target && entries.has(target)) {
        const sheetDoc = parseXmlDoc(entries.get(target)!);
        sheets.push({
          name: sEl.getAttribute("name") || `Sheet ${sheets.length + 1}`,
          grid: extractGridFromSheetDoc(sheetDoc, sharedStrings),
        });
      }
    }
  }

  if (sheets.length === 0) {
    const keys = [...entries.keys()]
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k) && !explicitlyHiddenPaths.has(k))
      .sort((a, b) => a.localeCompare(b));
    for (let i = 0; i < keys.length; i++) {
      const sheetDoc = parseXmlDoc(entries.get(keys[i])!);
      sheets.push({
        name: `Sheet ${i + 1}`,
        grid: extractGridFromSheetDoc(sheetDoc, sharedStrings),
      });
    }
  }
  if (sheets.length === 0) {
    throw new Error("No worksheet found in Excel file.");
  }

  return renderSheetsToVectorPdf(sheets, options);
}

function extractGridFromSheetDoc(doc: XmlDocumentNode, sharedStrings: string[]): string[][] {
  const grid: string[][] = [];
  const rows = elementsByLocalName(doc, "row");
  let fallbackRow = 0;
  let totalMaterialized = 0;

  for (const rowEl of rows) {
    const rAttr = rowEl.getAttribute("r");
    const rowIdx = rAttr ? Number.parseInt(rAttr, 10) - 1 : fallbackRow;
    if (rowIdx < 0 || rowIdx >= MAX_WORKSHEET_ROWS) {
      throw new Error(`Worksheet row index ${rowIdx + 1} exceeds safety maximum (${MAX_WORKSHEET_ROWS}).`);
    }
    fallbackRow = Math.max(fallbackRow + 1, rowIdx + 1);

    const cells: { col: number; val: string }[] = [];
    let fallbackCol = 0;
    for (const cEl of childElements(rowEl, "c")) {
      const ref = cEl.getAttribute("r");
      let colIdx = fallbackCol;
      const lettersMatch = ref ? /^([A-Z]+)\d*$/.exec(ref) : null;
      if (lettersMatch) {
        let computed = 0;
        for (let i = 0; i < lettersMatch[1].length; i++) {
          computed = computed * 26 + (lettersMatch[1].charCodeAt(i) - 64);
        }
        colIdx = computed - 1;
      }
      if (colIdx < 0 || colIdx >= MAX_WORKSHEET_COLS) {
        throw new Error(`Worksheet column index ${colIdx + 1} exceeds safety maximum (${MAX_WORKSHEET_COLS}).`);
      }
      fallbackCol = Math.max(fallbackCol + 1, colIdx + 1);

      const type = cEl.getAttribute("t") || "";
      let val: string;
      if (type === "s") {
        const vEl = firstChild(cEl, "v");
        const idx = vEl ? Number.parseInt(vEl.textContent || "", 10) : -1;
        val = idx >= 0 ? (sharedStrings[idx] ?? "") : "";
      } else if (type === "inlineStr") {
        val = elementsByLocalName(cEl, "t")
          .map((e) => e.textContent ?? "")
          .join("");
      } else {
        const vEl = firstChild(cEl, "v");
        val = vEl?.textContent ?? "";
      }
      cells.push({ col: colIdx, val });
    }

    if (cells.length > 0) {
      const maxCol = Math.max(...cells.map((c) => c.col));
      totalMaterialized += maxCol + 1;
      if (totalMaterialized > MAX_WORKSHEET_CELLS) {
        throw new Error(`Worksheet total materialized cells exceed safety limit (${MAX_WORKSHEET_CELLS}).`);
      }
      const rowArr: string[] = Array(maxCol + 1).fill("");
      for (const c of cells) rowArr[c.col] = c.val;
      while (grid.length <= rowIdx) grid.push([]);
      grid[rowIdx] = rowArr;
    }
  }
  return grid;
}
