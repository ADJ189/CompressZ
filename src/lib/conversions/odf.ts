/**
 * odf.ts — Pure-TypeScript OpenDocument (ODT, ODS, ODP) encoder, parser, and cross-converter.
 *
 * Works completely offline inside the browser using CompressZ's bounded ZIP engine
 * and shared vector PDF renderers. All ODF outputs place `mimetype` first with
 * `store: true` (uncompressed method 0) per the OASIS ODF packaging specification.
 */

import { writeZip, type ZipEntryIn } from "../zip";
import type { ExtractedBlock } from "../pdfToMarkdown";
import type { EngineWarning } from "../types";
import { escapeHtml, escapeXml, extractPdfPageBlocks, stripInvalidXml } from "./common";
import { extractWorksheetGrids, gridToCsv } from "./excelToPdf";
import { clusterTextIntoGrid, packageXlsxSheets } from "./pdfToExcel";
import { packagePptx } from "./pdfToPpt";
import { packageDocx } from "./pdfToWord";
import {
  childElements,
  elementsByLocalName,
  firstChild,
  firstElementByLocalName,
  localName,
  parseDocxToBlocks,
  parsePptxSlides,
  parseXmlDoc,
  readOfficeZip,
  renderFlowDocumentToVectorPdf,
  renderSheetsToVectorPdf,
  renderSlidesToVectorPdf,
  type ParsedVectorFlowDocument,
  type VectorFlowBlock,
  type VectorPdfOptions,
  type VectorRun,
  type VectorSlide,
  type VectorSlideShape,
  type XmlElementNode,
} from "./vectorOfficePdf";
import { openPdfDocument } from "../pdfLibs";

export const MIME_ODT = "application/vnd.oasis.opendocument.text";
export const MIME_ODS = "application/vnd.oasis.opendocument.spreadsheet";
export const MIME_ODP = "application/vnd.oasis.opendocument.presentation";

const MAX_REPEATED_CELLS = 1_000;
const MAX_ROWS_PER_SHEET = 50_000;
const MAX_COLS_PER_ROW = 1_000;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getAttr(el: XmlElementNode, name: string): string | null {
  if (name in el.attributes) return el.attributes[name];
  const colonIdx = name.indexOf(":");
  const wantedLocal = colonIdx >= 0 ? name.slice(colonIdx + 1) : name;
  for (const [k, v] of Object.entries(el.attributes)) {
    const kColon = k.indexOf(":");
    const kLocal = kColon >= 0 ? k.slice(kColon + 1) : k;
    if (kLocal === wantedLocal) return v;
  }
  return null;
}

function parseRepeatCount(raw: string | null, cap: number): number {
  if (!raw) return 1;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, cap);
}

function parseOdfLengthPt(raw: string | null, fallbackPt: number): number {
  if (!raw) return fallbackPt;
  const trimmed = raw.trim().toLowerCase();
  const match = /^(-?\d+(?:\.\d+)?)\s*(pt|cm|mm|in|px|pc)?$/.exec(trimmed);
  if (!match) return fallbackPt;
  const value = Number.parseFloat(match[1]);
  if (!Number.isFinite(value)) return fallbackPt;
  switch (match[2] ?? "pt") {
    case "pt":
      return value;
    case "cm":
      return (value * 72) / 2.54;
    case "mm":
      return (value * 72) / 25.4;
    case "in":
      return value * 72;
    case "pc":
      return value * 12;
    case "px":
      return value * 0.75;
    default:
      return value;
  }
}

function parseHexColorRgb(raw: string | null): { r: number; g: number; b: number } | null {
  if (!raw) return null;
  const m = /^#?([0-9a-f]{6})$/i.exec(raw.trim());
  if (!m) return null;
  const hex = m[1];
  return {
    r: Number.parseInt(hex.slice(0, 2), 16) / 255,
    g: Number.parseInt(hex.slice(2, 4), 16) / 255,
    b: Number.parseInt(hex.slice(4, 6), 16) / 255,
  };
}

function resolveZipMediaPath(rawHref: string, entries: Map<string, Uint8Array>): string | null {
  const clean = rawHref.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  if (entries.has(clean)) return clean;
  for (const key of entries.keys()) {
    if (key.toLowerCase() === clean.toLowerCase()) return key;
  }
  return null;
}

function collectOdfInlineText(root: XmlElementNode): string {
  const parts: string[] = [];
  const stack: Array<XmlElementNode | string> = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (typeof cur === "string") {
      parts.push(cur);
      continue;
    }
    const ln = localName(cur);
    if (ln === "s") {
      parts.push(" ".repeat(parseRepeatCount(getAttr(cur, "c"), 128)));
      continue;
    }
    if (ln === "tab") {
      parts.push("\t");
      continue;
    }
    if (ln === "line-break") {
      parts.push("\n");
      continue;
    }
    if (cur.children.length === 0) {
      if (cur.textParts.length > 0) parts.push(cur.textParts.join(""));
      continue;
    }
    for (let idx = cur.nodes.length - 1; idx >= 0; idx--) {
      stack.push(cur.nodes[idx]);
    }
  }
  return parts.join("");
}

interface OdfTextStyle {
  bold?: boolean;
  italic?: boolean;
  sizePt?: number;
  color?: { r: number; g: number; b: number } | null;
  align?: "left" | "center" | "right";
  breakBeforePage?: boolean;
}

function parseOdfStylesMap(root: XmlElementNode | null): Map<string, OdfTextStyle> {
  const styles = new Map<string, OdfTextStyle>();
  if (!root) return styles;
  for (const styleEl of elementsByLocalName(root, "style")) {
    const name = getAttr(styleEl, "name");
    if (!name) continue;
    const entry: OdfTextStyle = {};
    const paraProps = firstChild(styleEl, "paragraph-properties");
    if (paraProps) {
      const align = getAttr(paraProps, "text-align")?.toLowerCase();
      if (align === "center" || align === "right" || align === "left" || align === "start" || align === "end") {
        entry.align = align === "start" ? "left" : align === "end" ? "right" : align;
      }
      if (getAttr(paraProps, "break-before") === "page") {
        entry.breakBeforePage = true;
      }
    }
    const textProps = firstChild(styleEl, "text-properties");
    if (textProps) {
      const weight = getAttr(textProps, "font-weight");
      if (weight === "bold" || weight === "700" || weight === "800" || weight === "900") {
        entry.bold = true;
      }
      const fontStyle = getAttr(textProps, "font-style");
      if (fontStyle === "italic" || fontStyle === "oblique") {
        entry.italic = true;
      }
      const fs = getAttr(textProps, "font-size");
      if (fs) {
        const pt = parseOdfLengthPt(fs, 11);
        if (pt >= 6 && pt <= 96) entry.sizePt = pt;
      }
      const col = parseHexColorRgb(getAttr(textProps, "color"));
      if (col) entry.color = col;
    }
    styles.set(name, entry);
  }
  return styles;
}

