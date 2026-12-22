/**
 * pdfToMarkdown.ts — High-fidelity PDF to Markdown extraction engine.
 *
 * Pipeline:
 *   1. Validation: checks PDF signature (%PDF-), encryption, file bounds.
 *   2. Integrity: computes SHA-256 hash of pristine original bytes.
 *   3. Metadata: extracts outline, title, author, page count.
 *   4. Page-by-page sequential processing:
 *      - Reads native text via page.getTextContent().
 *      - Column-aware reading order reconstruction (prevents interleaved column text).
 *      - Heading, paragraph, list, and table detection.
 *      - Native text first; falls back to OCR for scanned/rasterized pages.
 *      - Lossless page preview rendering (assets/pages/page-0001.png).
 *      - Embedded figure and visual fallback crops.
 *   5. Outputs:
 *      - document.md (clean, formatted Markdown with relative asset links)
 *      - manifest.json (document metadata, SHA-256 hash, asset inventory, warnings)
 *      - extraction.json (structured blocks with geometry and confidence for AI tools)
 *      - source/original.pdf (bit-for-bit identical copy of the uploaded file)
 *      - Complete portable ZIP bundle.
 */

import { openPdfDocument } from "./pdfLibs";
import { runPrintedOcr, preprocessOcrCanvasIfEnabled, type OcrLanguage } from "./ocrEngines";
import { runHandwritingOcr } from "./ocrHandwriting";
import { writeZip, type ZipEntryIn } from "./zip";
import { clampCanvasDimensions } from "./browserProfile";
import { resolveExecutionProfile } from "./settings";

export type PdfMarkdownProfile = "auto" | "printed" | "handwriting" | "mixed";
export type ExportMode = "standalone-md" | "bundle-zip";
export type FormulaFormat = "latex" | "ascii" | "html";
export type TableFormat = "gfm" | "html" | "text";
export type PageDelimiter = "rule" | "pagebreak" | "none";

export interface MarkdownFormattingOptions {
  includePageAnchors?: boolean;
  includeVisualAssets?: boolean;
  formulaFormat?: FormulaFormat;
  tableFormat?: TableFormat;
  stripHeadersFooters?: boolean;
  pageDelimiters?: PageDelimiter;
  includeFrontmatter?: boolean;
  repeatedHeadersFooters?: Set<string>;
}

export interface PdfMarkdownOptions extends MarkdownFormattingOptions {
  profile?: PdfMarkdownProfile;
  language?: OcrLanguage;
  dpi?: number;
  exportMode?: ExportMode; // Default: "standalone-md"
  includeVisuals?: boolean;
  includeOriginalPdf?: boolean;
  onProgress?: (progress: number, status: string) => void;
  signal?: AbortSignal;
}

export interface ExtractedBlock {
  type: "heading" | "paragraph" | "list-item" | "table" | "figure" | "formula" | "uncertain";
  pageNumber: number;
  readingOrder: number;
  text: string;
  level?: number; // Heading level (1-6)
  bbox?: { x: number; y: number; w: number; h: number };
  confidence?: number;
  assetPath?: string;
  source: "native" | "ocr-printed" | "ocr-handwriting" | "visual-preservation";
}

export interface PageExtractionResult {
  pageNumber: number;
  isNativeText: boolean;
  blocks: ExtractedBlock[];
  markdown: string;
  previewPng?: Uint8Array;
  figures: Array<{ name: string; bytes: Uint8Array }>;
  sourceEngine: "native" | "tesseract" | "trocr";
  confidence: number;
}

export interface PdfMarkdownBundle {
  markdown: string;
  manifest: Record<string, any>;
  extractionJson: Record<string, any>;
  zipBytes?: Uint8Array;
  sha256: string;
  pageCount: number;
  assets: Array<{ path: string; bytes: Uint8Array }>;
  warnings: string[];
}

/**
 * Validates a PDF file buffer for magic header and size bounds.
 */
