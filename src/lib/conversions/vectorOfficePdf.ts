/**
 * vectorOfficePdf.ts — Cleanroom Vector OOXML (DOCX / XLSX / PPTX) → PDF engine.
 *
 * Converts modern Office archives directly into searchable, selectable vector
 * PDFs using CompressZ's in-memory `zip.ts` + `pdf-lib` (+ `fontkit` / Noto Sans
 * when non-WinAnsi characters are present). Zero HTML rasterisation, zero server
 * uploads, and works offline or as the fast fallback for `compressz-office` WASM.
 */

import { readZip, zipSupported } from "../zip";
import { FONTKIT_ESM, NOTO_SANS_UNICODE_FONT, getPdfLib } from "../pdfLibs";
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

let _cachedNotoBytes: Uint8Array | null = null;
let _notoFetchAttempted = false;

async function fetchNotoSansBytes(): Promise<Uint8Array | null> {
  if (_cachedNotoBytes) return _cachedNotoBytes;
  if (_notoFetchAttempted || typeof fetch !== "function") return null;
  _notoFetchAttempted = true;
  try {
    const res = await fetch(NOTO_SANS_UNICODE_FONT);
    if (!res.ok) return null;
    _cachedNotoBytes = new Uint8Array(await res.arrayBuffer());
    return _cachedNotoBytes;
  } catch {
    return null;
  }
}

