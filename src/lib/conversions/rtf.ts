/**
 * rtf.ts — Pure-TypeScript Rich Text Format (.rtf) parser, encoder, and cross-converter.
 *
 * Handles standard RTF control words (\par, \line, \tab, \b, \i, \fsN, \page, \uN, \'hh),
 * skips non-body destinations (fonttbl, colortbl, stylesheet, pict, info, header, footer),
 * and feeds CompressZ's vector PDF, DOCX, ODT, HTML, and TXT pipelines.
 */

import type { ExtractedBlock } from "../pdfToMarkdown";
import { escapeHtml, extractPdfPageBlocks } from "./common";
import {
  docBlocksToHtmlBody,
  docBlocksToPlainText,
  encodeOdtFromBlocks,
  MIME_ODT,
  parseOdt,
  parseTableRows,
  vectorFlowBlocksToExtracted,
  type DocBlock,
  type DocBlockInput,
} from "./odf";
import { packageDocx } from "./pdfToWord";
import {
  parseDocxToBlocks,
  readOfficeZip,
  renderFlowDocumentToVectorPdf,
  type ParsedVectorFlowDocument,
  type VectorFlowBlock,
  type VectorPdfOptions,
  type VectorRun,
} from "./vectorOfficePdf";

export const MIME_RTF = "application/rtf";

const SKIP_DESTINATIONS = new Set([
  "fonttbl",
  "colortbl",
  "stylesheet",
  "info",
  "pict",
  "object",
  "header",
  "footer",
  "headerl",
  "headerr",
  "headerf",
  "footerl",
  "footerr",
  "footerf",
  "footnote",
  "listtable",
  "listoverridetable",
  "revtbl",
  "rsidtbl",
  "generator",
  "xmlnstbl",
]);

interface RtfGroupState {
  bold: boolean;
  italic: boolean;
  sizePt: number;
  ucSkip: number;
  skip: boolean;
}

export interface ParsedRtfDocument {
  parsed: ParsedVectorFlowDocument;
  blocks: DocBlock[];
  plainText: string;
}