function buildRunsForOdfParagraph(
  pEl: XmlElementNode,
  stylesMap: Map<string, OdfTextStyle>,
  baseStyle: OdfTextStyle,
  entries: Map<string, Uint8Array>,
  rels: Map<string, string>,
  nextRelId: () => string,
  allTexts: string[],
  defaultHeadingSize?: number,
): VectorRun[] {
  const runs: VectorRun[] = [];
  const pushTextRun = (text: string, style: OdfTextStyle): void => {
    if (!text) return;
    allTexts.push(text);
    const bold = Boolean(style.bold || defaultHeadingSize);
    const italic = Boolean(style.italic);
    const sizePt = style.sizePt ?? defaultHeadingSize;
    const color = style.color ?? null;
    const prev = runs[runs.length - 1];
    if (
      prev &&
      !prev.imageRelId &&
      prev.bold === bold &&
      prev.italic === italic &&
      prev.sizePt === sizePt &&
      prev.color?.r === color?.r &&
      prev.color?.g === color?.g &&
      prev.color?.b === color?.b
    ) {
      prev.text += text;
    } else {
      runs.push({ text, bold, italic, sizePt, color });
    }
  };

  const stack: Array<{ item: XmlElementNode | string; inherited: OdfTextStyle }> = [
    { item: pEl, inherited: baseStyle },
  ];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (typeof frame.item === "string") {
      pushTextRun(frame.item, frame.inherited);
      continue;
    }
    const node = frame.item;
    const nodeStyleName = getAttr(node, "style-name");
    const nodeStyle = nodeStyleName
      ? { ...frame.inherited, ...stylesMap.get(nodeStyleName) }
      : frame.inherited;
    if (node !== pEl) {
      const ln = localName(node);
      if (ln === "frame" || ln === "image") {
        const imgEl = ln === "image" ? node : firstElementByLocalName(node, "image");
        const href = imgEl ? getAttr(imgEl, "href") : null;
        if (href) {
          const resolved = resolveZipMediaPath(href, entries);
          if (resolved) {
            const relId = nextRelId();
            rels.set(relId, resolved);
            runs.push({ text: "", bold: false, italic: false, imageRelId: relId });
          }
        }
        continue;
      }
      if (ln === "s") {
        pushTextRun(" ".repeat(parseRepeatCount(getAttr(node, "c"), 128)), nodeStyle);
        continue;
      }
      if (ln === "tab") {
        pushTextRun("  ", nodeStyle);
        continue;
      }
      if (ln === "line-break") {
        pushTextRun("\n", nodeStyle);
        continue;
      }
      if (ln !== "span" && ln !== "a") {
        pushTextRun(collectOdfInlineText(node), nodeStyle);
        continue;
      }
    }
    for (let idx = node.nodes.length - 1; idx >= 0; idx--) {
      stack.push({ item: node.nodes[idx], inherited: nodeStyle });
    }
  }
  if (runs.length === 0) {
    const raw = collectOdfInlineText(pEl);
    if (raw) {
      pushTextRun(raw, baseStyle);
    }
  }
  return runs;
}

export interface DocRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  sizePt?: number;
}

export interface DocBlock extends ExtractedBlock {
  rows?: string[][];
  runs?: DocRun[];
}

export type DocBlockInput =
  | ExtractedBlock
  | DocBlock
  | { type: "heading"; level?: number; text: string; runs?: DocRun[] }
  | { type: "paragraph" | "list-item" | "formula" | "figure" | "uncertain"; text: string; runs?: DocRun[] }
  | { type: "table"; rows?: string[][]; text?: string };

export function parseTableRows(block: DocBlockInput): string[][] {
  if (block.type !== "table") return [];
  if ("rows" in block && Array.isArray(block.rows)) return block.rows;
  const raw = block.text ?? "";
  return raw
    .split(/\r?\n/)
    .map((line) =>
      line.includes("\t")
        ? line.split("\t")
        : line.includes("|")
          ? line.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim())
          : [line],
    )
    .filter((r) => r.some((c) => c.trim().length > 0));
}

export function makeDocBlock(
  type: ExtractedBlock["type"],
  text: string,
  readingOrder: number,
  extra: { level?: number; rows?: string[][]; runs?: DocRun[] } = {},
): DocBlock {
  return {
    type,
    pageNumber: 1,
    readingOrder,
    text,
    ...(extra.level !== undefined ? { level: extra.level } : {}),
    ...(extra.rows !== undefined ? { rows: extra.rows } : {}),
    ...(extra.runs !== undefined ? { runs: extra.runs } : {}),
    source: "native",
  };
}

export function docBlocksToPlainText(blocks: DocBlockInput[]): string {
  return blocks
    .map((b) => (b.type === "table" ? parseTableRows(b).map((r) => r.join("\t")).join("\n") : b.text ?? ""))
    .filter(Boolean)
    .join("\n\n");
}