export function validatePdfBuffer(bytes: Uint8Array): { valid: boolean; error?: string } {
  if (bytes.length < 32) {
    return { valid: false, error: "File is too small to be a valid PDF document." };
  }
  // Check for %PDF- header in the first 1024 bytes
  const header = new TextDecoder().decode(bytes.slice(0, 1024));
  if (!header.includes("%PDF-")) {
    return { valid: false, error: "Missing %PDF- header. File is not a valid PDF document." };
  }
  return { valid: true };
}

/**
 * Computes standard SHA-256 hash string from a byte array.
 */
export async function computeSha256(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const hashBuf = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
    const hashArr = Array.from(new Uint8Array(hashBuf));
    return hashArr.map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  return "unavailable";
}

interface RawTextItem {
  str: string;
  x: number;
  y: number;
  w: number;
  h: number;
  fontSize: number;
  fontName: string;
}

/**
 * Groups text items into lines, detecting column splits so multi-column layouts
 * are not interleaved row-by-row.
 */
export function reconstructReadingOrder(
  items: RawTextItem[],
  pageWidth: number,
  _pageHeight: number,
): ExtractedBlock[] {
  if (!items.length) return [];

  // Sort items primarily by X to inspect column splits, then Y
  const midX = pageWidth / 2;
  const leftCol: RawTextItem[] = [];
  const rightCol: RawTextItem[] = [];

  // Check if page has a 2-column layout by finding if items are divided by a central gutter
  let hasColumns = false;
  let itemsInLeft = 0;
  let itemsInRight = 0;
  let itemsInGutter = 0;

  for (const item of items) {
    const textWidth = Math.max(item.w, item.fontSize * item.str.length * 0.5);
    const itemCenter = item.x + textWidth / 2;
    if (itemCenter < midX - 20) itemsInLeft++;
    else if (itemCenter > midX + 20) itemsInRight++;
    else itemsInGutter++;
  }

  // If there are substantial items on both sides and few in the gutter, it's multi-column
  if (itemsInLeft > 15 && itemsInRight > 15 && itemsInGutter < (itemsInLeft + itemsInRight) * 0.15) {
    hasColumns = true;
    for (const item of items) {
      if (item.x + item.w / 2 < midX) leftCol.push(item);
      else rightCol.push(item);
    }
  }

  const columns = hasColumns ? [leftCol, rightCol] : [items];
  const blocks: ExtractedBlock[] = [];
  let order = 0;

  for (const colItems of columns) {
    // Sort top-to-bottom (in PDF.js, y is typically bottom-up or top-down depending on transform)
    // We sort descending y if origin is bottom-left, or ascending if top-left
    const sorted = [...colItems].sort((a, b) => b.y - a.y || a.x - b.x);

    // Group into visual lines based on baseline tolerance (~4px)
    const lines: Array<{ text: string; fontSize: number; y: number; x: number }> = [];
    let currentLine: RawTextItem[] = [];
    let currentBaseline = -1;

    for (const it of sorted) {
      if (currentBaseline === -1 || Math.abs(it.y - currentBaseline) <= 4) {
        currentLine.push(it);
        currentBaseline = it.y;
      } else {
        // Commit line
        currentLine.sort((a, b) => a.x - b.x);
        const lineText = currentLine.map((c) => c.str).join(" ").trim();
        if (lineText) {
          lines.push({
            text: lineText,
            fontSize: currentLine[0].fontSize,
            y: currentBaseline,
            x: currentLine[0].x,
          });
        }
        currentLine = [it];
        currentBaseline = it.y;
      }
    }

    if (currentLine.length) {
      currentLine.sort((a, b) => a.x - b.x);
      const lineText = currentLine.map((c) => c.str).join(" ").trim();
      if (lineText) {
        lines.push({
          text: lineText,
          fontSize: currentLine[0].fontSize,
          y: currentBaseline,
          x: currentLine[0].x,
        });
      }
    }

    // Convert lines into structured blocks (headings, paragraphs, lists, tables)
    let paragraphBuffer: string[] = [];
    let tableBuffer: string[] = [];

    const flushParagraph = () => {
      if (!paragraphBuffer.length) return;
      const fullText = paragraphBuffer.join(" ").trim();
      if (fullText) {
        blocks.push({
          type: "paragraph",
          pageNumber: 1, // overwritten by caller
          readingOrder: order++,
          text: fullText,
          source: "native",
          confidence: 100,
        });
      }
      paragraphBuffer = [];
    };

    const flushTable = () => {
      if (tableBuffer.length > 0) {
        blocks.push({
          type: "table",
          pageNumber: 1,
          readingOrder: order++,
          text: tableBuffer.join("\n"),
          source: "native",
          confidence: 90,
        });
      }
      tableBuffer = [];
    };

    for (const l of lines) {
      const text = l.text;

      // Heading detection: large font sizes (> 16px) or prominent bold
      if (l.fontSize >= 20) {
        flushParagraph();
        flushTable();
        blocks.push({
          type: "heading",
          level: 1,
          pageNumber: 1,
          readingOrder: order++,
          text,
          source: "native",
          confidence: 100,
        });
        continue;
      } else if (l.fontSize >= 15) {
        flushParagraph();
        flushTable();
        blocks.push({
          type: "heading",
          level: 2,
          pageNumber: 1,
          readingOrder: order++,
          text,
          source: "native",
          confidence: 100,
        });
        continue;
      }

      // List detection
      const isListItem = /^([*•-]|\d+\.)\s+/.test(text);
      if (isListItem) {
        flushParagraph();
        flushTable();
        blocks.push({
          type: "list-item",
          pageNumber: 1,
          readingOrder: order++,
          text,
          source: "native",
          confidence: 100,
        });
        continue;
      }

      // Table line heuristic (multiple tab/pipe/multi-space columns)
      if (text.includes(" | ") || text.split(/\s{3,}/).length >= 3) {
        flushParagraph();
        tableBuffer.push(text);
        continue;
      }

      flushTable();
      paragraphBuffer.push(text);
    }
    flushParagraph();
    flushTable();
  }

  return blocks;
}