export function parseRtf(input: Uint8Array | string): ParsedRtfDocument {
  const src = typeof input === "string" ? input : new TextDecoder("latin1").decode(input);
  const stack: RtfGroupState[] = [
    { bold: false, italic: false, sizePt: 11, ucSkip: 1, skip: false },
  ];

  const blocks: VectorFlowBlock[] = [];
  let currentRuns: VectorRun[] = [];
  const allTexts: string[] = [];
  let pendingSkipChars = 0;

  const current = () => stack[stack.length - 1];

  const appendText = (chunk: string) => {
    if (!chunk || current().skip) return;
    let out = chunk;
    if (pendingSkipChars > 0) {
      if (out.length <= pendingSkipChars) {
        pendingSkipChars -= out.length;
        return;
      }
      out = out.slice(pendingSkipChars);
      pendingSkipChars = 0;
    }
    const st = current();
    const prev = currentRuns[currentRuns.length - 1];
    allTexts.push(out);
    if (prev && prev.bold === st.bold && prev.italic === st.italic && prev.sizePt === st.sizePt) {
      prev.text += out;
    } else {
      currentRuns.push({ text: out, bold: st.bold, italic: st.italic, sizePt: st.sizePt });
    }
  };

  const flushParagraph = () => {
    const joined = currentRuns.map((r) => r.text).join("").trim();
    if (joined.length > 0) {
      const lead = currentRuns[0];
      const headingLevel =
        lead && lead.bold && (lead.sizePt ?? 11) >= 16
          ? 1
          : lead && lead.bold && (lead.sizePt ?? 11) >= 13.5
            ? 2
            : undefined;
      blocks.push({ kind: "paragraph", runs: currentRuns, headingLevel });
    }
    currentRuns = [];
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "{") {
      stack.push({ ...current() });
      pendingSkipChars = 0;
      continue;
    }
    if (ch === "}") {
      if (stack.length > 1) stack.pop();
      pendingSkipChars = 0;
      continue;
    }
    if (ch === "\r" || ch === "\n") continue;

    if (ch === "\\") {
      const next = src[i + 1];
      if (!next) break;
      if (next === "\\" || next === "{" || next === "}") {
        appendText(next);
        i++;
        continue;
      }
      if (next === "~") {
        appendText(" ");
        i++;
        continue;
      }
      if (next === "-" || next === "_") {
        appendText(next === "_" ? "-" : "");
        i++;
        continue;
      }
      if (next === "\n" || next === "\r") {
        flushParagraph();
        i++;
        continue;
      }
      if (next === "*") {
        current().skip = true;
        i++;
        continue;
      }
      if (next === "'") {
        const hex = src.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          const byteVal = Number.parseInt(hex, 16);
          appendText(new TextDecoder("windows-1252").decode(new Uint8Array([byteVal])));
          i += 3;
          continue;
        }
      }

      // Control word: \[a-zA-Z]+(-?\d+)?[ ]?
      const match = /^\\([a-zA-Z]+)(-?\d+)? ?/.exec(src.slice(i));
      if (match) {
        const word = match[1];
        const param = match[2] !== undefined ? Number.parseInt(match[2], 10) : undefined;
        i += match[0].length - 1;

        if (SKIP_DESTINATIONS.has(word)) {
          current().skip = true;
          continue;
        }
        if (current().skip) continue;

        if (word === "par" || word === "line") {
          flushParagraph();
        } else if (word === "page") {
          flushParagraph();
          blocks.push({ kind: "page-break" });
        } else if (word === "tab") {
          appendText("\t");
        } else if (word === "emdash") {
          appendText("—");
        } else if (word === "endash") {
          appendText("–");
        } else if (word === "bullet") {
          appendText("• ");
        } else if (word === "lquote") {
          appendText("‘");
        } else if (word === "rquote") {
          appendText("’");
        } else if (word === "ldblquote") {
          appendText("“");
        } else if (word === "rdblquote") {
          appendText("”");
        } else if (word === "b") {
          current().bold = param !== 0;
        } else if (word === "i") {
          current().italic = param !== 0;
        } else if (word === "fs" && param !== undefined && param >= 10 && param <= 192) {
          current().sizePt = param / 2;
        } else if (word === "uc" && param !== undefined && param >= 0 && param <= 16) {
          current().ucSkip = param;
        } else if (word === "u" && param !== undefined) {
          const codePoint = param < 0 ? param + 65536 : param;
          if (codePoint >= 0 && codePoint <= 0x10ffff) {
            appendText(String.fromCodePoint(codePoint));
          }
          pendingSkipChars = current().ucSkip;
        } else if (word === "plain") {
          current().bold = false;
          current().italic = false;
          current().sizePt = 11;
        }
        continue;
      }
      continue;
    }

    appendText(ch);
  }

  flushParagraph();
  const extracted = vectorFlowBlocksToExtracted(blocks).flat();
  const plainText = docBlocksToPlainText(extracted);

  return {
    parsed: {
      pageWidthPt: 612,
      pageHeightPt: 792,
      marginTopPt: 72,
      marginRightPt: 72,
      marginBottomPt: 72,
      marginLeftPt: 72,
      blocks,
      allTexts,
    },
    blocks: extracted,
    plainText,
  };
}

function escapeRtfText(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 32;
    if (ch === "\\" || ch === "{" || ch === "}") {
      out += `\\${ch}`;
    } else if (ch === "\n") {
      out += "\\line ";
    } else if (ch === "\t") {
      out += "\\tab ";
    } else if (code >= 32 && code < 127) {
      out += ch;
    } else if (code <= 65535) {
      out += `\\u${code > 32767 ? code - 65536 : code}?`;
    } else {
      // Surrogate pair in UTF-16
      const sub = code - 0x10000;
      const hi = 0xd800 + (sub >> 10);
      const lo = 0xdc00 + (sub & 0x3ff);
      out += `\\u${hi - 65536}?\\u${lo - 65536}?`;
    }
  }
  return out;
}