interface PdfFontLike {
  widthOfTextAtSize: (text: string, size: number) => number;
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

function needsUnicodeFont(texts: string[]): boolean {
  for (const t of texts) {
    for (let i = 0; i < t.length; i++) {
      const code = t.charCodeAt(i);
      // Outside basic Latin + Latin-1 Supplement (safe WinAnsi subset)
      if (code > 0xff && code !== 0x2013 && code !== 0x2014 && code !== 0x2018 && code !== 0x2019 && code !== 0x201c && code !== 0x201d && code !== 0x2022) {
        return true;
      }
    }
  }
  return false;
}

/** Replace characters not encodable by standard Helvetica WinAnsi so pdf-lib never throws. */
function safePdfText(text: string, isUnicode: boolean): string {
  if (!text) return "";
  // Strip control characters except tab/space
  // eslint-disable-next-line no-control-regex
  let clean = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ");
  if (isUnicode) return clean;
  let out = "";
  for (let i = 0; i < clean.length; i++) {
    const c = clean.charCodeAt(i);
    if (
      (c >= 0x20 && c <= 0xff) ||
      c === 0x2013 ||
      c === 0x2014 ||
      c === 0x2018 ||
      c === 0x2019 ||
      c === 0x201c ||
      c === 0x201d ||
      c === 0x2022
    ) {
      out += clean[i];
    } else if (c === 0x09) {
      out += "  ";
    } else {
      out += " ";
    }
  }
  return out;
}

async function createFontSet(pdfDoc: PdfDocLike, sampleTexts: string[]): Promise<FontSet> {
  const { StandardFonts } = await getPdfLib();
  const regular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const italic = await pdfDoc.embedFont(StandardFonts.HelveticaOblique);
  const boldItalic = await pdfDoc.embedFont(StandardFonts.HelveticaBoldOblique);

  if (needsUnicodeFont(sampleTexts)) {
    const notoBytes = await fetchNotoSansBytes();
    if (notoBytes) {
      try {
        const fkMod = (await import(/* @vite-ignore */ FONTKIT_ESM)) as { default?: unknown };
        const fontkit = fkMod.default ?? fkMod;
        pdfDoc.registerFontkit(fontkit);
        const unicodeFont = await pdfDoc.embedFont(notoBytes, { subset: true });
        return {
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

  return { regular, bold, italic, boldItalic, isUnicode: false };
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

function wrapLines(
  text: string,
  font: PdfFontLike,
  size: number,
  maxWidth: number,
  isUnicode: boolean,
): string[] {
  const normalized = safePdfText(text, isUnicode);
  if (!normalized.trim()) return [];
  const paragraphs = normalized.split(/\r?\n/);
  const out: string[] = [];

  for (const para of paragraphs) {
    const words = para.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      out.push("");
      continue;
    }
    let line = "";
    for (const word of words) {
      const trial = line ? `${line} ${word}` : word;
      const width = measureTextWidth(font, trial, size);
      if (width > maxWidth && line) {
        out.push(line);
        line = word;
      } else {
        line = trial;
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

function parseXmlDoc(bytes: Uint8Array): Document {
  if (typeof DOMParser === "undefined") {
    throw new Error("OOXML parsing requires DOMParser in this runtime.");
  }
  const xml = new TextDecoder("utf-8").decode(bytes);
  return new DOMParser().parseFromString(xml, "application/xml");
}

function parseRelationships(bytes: Uint8Array | undefined, baseDir: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!bytes) return map;
  const doc = parseXmlDoc(bytes);
  const rels = Array.from(doc.getElementsByTagName("Relationship"));
  for (const rel of rels) {
    const id = rel.getAttribute("Id");
    const target = rel.getAttribute("Target");
    if (!id || !target) continue;
    const clean = target.replace(/\\/g, "/");
    if (clean.startsWith("/")) {
      map.set(id, clean.slice(1));
    } else if (clean.startsWith("../")) {
      const parent = baseDir.split("/").slice(0, -1).join("/");
      const trimmed = clean.replace(/^(?:\.\.\/)+/, "");
      map.set(id, parent ? `${parent}/${trimmed}` : trimmed);
    } else {
      map.set(id, baseDir ? `${baseDir}/${clean}` : clean);
    }
  }
  return map;
}

function localName(el: Element): string {
  return el.localName || el.tagName.split(":").pop() || el.tagName;
}

function childElements(parent: Element, name?: string): Element[] {
  const out: Element[] = [];
  for (let i = 0; i < parent.children.length; i++) {
    const c = parent.children[i];
    if (!name || localName(c) === name) out.push(c);
  }
  return out;
}

function firstChild(parent: Element, name: string): Element | null {
  for (let i = 0; i < parent.children.length; i++) {
    const c = parent.children[i];
    if (localName(c) === name) return c;
  }
  return null;
}

function attrAny(el: Element, name: string): string | null {
  return (
    el.getAttribute(name) ??
    el.getAttribute(`w:${name}`) ??
    el.getAttribute(`r:${name}`) ??
    el.getAttribute(`a:${name}`) ??
    el.getAttribute(`p:${name}`)
  );
}

function elementsByLocalName(root: Element | Document, name: string): Element[] {
  return Array.from(root.getElementsByTagName("*")).filter((e) => localName(e) === name);
}

function firstElementByLocalName(root: Element | Document, name: string): Element | null {
  const all = root.getElementsByTagName("*");
  for (let i = 0; i < all.length; i++) {
    if (localName(all[i]) === name) return all[i];
  }
  return null;
}

async function readOfficeZip(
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
  return readZip(raw.buffer as ArrayBuffer, {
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

// ═══════════════════════════════════════════════════════════════════════════════
// 1. DOCX → Vector PDF
// ═══════════════════════════════════════════════════════════════════════════════

interface DocxRun {
  text: string;
  bold: boolean;
  italic: boolean;
  sizePt?: number;
  color?: { r: number; g: number; b: number } | null;
  imageRelId?: string;
}

interface DocxBlock {
  kind: "paragraph" | "table" | "page-break";
  runs?: DocxRun[];
  headingLevel?: number;
  isBullet?: boolean;
  align?: "left" | "center" | "right";
  rows?: string[][];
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

  const parseParagraph = (p: Element): DocxBlock[] => {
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
    for (const child of childElements(p)) {
      if (localName(child) !== "r") continue;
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
        if (ln === "t" || ln === "delText") {
          const txt = rc.textContent ?? "";
          if (txt) {
            runs.push({ text: txt, bold, italic, sizePt, color });
            allTexts.push(txt);
          }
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

export async function convertDocxToVectorPdf(
  fileOrBytes: File | Uint8Array,
  onProgress?: (pct: number) => void,
): Promise<Blob> {
  const entries = await readOfficeZip(fileOrBytes, ".docx", onProgress);
  onProgress?.(25);

  const parsed = parseDocxToBlocks(entries);
  const rels = parseRelationships(entries.get("word/_rels/document.xml.rels"), "word");
  const { PDFDocument, rgb } = await getPdfLib();
  const pdfDoc = await PDFDocument.create();
  const fonts = await createFontSet(pdfDoc, parsed.allTexts);
  onProgress?.(45);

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
        const wrappedCells = row.map((cell) =>
          wrapLines(cell, r === 0 ? fonts.bold : fonts.regular, fontSize, colW - cellPad * 2, fonts.isUnicode),
        );
        const maxLines = Math.max(1, ...wrappedCells.map((l) => l.length));
        const rowH = maxLines * lineH + cellPad * 2;
        ensureSpace(rowH);

        for (let c = 0; c < cols; c++) {
          drawTableCell(page, {
            x: parsed.marginLeftPt + c * colW,
            yTop: cursorY,
            width: colW,
            height: rowH,
            lines: wrappedCells[c] ?? [],
            font: r === 0 ? fonts.bold : fonts.regular,
            fontSize,
            lineH,
            cellPad,
            fillColor: r === 0 ? rgb(0.94, 0.96, 0.98) : undefined,
            borderColor: rgb(0.78, 0.82, 0.87),
            borderWidth: 0.6,
            textColor: rgb(0.1, 0.12, 0.16),
          });
        }
        cursorY -= rowH;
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
      const lines = wrapLines(prefix + textCombined, font, size, contentW - indent, fonts.isUnicode);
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

    onProgress?.(45 + Math.round(((i + 1) / parsed.blocks.length) * 50));
  }

  return savePdfBlob(pdfDoc, onProgress);
}

// ═══════════════════════════════════════════════════════════════════════════════
// 2. PPTX → Vector PDF
// ═══════════════════════════════════════════════════════════════════════════════

interface PptxShape {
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

interface PptxSlide {
  bg?: { r: number; g: number; b: number } | null;
  shapes: PptxShape[];
  rels: Map<string, string>;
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
    for (const sldId of elementsByLocalName(presDoc, "sldId")) {
      const rId = attrAny(sldId, "id");
      const target = rId ? rels.get(rId) : undefined;
      if (target && entries.has(target)) slidePaths.push(target);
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

  const readXfrm = (spPr: Element | null) => {
    if (!spPr) return null;
    const xfrm = firstChild(spPr, "xfrm");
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

  const readSolidFill = (el: Element | null) => {
    if (!el) return null;
    const sf = firstChild(el, "solidFill");
    if (!sf) return null;
    const srgb = firstChild(sf, "srgbClr");
    return srgb ? parseHexColor(srgb.getAttribute("val")) : null;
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
    const nodes = spTree ? childElements(spTree) : Array.from(doc.getElementsByTagName("*"));

    for (const node of nodes) {
      const ln = localName(node);
      if (ln === "sp") {
        const spPr = firstChild(node, "spPr");
        const box = readXfrm(spPr) ?? {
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
        const box = readXfrm(spPr);
        const blip = firstElementByLocalName(node, "blip");
        const relId = blip ? (blip.getAttribute("r:embed") || blip.getAttribute("embed")) : null;
        if (box && relId) {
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
          const box = {
            x: off ? Number(off.getAttribute("x") ?? 0) / EMU_PER_PT : 40,
            y: off ? Number(off.getAttribute("y") ?? 0) / EMU_PER_PT : 80,
            w: ext ? Number(ext.getAttribute("cx") ?? 0) / EMU_PER_PT : slideWidthPt - 80,
            h: ext ? Number(ext.getAttribute("cy") ?? 0) / EMU_PER_PT : 200,
          };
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

    slides.push({ bg, shapes, rels });
  }

  return { slideWidthPt, slideHeightPt, slides, allTexts };
}

export async function convertPptxToVectorPdf(
  fileOrBytes: File | Uint8Array,
  onProgress?: (pct: number) => void,
): Promise<Blob> {
  const entries = await readOfficeZip(fileOrBytes, ".pptx", onProgress);
  onProgress?.(25);

  const parsed = parsePptxSlides(entries);
  const { PDFDocument, rgb } = await getPdfLib();
  const pdfDoc = await PDFDocument.create();
  const fonts = await createFontSet(pdfDoc, parsed.allTexts);
  const imageCache = new Map<string, PdfImageLike>();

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
        for (let r = 0; r < shape.tableRows.length; r++) {
          const yTop = pdfYTop - r * rowH;
          for (let c = 0; c < cols; c++) {
            const cell = shape.tableRows[r][c] ?? "";
            const cellFont = r === 0 ? fonts.bold : fonts.regular;
            const lines = wrapLines(cell, cellFont, 10, colW - 8, fonts.isUnicode);
            drawTableCell(page, {
              x: shape.xPt + c * colW,
              yTop,
              width: colW,
              height: rowH,
              lines: lines.slice(0, 1),
              font: cellFont,
              fontSize: 10,
              lineH: 13,
              cellPad: 4,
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
        const lines = wrapLines(p.text, font, sz, Math.max(20, shape.wPt - 10), fonts.isUnicode);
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

    onProgress?.(30 + Math.round(((s + 1) / parsed.slides.length) * 65));
  }

  return savePdfBlob(pdfDoc, onProgress);
}

// ═══════════════════════════════════════════════════════════════════════════════
// 3. XLSX → Vector PDF
// ═══════════════════════════════════════════════════════════════════════════════

export async function convertXlsxToVectorPdf(
  fileOrBytes: File | Uint8Array,
  options: { title?: string; onProgress?: (pct: number) => void } = {},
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
  if (wbBytes) {
    const wbDoc = parseXmlDoc(wbBytes);
    for (const sEl of elementsByLocalName(wbDoc, "sheet")) {
      const state = (sEl.getAttribute("state") || "visible").toLowerCase();
      if (state === "hidden" || state === "veryhidden") continue;
      const rId = attrAny(sEl, "id");
      const target = rId ? rels.get(rId) : undefined;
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
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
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

  const allTexts = sheets.flatMap((s) => [s.name, ...s.grid.flat()]);
  const { PDFDocument, rgb } = await getPdfLib();
  const pdfDoc = await PDFDocument.create();
  const fonts = await createFontSet(pdfDoc, allTexts);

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
    // Split wide spreadsheets into horizontal bands of up to 10 columns
    const maxColsPerBand = Math.min(maxCols, 10);

    for (let colStart = 0; colStart < maxCols; colStart += maxColsPerBand) {
      const colEnd = Math.min(maxCols, colStart + maxColsPerBand);
      const bandCols = colEnd - colStart;
      const colW = usableW / bandCols;

      let page = pdfDoc.addPage([pageW, pageH]);
      let cursorY = pageH - margin;

      const heading = options.title ? `${options.title} — ${sheet.name}` : sheet.name;
      page.drawText(safePdfText(heading, fonts.isUnicode), {
        x: margin,
        y: cursorY - 14,
        size: 13,
        font: fonts.bold,
        color: rgb(0.08, 0.12, 0.2),
      });
      cursorY -= 24;

      for (let r = 0; r < sheet.grid.length; r++) {
        const row = sheet.grid[r];
        const wrapped: string[][] = [];
        for (let c = colStart; c < colEnd; c++) {
          const val = row[c] ?? "";
          wrapped.push(wrapLines(val, r === 0 ? fonts.bold : fonts.regular, fontSize, colW - cellPad * 2, fonts.isUnicode));
        }
        const maxLines = Math.max(1, ...wrapped.map((l) => l.length));
        const rowH = maxLines * lineH + cellPad * 2;

        if (cursorY - rowH < margin) {
          page = pdfDoc.addPage([pageW, pageH]);
          cursorY = pageH - margin;
        }

        for (let i = 0; i < bandCols; i++) {
          const bg =
            r === 0
              ? rgb(0.92, 0.95, 0.98)
              : r % 2 === 1
                ? rgb(0.98, 0.99, 1)
                : rgb(1, 1, 1);
          const rawCell = (row[colStart + i] ?? "").trim();
          const isNum = r > 0 && /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?$/.test(rawCell);
          drawTableCell(page, {
            x: margin + i * colW,
            yTop: cursorY,
            width: colW,
            height: rowH,
            lines: wrapped[i],
            font: r === 0 ? fonts.bold : fonts.regular,
            fontSize,
            lineH,
            cellPad,
            fillColor: bg,
            borderColor: rgb(0.8, 0.84, 0.88),
            borderWidth: 0.5,
            textColor: rgb(0.1, 0.12, 0.16),
            alignRight: isNum,
          });
        }
        cursorY -= rowH;
      }
    }

    options.onProgress?.(25 + Math.round(((sIdx + 1) / sheets.length) * 70));
  }

  return savePdfBlob(pdfDoc, options.onProgress);
}

function extractGridFromSheetDoc(doc: Document, sharedStrings: string[]): string[][] {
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