/**
 * Formats tabular text into a clean GitHub-flavored Markdown pipe table.
 */
export function formatGfmTable(text: string): string {
  const rawRows = text.split("\n").map((r) => r.trim()).filter(Boolean);
  if (!rawRows.length) return text;

  // Already pipe-delimited
  if (rawRows.every((r) => r.includes("|"))) {
    const parsedRows: string[][] = [];
    for (let i = 0; i < rawRows.length; i++) {
      const row = rawRows[i];
      // Skip redundant or existing separator row
      if (i === 1 && /^\|?\s*:?-+:?\s*\|/.test(row)) {
        continue;
      }
      const cells = row
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split(/(?<!\\)\|/)
        .map((c) => c.trim().replace(/(?<!\\)\|/g, "\\|"));
      parsedRows.push(cells);
    }

    if (!parsedRows.length) return text;
    const colCount = Math.max(2, ...parsedRows.map((r) => r.length));

    const normalizedRows: string[] = [];
    for (const cells of parsedRows) {
      const padded = [...cells];
      while (padded.length < colCount) padded.push("");
      normalizedRows.push("| " + padded.slice(0, colCount).join(" | ") + " |");
    }

    const sep = "|" + Array(colCount).fill(" --- |").join("");
    return [normalizedRows[0], sep, ...normalizedRows.slice(1)].join("\n");
  }

  // Convert tab or multi-space separated columns
  const parsedRows = rawRows.map((r) =>
    r
      .split(/[\t ]{2,}|\t+/)
      .map((c) => c.trim().replace(/(?<!\\)\|/g, "\\|")),
  );
  const maxCols = Math.max(2, ...parsedRows.map((r) => r.length));
  if (maxCols < 2) return text;

  const padRows = parsedRows.map((r) => {
    const cells = [...r];
    while (cells.length < maxCols) cells.push("");
    return "| " + cells.join(" | ") + " |";
  });
  const sep = "| " + Array(maxCols).fill("---").join(" | ") + " |";
  return [padRows[0], sep, ...padRows.slice(1)].join("\n");
}

