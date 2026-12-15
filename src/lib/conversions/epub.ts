/**
 * epub.ts — Pure-TypeScript EPUB e-book parser, builder, and cross-converter.
 *
 * Follows the EPUB OCF specification (`mimetype` stored uncompressed as entry #1,
 * `META-INF/container.xml`, OPF spine reading order, and bounded XHTML parsing).
 */

import { writeZip, type ZipEntryIn } from "../zip";
import type { EngineWarning } from "../types";
import { escapeXml, extractPdfPageBlocks } from "./common";
import {
  docBlocksToMarkdown,
  docBlocksToPlainText,
  parseOdt,
  parseTableRows,
  vectorFlowBlocksToExtracted,
  type DocBlockInput,
} from "./odf";
import {
  elementsByLocalName,
  firstElementByLocalName,
  localName,
  parseDocxToBlocks,
  parseXmlDoc,
  readOfficeZip,
  renderFlowDocumentToVectorPdf,
  type ParsedVectorFlowDocument,
  type VectorFlowBlock,
  type VectorPdfOptions,
  type XmlElementNode,
} from "./vectorOfficePdf";

export const MIME_EPUB = "application/epub+zip";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function resolveOpfRelativePath(opfDir: string, href: string): string | null {
  const pathOnly = href.split("#")[0].split("?")[0].trim();
  if (!pathOnly || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(pathOnly)) {
    return null;
  }
  let cleanHref: string;
  try {
    cleanHref = decodeURIComponent(pathOnly).replace(/\\/g, "/");
  } catch {
    return null;
  }
  const combined = opfDir ? `${opfDir}/${cleanHref}` : cleanHref;
  const segments = combined.split("/");
  const out: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0) out.pop();
    } else {
      out.push(seg);
    }
  }
  return out.join("/");
}

function collectSafeXhtmlText(el: XmlElementNode): string {
  const out: string[] = [];
  const stack: Array<{ nodes: Array<string | XmlElementNode>; idx: number }> = [
    { nodes: el.nodes, idx: 0 },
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
      const ln = localName(item).toLowerCase();
      if (ln === "script" || ln === "style" || ln === "head") continue;
      stack.push({ nodes: item.nodes, idx: 0 });
    }
  }
  return out.join("").replace(/\s+/g, " ").trim();
}

function getAttrCI(el: XmlElementNode, name: string): string | null {
  for (const [k, v] of Object.entries(el.attributes)) {
    if (k === name || k.toLowerCase() === name.toLowerCase()) return v;
  }
  return null;
}

export interface ParsedEpubChapter {
  href: string;
  blocks: VectorFlowBlock[];
}

export interface ParsedEpubDocument {
  title: string;
  parsed: ParsedVectorFlowDocument;
  entries: Map<string, Uint8Array>;
  rels: Map<string, string>;
  chapters: ParsedEpubChapter[];
  plainText: string;
  markdown: string;
  warnings: EngineWarning[];
}

