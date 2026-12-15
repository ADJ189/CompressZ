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

const RTF_CHAR_CONTROLS: Record<string, string> = {
  tab: "\t",
  emdash: "—",
  endash: "–",
  bullet: "• ",
  lquote: "‘",
  rquote: "’",
  ldblquote: "“",
  rdblquote: "”",
};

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

const CODEPAGE_LABELS: Record<number, string> = {
  65001: "utf-8",
  1250: "windows-1250",
  1251: "windows-1251",
  1252: "windows-1252",
  1253: "windows-1253",
  1254: "windows-1254",
  1255: "windows-1255",
  1256: "windows-1256",
  1257: "windows-1257",
  1258: "windows-1258",
  874: "windows-874",
  932: "shift_jis",
  936: "gbk",
  949: "euc-kr",
  950: "big5",
  10000: "macintosh",
};

const CP437_HIGH =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»" +
  "░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀" +
  "αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";

const CP850_HIGH =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»" +
  "░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀" +
  "ÓßÔÒõÕµþÞÚÛÙýÝ¯´\u00ad±‗¾¶§÷¸°¨·¹³²■\u00a0";

function decodeHighLookup(bytes: Uint8Array, table: string): string {
  let out = "";
  for (let idx = 0; idx < bytes.length; idx++) {
    const b = bytes[idx];
    out += b < 0x80 ? String.fromCharCode(b) : table[b - 0x80];
  }
  return out;
}

function isDbcsLeadByte(codePage: number, b: number): boolean {
  if (codePage === 932) return (b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xfc);
  if (codePage === 936 || codePage === 949 || codePage === 950) return b >= 0x81 && b <= 0xfe;
  return false;
}