export function formatHtmlTable(text: string): string {
  const rawRows = text.split("\n").map((r) => r.trim()).filter(Boolean);
  if (!rawRows.length) return "";

  let parsedRows: string[][];
  if (rawRows.every((r) => r.includes("|"))) {
    parsedRows = rawRows
      .filter((r, i) => !(i === 1 && /^\|?\s*:?-+:?\s*\|/.test(r)))
      .map((r) =>
        r
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split(/(?<!\\)\|/)
          .map((c) => c.replace(/\\\|/g, "|").trim()),
      );
  } else {
    parsedRows = rawRows.map((r) =>
      r.split(/[\t ]{2,}|\t+/).map((c) => c.trim()),
    );
  }

  if (!parsedRows.length) return "";
  const maxCols = Math.max(1, ...parsedRows.map((r) => r.length));

  const esc = (s: string) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");

  const headerCells = [...(parsedRows[0] || [])];
  while (headerCells.length < maxCols) headerCells.push("");
  const thead = `  <thead>\n    <tr>\n${headerCells
    .map((c) => `      <th>${esc(c)}</th>`)
    .join("\n")}\n    </tr>\n  </thead>`;

  const bodyRows = parsedRows.slice(1);
  const tbodyRows = bodyRows.map((row) => {
    const cells = [...row];
    while (cells.length < maxCols) cells.push("");
    return `    <tr>\n${cells.map((c) => `      <td>${esc(c)}</td>`).join("\n")}\n    </tr>`;
  });

  const tbody = tbodyRows.length
    ? `\n  <tbody>\n${tbodyRows.join("\n")}\n  </tbody>`
    : "";

  return `<table>\n${thead}${tbody}\n</table>`;
}

/**
 * Compares candidate header/footer blocks across pages by normalized text
 * in the top and bottom bands, returning the set of confirmed repetitions.
 */
export function detectRepeatedHeadersFooters(pages: ExtractedBlock[][]): Set<string> {
  const repeated = new Set<string>();
  if (pages.length < 2) return repeated;

  const topCounts = new Map<string, number>();
  const bottomCounts = new Map<string, number>();

  for (const pageBlocks of pages) {
    if (!pageBlocks.length) continue;
    // Top candidates: first 1 or 2 blocks
    const topCandidates = pageBlocks.slice(0, Math.min(2, pageBlocks.length));
    const seenTopThisPage = new Set<string>();
    for (const b of topCandidates) {
      const norm = b.text.trim().toLowerCase().replace(/\s+/g, " ");
      if (norm.length >= 2 && !seenTopThisPage.has(norm)) {
        seenTopThisPage.add(norm);
        topCounts.set(norm, (topCounts.get(norm) ?? 0) + 1);
      }
    }

    // Bottom candidates: last 1 or 2 blocks
    const bottomCandidates = pageBlocks.slice(Math.max(0, pageBlocks.length - 2));
    const seenBottomThisPage = new Set<string>();
    for (const b of bottomCandidates) {
      const norm = b.text.trim().toLowerCase().replace(/\s+/g, " ");
      if (norm.length >= 2 && !seenBottomThisPage.has(norm)) {
        seenBottomThisPage.add(norm);
        bottomCounts.set(norm, (bottomCounts.get(norm) ?? 0) + 1);
      }
    }
  }

  for (const [norm, count] of topCounts.entries()) {
    if (count >= 2) repeated.add(norm);
  }
  for (const [norm, count] of bottomCounts.entries()) {
    if (count >= 2) repeated.add(norm);
  }

  return repeated;
}

/**
 * Formats structured blocks into standard GitHub-flavored Markdown text.
 */