function findTagEnd(markup: string, startAfterLt: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = startAfterLt; i < markup.length; i++) {
    const ch = markup[i];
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

function readTagName(rawTag: string): { isClosing: boolean; name: string; isSelfClosing: boolean } {
  const trimmed = rawTag.trim();
  const isClosing = trimmed.startsWith("/");
  const body = isClosing ? trimmed.slice(1).trimStart() : trimmed;
  let nameEnd = 0;
  while (nameEnd < body.length) {
    const code = body.charCodeAt(nameEnd);
    const isAsciiLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    const isDigitOrDash = (code >= 48 && code <= 57) || code === 45 || code === 58;
    if (!isAsciiLetter && !(nameEnd > 0 && isDigitOrDash)) break;
    nameEnd++;
  }
  return {
    isClosing,
    name: body.slice(0, nameEnd).toLowerCase(),
    isSelfClosing: !isClosing && trimmed.endsWith("/"),
  };
}

function findRawTextCloseEnd(markup: string, searchStart: number, targetTag: string): number {
  const lower = markup.toLowerCase();
  let pos = searchStart;
  while (pos < lower.length) {
    const closeIdx = lower.indexOf("</", pos);
    if (closeIdx < 0) return markup.length;
    let nameStart = closeIdx + 2;
    while (nameStart < lower.length && /\s/.test(lower[nameStart])) nameStart++;
    if (lower.startsWith(targetTag, nameStart)) {
      const afterName = nameStart + targetTag.length;
      const boundary = lower[afterName];
      if (boundary === ">" || boundary === "/" || (boundary !== undefined && /\s/.test(boundary))) {
        const gt = findTagEnd(markup, afterName);
        return gt >= 0 ? gt + 1 : markup.length;
      }
    }
    pos = closeIdx + 2;
  }
  return markup.length;
}

/**
 * Quote-aware HTML/XHTML text extractor that drops `<script>` / `<style>`
 * blocks (including whitespace/attribute variants such as `</script >`) and
 * markup tags without using regex HTML filters.
 */
export function stripMarkupToText(markup: string): string {
  const parts: string[] = [];
  let i = 0;
  while (i < markup.length) {
    const lt = markup.indexOf("<", i);
    if (lt < 0) {
      parts.push(markup.slice(i));
      break;
    }
    if (lt > i) parts.push(markup.slice(i, lt));

    if (markup.startsWith("<!--", lt)) {
      const commentEnd = markup.indexOf("-->", lt + 4);
      parts.push(" ");
      i = commentEnd >= 0 ? commentEnd + 3 : markup.length;
      continue;
    }

    const gt = findTagEnd(markup, lt + 1);
    if (gt < 0) {
      parts.push(" ");
      break;
    }

    const rawTag = markup.slice(lt + 1, gt);
    const { isClosing, name, isSelfClosing } = readTagName(rawTag);
    parts.push(" ");
    if (!isClosing && !isSelfClosing && (name === "script" || name === "style")) {
      i = findRawTextCloseEnd(markup, gt + 1, name);
    } else {
      i = gt + 1;
    }
  }
  return parts.join("").replace(/\s+/g, " ").trim();
}

function parseXhtmlChapterBlocks(
  rawBytes: Uint8Array,
  chapterDir: string,
  entries: Map<string, Uint8Array>,
  rels: Map<string, string>,
  nextRelId: () => string,
  allTexts: string[],
): VectorFlowBlock[] {
  const blocks: VectorFlowBlock[] = [];
  let text = textDecoder.decode(rawBytes);
  // Normalize common HTML entities that are undefined in XML 1.0 so parseXmlDoc stays clean.
  text = text
    .replace(/&nbsp;/g, "&#160;")
    .replace(/&mdash;/g, "&#8212;")
    .replace(/&ndash;/g, "&#8211;")
    .replace(/&hellip;/g, "&#8230;")
    .replace(/&rsquo;/g, "&#8217;")
    .replace(/&lsquo;/g, "&#8216;")
    .replace(/&rdquo;/g, "&#8221;")
    .replace(/&ldquo;/g, "&#8220;");

  const doc = parseXmlDoc(textEncoder.encode(text));
  const body = firstElementByLocalName(doc, "body");
  if (!body) {
    const fallback = stripMarkupToText(text);
    if (fallback) {
      allTexts.push(fallback);
      blocks.push({ kind: "paragraph", runs: [{ text: fallback, bold: false, italic: false }] });
    }
    return blocks;
  }

  const walk = (el: XmlElementNode, inList: boolean): void => {
    for (const child of el.children) {
      const ln = localName(child).toLowerCase();
      if (ln === "script" || ln === "style" || ln === "head") continue;

      if (ln === "h1" || ln === "h2" || ln === "h3" || ln === "h4" || ln === "h5" || ln === "h6") {
        const headingLevel = ln === "h1" ? 1 : ln === "h2" ? 2 : 3;
        const sizePt = headingLevel === 1 ? 18 : headingLevel === 2 ? 14 : 12;
        const t = collectSafeXhtmlText(child);
        if (t) {
          allTexts.push(t);
          blocks.push({
            kind: "paragraph",
            headingLevel,
            runs: [{ text: t, bold: true, italic: false, sizePt }],
          });
        }
      } else if (ln === "p" || ln === "blockquote" || ln === "pre") {
        for (const img of elementsByLocalName(child, "img")) {
          const src = getAttrCI(img, "src");
          if (!src) continue;
          const imgPath = resolveOpfRelativePath(chapterDir, src);
          if (imgPath && entries.has(imgPath)) {
            const rId = nextRelId();
            rels.set(rId, imgPath);
            blocks.push({ kind: "paragraph", runs: [{ text: "", bold: false, italic: false, imageRelId: rId }] });
          }
        }
        const t = collectSafeXhtmlText(child);
        if (t) {
          allTexts.push(t);
          blocks.push({
            kind: "paragraph",
            runs: [{ text: t, bold: false, italic: ln === "blockquote" }],
          });
        }
      } else if (ln === "ul" || ln === "ol") {
        walk(child, true);
      } else if (ln === "li") {
        const t = collectSafeXhtmlText(child);
        if (t) {
          allTexts.push(t);
          blocks.push({
            kind: "paragraph",
            isBullet: true,
            runs: [{ text: t, bold: false, italic: false }],
          });
        }
      } else if (ln === "table") {
        const rows: string[][] = [];
        for (const tr of elementsByLocalName(child, "tr")) {
          const row = tr.children
            .filter((c) => {
              const cl = localName(c).toLowerCase();
              return cl === "td" || cl === "th";
            })
            .map((c) => collectSafeXhtmlText(c));
          if (row.length > 0) rows.push(row);
        }
        if (rows.length > 0) {
          blocks.push({ kind: "table", rows });
          for (const r of rows) allTexts.push(...r);
        }
      } else if (ln === "img") {
        const src = getAttrCI(child, "src");
        if (src) {
          const imgPath = resolveOpfRelativePath(chapterDir, src);
          if (imgPath && entries.has(imgPath)) {
            const rId = nextRelId();
            rels.set(rId, imgPath);
            blocks.push({ kind: "paragraph", runs: [{ text: "", bold: false, italic: false, imageRelId: rId }] });
          }
        }
      } else {
        walk(child, inList);
      }
    }
  };

  walk(body, false);
  if (blocks.length === 0) {
    const rawBodyText = collectSafeXhtmlText(body);
    if (rawBodyText) {
      allTexts.push(rawBodyText);
      blocks.push({ kind: "paragraph", runs: [{ text: rawBodyText, bold: false, italic: false }] });
    }
  }
  return blocks;
}

export async function parseEpub(input: File | Uint8Array): Promise<ParsedEpubDocument> {
  const entries = await readOfficeZip(input, "epub");
  const containerBytes = entries.get("META-INF/container.xml");
  let opfPath = "content.opf";
  if (containerBytes) {
    const containerDoc = parseXmlDoc(containerBytes);
    const rootfile = firstElementByLocalName(containerDoc, "rootfile");
    const fp = rootfile ? getAttrCI(rootfile, "full-path") : null;
    if (fp) opfPath = fp.replace(/^\/+/, "");
  } else {
    for (const key of entries.keys()) {
      if (key.toLowerCase().endsWith(".opf")) {
        opfPath = key;
        break;
      }
    }
  }

  const opfBytes = entries.get(opfPath);
  if (!opfBytes) {
    throw new Error("Invalid .epub archive: missing OPF package descriptor.");
  }

  const opfDir = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/")) : "";
  const opfDoc = parseXmlDoc(opfBytes);
  const titleEl = firstElementByLocalName(opfDoc, "title");
  const title = titleEl?.textContent.trim() || "Untitled Book";

  const manifestById = new Map<string, { href: string | null; rawHref: string; mediaType: string }>();
  for (const item of elementsByLocalName(opfDoc, "item")) {
    const id = getAttrCI(item, "id");
    const href = getAttrCI(item, "href");
    const mediaType = getAttrCI(item, "media-type") ?? "";
    if (id && href) {
      manifestById.set(id, {
        href: resolveOpfRelativePath(opfDir, href),
        rawHref: href,
        mediaType,
      });
    }
  }

  const spineHrefs: string[] = [];
  const nonLinearIds = new Set<string>();
  const nonLinearHrefs = new Set<string>();
  const missingSpineEntries: string[] = [];
  const itemrefs = elementsByLocalName(opfDoc, "itemref");
  for (const itemref of itemrefs) {
    const idref = getAttrCI(itemref, "idref");
    const linear = getAttrCI(itemref, "linear")?.trim().toLowerCase();
    const target = idref ? manifestById.get(idref) : undefined;
    if (linear === "no") {
      if (idref) nonLinearIds.add(idref);
      if (target?.href) nonLinearHrefs.add(target.href);
      continue;
    }
    if (!target || !target.href) {
      missingSpineEntries.push(target?.rawHref ?? idref ?? "(missing idref)");
      continue;
    }
    spineHrefs.push(target.href);
  }
  if (itemrefs.length === 0) {
    for (const [id, entry] of manifestById.entries()) {
      if (!entry.href || nonLinearIds.has(id) || nonLinearHrefs.has(entry.href)) continue;
      if (/\.x?html?$/i.test(entry.href) || entry.mediaType.includes("html")) {
        spineHrefs.push(entry.href);
      }
    }
  }

  const rels = new Map<string, string>();
  const allTexts: string[] = [title];
  let relIdx = 1;
  const nextRelId = () => `rIdEpub${relIdx++}`;

  const chapters: ParsedEpubChapter[] = [];
  const combinedBlocks: VectorFlowBlock[] = [];
  for (let i = 0; i < spineHrefs.length; i++) {
    const href = spineHrefs[i];
    const chBytes = entries.get(href);
    if (!chBytes) {
      missingSpineEntries.push(href);
      continue;
    }
    const chDir = href.includes("/") ? href.slice(0, href.lastIndexOf("/")) : "";
    const blocks = parseXhtmlChapterBlocks(chBytes, chDir, entries, rels, nextRelId, allTexts);
    if (blocks.length > 0) {
      if (combinedBlocks.length > 0) combinedBlocks.push({ kind: "page-break" });
      combinedBlocks.push(...blocks);
      chapters.push({ href, blocks });
    }
  }

  if (chapters.length === 0) {
    throw new Error("Invalid or empty .epub archive: no readable chapters found.");
  }

  const warnings: EngineWarning[] =
    missingSpineEntries.length > 0
      ? [
          {
            code: "epub-missing-chapters",
            engine: "epub",
            severity: "warn",
            message: `EPUB conversion skipped ${missingSpineEntries.length} missing or unreadable spine ${missingSpineEntries.length === 1 ? "entry" : "entries"}.`,
            detail: missingSpineEntries.join(", "),
          },
        ]
      : [];

  const extracted = vectorFlowBlocksToExtracted(combinedBlocks).flat();
  const plainText = docBlocksToPlainText(extracted);
  const markdown = docBlocksToMarkdown(extracted);

  return {
    title,
    parsed: {
      pageWidthPt: 432, // 6x9 e-reader page aspect ratio
      pageHeightPt: 648,
      marginTopPt: 40,
      marginRightPt: 36,
      marginBottomPt: 40,
      marginLeftPt: 36,
      blocks: combinedBlocks,
      allTexts,
    },
    entries,
    rels,
    chapters,
    plainText,
    markdown,
    warnings,
  };
}

export interface EncodeEpubOptions {
  identifier?: string;
  modifiedAt?: Date | string;
}

function generateEpubUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `urn:uuid:${crypto.randomUUID()}`;
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function encodeEpubFromPages(
  title: string,
  pages: DocBlockInput[][],
  options: EncodeEpubOptions = {},
): Promise<Uint8Array> {
  const safeTitle = title.trim() || "Document";
  const safePages = pages.length > 0 ? pages : [[]];
  const uid = options.identifier?.trim() || generateEpubUuid();
  const modifiedDate =
    options.modifiedAt instanceof Date
      ? options.modifiedAt
      : options.modifiedAt
        ? new Date(options.modifiedAt)
        : new Date();
  const modifiedIso = (Number.isNaN(modifiedDate.getTime()) ? new Date() : modifiedDate)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
  const chapterEntries: ZipEntryIn[] = [];
  const manifestItems: string[] = [];
  const spineItems: string[] = [];
  const navLinks: string[] = [];

  for (let i = 0; i < safePages.length; i++) {
    const chId = `ch${i + 1}`;
    const filename = `${chId}.xhtml`;
    const bodyHtml = safePages[i]
      .map((b) => {
        if (b.type === "heading") {
          const lvl = Math.max(1, Math.min(6, b.level ?? 1));
          return `    <h${lvl}>${escapeXml(b.text)}</h${lvl}>`;
        }
        if (b.type === "list-item") return `    <ul><li>${escapeXml(b.text.replace(/^[-*•]\s*/, ""))}</li></ul>`;
        if (b.type === "table") {
          const rows = parseTableRows(b)
            .map((r) => `<tr>${r.map((c) => `<td>${escapeXml(c)}</td>`).join("")}</tr>`)
            .join("");
          return `    <table>${rows}</table>`;
        }
        return b.type === "paragraph" ? `    <p>${escapeXml(b.text)}</p>` : "";
      })
      .join("\n");

    const chapterXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en">
  <head><title>${escapeXml(safeTitle)} - Section ${i + 1}</title></head>
  <body>
${bodyHtml || "    <p></p>"}
  </body>
</html>`;
    chapterEntries.push({ name: `OEBPS/${filename}`, data: textEncoder.encode(chapterXhtml) });
    manifestItems.push(`    <item id="${chId}" href="${filename}" media-type="application/xhtml+xml"/>`);
    spineItems.push(`    <itemref idref="${chId}"/>`);
    const labelHeading = safePages[i].find((b) => b.type === "heading");
    const label = labelHeading && labelHeading.type === "heading" ? labelHeading.text : `Section ${i + 1}`;
    navLinks.push(`        <li><a href="${filename}">${escapeXml(label)}</a></li>`);
  }

  const navXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="en">
  <head><title>${escapeXml(safeTitle)}</title></head>
  <body>
    <nav epub:type="toc" id="toc">
      <h1>Contents</h1>
      <ol>
${navLinks.join("\n")}
      </ol>
    </nav>
  </body>
</html>`;

  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

  const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="BookId" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/">
    <dc:identifier id="BookId">${escapeXml(uid)}</dc:identifier>
    <dc:title>${escapeXml(safeTitle)}</dc:title>
    <dc:language>en</dc:language>
    <meta property="dcterms:modified">${escapeXml(modifiedIso)}</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
${manifestItems.join("\n")}
  </manifest>
  <spine>
${spineItems.join("\n")}
  </spine>
</package>`;

  return writeZip([
    { name: "mimetype", data: textEncoder.encode(MIME_EPUB), store: true },
    { name: "META-INF/container.xml", data: textEncoder.encode(containerXml) },
    { name: "OEBPS/content.opf", data: textEncoder.encode(contentOpf) },
    { name: "OEBPS/nav.xhtml", data: textEncoder.encode(navXhtml) },
    ...chapterEntries,
  ]);
}

export async function epubToPdf(input: File | Uint8Array, options: VectorPdfOptions = {}): Promise<Blob> {
  options.onProgress?.(15);
  const parsed = await parseEpub(input);
  for (const w of parsed.warnings) {
    options.onWarning?.(w);
  }
  options.onProgress?.(45);
  return renderFlowDocumentToVectorPdf(parsed.parsed, parsed.entries, parsed.rels, options);
}

export async function epubToText(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(20);
  const parsed = await parseEpub(input);
  onProgress?.(100);
  return new Blob([parsed.plainText], { type: "text/plain;charset=utf-8" });
}

export async function epubToMarkdown(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(20);
  const parsed = await parseEpub(input);
  onProgress?.(100);
  return new Blob([parsed.markdown], { type: "text/markdown;charset=utf-8" });
}

export async function docxToEpub(input: File | Uint8Array, title = "Document", onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(20);
  const entries = await readOfficeZip(input, "docx");
  const parsed = parseDocxToBlocks(entries);
  onProgress?.(65);
  const bytes = await encodeEpubFromPages(title, vectorFlowBlocksToExtracted(parsed.blocks));
  onProgress?.(100);
  return new Blob([new Uint8Array(bytes)], { type: MIME_EPUB });
}

export async function odtToEpub(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(20);
  const parsed = await parseOdt(input);
  onProgress?.(65);
  const pages = vectorFlowBlocksToExtracted(parsed.parsed.blocks);
  const bytes = await encodeEpubFromPages(parsed.title ?? "Document", pages.length > 0 ? pages : [[]]);
  onProgress?.(100);
  return new Blob([new Uint8Array(bytes)], { type: MIME_EPUB });
}

export async function pdfToEpub(pdfInput: File | Uint8Array, title = "Document", onProgress?: (pct: number) => void): Promise<Blob> {
  const pages = await extractPdfPageBlocks(pdfInput, onProgress);
  const bytes = await encodeEpubFromPages(title, pages);
  onProgress?.(100);
  return new Blob([new Uint8Array(bytes)], { type: MIME_EPUB });
}