export function docBlocksToMarkdown(blocks: DocBlockInput[]): string {
  return blocks
    .map((b) => {
      if (b.type === "heading") return `${"#".repeat(Math.max(1, Math.min(6, b.level ?? 1)))} ${b.text}`;
      if (b.type === "list-item") return `- ${b.text}`;
      if (b.type === "table") {
        const rows = parseTableRows(b);
        if (rows.length === 0) return "";
        const escapeMdCell = (cell: string) =>
          cell.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
        const header = `| ${rows[0].map(escapeMdCell).join(" | ")} |`;
        const sep = `| ${rows[0].map(() => "---").join(" | ")} |`;
        const body = rows.slice(1).map((r) => `| ${r.map(escapeMdCell).join(" | ")} |`).join("\n");
        return body ? `${header}\n${sep}\n${body}` : `${header}\n${sep}`;
      }
      return b.type === "paragraph" || b.type === "formula" ? (b.text ?? "") : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

function renderHtmlRuns(runs: DocRun[] | undefined, fallbackText: string, skipHeadingBold = false): string {
  if (!runs || runs.length === 0) {
    return escapeHtml(fallbackText).replace(/\n/g, "<br>");
  }
  return runs
    .map((r) => {
      let html = escapeHtml(r.text).replace(/\n/g, "<br>");
      if (r.italic) html = `<em>${html}</em>`;
      if (r.bold && !skipHeadingBold) html = `<strong>${html}</strong>`;
      return html;
    })
    .join("");
}

export function docBlocksToHtmlBody(blocks: DocBlockInput[]): string {
  return blocks
    .map((b) => {
      const runs = "runs" in b ? b.runs : undefined;
      if (b.type === "heading") {
        const lvl = Math.max(1, Math.min(6, b.level ?? 1));
        return `<h${lvl}>${renderHtmlRuns(runs, b.text, true)}</h${lvl}>`;
      }
      if (b.type === "list-item") return `<li>${renderHtmlRuns(runs, b.text)}</li>`;
      if (b.type === "table") {
        const trs = parseTableRows(b)
          .map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join("")}</tr>`)
          .join("");
        return `<table>${trs}</table>`;
      }
      return b.type === "paragraph" ? `<p>${renderHtmlRuns(runs, b.text)}</p>` : "";
    })
    .filter(Boolean)
    .join("\n");
}

export interface ParsedOdtDocument {
  parsed: ParsedVectorFlowDocument;
  entries: Map<string, Uint8Array>;
  rels: Map<string, string>;
  blocks: DocBlock[];
  plainText: string;
  title?: string;
}

export async function parseOdt(input: File | Uint8Array): Promise<ParsedOdtDocument> {
  const entries = await readOfficeZip(input, "odt");
  const contentBytes = entries.get("content.xml");
  if (!contentBytes) {
    throw new Error("Invalid .odt archive: missing content.xml");
  }

  const contentDoc = parseXmlDoc(contentBytes);
  const autoStyles = firstElementByLocalName(contentDoc, "automatic-styles");
  const stylesMap = parseOdfStylesMap(autoStyles);

  const stylesBytes = entries.get("styles.xml");
  let pageWidthPt = 595.28;
  let pageHeightPt = 841.89;
  let marginTopPt = 56.7;
  let marginRightPt = 56.7;
  let marginBottomPt = 56.7;
  let marginLeftPt = 56.7;
  if (stylesBytes) {
    const stylesDoc = parseXmlDoc(stylesBytes);
    const namedStyles = firstElementByLocalName(stylesDoc, "styles");
    for (const [k, v] of parseOdfStylesMap(namedStyles)) {
      if (!stylesMap.has(k)) stylesMap.set(k, v);
    }
    const pageLayoutProps = firstElementByLocalName(stylesDoc, "page-layout-properties");
    if (pageLayoutProps) {
      pageWidthPt = Math.max(200, parseOdfLengthPt(getAttr(pageLayoutProps, "page-width"), pageWidthPt));
      pageHeightPt = Math.max(200, parseOdfLengthPt(getAttr(pageLayoutProps, "page-height"), pageHeightPt));
      marginTopPt = Math.max(24, parseOdfLengthPt(getAttr(pageLayoutProps, "margin-top"), marginTopPt));
      marginRightPt = Math.max(24, parseOdfLengthPt(getAttr(pageLayoutProps, "margin-right"), marginRightPt));
      marginBottomPt = Math.max(24, parseOdfLengthPt(getAttr(pageLayoutProps, "margin-bottom"), marginBottomPt));
      marginLeftPt = Math.max(24, parseOdfLengthPt(getAttr(pageLayoutProps, "margin-left"), marginLeftPt));
    }
  }

  let title: string | undefined;
  const metaBytes = entries.get("meta.xml");
  if (metaBytes) {
    const metaDoc = parseXmlDoc(metaBytes);
    const titleEl = firstElementByLocalName(metaDoc, "title");
    const t = titleEl?.textContent.trim();
    if (t) title = t;
  }

  const bodyEl = firstElementByLocalName(contentDoc, "body");
  const textRoot = (bodyEl ? firstChild(bodyEl, "text") : null) ?? firstElementByLocalName(contentDoc, "text");
  if (!textRoot) {
    throw new Error("Invalid .odt content.xml: missing office:text body");
  }

  const vectorBlocks: VectorFlowBlock[] = [];
  const extractedBlocks: DocBlock[] = [];
  const rels = new Map<string, string>();
  const allTexts: string[] = [];
  let relCounter = 1;
  const nextRelId = () => `rIdOdf${relCounter++}`;

  const walkFlow = (container: XmlElementNode, inList: boolean): void => {
    for (const child of childElements(container)) {
      const ln = localName(child);
      if (ln === "h" || ln === "p") {
        const styleName = getAttr(child, "style-name");
        const pStyle = styleName ? stylesMap.get(styleName) ?? {} : {};
        if (pStyle.breakBeforePage && vectorBlocks.length > 0) {
          vectorBlocks.push({ kind: "page-break" });
        }
        const outlineRaw = ln === "h" ? getAttr(child, "outline-level") : null;
        const headingLevel =
          ln === "h"
            ? Math.max(1, Math.min(3, Number.parseInt(outlineRaw || "1", 10) || 1))
            : undefined;
        const headingSize = headingLevel === 1 ? 18 : headingLevel === 2 ? 14 : headingLevel === 3 ? 12 : undefined;
        const runs = buildRunsForOdfParagraph(
          child,
          stylesMap,
          pStyle,
          entries,
          rels,
          nextRelId,
          allTexts,
          headingSize,
        );
        const text = runs.map((r) => r.text).join("").trim();
        if (runs.length > 0 || text.length > 0) {
          vectorBlocks.push({
            kind: "paragraph",
            runs,
            headingLevel,
            isBullet: inList,
            align: pStyle.align ?? "left",
          });
          if (text.length > 0) {
            const ord = extractedBlocks.length + 1;
            if (headingLevel) {
              extractedBlocks.push(
                makeDocBlock("heading", text, ord, {
                  level: (headingLevel === 1 ? 1 : headingLevel === 2 ? 2 : 3) as 1 | 2 | 3,
                }),
              );
            } else if (inList) {
              extractedBlocks.push(makeDocBlock("list-item", text, ord));
            } else {
              extractedBlocks.push(makeDocBlock("paragraph", text, ord));
            }
          }
        }
      } else if (ln === "list") {
        for (const item of childElements(child)) {
          if (localName(item) === "list-item") {
            walkFlow(item, true);
          }
        }
      } else if (ln === "table") {
        const rows: string[][] = [];
        const rawRows = collectOdfTableRows(child);
        for (const rowEl of rawRows) {
          const rowCells: string[] = [];
          let pendingEmptyCols = 0;
          for (const cellEl of childElements(rowEl)) {
            const cln = localName(cellEl);
            if (cln !== "table-cell" && cln !== "covered-table-cell") continue;
            const repeat = parseRepeatCount(getAttr(cellEl, "number-columns-repeated"), MAX_REPEATED_CELLS);
            const cellText = collectOdfInlineText(cellEl).replace(/\s+/g, " ").trim();
            if (!cellText) {
              pendingEmptyCols += repeat;
              continue;
            }
            while (pendingEmptyCols > 0 && rowCells.length < MAX_COLS_PER_ROW) {
              rowCells.push("");
              pendingEmptyCols--;
            }
            pendingEmptyCols = 0;
            for (let k = 0; k < repeat && rowCells.length < MAX_COLS_PER_ROW; k++) {
              rowCells.push(cellText);
            }
          }
          if (rowCells.length > 0) rows.push(rowCells);
        }
        if (rows.length > 0) {
          vectorBlocks.push({ kind: "table", rows });
          for (const r of rows) {
            allTexts.push(...r);
          }
          extractedBlocks.push(
            makeDocBlock("table", rows.map((r) => r.join("\t")).join("\n"), extractedBlocks.length + 1, { rows }),
          );
        }
      } else if (ln === "section") {
        walkFlow(child, inList);
      }
    }
  };

  walkFlow(textRoot, false);
  const plainText = docBlocksToPlainText(extractedBlocks);

  return {
    parsed: {
      pageWidthPt,
      pageHeightPt,
      marginTopPt,
      marginRightPt,
      marginBottomPt,
      marginLeftPt,
      blocks: vectorBlocks,
      allTexts,
    },
    entries,
    rels,
    blocks: extractedBlocks,
    plainText,
    title,
  };
}

function collectOdfTableRows(tableEl: XmlElementNode): XmlElementNode[] {
  const rows: XmlElementNode[] = [];
  for (const child of childElements(tableEl)) {
    const ln = localName(child);
    if (ln === "table-row") {
      rows.push(child);
    } else if (ln === "table-header-rows" || ln === "table-row-group" || ln === "table-rows") {
      rows.push(...collectOdfTableRows(child));
    }
  }
  return rows;
}
function buildOdfManifestXml(parts: { path: string; mediaType: string }[]): string {
  const rows = parts
    .map(
      (p) =>
        `  <manifest:file-entry manifest:full-path="${escapeXml(p.path)}" manifest:media-type="${escapeXml(p.mediaType)}"/>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">
${rows}
</manifest:manifest>`;
}

function buildOdfMetaXml(title?: string): string {
  const safeTitle = title ? `\n    <dc:title>${escapeXml(title)}</dc:title>` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" office:version="1.2">
  <office:meta>
    <meta:generator>CompressZ</meta:generator>${safeTitle}
  </office:meta>
</office:document-meta>`;
}

function encodeOdtTextWithLineBreaks(text: string): string {
  return text
    .split("\n")
    .map((part) => escapeXml(part))
    .join("<text:line-break/>");
}

function encodeOdtRunsXml(runs: DocRun[] | undefined, fallbackText: string, skipHeadingBold = false): string {
  if (!runs || runs.length === 0) {
    return encodeOdtTextWithLineBreaks(fallbackText);
  }
  return runs
    .map((r) => {
      const inner = encodeOdtTextWithLineBreaks(r.text);
      const useBold = Boolean(r.bold && !skipHeadingBold);
      const useItalic = Boolean(r.italic);
      if (useBold && useItalic) return `<text:span text:style-name="SpanBoldItalic">${inner}</text:span>`;
      if (useBold) return `<text:span text:style-name="SpanBold">${inner}</text:span>`;
      if (useItalic) return `<text:span text:style-name="SpanItalic">${inner}</text:span>`;
      return inner;
    })
    .join("");
}

export async function encodeOdtFromBlocks(
  pages: DocBlockInput[][],
  options: { title?: string } = {},
): Promise<Uint8Array> {
  const bodyParts: string[] = [];
  for (let p = 0; p < pages.length; p++) {
    if (p > 0) {
      bodyParts.push(`<text:p text:style-name="PageBreak"/>`);
    }
    for (const block of pages[p]) {
      const runs = "runs" in block ? block.runs : undefined;
      if (block.type === "heading") {
        const level = Math.max(1, Math.min(3, block.level ?? 1));
        bodyParts.push(
          `<text:h text:style-name="Heading${level}" text:outline-level="${level}">${encodeOdtRunsXml(runs, block.text, true)}</text:h>`,
        );
      } else if (block.type === "list-item") {
        const cleanRuns = runs
          ? runs.map((r, idx) =>
              idx === 0 ? { ...r, text: stripInvalidXml(r.text).replace(/^[-*•]\s*/, "") } : r,
            )
          : undefined;
        const clean = stripInvalidXml(block.text).replace(/^[-*•]\s*/, "");
        bodyParts.push(
          `<text:list><text:list-item><text:p>${encodeOdtRunsXml(cleanRuns, clean)}</text:p></text:list-item></text:list>`,
        );
      } else if (block.type === "table") {
        const rows = parseTableRows(block);
        const rowsXml = rows
          .map(
            (row) =>
              `<table:table-row>${row
                .map((cell) => `<table:table-cell><text:p>${escapeXml(cell)}</text:p></table:table-cell>`)
                .join("")}</table:table-row>`,
          )
          .join("");
        bodyParts.push(`<table:table>${rowsXml}</table:table>`);
      } else if (block.type === "paragraph" || block.type === "formula") {
        bodyParts.push(`<text:p>${encodeOdtRunsXml(runs, block.text)}</text:p>`);
      }
    }
  }

  if (bodyParts.length === 0) {
    bodyParts.push("<text:p></text:p>");
  }

  const contentXml = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" office:version="1.2">
  <office:automatic-styles>
    <style:style style:name="PageBreak" style:family="paragraph">
      <style:paragraph-properties fo:break-before="page"/>
    </style:style>
    <style:style style:name="SpanBold" style:family="text">
      <style:text-properties fo:font-weight="bold"/>
    </style:style>
    <style:style style:name="SpanItalic" style:family="text">
      <style:text-properties fo:font-style="italic"/>
    </style:style>
    <style:style style:name="SpanBoldItalic" style:family="text">
      <style:text-properties fo:font-weight="bold" fo:font-style="italic"/>
    </style:style>
    <style:style style:name="Heading1" style:family="paragraph">
      <style:text-properties fo:font-size="18pt" fo:font-weight="bold"/>
    </style:style>
    <style:style style:name="Heading2" style:family="paragraph">
      <style:text-properties fo:font-size="14pt" fo:font-weight="bold"/>
    </style:style>
    <style:style style:name="Heading3" style:family="paragraph">
      <style:text-properties fo:font-size="12pt" fo:font-weight="bold"/>
    </style:style>
  </office:automatic-styles>
  <office:body>
    <office:text>
      ${bodyParts.join("\n      ")}
    </office:text>
  </office:body>
</office:document-content>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" office:version="1.2">
  <office:automatic-styles>
    <style:page-layout style:name="pm1">
      <style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2cm" fo:margin-right="2cm"/>
    </style:page-layout>
  </office:automatic-styles>
  <office:master-styles>
    <style:master-page style:name="Standard" style:page-layout-name="pm1"/>
  </office:master-styles>
</office:document-styles>`;

  const manifestXml = buildOdfManifestXml([
    { path: "/", mediaType: MIME_ODT },
    { path: "content.xml", mediaType: "text/xml" },
    { path: "styles.xml", mediaType: "text/xml" },
    { path: "meta.xml", mediaType: "text/xml" },
  ]);

  const entries: ZipEntryIn[] = [
    { name: "mimetype", data: textEncoder.encode(MIME_ODT), store: true },
    { name: "META-INF/manifest.xml", data: textEncoder.encode(manifestXml) },
    { name: "meta.xml", data: textEncoder.encode(buildOdfMetaXml(options.title)) },
    { name: "styles.xml", data: textEncoder.encode(stylesXml) },
    { name: "content.xml", data: textEncoder.encode(contentXml) },
  ];
  return writeZip(entries);
}

export async function odtToPdf(input: File | Uint8Array, options: VectorPdfOptions = {}): Promise<Blob> {
  options.onProgress?.(10);
  const parsed = await parseOdt(input);
  options.onProgress?.(35);
  return renderFlowDocumentToVectorPdf(parsed.parsed, parsed.entries, parsed.rels, options);
}

export async function odtToText(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(20);
  const parsed = await parseOdt(input);
  onProgress?.(100);
  return new Blob([parsed.plainText], { type: "text/plain;charset=utf-8" });
}

export async function odtToHtml(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(20);
  const parsed = await parseOdt(input);
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(parsed.title ?? "Document")}</title></head><body>${docBlocksToHtmlBody(parsed.blocks)}</body></html>`;
  onProgress?.(100);
  return new Blob([html], { type: "text/html;charset=utf-8" });
}

export async function odtToMarkdown(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(20);
  const parsed = await parseOdt(input);
  const md = docBlocksToMarkdown(parsed.blocks);
  onProgress?.(100);
  return new Blob([md], { type: "text/markdown;charset=utf-8" });
}

export async function odtToDocx(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(20);
  const parsed = await parseOdt(input);
  onProgress?.(60);
  const pages = vectorFlowBlocksToExtracted(parsed.parsed.blocks);
  const docxBytes = await packageDocx(pages.length > 0 ? pages : [[]]);
  onProgress?.(100);
  return new Blob([new Uint8Array(docxBytes)], {
    type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
}

export function vectorFlowBlocksToExtracted(blocks: VectorFlowBlock[]): DocBlock[][] {
  const pages: DocBlock[][] = [[]];
  let order = 1;
  for (const b of blocks) {
    if (b.kind === "page-break") {
      pages.push([]);
      continue;
    }
    if (b.kind === "table" && b.rows) {
      pages[pages.length - 1].push(
        makeDocBlock("table", b.rows.map((r) => r.join("\t")).join("\n"), order++, { rows: b.rows }),
      );
      continue;
    }
    const textRuns: DocRun[] = (b.runs ?? [])
      .filter((r) => !r.imageRelId && r.text.length > 0)
      .map((r) => ({
        text: r.text,
        ...(r.bold ? { bold: true } : {}),
        ...(r.italic ? { italic: true } : {}),
        ...(r.sizePt !== undefined ? { sizePt: r.sizePt } : {}),
      }));
    const text = textRuns.map((r) => r.text).join("").trim();
    if (!text) continue;
    if (b.headingLevel) {
      pages[pages.length - 1].push(
        makeDocBlock("heading", text, order++, {
          level: (b.headingLevel <= 1 ? 1 : b.headingLevel === 2 ? 2 : 3) as 1 | 2 | 3,
          runs: textRuns,
        }),
      );
    } else if (b.isBullet) {
      pages[pages.length - 1].push(makeDocBlock("list-item", text, order++, { runs: textRuns }));
    } else {
      pages[pages.length - 1].push(makeDocBlock("paragraph", text, order++, { runs: textRuns }));
    }
  }
  return pages.filter((p) => p.length > 0);
}

export async function docxToOdt(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(15);
  const entries = await readOfficeZip(input, "docx");
  const parsed = parseDocxToBlocks(entries);
  onProgress?.(60);
  const pages = vectorFlowBlocksToExtracted(parsed.blocks);
  const odtBytes = await encodeOdtFromBlocks(pages.length > 0 ? pages : [[]]);
  onProgress?.(100);
  return new Blob([new Uint8Array(odtBytes)], { type: MIME_ODT });
}

export async function pdfToOdt(pdfInput: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  const pages = await extractPdfPageBlocks(pdfInput, onProgress);
  const odtBytes = await encodeOdtFromBlocks(pages);
  onProgress?.(100);
  return new Blob([new Uint8Array(odtBytes)], { type: MIME_ODT });
}

// ═══════════════════════════════════════════════════════════════════════════════
// ODS (OpenDocument Spreadsheet)
// ═══════════════════════════════════════════════════════════════════════════════

export type OdsCellType = "string" | "float";

export interface OdsSheet {
  name: string;
  grid: string[][];
  cellTypes?: OdsCellType[][];
}

function parsePositiveIntOrDefault(raw: string | null, fallback = 1): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return n;
}

export async function parseOds(input: File | Uint8Array): Promise<OdsSheet[]> {
  const entries = await readOfficeZip(input, "ods");
  const contentBytes = entries.get("content.xml");
  if (!contentBytes) {
    throw new Error("Invalid .ods archive: missing content.xml");
  }
  const doc = parseXmlDoc(contentBytes);
  const tables = elementsByLocalName(doc, "table");
  if (tables.length === 0) {
    throw new Error("No worksheet table found in .ods file.");
  }

  const sheets: OdsSheet[] = [];
  for (let sIdx = 0; sIdx < tables.length; sIdx++) {
    const tableEl = tables[sIdx];
    const name = getAttr(tableEl, "name") || `Sheet ${sIdx + 1}`;
    const grid: string[][] = [];
    let pendingEmptyRows = 0;

    for (const rowChild of collectOdfTableRows(tableEl)) {
      const rowValues: string[] = [];
      let pendingEmptyCols = 0;

      for (const cellEl of childElements(rowChild)) {
        const cln = localName(cellEl);
        if (cln !== "table-cell" && cln !== "covered-table-cell") continue;

        let val: string;
        const valueType = getAttr(cellEl, "value-type");
        if (valueType === "float" || valueType === "currency" || valueType === "percentage") {
          val = getAttr(cellEl, "value") ?? collectOdfInlineText(cellEl).trim();
        } else if (valueType === "boolean") {
          val = getAttr(cellEl, "boolean-value") ?? collectOdfInlineText(cellEl).trim();
        } else if (valueType === "date") {
          val = getAttr(cellEl, "date-value") ?? collectOdfInlineText(cellEl).trim();
        } else {
          const pNodes = childElements(cellEl, "p");
          if (pNodes.length > 0) {
            val = pNodes.map((p) => collectOdfInlineText(p)).join("\n").trim();
          } else {
            val = getAttr(cellEl, "string-value") ?? "";
          }
        }

        const repeatCols = parsePositiveIntOrDefault(
          getAttr(cellEl, "number-columns-repeated"),
          1,
        );
        if (!val) {
          pendingEmptyCols += repeatCols;
          continue;
        }
        if (rowValues.length + pendingEmptyCols + repeatCols > MAX_COLS_PER_ROW) {
          throw new Error(
            `ODS sheet "${name}" exceeds the ${MAX_COLS_PER_ROW}-column limit.`,
          );
        }
        while (pendingEmptyCols > 0) {
          rowValues.push("");
          pendingEmptyCols--;
        }
        for (let r = 0; r < repeatCols; r++) {
          rowValues.push(val);
        }
      }

      const repeatRows = parsePositiveIntOrDefault(
        getAttr(rowChild, "number-rows-repeated"),
        1,
      );
      if (rowValues.length === 0) {
        // Accumulate blank rows (both leading and mid-sheet gaps) and discard only if trailing.
        pendingEmptyRows += repeatRows;
        continue;
      }
      if (grid.length + pendingEmptyRows + repeatRows > MAX_ROWS_PER_SHEET) {
        throw new Error(
          `ODS sheet "${name}" exceeds the ${MAX_ROWS_PER_SHEET}-row limit.`,
        );
      }
      while (pendingEmptyRows > 0) {
        grid.push([]);
        pendingEmptyRows--;
      }
      for (let rr = 0; rr < repeatRows; rr++) {
        grid.push([...rowValues]);
      }
    }

    sheets.push({ name, grid });
  }
  return sheets;
}

export async function encodeOdsFromSheets(sheets: OdsSheet[]): Promise<Uint8Array> {
  const safeSheets = sheets.length > 0 ? sheets : [{ name: "Sheet1", grid: [[""]] }];
  const tablesXml = safeSheets
    .map((sheet) => {
      const rowsXml = sheet.grid
        .map((row, rIdx) => {
          const cellsXml = row
            .map((cell, cIdx) => {
              const explicitType = sheet.cellTypes?.[rIdx]?.[cIdx];
              const trimmed = cell.trim();
              const isStrictFloat =
                explicitType === "float" &&
                trimmed !== "" &&
                /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed) &&
                Number.isFinite(Number(trimmed));
              if (isStrictFloat) {
                return `<table:table-cell office:value-type="float" office:value="${escapeXml(trimmed)}"><text:p>${escapeXml(trimmed)}</text:p></table:table-cell>`;
              }
              return `<table:table-cell office:value-type="string"><text:p>${escapeXml(cell)}</text:p></table:table-cell>`;
            })
            .join("");
          return `<table:table-row>${cellsXml}</table:table-row>`;
        })
        .join("\n        ");
      return `<table:table table:name="${escapeXml(sheet.name)}">\n        ${rowsXml}\n      </table:table>`;
    })
    .join("\n      ");

  const contentXml = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" office:version="1.2">
  <office:body>
    <office:spreadsheet>
      ${tablesXml}
    </office:spreadsheet>
  </office:body>
</office:document-content>`;

  const manifestXml = buildOdfManifestXml([
    { path: "/", mediaType: MIME_ODS },
    { path: "content.xml", mediaType: "text/xml" },
    { path: "meta.xml", mediaType: "text/xml" },
  ]);

  return writeZip([
    { name: "mimetype", data: textEncoder.encode(MIME_ODS), store: true },
    { name: "META-INF/manifest.xml", data: textEncoder.encode(manifestXml) },
    { name: "meta.xml", data: textEncoder.encode(buildOdfMetaXml("Spreadsheet")) },
    { name: "content.xml", data: textEncoder.encode(contentXml) },
  ]);
}

export async function odsToPdf(input: File | Uint8Array, options: VectorPdfOptions = {}): Promise<Blob> {
  options.onProgress?.(15);
  const sheets = await parseOds(input);
  options.onProgress?.(45);
  return renderSheetsToVectorPdf(sheets, options);
}

export async function odsToCsv(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(20);
  const sheets = await parseOds(input);
  const merged: string[][] = [];
  for (let i = 0; i < sheets.length; i++) {
    if (sheets[i].grid.length === 0) continue;
    if (sheets.length > 1 && merged.length > 0) {
      merged.push([`--- ${sheets[i].name} ---`]);
    }
    merged.push(...sheets[i].grid);
  }
  onProgress?.(85);
  const csv = gridToCsv(merged);
  onProgress?.(100);
  return new Blob([csv], { type: "text/csv;charset=utf-8" });
}

export function parseCsvRows(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    if (inQuotes) {
      if (ch === '"' && csvText[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && csvText[i + 1] === "\n") i++;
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
  return rows;
}

export async function csvToOds(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(20);
  const raw = input instanceof Uint8Array ? input : new Uint8Array(await input.arrayBuffer());
  const grid = parseCsvRows(textDecoder.decode(raw));
  onProgress?.(65);
  const odsBytes = await encodeOdsFromSheets([{ name: "Sheet1", grid }]);
  onProgress?.(100);
  return new Blob([new Uint8Array(odsBytes)], { type: MIME_ODS });
}

export async function odsToXlsx(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(20);
  const sheets = await parseOds(input);
  onProgress?.(70);
  const xlsxBytes = await packageXlsxSheets(
    sheets.map((s) => ({ name: s.name, grid: s.grid })),
  );
  onProgress?.(100);
  return new Blob([new Uint8Array(xlsxBytes)], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
}

export async function xlsxToOds(file: File, onProgress?: (pct: number) => void): Promise<Blob> {
  const sheets = await extractWorksheetGrids(file, onProgress);
  const odsBytes = await encodeOdsFromSheets(
    sheets.map((s, idx) => ({
      name: s.name || `Sheet ${idx + 1}`,
      grid: s.grid,
      ...(s.cellTypes ? { cellTypes: s.cellTypes } : {}),
    })),
  );
  onProgress?.(100);
  return new Blob([new Uint8Array(odsBytes)], { type: MIME_ODS });
}

export async function pdfToOds(pdfInput: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  const bytes = pdfInput instanceof Uint8Array ? pdfInput : new Uint8Array(await pdfInput.arrayBuffer());
  onProgress?.(10);
  const pdfDoc = await openPdfDocument(bytes);
  const sheets: OdsSheet[] = [];
  try {
    const numPages = pdfDoc.numPages;
    for (let i = 1; i <= numPages; i++) {
      const page = await pdfDoc.getPage(i);
      const textContent = await page.getTextContent();
      const items = (textContent.items as Array<{ str?: string; transform?: number[]; width?: number; height?: number }>).map(
        (it) => ({
          str: it.str ?? "",
          x: it.transform?.[4] ?? 0,
          y: it.transform?.[5] ?? 0,
          w: it.width ?? 0,
          h: it.height ?? 0,
        }),
      );
      sheets.push({ name: `Page ${i}`, grid: clusterTextIntoGrid(items) });
      onProgress?.(Math.round(15 + (i / numPages) * 70));
    }
  } finally {
    if (pdfDoc && typeof pdfDoc.destroy === "function") {
      await pdfDoc.destroy().catch(() => {});
    }
  }
  const odsBytes = await encodeOdsFromSheets(sheets);
  onProgress?.(100);
  return new Blob([new Uint8Array(odsBytes)], { type: MIME_ODS });
}

// ═══════════════════════════════════════════════════════════════════════════════
// ODP (OpenDocument Presentation)
// ═══════════════════════════════════════════════════════════════════════════════

export interface ParsedOdpPresentation {
  slideWidthPt: number;
  slideHeightPt: number;
  slides: VectorSlide[];
  slideBlocks: DocBlock[][];
  allTexts: string[];
  entries: Map<string, Uint8Array>;
}

export async function parseOdp(input: File | Uint8Array): Promise<ParsedOdpPresentation> {
  const entries = await readOfficeZip(input, "odp");
  const contentBytes = entries.get("content.xml");
  if (!contentBytes) {
    throw new Error("Invalid .odp archive: missing content.xml");
  }
  const doc = parseXmlDoc(contentBytes);
  const autoStyles = firstElementByLocalName(doc, "automatic-styles");
  const stylesMap = parseOdfStylesMap(autoStyles);

  let slideWidthPt = 720;
  let slideHeightPt = 405;
  const stylesBytes = entries.get("styles.xml");
  if (stylesBytes) {
    const stylesDoc = parseXmlDoc(stylesBytes);
    const pageProps = firstElementByLocalName(stylesDoc, "page-layout-properties");
    if (pageProps) {
      slideWidthPt = Math.max(200, parseOdfLengthPt(getAttr(pageProps, "page-width"), slideWidthPt));
      slideHeightPt = Math.max(150, parseOdfLengthPt(getAttr(pageProps, "page-height"), slideHeightPt));
    }
  }

  const pages = elementsByLocalName(doc, "page");
  const slides: VectorSlide[] = [];
  const slideBlocks: DocBlock[][] = [];
  const allTexts: string[] = [];

  for (const pageEl of pages) {
    const shapes: VectorSlideShape[] = [];
    const blocks: DocBlock[] = [];
    const rels = new Map<string, string>();
    let imgCount = 1;

    for (const child of childElements(pageEl)) {
      const ln = localName(child);
      if (ln === "frame") {
        const xPt = parseOdfLengthPt(getAttr(child, "x"), 36);
        const yPt = parseOdfLengthPt(getAttr(child, "y"), 36);
        const wPt = Math.max(40, parseOdfLengthPt(getAttr(child, "width"), slideWidthPt - 72));
        const hPt = Math.max(24, parseOdfLengthPt(getAttr(child, "height"), 120));
        const presClass = getAttr(child, "presentation-class") ?? "";

        const imgEl = firstChild(child, "image");
        const href = imgEl ? getAttr(imgEl, "href") : null;
        if (href) {
          const resolved = resolveZipMediaPath(href, entries);
          if (resolved) {
            const relId = `rIdSlideImg${imgCount++}`;
            rels.set(relId, resolved);
            shapes.push({ xPt, yPt, wPt, hPt, paragraphs: [], imageRelId: relId });
            continue;
          }
        }

        const textBox = firstChild(child, "text-box");
        const paragraphs: VectorSlideShape["paragraphs"] = [];
        if (textBox) {
          for (const pEl of elementsByLocalName(textBox, "p")) {
            const txt = collectOdfInlineText(pEl).trim();
            if (!txt) continue;
            allTexts.push(txt);
            const pStyle = getAttr(pEl, "style-name")
              ? stylesMap.get(getAttr(pEl, "style-name")!) ?? {}
              : {};
            const isTitle = presClass === "title" || presClass === "subtitle";
            const sizePt = pStyle.sizePt ?? (presClass === "title" ? 26 : 14);
            paragraphs.push({
              text: txt,
              sizePt,
              bold: Boolean(pStyle.bold || presClass === "title"),
              italic: Boolean(pStyle.italic),
              color: pStyle.color ?? { r: 0.1, g: 0.12, b: 0.15 },
              align: pStyle.align ?? (isTitle ? "center" : "left"),
            });
            if (presClass === "title") {
              blocks.push(makeDocBlock("heading", txt, blocks.length + 1, { level: 1 }));
            } else {
              blocks.push(makeDocBlock("paragraph", txt, blocks.length + 1));
            }
          }
        }

        const tableEl = firstChild(child, "table");
        if (tableEl) {
          const tableRows: string[][] = [];
          for (const tr of collectOdfTableRows(tableEl)) {
            const rVals = childElements(tr)
              .filter((c) => localName(c) === "table-cell")
              .map((c) => collectOdfInlineText(c).trim());
            if (rVals.some(Boolean)) tableRows.push(rVals);
          }
          if (tableRows.length > 0) {
            shapes.push({ xPt, yPt, wPt, hPt, paragraphs: [], tableRows });
            blocks.push(
              makeDocBlock("table", tableRows.map((r) => r.join("\t")).join("\n"), blocks.length + 1, {
                rows: tableRows,
              }),
            );
            for (const row of tableRows) allTexts.push(...row);
            continue;
          }
        }

        if (paragraphs.length > 0) {
          shapes.push({ xPt, yPt, wPt, hPt, paragraphs });
        }
      }
    }
    slides.push({ bg: { r: 1, g: 1, b: 1 }, shapes, rels });
    slideBlocks.push(blocks);
  }

  return { slideWidthPt, slideHeightPt, slides, slideBlocks, allTexts, entries };
}

export async function encodeOdpFromSlides(
  slideBlocks: DocBlockInput[][],
  options: { title?: string } = {},
): Promise<Uint8Array> {
  const safeSlides = slideBlocks.length > 0 ? slideBlocks : [[]];
  const pagesXml = safeSlides
    .map((blocks, idx) => {
      const heading = blocks.find((b) => b.type === "heading");
      const titleText = heading ? heading.text : `Slide ${idx + 1}`;
      const bodyParas = blocks
        .filter((b) => b !== heading)
        .map((b) => {
          if (b.type === "table") {
            return parseTableRows(b).map((r) => `<text:p>${escapeXml(r.join(" | "))}</text:p>`).join("");
          }
          if (b.type === "heading" || b.type === "paragraph" || b.type === "list-item") {
            return `<text:p>${escapeXml(b.text)}</text:p>`;
          }
          return "";
        })
        .join("\n          ");

      return `<draw:page draw:name="page${idx + 1}" draw:master-page-name="Default">
        <draw:frame presentation:class="title" svg:x="1.5cm" svg:y="1.2cm" svg:width="25cm" svg:height="2.4cm">
          <draw:text-box><text:p text:style-name="SlideTitle">${escapeXml(titleText)}</text:p></draw:text-box>
        </draw:frame>
        <draw:frame presentation:class="outline" svg:x="1.5cm" svg:y="4cm" svg:width="25cm" svg:height="10.5cm">
          <draw:text-box>
            ${bodyParas || "<text:p></text:p>"}
          </draw:text-box>
        </draw:frame>
      </draw:page>`;
    })
    .join("\n      ");

  const contentXml = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" office:version="1.2">
  <office:automatic-styles>
    <style:style style:name="SlideTitle" style:family="paragraph">
      <style:text-properties fo:font-size="24pt" fo:font-weight="bold"/>
    </style:style>
  </office:automatic-styles>
  <office:body>
    <office:presentation>
      ${pagesXml}
    </office:presentation>
  </office:body>
</office:document-content>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" office:version="1.2">
  <office:automatic-styles>
    <style:page-layout style:name="PM0">
      <style:page-layout-properties fo:page-width="28cm" fo:page-height="15.75cm" style:print-orientation="landscape"/>
    </style:page-layout>
  </office:automatic-styles>
  <office:master-styles>
    <style:master-page style:name="Default" style:page-layout-name="PM0"/>
  </office:master-styles>
</office:document-styles>`;

  const manifestXml = buildOdfManifestXml([
    { path: "/", mediaType: MIME_ODP },
    { path: "content.xml", mediaType: "text/xml" },
    { path: "styles.xml", mediaType: "text/xml" },
    { path: "meta.xml", mediaType: "text/xml" },
  ]);

  return writeZip([
    { name: "mimetype", data: textEncoder.encode(MIME_ODP), store: true },
    { name: "META-INF/manifest.xml", data: textEncoder.encode(manifestXml) },
    { name: "meta.xml", data: textEncoder.encode(buildOdfMetaXml(options.title)) },
    { name: "styles.xml", data: textEncoder.encode(stylesXml) },
    { name: "content.xml", data: textEncoder.encode(contentXml) },
  ]);
}

export async function odpToPdf(input: File | Uint8Array, options: VectorPdfOptions = {}): Promise<Blob> {
  options.onProgress?.(15);
  const parsed = await parseOdp(input);
  options.onProgress?.(40);
  return renderSlidesToVectorPdf(parsed, parsed.entries, options);
}

export async function odpToText(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(20);
  const parsed = await parseOdp(input);
  const text = parsed.slideBlocks
    .map((blocks, idx) => {
      const body = docBlocksToPlainText(blocks);
      return `=== Slide ${idx + 1} ===\n${body}`;
    })
    .join("\n\n");
  onProgress?.(100);
  return new Blob([text], { type: "text/plain;charset=utf-8" });
}

export async function odpToPptx(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(20);
  const parsed = await parseOdp(input);
  onProgress?.(60);
  const pptxBytes = await packagePptx(parsed.slideBlocks);
  onProgress?.(100);
  return new Blob([new Uint8Array(pptxBytes)], {
    type: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  });
}

export async function pptxToOdp(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(15);
  const entries = await readOfficeZip(input, "pptx");
  const parsed = parsePptxSlides(entries);
  const slideBlocks: DocBlock[][] = parsed.slides.map((slide) => {
    const blocks: DocBlock[] = [];
    for (const sh of slide.shapes) {
      for (const p of sh.paragraphs) {
        if (!p.text.trim()) continue;
        if (p.sizePt >= 22 || (blocks.length === 0 && p.bold)) {
          blocks.push(makeDocBlock("heading", p.text, blocks.length + 1, { level: 1 }));
        } else {
          blocks.push(makeDocBlock("paragraph", p.text, blocks.length + 1));
        }
      }
      if (sh.tableRows && sh.tableRows.length > 0) {
        blocks.push(
          makeDocBlock("table", sh.tableRows.map((r) => r.join("\t")).join("\n"), blocks.length + 1, {
            rows: sh.tableRows,
          }),
        );
      }
    }
    return blocks;
  });
  onProgress?.(70);
  const odpBytes = await encodeOdpFromSlides(slideBlocks);
  onProgress?.(100);
  return new Blob([new Uint8Array(odpBytes)], { type: MIME_ODP });
}

export async function pdfToOdp(pdfInput: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  const pages = await extractPdfPageBlocks(pdfInput, onProgress);
  const odpBytes = await encodeOdpFromSlides(pages);
  onProgress?.(100);
  return new Blob([new Uint8Array(odpBytes)], { type: MIME_ODP });
}

export type OdfNoticeCallback = (warning: EngineWarning) => void;