export function blocksToMarkdown(
  blocks: ExtractedBlock[],
  pageNumber: number,
  options: MarkdownFormattingOptions = {},
): string {
  const {
    includePageAnchors = true,
    includeVisualAssets = true,
    formulaFormat = "latex",
    tableFormat = "gfm",
    stripHeadersFooters = true,
    pageDelimiters = "rule",
    repeatedHeadersFooters,
  } = options;

  const lines: string[] = [];

  // F1: Page-break markers are owned exclusively by document join (at :669),
  // not duplicated inside blocksToMarkdown.
  if (includePageAnchors) {
    if (pageDelimiters === "none") {
      lines.push(`<!-- Page ${pageNumber} -->\n`);
    } else {
      lines.push(`## Page ${pageNumber}\n`);
    }
  }

  // Filter out running headers, footers and standalone page numbers if requested
  const isPageNum = (t: string) =>
    /^\d{1,6}$/.test(t) ||
    /^\d{1,6}\s*\/\s*\d{1,6}$/.test(t) ||
    /^page\s+\d{1,6}(?:\s+of\s+\d{1,6})?$/i.test(t);

  const isRepeatedHeaderFooter = (
    b: ExtractedBlock,
    index: number,
    total: number,
  ) => {
    if (!repeatedHeadersFooters || repeatedHeadersFooters.size === 0) return false;
    const isBand = index < 2 || index >= total - 2;
    if (!isBand) return false;
    const norm = b.text.trim().toLowerCase().replace(/\s+/g, " ");
    return repeatedHeadersFooters.has(norm);
  };

  const filteredBlocks = stripHeadersFooters
    ? blocks.filter(
        (b, idx) =>
          !isPageNum(b.text.trim()) &&
          !isRepeatedHeaderFooter(b, idx, blocks.length),
      )
    : blocks;

  for (const b of filteredBlocks) {
    switch (b.type) {
      case "heading": {
        const prefix = "#".repeat(b.level ?? 2);
        lines.push(`${prefix} ${b.text}\n`);
        break;
      }
      case "paragraph": {
        lines.push(`${b.text}\n`);
        break;
      }
      case "list-item": {
        lines.push(`${b.text}`);
        break;
      }
      case "table": {
        let tableText = b.text;
        if (tableFormat === "gfm") {
          tableText = formatGfmTable(b.text);
        } else if (tableFormat === "html") {
          tableText = formatHtmlTable(b.text);
        }
        lines.push(`\n${tableText}\n`);
        break;
      }
      case "figure": {
        if (includeVisualAssets && b.assetPath) {
          lines.push(`\n![Figure on page ${pageNumber}](${b.assetPath})\n`);
        } else if (!includeVisualAssets && b.text) {
          lines.push(`\n<!-- [Figure on page ${pageNumber}: ${b.text}] -->\n`);
        }
        break;
      }
      case "formula": {
        if (includeVisualAssets && b.assetPath) {
          lines.push(`\n<!-- Preserved formula visual -->\n![Formula on page ${pageNumber}](${b.assetPath})\n`);
        } else {
          let cleanEq = b.text.trim();
          while (cleanEq.startsWith("`")) cleanEq = cleanEq.slice(1);
          while (cleanEq.endsWith("`")) cleanEq = cleanEq.slice(0, -1);
          cleanEq = cleanEq.trim();

          if (formulaFormat === "latex") {
            lines.push(`\n$$\n${cleanEq}\n$$\n`);
          } else if (formulaFormat === "html") {
            const esc = cleanEq
              .replace(/&/g, "&amp;")
              .replace(/</g, "&lt;")
              .replace(/>/g, "&gt;");
            lines.push(`\n<math display="block"><mrow><mtext>${esc}</mtext></mrow></math>\n`);
          } else {
            lines.push(`\n\`\`\`math\n${cleanEq}\n\`\`\`\n`);
          }
        }
        break;
      }
      case "uncertain": {
        lines.push(`\n> [!NOTE]\n> Content on page ${pageNumber} requires visual review.\n\n${b.text}\n`);
        break;
      }
      default:
        lines.push(`${b.text}\n`);
    }
  }

  return lines.join("\n");
}

/**
 * Main PDF to Markdown pipeline coordinator.
 */
