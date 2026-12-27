/**
 * common.ts — Shared utilities for Office document conversions.
 *
 * Centralizes XML escaping and PDF reading-order extraction to eliminate
 * duplicate code across Word (.docx) and PowerPoint (.pptx) conversion pipelines.
 */

import { openPdfDocument } from "../pdfLibs";
import { reconstructReadingOrder, type ExtractedBlock } from "../pdfToMarkdown";

/**
 * Strips XML 1.0 disallowed control characters that cause Word, Excel, and PowerPoint
 * to prompt for repair on file open.
 * Allowed: \u0009 (tab), \u000A (LF), \u000D (CR).
 * Disallowed: \u0000-\u0008, \u000B, \u000C, \u000E-\u001F, \uFFFE, \uFFFF.
 */
export function stripInvalidXml(str: string | null | undefined): string {
  if (!str) return "";
  // eslint-disable-next-line no-control-regex -- explicitly stripping disallowed XML 1.0 control characters
  return String(str).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "");
}

/**
 * Escape XML special characters for OpenXML (.docx, .pptx, .xlsx).
 * Strips invalid XML control characters and encodes XML entities.
 */
export function escapeXml(str: string | null | undefined): string {
  return stripInvalidXml(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Escape HTML special characters to prevent XSS sinks.
 */
export function escapeHtml(str: string | null | undefined): string {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Normalize an OOXML relationship target path (e.g. `./worksheets/sheet1.xml`,
 * `/xl/worksheets/sheet1.xml`, `../xl/worksheets/sheet1.xml`) relative to `baseDir`.
 */
export function normalizeOoxmlPartPath(
  rawTarget: string,
  baseDir = "xl",
  decodeSegments = true,
): string {
  let baseStart = 0;
  while (baseStart < baseDir.length && baseDir[baseStart] === "/") baseStart++;
  let baseEnd = baseDir.length;
  while (baseEnd > baseStart && baseDir[baseEnd - 1] === "/") baseEnd--;
  const cleanBase = baseDir.slice(baseStart, baseEnd);
  const slash = rawTarget.replace(/\\/g, "/");
  const lowerSlash = slash.toLowerCase();
  const basePrefix = cleanBase ? `${cleanBase.toLowerCase()}/` : "";
  const combined = slash.startsWith("/")
    ? slash.slice(1)
    : !cleanBase || (basePrefix && lowerSlash.startsWith(basePrefix))
      ? slash
      : `${cleanBase}/${slash}`;
  const parts: string[] = [];
  for (const seg of combined.split("/")) {
    let decoded = seg;
    if (seg.includes("%")) {
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        // Preserve literal segment when percent-encoding is malformed.
      }
    }
    if (!decoded || decoded === ".") continue;
    if (decoded === "..") {
      parts.pop();
      continue;
    }
    parts.push(decodeSegments ? decoded : seg);
  }
  return parts.join("/");
}

export interface WorkbookSheetDeclaration {
  name?: string;
  state?: string;
  target?: string;
}

function hasEncodedDotSegment(rawTarget: string): boolean {
  for (const seg of rawTarget.replace(/\\/g, "/").split("/")) {
    if (!seg.includes("%")) continue;
    try {
      const decoded = decodeURIComponent(seg);
      if (decoded === "." || decoded === "..") return true;
    } catch {
      // Ignore malformed percent-encoding.
    }
  }
  return false;
}

function resolveWorksheetTargetKey(
  entries: Map<string, Uint8Array>,
  target: string | undefined,
  baseDir: string,
): { rawTargetPath?: string; decodedTargetPath?: string; matchedKey?: string } {
  if (!target) return {};
  const rawTargetPath = normalizeOoxmlPartPath(target, baseDir, false);
  const decodedTargetPath = normalizeOoxmlPartPath(target, baseDir, true);
  const preferDecoded = hasEncodedDotSegment(target);
  const matchedKey = preferDecoded
    ? decodedTargetPath && entries.has(decodedTargetPath)
      ? decodedTargetPath
      : rawTargetPath && entries.has(rawTargetPath)
        ? rawTargetPath
        : undefined
    : rawTargetPath && entries.has(rawTargetPath)
      ? rawTargetPath
      : decodedTargetPath && entries.has(decodedTargetPath)
        ? decodedTargetPath
        : undefined;
  return { rawTargetPath, decodedTargetPath, matchedKey };
}

/**
 * Shared Excel worksheet target selection across CSV/ODF and PDF exporters.
 * Normalizes relationship targets, omits hidden/veryHidden sheets, and refuses
 * to scan unidentified worksheet XML when the workbook declares hidden sheets.
 */
export function selectWorkbookWorksheetTargets(
  entries: Map<string, Uint8Array>,
  declaredSheets: WorkbookSheetDeclaration[],
  sortMode: "numeric" | "lexical" = "numeric",
  baseDir = "xl",
): { key: string; name?: string }[] {
  const ordered: { key: string; name?: string }[] = [];
  const explicitlyHiddenPaths = new Set<string>();
  let hasHiddenSheet = false;

  for (const sheet of declaredSheets) {
    const state = (sheet.state || "visible").toLowerCase();
    if (state !== "hidden" && state !== "veryhidden") continue;
    hasHiddenSheet = true;
    const { rawTargetPath, decodedTargetPath, matchedKey } = resolveWorksheetTargetKey(
      entries,
      sheet.target,
      baseDir,
    );
    if (matchedKey) {
      explicitlyHiddenPaths.add(matchedKey);
    } else {
      if (rawTargetPath) explicitlyHiddenPaths.add(rawTargetPath);
      if (decodedTargetPath) explicitlyHiddenPaths.add(decodedTargetPath);
    }
  }

  for (const sheet of declaredSheets) {
    const state = (sheet.state || "visible").toLowerCase();
    if (state === "hidden" || state === "veryhidden") continue;
    const { matchedKey } = resolveWorksheetTargetKey(entries, sheet.target, baseDir);
    if (matchedKey && !explicitlyHiddenPaths.has(matchedKey)) {
      ordered.push({ key: matchedKey, name: sheet.name });
    }
  }

  if (ordered.length > 0) return ordered;
  // Never blindly scan unidentified worksheet parts when the workbook declares hidden sheets.
  if (hasHiddenSheet) return [];

  const fallbackKeys = [...entries.keys()].filter(
    (k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k) && !explicitlyHiddenPaths.has(k),
  );
  if (sortMode === "numeric") {
    fallbackKeys.sort((a, b) => {
      const numA = Number.parseInt(a.match(/\d+/)![0], 10);
      const numB = Number.parseInt(b.match(/\d+/)![0], 10);
      return numA - numB;
    });
  } else {
    fallbackKeys.sort((a, b) => a.localeCompare(b));
  }
  return fallbackKeys.map((k) => ({ key: k }));
}

/**
 * Extract reading-order blocks for every page in a PDF document.
 */
export async function extractPdfPageBlocks(
  pdfInput: Uint8Array | File,
  onProgress?: (pct: number) => void,
): Promise<ExtractedBlock[][]> {
  const bytes =
    pdfInput instanceof File
      ? new Uint8Array(await pdfInput.arrayBuffer())
      : pdfInput;

  onProgress?.(10);
  const pdfDoc = await openPdfDocument(bytes);
  try {
    const numPages = pdfDoc.numPages;
    const allPageBlocks: ExtractedBlock[][] = [];

    for (let i = 1; i <= numPages; i++) {
      const page = await pdfDoc.getPage(i);
      const viewport = page.getViewport({ scale: 1.0 });
      const textContent = await page.getTextContent();

      const rawItems = textContent.items.map((it: any) => ({
        str: it.str,
        x: it.transform[4],
        y: it.transform[5],
        w: it.width,
        h: it.height,
        fontSize: Math.hypot(it.transform[0], it.transform[1]),
        fontName: it.fontName,
      }));

      const blocks = reconstructReadingOrder(
        rawItems,
        viewport.width,
        viewport.height,
      );
      allPageBlocks.push(blocks);

      const pct = Math.round(15 + (i / numPages) * 70);
      onProgress?.(pct);
    }

    return allPageBlocks;
  } finally {
    if (pdfDoc && typeof pdfDoc.destroy === "function") {
      await pdfDoc.destroy().catch(() => {});
    }
  }
}
