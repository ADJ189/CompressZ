/**
 * pdfToExcel.ts — Convert PDF tabular data to Microsoft Excel (.xlsx).
 *
 * Clusters text coordinates into table rows and columns, converts cells,
 * and packages directly into OpenXML SpreadsheetML (.xlsx) via zip.ts.
 * 100% offline, zero network requests, zero telemetry.
 */

import { writeZip, type ZipEntryIn } from "../zip";
import { openPdfDocument } from "../pdfLibs";
import { escapeXml, stripInvalidXml } from "./common";

export { escapeXml, stripInvalidXml };

export interface PdfToExcelOptions {
  onProgress?: (pct: number) => void;
  toleranceY?: number; // row clustering threshold in points (default 5)
}

/**
 * Convert 0-based column index to Excel column string (0 -> "A", 25 -> "Z", 26 -> "AA").
 */
export function columnToLetter(col: number): string {
  let letter = "";
  let temp = col + 1;
  while (temp > 0) {
    const rem = (temp - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    temp = Math.floor((temp - 1) / 26);
  }
  return letter;
}

/**
 * Cluster raw PDF text items into 2D table grid (rows and columns).
 */
export function clusterTextIntoGrid(
  items: { str: string; x: number; y: number; w: number; h: number }[],
  toleranceY: number = 5,
): string[][] {
  if (items.length === 0) return [];

  // Sort descending by Y (top to bottom), then ascending by X (left to right)
  const sorted = [...items].sort((a, b) => {
    if (Math.abs(a.y - b.y) <= toleranceY) {
      return a.x - b.x;
    }
    return b.y - a.y; // In PDF coordinates, Y increases upwards
  });

  // Group into rows
  const rows: { y: number; items: typeof items }[] = [];
  for (const item of sorted) {
    const existing = rows.find((r) => Math.abs(r.y - item.y) <= toleranceY);
    if (existing) {
      existing.items.push(item);
    } else {
      rows.push({ y: item.y, items: [item] });
    }
  }

  // Determine global column boundaries by clustering X coordinates
  const allX = sorted.map((it) => Math.round(it.x / 10) * 10);
  const uniqueX = Array.from(new Set(allX)).sort((a, b) => a - b);

  function findColIndex(x: number): number {
    let closest = 0;
    let minDist = Infinity;
    for (let i = 0; i < uniqueX.length; i++) {
      const dist = Math.abs(uniqueX[i] - x);
      if (dist < minDist) {
        minDist = dist;
        closest = i;
      }
    }
    return closest;
  }

  // Build 2D string grid
  const grid: string[][] = [];
  for (const row of rows) {
    const rowItems = row.items.sort((a, b) => a.x - b.x);
    const rowCells: string[] = [];

    for (const it of rowItems) {
      const colIdx = findColIndex(it.x);
      while (rowCells.length <= colIdx) {
        rowCells.push("");
      }
      rowCells[colIdx] = rowCells[colIdx] ? `${rowCells[colIdx]} ${it.str.trim()}` : it.str.trim();
    }

    if (rowCells.some((c) => c.length > 0)) {
      grid.push(rowCells);
    }
  }

  return grid;
}



/**
 * Generate SpreadsheetML worksheet XML from 2D data matrix.
 */
export function generateWorksheetXml(grid: string[][]): string {
  let sheetData = "";

  for (let r = 0; r < grid.length; r++) {
    const rowNum = r + 1;
    const row = grid[r];
    let rowXml = `<row r="${rowNum}">`;

    for (let c = 0; c < row.length; c++) {
      const cellVal = row[c];
      if (!cellVal || cellVal.trim().length === 0) continue;

      const cellRef = `${columnToLetter(c)}${rowNum}`;
      const trimmed = cellVal.trim();
      const normalized = trimmed.replace(/,/g, "");
      const isNumericLiteral =
        /^[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed) &&
        !/^[+-]?0\d/.test(normalized);
      const numVal = isNumericLiteral ? Number(normalized) : Number.NaN;

      if (Number.isFinite(numVal)) {
        rowXml += `<c r="${cellRef}"><v>${numVal}</v></c>`;
      } else {
        rowXml += `<c r="${cellRef}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(cellVal)}</t></is></c>`;
      }
    }

    rowXml += `</row>`;
    sheetData += rowXml;
  }

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    ${sheetData}
  </sheetData>
</worksheet>`;
}

/**
 * Sanitize and deduplicate an Excel worksheet tab name (<= 31 chars, no []:*?/\).
 */
function normalizeXlsxSheetName(raw: string, idx: number, used: Set<string>): string {
  const fallback = `Sheet ${idx + 1}`;
  const replaceEdgeApostrophes = (s: string): string => {
    let start = 0;
    while (start < s.length && s[start] === "'") start++;
    if (start === s.length) return start > 0 ? "_" : "";
    let end = s.length;
    while (end > start && s[end - 1] === "'") end--;
    return `${start > 0 ? "_" : ""}${s.slice(start, end)}${end < s.length ? "_" : ""}`;
  };
  const cleaned =
    replaceEdgeApostrophes((raw || fallback).replace(/[\\/?*[\]:]/g, "_").trim()) || fallback;
  let candidate = replaceEdgeApostrophes(cleaned.slice(0, 31));
  let suffixNum = 2;
  while (used.has(candidate.toLowerCase())) {
    const suffix = ` (${suffixNum++})`;
    candidate = replaceEdgeApostrophes(cleaned.slice(0, Math.max(1, 31 - suffix.length))) + suffix;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Package one or more named worksheets into a valid .xlsx archive.
 */
export async function packageXlsxSheets(
  sheets: Array<{ name: string; grid: string[][] }>,
): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const safeSheets = sheets.length > 0 ? sheets : [{ name: "Sheet1", grid: [] }];
  const usedNames = new Set<string>();

  const overrides: string[] = [];
  const wbRels: string[] = [];
  const wbSheets: string[] = [];
  const worksheetEntries: ZipEntryIn[] = [];

  for (let i = 0; i < safeSheets.length; i++) {
    const num = i + 1;
    const tabName = normalizeXlsxSheetName(safeSheets[i].name, i, usedNames);
    const wsPath = `xl/worksheets/sheet${num}.xml`;
    const worksheetXml = generateWorksheetXml(safeSheets[i].grid);

    overrides.push(
      `  <Override PartName="/${wsPath}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    );
    wbRels.push(
      `  <Relationship Id="rId${num}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${num}.xml"/>`,
    );
    wbSheets.push(`    <sheet name="${escapeXml(tabName)}" sheetId="${num}" r:id="rId${num}"/>`);
    worksheetEntries.push({ name: wsPath, data: enc.encode(worksheetXml) });
  }

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
${overrides.join("\n")}
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const wbRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${wbRels.join("\n")}
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
${wbSheets.join("\n")}
  </sheets>
</workbook>`;

  const entries: ZipEntryIn[] = [
    { name: "[Content_Types].xml", data: enc.encode(contentTypesXml) },
    { name: "_rels/.rels", data: enc.encode(rootRelsXml) },
    { name: "xl/_rels/workbook.xml.rels", data: enc.encode(wbRelsXml) },
    { name: "xl/workbook.xml", data: enc.encode(workbookXml) },
    ...worksheetEntries,
  ];

  return writeZip(entries);
}

/**
 * Package spreadsheet XML files into valid .xlsx archive.
 */
export async function packageXlsx(grid: string[][]): Promise<Uint8Array> {
  return packageXlsxSheets([{ name: "Sheet1", grid }]);
}

/**
 * Convert PDF document to an Excel .xlsx workbook.
 */
export async function convertPdfToExcel(
  pdfInput: Uint8Array | File,
  options: PdfToExcelOptions = {},
): Promise<Blob> {
  const bytes = pdfInput instanceof File ? new Uint8Array(await pdfInput.arrayBuffer()) : pdfInput;
  options.onProgress?.(10);

  const pdfDoc = await openPdfDocument(bytes);
  let xlsxBytes: Uint8Array;
  try {
    const numPages = pdfDoc.numPages;
    const masterGrid: string[][] = [];

    for (let i = 1; i <= numPages; i++) {
      const page = await pdfDoc.getPage(i);
      const textContent = await page.getTextContent();

      const items = textContent.items.map((it: any) => ({
        str: it.str,
        x: it.transform[4],
        y: it.transform[5],
        w: it.width,
        h: it.height,
      }));

      const pageGrid = clusterTextIntoGrid(items, options.toleranceY ?? 5);
      if (pageGrid.length > 0) {
        if (masterGrid.length > 0) {
          // Blank row separator between pages
          masterGrid.push([`--- Page ${i} ---`]);
        }
        masterGrid.push(...pageGrid);
      }

      const pct = Math.round(15 + (i / numPages) * 70);
      options.onProgress?.(pct);
    }

    xlsxBytes = await packageXlsx(masterGrid);
  } finally {
    if (pdfDoc && typeof pdfDoc.destroy === "function") {
      await pdfDoc.destroy().catch(() => {});
    }
  }

  options.onProgress?.(100);

  return new Blob([new Uint8Array(xlsxBytes)], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
}