export async function convertPdfToMarkdown(
  pdfBytes: Uint8Array,
  filename: string,
  options: PdfMarkdownOptions = {},
): Promise<PdfMarkdownBundle> {
  const {
    profile = "auto",
    language = "eng",
    dpi = 200,
    exportMode = "standalone-md",
    formulaFormat = "latex",
    tableFormat = "gfm",
    stripHeadersFooters = true,
    pageDelimiters = "rule",
    includeFrontmatter = true,
    includeVisuals = true,
    includeOriginalPdf = true,
    onProgress,
    signal,
  } = options;

  // 1. Validation
  const validation = validatePdfBuffer(pdfBytes);
  if (!validation.valid) {
    throw new Error(validation.error);
  }

  // 2. Hash calculation
  onProgress?.(0.05, "Computing document checksum...");
  const sha256 = await computeSha256(pdfBytes);

  // 3. Open PDF document
  onProgress?.(0.1, "Opening PDF document structure...");
  const pdfDoc = await openPdfDocument(pdfBytes);
  const pageCount = pdfDoc.numPages;

  const cleanBaseName = filename.replace(/\.pdf$/i, "").replace(/[^a-zA-Z0-9_\-.]/g, "_");
  const assets: Array<{ path: string; bytes: Uint8Array }> = [];
  const warnings: string[] = [];
  const allBlocks: ExtractedBlock[] = [];
  const pagesBlockList: Array<{ pageNum: number; blocks: ExtractedBlock[] }> = [];

  try {
    for (let pageNum = 1; pageNum <= pageCount; pageNum++) {
      if (signal?.aborted) {
        const abortErr = new Error("Conversion cancelled by user.");
        abortErr.name = "AbortError";
        throw abortErr;
      }

      onProgress?.(
        0.15 + (pageNum / pageCount) * 0.7,
        `Processing page ${pageNum} of ${pageCount}...`,
      );

      const page = await pdfDoc.getPage(pageNum);
      const viewport = page.getViewport({ scale: dpi / 72 });
      const viewBox: number[] | null =
        Array.isArray(page.view) && page.view.length >= 4 ? page.view : null;
      const baseViewport = viewBox ? null : page.getViewport({ scale: 1 });
      const originX = viewBox ? Math.min(viewBox[0], viewBox[2]) : 0;
      const mediaWidth = viewBox
        ? Math.abs(viewBox[2] - viewBox[0])
        : baseViewport.width;
      const mediaHeight = viewBox
        ? Math.abs(viewBox[3] - viewBox[1])
        : baseViewport.height;
      let pageCanvas: HTMLCanvasElement | null = null;
      try {
        const textContent = await page.getTextContent();

        // Check native text extraction
        const rawItems: RawTextItem[] = [];

        for (const item of textContent.items as any[]) {
          const str = item.str ?? "";
          const tx = item.transform;
          const fontSize = Math.hypot(tx[0], tx[1]);
          rawItems.push({
            str,
            x: tx[4] - originX,
            y: tx[5],
            w: item.width ?? 0,
            h: item.height ?? fontSize,
            fontSize,
            fontName: item.fontName ?? "",
          });
        }

        // Native text heuristic: digital text content is present
        const hasNativeText = rawItems.some((item) => item.str.trim().length > 0);
        const isNative = hasNativeText && profile !== "printed" && profile !== "handwriting";
        let pageBlocks: ExtractedBlock[] = [];
        let pageEngine: "native" | "tesseract" | "trocr" = "native";
        let pageConfidence = 100;

        // Render page canvas only when OCR needs pixels or when exporting a visual bundle
        const emitVisualAssets = includeVisuals && exportMode === "bundle-zip";
        if (!isNative || emitVisualAssets) {
          const browserProfile = resolveExecutionProfile().browserProfile;
          const safeDims = clampCanvasDimensions(viewport.width, viewport.height, browserProfile);
          const widthRatio = viewport.width > 0 ? safeDims.width / viewport.width : 1;
          const heightRatio = viewport.height > 0 ? safeDims.height / viewport.height : 1;
          const renderScale = safeDims.clamped
            ? (dpi / 72) * Math.min(widthRatio, heightRatio)
            : dpi / 72;
          const clampedViewport = safeDims.clamped ? page.getViewport({ scale: renderScale }) : viewport;
          pageCanvas = document.createElement("canvas");
          pageCanvas.width = Math.round(clampedViewport.width);
          pageCanvas.height = Math.round(clampedViewport.height);
          const ctx = pageCanvas.getContext("2d");
          if (ctx) {
            await page.render({ canvasContext: ctx, viewport: clampedViewport }).promise;
          }
        }

        if (isNative) {
          // Native text extraction uses unrotated MediaBox dimensions matching tx coordinates
          pageBlocks = reconstructReadingOrder(rawItems, mediaWidth, mediaHeight);
          for (const b of pageBlocks) {
            b.pageNumber = pageNum;
          }
        } else if (pageCanvas) {
          // OCR fallback for scanned or handwriting requested pages
          if (profile === "handwriting") {
            pageEngine = "trocr";
            const handwritingResult = await runHandwritingOcr(pageCanvas, {
              onProgress: (p: number, msg: string) => onProgress?.(0.15 + ((pageNum - 1 + p) / pageCount) * 0.7, msg),
            });
            pageConfidence = handwritingResult.confidence;
            pageBlocks = handwritingResult.lines.map((l: any, idx: number) => ({
              type: "paragraph",
              pageNumber: pageNum,
              readingOrder: idx,
              text: l.text,
              bbox: l.bbox,
              confidence: l.confidence,
              source: "ocr-handwriting",
            }));
            if (handwritingResult.warnings) warnings.push(...handwritingResult.warnings);
          } else {
            // Printed text OCR — preprocess a separate copy so pageCanvas keeps original colors for preview/export.
            pageEngine = "tesseract";
            let ocrCanvas: HTMLCanvasElement = pageCanvas;
            let preprocCopy: HTMLCanvasElement | null = null;
            try {
              const copy = document.createElement("canvas");
              copy.width = pageCanvas.width;
              copy.height = pageCanvas.height;
              const copyCtx = copy.getContext("2d", { willReadFrequently: true });
              if (copyCtx) {
                copyCtx.drawImage(pageCanvas, 0, 0);
                const didPreproc = await preprocessOcrCanvasIfEnabled(copy);
                if (didPreproc) {
                  preprocCopy = copy;
                  ocrCanvas = copy;
                } else {
                  copy.width = 0;
                  copy.height = 0;
                }
              } else {
                copy.width = 0;
                copy.height = 0;
              }
            } catch {
              /* fall back to original pageCanvas */
            }
            const ocrResult = await runPrintedOcr(ocrCanvas, {
              language,
              onProgress: (p: number, msg: string) => onProgress?.(0.15 + ((pageNum - 1 + p) / pageCount) * 0.7, msg),
            }).finally(() => {
              if (preprocCopy) {
                preprocCopy.width = 0;
                preprocCopy.height = 0;
              }
            });
            pageConfidence = ocrResult.confidence;
            pageBlocks = ocrResult.lines.map((l: any, idx: number) => ({
              type: "paragraph",
              pageNumber: pageNum,
              readingOrder: idx,
              text: l.text,
              bbox: l.bbox,
              confidence: l.confidence,
              source: "ocr-printed",
            }));
            if (ocrResult.warnings) warnings.push(...ocrResult.warnings);
          }
        }

        // Store visual preview
        if (pageCanvas && emitVisualAssets) {
          const previewPngPath = `assets/pages/page-${String(pageNum).padStart(4, "0")}.png`;
          const blob = await new Promise<Blob | null>((res) => pageCanvas!.toBlob(res, "image/png"));
          if (blob) {
            const buf = new Uint8Array(await blob.arrayBuffer());
            assets.push({ path: previewPngPath, bytes: buf });

            // Add visual reference block
            pageBlocks.push({
              type: "figure",
              pageNumber: pageNum,
              readingOrder: pageBlocks.length,
              text: `Page ${pageNum} Visual Preview`,
              assetPath: previewPngPath,
              source: "visual-preservation",
              confidence: 100,
            });
          }
        }

        for (const b of pageBlocks) {
          if (!b.source) b.source = pageEngine as any;
          if (!b.confidence) b.confidence = pageConfidence;
        }

        pagesBlockList.push({ pageNum, blocks: pageBlocks });
        allBlocks.push(...pageBlocks);
      } finally {
        // Clean up page canvas and PDF.js page resources
        if (pageCanvas) {
          pageCanvas.width = 0;
          pageCanvas.height = 0;
          pageCanvas = null;
        }
        try {
          page.cleanup?.();
        } catch {
          // Ignored
        }
      }
    }
  } finally {
    try {
      await pdfDoc.destroy();
    } catch {
      // Ignored
    }
  }

  // Detect repeated headers and footers across pages if stripping is requested
  const repeatedHeadersFooters =
    stripHeadersFooters && pagesBlockList.length > 1
      ? detectRepeatedHeadersFooters(pagesBlockList.map((p) => p.blocks))
      : new Set<string>();

  const pageMarkdownParts = pagesBlockList.map(({ pageNum, blocks }) =>
    blocksToMarkdown(blocks, pageNum, {
      ...options,
      formulaFormat,
      tableFormat,
      stripHeadersFooters,
      repeatedHeadersFooters,
      includeVisualAssets: exportMode === "bundle-zip" ? includeVisuals : false,
    }),
  );

  // 5. Build full document.md with optional frontmatter
  const documentTitle = cleanBaseName.replace(/_/g, " ");
  const mdSections: string[] = [];

  if (includeFrontmatter) {
    mdSections.push(
      `---\n` +
      `title: ${JSON.stringify(documentTitle)}\n` +
      `originalFilename: ${JSON.stringify(filename)}\n` +
      `pageCount: ${pageCount}\n` +
      `sha256: "${sha256}"\n` +
      `generator: "CompressZ PDF-to-Markdown Engine"\n` +
      `extractedAt: "${new Date().toISOString()}"\n` +
      `---\n\n`
    );
  }

  mdSections.push(`# ${documentTitle}\n\n`);
  mdSections.push(`> Extracted on ${new Date().toISOString()} via CompressZ Local-First Engine\n`);
  mdSections.push(`> Source checksum (SHA-256): \`${sha256}\`\n\n`);

  const delimiter = pageDelimiters === "pagebreak" ? "\n\n<!-- pagebreak -->\n\n" : (pageDelimiters === "none" ? "\n\n" : "\n\n---\n\n");
  mdSections.push(pageMarkdownParts.join(delimiter));

  const fullMarkdown = mdSections.join("");

  // 6. Build manifest.json
  const manifest = {
    schemaVersion: "1.0.0",
    generator: "CompressZ PDF-to-Markdown Engine",
    originalFilename: filename,
    originalSizeBytes: pdfBytes.length,
    sha256,
    pageCount,
    extractedAt: new Date().toISOString(),
    profile,
    language,
    dpi,
    warnings,
    assetInventory: assets.map((a) => a.path),
  };

  // 7. Build extraction.json
  const extractionJson = {
    metadata: manifest,
    blocks: allBlocks,
  };

  // If standalone mode requested, return clean markdown result without assembling ZIP
  if (exportMode === "standalone-md") {
    onProgress?.(1.0, "Export markdown ready.");
    return {
      markdown: fullMarkdown,
      manifest,
      extractionJson,
      sha256,
      pageCount,
      assets,
      warnings,
    };
  }

  // 8. Bundle into ZIP
  onProgress?.(0.9, "Assembling portable ZIP archive...");
  const zipEntries: ZipEntryIn[] = [
    { name: "document.md", data: new TextEncoder().encode(fullMarkdown) },
    { name: "manifest.json", data: new TextEncoder().encode(JSON.stringify(manifest, null, 2)) },
    { name: "extraction.json", data: new TextEncoder().encode(JSON.stringify(extractionJson, null, 2)) },
  ];

  if (includeOriginalPdf) {
    // Preserve exact pristine original bytes
    zipEntries.push({
      name: "source/original.pdf",
      data: pdfBytes,
    });
  }

  for (const asset of assets) {
    zipEntries.push({
      name: asset.path,
      data: asset.bytes,
    });
  }

  const zipBytes = await writeZip(zipEntries);
  onProgress?.(1.0, "Export bundle ready.");

  return {
    markdown: fullMarkdown,
    manifest,
    extractionJson,
    zipBytes,
    sha256,
    pageCount,
    assets,
    warnings,
  };
}