export function encodeRtfFromPages(pages: DocBlockInput[][]): Uint8Array {
  const parts: string[] = [
    "{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Calibri;}}\\uc1\\pard\\f0\\fs22 ",
  ];
  for (let p = 0; p < pages.length; p++) {
    if (p > 0) parts.push("\\page\n");
    for (const block of pages[p]) {
      if (block.type === "heading") {
        const fs = (block.level ?? 1) === 1 ? 36 : block.level === 2 ? 28 : 24;
        parts.push(`{\\b\\fs${fs} ${escapeRtfText(block.text)}}\\par\n`);
      } else if (block.type === "list-item") {
        parts.push(`\\bullet  ${escapeRtfText(block.text.replace(/^[-*•]\s*/, ""))}\\par\n`);
      } else if (block.type === "table") {
        for (const row of parseTableRows(block)) {
          parts.push(`${row.map((c) => escapeRtfText(c)).join("\\tab ")}\\par\n`);
        }
      } else if (block.type === "paragraph" || block.type === "formula") {
        parts.push(`${escapeRtfText(block.text)}\\par\n`);
      }
    }
  }
  parts.push("}");
  return new TextEncoder().encode(parts.join(""));
}

async function readInputBytes(input: File | Uint8Array): Promise<Uint8Array> {
  return input instanceof Uint8Array ? input : new Uint8Array(await input.arrayBuffer());
}

export async function rtfToPdf(input: File | Uint8Array, options: VectorPdfOptions = {}): Promise<Blob> {
  options.onProgress?.(15);
  const bytes = await readInputBytes(input);
  const parsed = parseRtf(bytes);
  options.onProgress?.(45);
  return renderFlowDocumentToVectorPdf(parsed.parsed, new Map(), new Map(), options);
}

export async function rtfToText(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(25);
  const parsed = parseRtf(await readInputBytes(input));
  onProgress?.(100);
  return new Blob([parsed.plainText], { type: "text/plain;charset=utf-8" });
}

export async function rtfToHtml(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(25);
  const parsed = parseRtf(await readInputBytes(input));
  const htmlBody = docBlocksToHtmlBody(parsed.blocks);
  onProgress?.(100);
  return new Blob(
    [`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>RTF Document</title></head><body>${htmlBody}</body></html>`],
    { type: "text/html;charset=utf-8" },
  );
}

export async function rtfToDocx(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(25);
  const parsed = parseRtf(await readInputBytes(input));
  onProgress?.(65);
  const docxBytes = await packageDocx([parsed.blocks]);
  onProgress?.(100);
  return new Blob([new Uint8Array(docxBytes)], {
    type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
}

export async function docxToRtf(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(20);
  const entries = await readOfficeZip(input, "docx");
  const parsed = parseDocxToBlocks(entries);
  onProgress?.(70);
  const bytes = encodeRtfFromPages(vectorFlowBlocksToExtracted(parsed.blocks));
  onProgress?.(100);
  return new Blob([new Uint8Array(bytes)], { type: MIME_RTF });
}

export async function rtfToOdt(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(25);
  const parsed = parseRtf(await readInputBytes(input));
  onProgress?.(70);
  const odtBytes = await encodeOdtFromBlocks([parsed.blocks]);
  onProgress?.(100);
  return new Blob([new Uint8Array(odtBytes)], { type: MIME_ODT });
}

export async function odtToRtf(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(25);
  const parsed = await parseOdt(input);
  onProgress?.(70);
  const rtfBytes = encodeRtfFromPages([parsed.blocks]);
  onProgress?.(100);
  return new Blob([new Uint8Array(rtfBytes)], { type: MIME_RTF });
}

export async function pdfToRtf(pdfInput: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  const pages = await extractPdfPageBlocks(pdfInput, onProgress);
  const rtfBytes = encodeRtfFromPages(pages);
  onProgress?.(100);
  return new Blob([new Uint8Array(rtfBytes)], { type: MIME_RTF });
}