function isDbcsTrailByte(codePage: number, b: number): boolean {
  if (codePage === 932) return (b >= 0x40 && b <= 0x7e) || (b >= 0x80 && b <= 0xfc);
  if (codePage === 936) return (b >= 0x40 && b <= 0x7e) || (b >= 0x80 && b <= 0xfe);
  if (codePage === 949) return (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || (b >= 0x81 && b <= 0xfe);
  if (codePage === 950) return (b >= 0x40 && b <= 0x7e) || (b >= 0xa1 && b <= 0xfe);
  return false;
}

const decoderCache = new Map<string, TextDecoder>();

function decodeRtfCodePageBytes(bytes: Uint8Array, codePage: number): string {
  if (codePage === 437) return decodeHighLookup(bytes, CP437_HIGH);
  if (codePage === 850) return decodeHighLookup(bytes, CP850_HIGH);
  const label = CODEPAGE_LABELS[codePage] ?? "windows-1252";
  let dec = decoderCache.get(label);
  if (!dec) {
    try {
      dec = new TextDecoder(label);
    } catch {
      dec = new TextDecoder("windows-1252");
    }
    decoderCache.set(label, dec);
  }
  return dec.decode(bytes);
}

function hasRtfSignature(input: Uint8Array | string): boolean {
  if (typeof input === "string") {
    return input.replace(/^[ \t\r\n]+/, "").startsWith("{\\rtf");
  }
  let idx = 0;
  while (
    idx < input.length &&
    (input[idx] === 0x20 || input[idx] === 0x09 || input[idx] === 0x0d || input[idx] === 0x0a)
  ) {
    idx++;
  }
  return (
    idx + 5 <= input.length &&
    input[idx] === 0x7b && // {
    input[idx + 1] === 0x5c && // \
    input[idx + 2] === 0x72 && // r
    input[idx + 3] === 0x74 && // t
    input[idx + 4] === 0x66 // f
  );
}

export function parseRtf(input: Uint8Array | string): ParsedRtfDocument {
  if (!hasRtfSignature(input)) {
    throw new Error("Invalid RTF document: missing {\\rtf header.");
  }
  const rawBytes = typeof input === "string" ? null : input;
  const rawStr = typeof input === "string" ? input : null;
  const totalLen = rawBytes ? rawBytes.length : rawStr!.length;
  const byteAt = (idx: number): number => (rawBytes ? rawBytes[idx] : rawStr!.charCodeAt(idx));
  const asciiSlice = (start: number, end: number): string => {
    if (rawStr) return rawStr.slice(start, end);
    let s = "";
    const lim = Math.min(end, rawBytes!.length);
    for (let k = start; k < lim; k++) {
      const b = rawBytes![k];
      if (b >= 0x80) break;
      s += String.fromCharCode(b);
    }
    return s;
  };

  const stack: RtfGroupState[] = [
    { bold: false, italic: false, sizePt: 11, ucSkip: 1, skip: false },
  ];

  const blocks: VectorFlowBlock[] = [];
  let currentRuns: VectorRun[] = [];
  const allTexts: string[] = [];
  let pendingSkipChars = 0;
  let pendingHighSurrogate: number | null = null;
  let codePage = 1252;
  let pendingBytes: number[] = [];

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
    pendingHighSurrogate = null;
    const st = current();
    const prev = currentRuns[currentRuns.length - 1];
    allTexts.push(out);
    if (prev && prev.bold === st.bold && prev.italic === st.italic && prev.sizePt === st.sizePt) {
      prev.text += out;
    } else {
      currentRuns.push({ text: out, bold: st.bold, italic: st.italic, sizePt: st.sizePt });
    }
  };

  const flushPendingBytes = () => {
    if (pendingBytes.length === 0) return;
    const decoded = decodeRtfCodePageBytes(new Uint8Array(pendingBytes), codePage);
    pendingBytes = [];
    if (decoded) {
      pendingHighSurrogate = null;
      const st = current();
      if (!st.skip) {
        const prev = currentRuns[currentRuns.length - 1];
        allTexts.push(decoded);
        if (prev && prev.bold === st.bold && prev.italic === st.italic && prev.sizePt === st.sizePt) {
          prev.text += decoded;
        } else {
          currentRuns.push({ text: decoded, bold: st.bold, italic: st.italic, sizePt: st.sizePt });
        }
      }
    }
  };

  const flushParagraph = () => {
    flushPendingBytes();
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

  let dbcsLeadPending = false;
  let dbcsLeadPush = false;
  let i = 0;
  while (i < totalLen) {
    const code = byteAt(i);
    if (dbcsLeadPending) {
      dbcsLeadPending = false;
      if (isDbcsTrailByte(codePage, code)) {
        if (dbcsLeadPush && !current().skip) {
          pendingBytes.push(code);
        }
        i++;
        continue;
      }
    }
    if (code === 0x7b /* { */) {
      flushPendingBytes();
      pendingHighSurrogate = null;
      stack.push({ ...current() });
      pendingSkipChars = 0;
      i++;
      continue;
    }
    if (code === 0x7d /* } */) {
      flushPendingBytes();
      pendingHighSurrogate = null;
      if (stack.length > 1) {
        stack.pop();
      } else {
        flushParagraph();
      }
      pendingSkipChars = 0;
      i++;
      continue;
    }
    if (code === 0x0d || code === 0x0a) {
      i++;
      continue;
    }

    if (code === 0x5c /* \ */) {
      if (i + 1 >= totalLen) break;
      const nextCode = byteAt(i + 1);
      if (nextCode === 0x5c || nextCode === 0x7b || nextCode === 0x7d) {
        flushPendingBytes();
        appendText(String.fromCharCode(nextCode));
        i += 2;
        continue;
      }
      if (nextCode === 0x7e /* ~ */) {
        flushPendingBytes();
        appendText(" ");
        i += 2;
        continue;
      }
      if (nextCode === 0x2d /* - */ || nextCode === 0x5f /* _ */) {
        flushPendingBytes();
        appendText(nextCode === 0x5f ? "-" : "");
        i += 2;
        continue;
      }
      if (nextCode === 0x0a || nextCode === 0x0d) {
        flushParagraph();
        i += 2;
        continue;
      }
      if (nextCode === 0x2a /* * */) {
        flushPendingBytes();
        current().skip = true;
        i += 2;
        continue;
      }
      if (nextCode === 0x27 /* ' */) {
        const hex = asciiSlice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          const byteVal = Number.parseInt(hex, 16);
          i += 4;
          if (!current().skip) {
            if (pendingSkipChars > 0) {
              pendingSkipChars--;
            } else {
              pendingBytes.push(byteVal);
            }
          }
          continue;
        }
      }

      // Control word: \[a-zA-Z]+(-?\d+)?[ ]?
      const match = /^\\([a-zA-Z]+)(-?\d+)? ?/.exec(asciiSlice(i, Math.min(totalLen, i + 64)));
      if (match) {
        const word = match[1];
        const param = match[2] !== undefined ? Number.parseInt(match[2], 10) : undefined;
        i += match[0].length;

        if (word === "bin") {
          flushPendingBytes();
          const binLen = param !== undefined && param > 0 ? param : 0;
          i = Math.min(totalLen, i + binLen);
          continue;
        }

        if (SKIP_DESTINATIONS.has(word)) {
          flushPendingBytes();
          current().skip = true;
          continue;
        }
        if (current().skip) continue;

        if (word === "ansicpg" && param !== undefined && param > 0) {
          flushPendingBytes();
          codePage = param;
          continue;
        } else if (word === "cpg" && param !== undefined && param > 0) {
          flushPendingBytes();
          codePage = param;
          continue;
        } else if (word === "ansi") {
          flushPendingBytes();
          codePage = 1252;
          continue;
        } else if (word === "mac") {
          flushPendingBytes();
          codePage = 10000;
          continue;
        } else if (word === "pc") {
          flushPendingBytes();
          codePage = 437;
          continue;
        } else if (word === "pca") {
          flushPendingBytes();
          codePage = 850;
          continue;
        }

        if (word === "par") {
          flushParagraph();
        } else if (word === "line") {
          flushPendingBytes();
          appendText("\n");
        } else if (word === "page") {
          flushParagraph();
          blocks.push({ kind: "page-break" });
        } else if (Object.prototype.hasOwnProperty.call(RTF_CHAR_CONTROLS, word)) {
          flushPendingBytes();
          appendText(RTF_CHAR_CONTROLS[word]);
        } else if (word === "b") {
          flushPendingBytes();
          current().bold = param !== 0;
        } else if (word === "i") {
          flushPendingBytes();
          current().italic = param !== 0;
        } else if (word === "fs" && param !== undefined && param >= 10 && param <= 192) {
          flushPendingBytes();
          current().sizePt = param / 2;
        } else if (word === "uc" && param !== undefined && param >= 0 && param <= 16) {
          current().ucSkip = param;
        } else if (word === "u" && param !== undefined) {
          flushPendingBytes();
          const codeUnit = param < 0 ? param + 65536 : param;
          if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
            pendingHighSurrogate = codeUnit;
          } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff && pendingHighSurrogate !== null) {
            const cp = 0x10000 + ((pendingHighSurrogate - 0xd800) << 10) + (codeUnit - 0xdc00);
            pendingHighSurrogate = null;
            appendText(String.fromCodePoint(cp));
          } else {
            pendingHighSurrogate = null;
            if (codeUnit >= 0 && codeUnit <= 0x10ffff) {
              appendText(String.fromCodePoint(codeUnit));
            }
          }
          pendingSkipChars = current().ucSkip;
        } else if (word === "plain") {
          flushPendingBytes();
          current().bold = false;
          current().italic = false;
          current().sizePt = 11;
        }
        continue;
      }
      i++;
      continue;
    }

    if (rawBytes && code >= 0x80) {
      if (isDbcsLeadByte(codePage, code)) {
        dbcsLeadPending = true;
        if (current().skip) {
          dbcsLeadPush = false;
        } else if (pendingSkipChars > 0) {
          pendingSkipChars--;
          dbcsLeadPush = false;
        } else {
          pendingBytes.push(code);
          dbcsLeadPush = true;
        }
      } else if (!current().skip) {
        if (pendingSkipChars > 0) {
          pendingSkipChars--;
        } else {
          pendingBytes.push(code);
        }
      }
      i++;
      continue;
    }

    flushPendingBytes();
    appendText(rawStr ? rawStr[i] : String.fromCharCode(code));
    i++;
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
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  let out = "";
  for (const ch of normalized) {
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

async function parseRtfInput(
  input: File | Uint8Array,
  onProgress?: (pct: number) => void,
  startPct = 25,
): Promise<ParsedRtfDocument> {
  onProgress?.(startPct);
  return parseRtf(await readInputBytes(input));
}

async function convertParsedRtf(
  input: File | Uint8Array,
  mime: string,
  onProgress: ((pct: number) => void) | undefined,
  render: (parsed: ParsedRtfDocument) => Promise<BlobPart> | BlobPart,
): Promise<Blob> {
  const parsed = await parseRtfInput(input, onProgress);
  const payload = await render(parsed);
  onProgress?.(100);
  return new Blob([payload], { type: mime });
}

function encodeRtfBlob(pages: DocBlockInput[][], onProgress?: (pct: number) => void): Blob {
  const rtfBytes = encodeRtfFromPages(pages);
  onProgress?.(100);
  return new Blob([new Uint8Array(rtfBytes)], { type: MIME_RTF });
}

export async function rtfToPdf(input: File | Uint8Array, options: VectorPdfOptions = {}): Promise<Blob> {
  const parsed = await parseRtfInput(input, options.onProgress, 15);
  options.onProgress?.(45);
  return renderFlowDocumentToVectorPdf(parsed.parsed, new Map(), new Map(), options);
}

export function rtfToText(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  return convertParsedRtf(input, "text/plain;charset=utf-8", onProgress, (p) => p.plainText);
}

export function rtfToHtml(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  return convertParsedRtf(input, "text/html;charset=utf-8", onProgress, (p) => {
    const htmlBody = docBlocksToHtmlBody(p.blocks);
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>RTF Document</title></head><body>${htmlBody}</body></html>`;
  });
}

export function rtfToDocx(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  return convertParsedRtf(
    input,
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    onProgress,
    async (p) => {
      onProgress?.(65);
      const pages = vectorFlowBlocksToExtracted(p.parsed.blocks);
      return new Uint8Array(await packageDocx(pages.length > 0 ? pages : [[]]));
    },
  );
}

export async function docxToRtf(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(20);
  const entries = await readOfficeZip(input, "docx");
  const parsed = parseDocxToBlocks(entries);
  onProgress?.(70);
  return encodeRtfBlob(vectorFlowBlocksToExtracted(parsed.blocks), onProgress);
}

export function rtfToOdt(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  return convertParsedRtf(input, MIME_ODT, onProgress, async (p) => {
    onProgress?.(70);
    const pages = vectorFlowBlocksToExtracted(p.parsed.blocks);
    return new Uint8Array(await encodeOdtFromBlocks(pages.length > 0 ? pages : [[]]));
  });
}

export async function odtToRtf(input: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  onProgress?.(25);
  const parsed = await parseOdt(input);
  onProgress?.(70);
  const pages = vectorFlowBlocksToExtracted(parsed.parsed.blocks);
  return encodeRtfBlob(pages.length > 0 ? pages : [[]], onProgress);
}

export async function pdfToRtf(pdfInput: File | Uint8Array, onProgress?: (pct: number) => void): Promise<Blob> {
  const pages = await extractPdfPageBlocks(pdfInput, onProgress);
  return encodeRtfBlob(pages, onProgress);
}
