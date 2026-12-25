/**
 * repairPdf.ts — Repair and recover corrupted PDF documents and media files.
 *
 * Repairs broken xref tables with QPDF (repair is implicit on read) and falls
 * back to pure JavaScript xref reconstruction. Also inspects MP4 MOOV atoms for
 * unfinalized video recordings.
 */

import { runQpdfCommand } from "../qpdfWasm";
import { EngineError, cleanLogLines, summarizeLog, toErrorMessage } from "../engineError";
import { getPdfLib } from "../pdfLibs";
import { salvagePdfObjectsWasm } from "../wasm/coreWasm";
import type { EngineWarning } from "../types";

export interface RepairPdfResult {
  repairedBytes: Uint8Array;
  method: "qpdf-deep-repair" | "js-salvage-xref";
  message: string;
  warnings?: EngineWarning[];
}

export interface SalvagedPdf {
  objectOffsets: Map<number, number>;
  hasHeader: boolean;
  hasEof: boolean;
  /** Object number of the last `/Type /Catalog` found, or null when none survived. */
  rootObject: number | null;
}

export const MAX_RECOVERABLE_OBJECTS = 200_000;

/**
 * Pure JS fallback: scan byte stream for PDF objects and construct a clean synthetic XREF.
 * Excludes stream contents to prevent mistaking stream payload text for real objects.
 */
export function salvagePdfObjects(bytes: Uint8Array): SalvagedPdf {
  const objectOffsets = new Map<number, number>();
  const text = new TextDecoder("latin1").decode(bytes);

  // A header more than 1 KiB in is treated as absent: repair prepends one and
  // must then shift every recovered offset by its length.
  const headerIndex = text.indexOf("%PDF-");
  const hasHeader = headerIndex >= 0 && headerIndex < 1024;
  const hasEof = text.includes("%%EOF");

  // Exclude stream contents so embedded markers (e.g. duplicate object headers) are skipped
  const streamRanges: [number, number][] = [];
  const streamRegex = /\bstream(?:\r\n|\r|\n)/g;
  let sMatch: RegExpExecArray | null;
  while ((sMatch = streamRegex.exec(text)) !== null) {
    const contentStart = streamRegex.lastIndex;
    const endIdx = text.indexOf("endstream", contentStart);
    if (endIdx !== -1) {
      streamRanges.push([sMatch.index, endIdx + 9]);
      streamRegex.lastIndex = endIdx + 9;
    }
  }

  const objRegex = /\b(\d{1,10})\s+\d{1,5}\s+obj\b/g;
  let rootObject: number | null = null;
  let match: RegExpExecArray | null;
  let rangeIdx = 0;

  while ((match = objRegex.exec(text)) !== null) {
    while (rangeIdx < streamRanges.length && streamRanges[rangeIdx][1] <= match.index) {
      rangeIdx++;
    }
    if (rangeIdx < streamRanges.length && match.index >= streamRanges[rangeIdx][0]) {
      objRegex.lastIndex = streamRanges[rangeIdx][1];
      continue;
    }

    const objNum = Number.parseInt(match[1], 10);
    if (objNum > MAX_RECOVERABLE_OBJECTS) {
      throw new Error(
        `Object number ${objNum} exceeds safety limit of ${MAX_RECOVERABLE_OBJECTS}.`,
      );
    }

    // Last occurrence wins: incremental updates append replacement objects,
    // and the newest definition is the live one.
    objectOffsets.set(objNum, match.index);

    const bodyEnd = text.indexOf("endobj", match.index);
    const rawBody = text.slice(
      match.index,
      bodyEnd === -1 ? Math.min(text.length, match.index + 4096) : bodyEnd,
    );
    // Truncate at the first stream keyword so stream payloads aren't mistaken for object dictionary
    const streamIdx = rawBody.search(/\bstream(?:\r\n|\r|\n)/);
    const dictBody = streamIdx !== -1 ? rawBody.slice(0, streamIdx) : rawBody;
    if (/\/Type\s*\/Catalog\b/.test(dictBody)) {
      // Likewise, an updated document appends a newer catalog.
      rootObject = objNum;
    }
  }

  return { objectOffsets, hasHeader, hasEof, rootObject };
}

/**
 * Synthesize a repaired cross-reference table and minimal trailer dictionary.
 * `offsetShift` accounts for a `%PDF-` header prepended by the caller, which
 * moves every recovered object forward by that many bytes.
 */
export function buildSyntheticXrefTrailer(
  offsets: Map<number, number>,
  rootObj: number = 1,
  offsetShift: number = 0,
): string {
  let maxObj = 1;
  for (const key of offsets.keys()) {
    if (key > maxObj) maxObj = key;
  }
  if (maxObj > MAX_RECOVERABLE_OBJECTS) {
    throw new Error(
      `Cross-reference table size ${maxObj + 1} exceeds safety limit of ${MAX_RECOVERABLE_OBJECTS}.`,
    );
  }
  let xref = `xref\n0 ${maxObj + 1}\n0000000000 65535 f \n`;

  for (let i = 1; i <= maxObj; i++) {
    const off = offsets.get(i);
    if (off !== undefined) {
      const pad = String(off + offsetShift).padStart(10, "0");
      xref += `${pad} 00000 n \n`;
    } else {
      xref += `0000000000 65535 f \n`;
    }
  }

  const trailer = `trailer\n<< /Size ${maxObj + 1} /Root ${rootObj} 0 R >>\nstartxref\n`;
  return `${xref}${trailer}`;
}

/**
 * Execute PDF recovery. Tries QPDF WASM first, falls back to JS xref salvage.
 */
export async function repairCorruptPdf(
  pdfBytes: Uint8Array,
  onProgress?: (pct: number) => void,
): Promise<RepairPdfResult> {
  onProgress?.(15);

  // Strategy 1: QPDF. Repairing a broken xref is implicit on read — there is
  // no `--repair-file` flag. Exit 0 is clean, exit 3 means "completed with
  // warnings"; both can still have produced a usable file.
  let qpdfDiagnostic: string;
  try {
    const result = await runQpdfCommand(["corrupt.pdf", "repaired.pdf"], [
      { name: "corrupt.pdf", data: pdfBytes },
    ]);

    const out = result.outputFiles.find((f) => f.name === "repaired.pdf");
    if (
      out &&
      out.data.length > 0 &&
      (result.exitCode === 0 || result.exitCode === 3)
    ) {
      onProgress?.(100);
      const warnings: EngineWarning[] =
        result.exitCode === 3
          ? [
              {
                code: "qpdf-repair-warnings",
                engine: "qpdf",
                severity: "warn",
                message:
                  "QPDF repaired the document with structural warnings; verify the output pages.",
                ...(result.stdout ? { detail: summarizeLog(result.stdout) } : {}),
              },
            ]
          : [];
      return {
        repairedBytes: out.data,
        method: "qpdf-deep-repair",
        message: "Successfully rebuilt PDF xref table and recovered document structure.",
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }
    qpdfDiagnostic = result.stdout;
  } catch (err) {
    qpdfDiagnostic = toErrorMessage(err, "");
    console.warn("[repairPdf] QPDF WASM failed, attempting JS salvage:", err);
  }

  onProgress?.(60);

  // Strategy 2: JS XREF salvage. When QPDF also failed, say why it did — the
  // user's file may simply be empty, and "no valid objects" alone is vague.
  const qpdfNote = qpdfDiagnostic
    ? ` QPDF reported: ${summarizeLog(qpdfDiagnostic)}`
    : "";
  const { objectOffsets, hasHeader, rootObject } =
    (await salvagePdfObjectsWasm(pdfBytes, MAX_RECOVERABLE_OBJECTS)) ??
    salvagePdfObjects(pdfBytes);
  if (objectOffsets.size === 0) {
    throw new EngineError(
      `Unable to recover document: no valid PDF objects could be found in the file.${qpdfNote}`,
      "qpdf",
      { log: cleanLogLines(qpdfDiagnostic) },
    );
  }
  if (rootObject === null) {
    throw new EngineError(
      `Unable to recover document: no document catalog (/Type /Catalog) survived, so the rebuilt file would not open.${qpdfNote}`,
      "qpdf",
      { log: cleanLogLines(qpdfDiagnostic) },
    );
  }

  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let headerLen = 0;

  if (!hasHeader) {
    const header = enc.encode("%PDF-1.7\n%\u00e2\u00e3\u00cf\u00d3\n");
    chunks.push(header);
    headerLen = header.length;
  }
  chunks.push(pdfBytes);

  const currentLen = chunks.reduce((acc, c) => acc + c.length, 0);
  const syntheticXref = buildSyntheticXrefTrailer(objectOffsets, rootObject, headerLen);
  const footer = `${syntheticXref}${currentLen}\n%%EOF\n`;
  chunks.push(enc.encode(footer));

  const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
  const combined = new Uint8Array(totalLen);
  let pos = 0;
  for (const c of chunks) {
    combined.set(c, pos);
    pos += c.length;
  }

  // Validate the resulting PDF before reporting success: load with pdf-lib and require at least one page
  try {
    const { PDFDocument } = await getPdfLib();
    const parsedDoc = await PDFDocument.load(combined, { ignoreEncryption: true });
    if (parsedDoc.getPageCount() < 1) {
      throw new Error("Salvaged PDF has 0 accessible pages");
    }
  } catch (err) {
    throw new EngineError(
      `Synthesized PDF failed structural validation: ${(err as Error).message}`,
      "qpdf",
    );
  }

  onProgress?.(100);
  const warnings: EngineWarning[] = [
    {
      code: "qpdf-js-salvage-fallback",
      engine: "qpdf",
      severity: "warn",
      message:
        "QPDF repair could not parse this file; rebuilt a synthetic XREF table using JavaScript salvage.",
      ...(qpdfDiagnostic ? { detail: summarizeLog(qpdfDiagnostic) } : {}),
    },
  ];
  return {
    repairedBytes: combined,
    method: "js-salvage-xref",
    message: `Salvaged ${objectOffsets.size} PDF objects and appended synthetic cross-reference table.`,
    warnings,
  };
}

export type Mp4RepairResult =
  | { ok: true; repairedBytes: Uint8Array; message: string }
  | { ok: false; reason: string; alreadyValid: boolean };

/**
 * Inspect an MP4 container for an unfinalized recording.
 *
 * A missing `moov` atom means the recording index was never written; the media
 * data alone is not enough to rebuild it, so this reports an honest failure
 * instead of handing the untouched input back as "repaired".
 */
const MP4_OFFSET_CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl"]);
const MAX_MP4_BOX_DEPTH = 32;

function readMp4BoxHeader(
  dv: DataView,
  bytes: Uint8Array,
  offset: number,
  end: number,
): { type: string; boxSize: number; headerSize: number } | null {
  if (offset + 8 > end) return null;
  const rawSize = dv.getUint32(offset, false);
  const type = String.fromCharCode(
    bytes[offset + 4],
    bytes[offset + 5],
    bytes[offset + 6],
    bytes[offset + 7],
  );
  if (rawSize === 0) {
    return { type, boxSize: end - offset, headerSize: 8 };
  }
  if (rawSize === 1) {
    if (offset + 16 > end) return null;
    const largeSize = dv.getBigUint64(offset + 8, false);
    if (largeSize < 16n || largeSize > BigInt(end - offset)) return null;
    return { type, boxSize: Number(largeSize), headerSize: 16 };
  }
  if (rawSize < 8 || offset + rawSize > end) return null;
  return { type, boxSize: rawSize, headerSize: 8 };
}

interface Mp4ChunkOffsetEntry {
  kind: "stco" | "co64";
  pos: number;
  value: bigint;
}

interface Mp4MoovChunkScan {
  ok: boolean;
  reason?: string;
  tableCount: number;
  entries: Mp4ChunkOffsetEntry[];
}

function collectMoovChunkOffsets(
  dv: DataView,
  bytes: Uint8Array,
  moovRanges: Array<{ start: number; end: number }>,
): Mp4MoovChunkScan {
  const stack: Array<{ start: number; end: number; depth: number }> = [];
  for (let i = moovRanges.length - 1; i >= 0; i--) {
    stack.push({ start: moovRanges[i].start, end: moovRanges[i].end, depth: 1 });
  }

  let tableCount = 0;
  const entries: Mp4ChunkOffsetEntry[] = [];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.depth > MAX_MP4_BOX_DEPTH) {
      return {
        ok: false,
        reason: "MP4 container nesting exceeds safe depth limit.",
        tableCount,
        entries,
      };
    }

    let offset = frame.start;
    while (offset < frame.end) {
      const hdr = readMp4BoxHeader(dv, bytes, offset, frame.end);
      if (!hdr) {
        return {
          ok: false,
          reason: "Malformed box header inside MOOV.",
          tableCount,
          entries,
        };
      }
      const boxEnd = offset + hdr.boxSize;
      const payloadStart = offset + hdr.headerSize;

      if (MP4_OFFSET_CONTAINERS.has(hdr.type)) {
        if (frame.depth + 1 > MAX_MP4_BOX_DEPTH) {
          return {
            ok: false,
            reason: "MP4 container nesting exceeds safe depth limit.",
            tableCount,
            entries,
          };
        }
        stack.push({ start: payloadStart, end: boxEnd, depth: frame.depth + 1 });
      } else if (hdr.type === "stco") {
        if (payloadStart + 8 > boxEnd) {
          return { ok: false, reason: "Truncated stco table.", tableCount, entries };
        }
        const count = dv.getUint32(payloadStart + 4, false);
        const entriesStart = payloadStart + 8;
        if (entriesStart + count * 4 > boxEnd) {
          return { ok: false, reason: "Invalid stco entry count.", tableCount, entries };
        }
        for (let i = 0; i < count; i++) {
          const pos = entriesStart + i * 4;
          entries.push({
            kind: "stco",
            pos,
            value: BigInt(dv.getUint32(pos, false)),
          });
        }
        tableCount++;
      } else if (hdr.type === "co64") {
        if (payloadStart + 8 > boxEnd) {
          return { ok: false, reason: "Truncated co64 table.", tableCount, entries };
        }
        const count = dv.getUint32(payloadStart + 4, false);
        const entriesStart = payloadStart + 8;
        if (entriesStart + count * 8 > boxEnd) {
          return { ok: false, reason: "Invalid co64 entry count.", tableCount, entries };
        }
        for (let i = 0; i < count; i++) {
          const pos = entriesStart + i * 8;
          entries.push({
            kind: "co64",
            pos,
            value: dv.getBigUint64(pos, false),
          });
        }
        tableCount++;
      }

      offset = boxEnd;
    }
  }

  return { ok: true, tableCount, entries };
}

function resolveFtypPrependDelta(
  entries: Mp4ChunkOffsetEntry[],
  mdatRanges: Array<{ payloadStart: number; end: number }>,
  ftypSize: number,
): { ok: true; appliedDelta: number } | { ok: false; reason: string } {
  if (entries.length === 0) return { ok: true, appliedDelta: 0 };
  if (mdatRanges.length === 0) {
    return {
      ok: false,
      reason:
        "Missing ftyp header could not be safely prepended because chunk offsets cannot be validated without an mdat box.",
    };
  }

  const bigDelta = BigInt(ftypSize);
  const inAnyMdat = (val: bigint, shift: bigint): boolean =>
    mdatRanges.some(
      (r) => val >= BigInt(r.payloadStart) + shift && val < BigInt(r.end) + shift,
    );

  // `fitsShifted`: offsets currently point into `bytes`'s mdat payload, so adding `ftypSize`
  // keeps them aligned after prepending `ftyp`.
  const fitsShifted = entries.every((e) => inAnyMdat(e.value, 0n));
  // `fitsUnshifted`: offsets already point into the post-prepend mdat payload (a 24-byte `ftyp`
  // was stripped without rewriting `moov`), so prepending `ftyp` restores them with zero shift.
  const fitsUnshifted = entries.every((e) => inAnyMdat(e.value, bigDelta));

  if (fitsShifted && !fitsUnshifted) {
    return { ok: true, appliedDelta: ftypSize };
  }
  if (fitsUnshifted && !fitsShifted) {
    return { ok: true, appliedDelta: 0 };
  }
  if (fitsShifted && fitsUnshifted) {
    let minOffset = entries[0].value;
    for (let i = 1; i < entries.length; i++) {
      if (entries[i].value < minOffset) minOffset = entries[i].value;
    }
    const matchesOmittedStart = mdatRanges.some(
      (r) => minOffset === BigInt(r.payloadStart),
    );
    const matchesStrippedStart = mdatRanges.some(
      (r) => minOffset === BigInt(r.payloadStart) + bigDelta,
    );
    if (matchesOmittedStart && !matchesStrippedStart) {
      return { ok: true, appliedDelta: ftypSize };
    }
    if (matchesStrippedStart && !matchesOmittedStart) {
      return { ok: true, appliedDelta: 0 };
    }
    return {
      ok: false,
      reason:
        "Missing ftyp header could not be safely prepended because MOOV chunk offsets are ambiguous between a stripped 24-byte ftyp and an omitted ftyp.",
    };
  }

  return {
    ok: false,
    reason:
      "Missing ftyp header could not be safely prepended because MOOV chunk offsets (stco/co64) do not match the mdat payload bounds.",
  };
}

export function inspectAndRepairMp4Moov(bytes: Uint8Array): Mp4RepairResult {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let hasFtyp = false;
  let hasMdat = false;
  let hasMoov = false;
  let hasMoof = false;
  const moovRanges: Array<{ start: number; end: number }> = [];
  const mdatRanges: Array<{ payloadStart: number; end: number }> = [];
  let offset = 0;

  while (offset + 8 <= bytes.length) {
    const hdr = readMp4BoxHeader(dv, bytes, offset, bytes.length);
    if (!hdr) break;

    if (hdr.type === "ftyp") hasFtyp = true;
    if (hdr.type === "mdat") {
      hasMdat = true;
      mdatRanges.push({
        payloadStart: offset + hdr.headerSize,
        end: offset + hdr.boxSize,
      });
    }
    if (hdr.type === "moof") hasMoof = true;
    if (hdr.type === "moov") {
      hasMoov = true;
      moovRanges.push({
        start: offset + hdr.headerSize,
        end: offset + hdr.boxSize,
      });
    }

    offset += hdr.boxSize;
  }

  if (!hasMoov) {
    if (!hasMdat) {
      return {
        ok: false,
        alreadyValid: false,
        reason: "Invalid MP4 payload: missing media data (mdat) box.",
      };
    }
    return {
      ok: false,
      alreadyValid: false,
      reason:
        "This recording has no MOOV index, which cannot be rebuilt from the media data alone. " +
        "Re-save it from the app that recorded it (playing to the end usually finalizes it), " +
        "or use a dedicated MOOV-recovery tool.",
    };
  }

  // A finalized container that only lost its `ftyp` box is fixable when we can
  // determine unambiguously whether chunk offsets (stco/co64) need shifting by
  // the inserted 24-byte header or already account for it.
  if (!hasFtyp) {
    if (hasMoof) {
      return {
        ok: false,
        alreadyValid: false,
        reason:
          "This fragmented MP4 (moof) is missing its ftyp header; prepending ftyp safely requires rewriting fragment base offsets.",
      };
    }
    const ftypBox = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, // size 24
      0x66, 0x74, 0x79, 0x70, // ftyp
      0x69, 0x73, 0x6f, 0x6d, // isom
      0x00, 0x00, 0x02, 0x00, // minor version
      0x69, 0x73, 0x6f, 0x6d, // isom
      0x6d, 0x70, 0x34, 0x32, // mp42
    ]);

    const delta = ftypBox.length;
    const scan = collectMoovChunkOffsets(dv, bytes, moovRanges);
    if (!scan.ok) {
      return {
        ok: false,
        alreadyValid: false,
        reason:
          scan.reason ??
          "Missing ftyp header could not be safely prepended because MOOV chunk offsets (stco/co64) could not be inspected.",
      };
    }

    const decision = resolveFtypPrependDelta(scan.entries, mdatRanges, delta);
    if (!decision.ok) {
      return {
        ok: false,
        alreadyValid: false,
        reason: decision.reason,
      };
    }

    const appliedDelta = BigInt(decision.appliedDelta);
    if (appliedDelta !== 0n) {
      for (const entry of scan.entries) {
        const nextVal = entry.value + appliedDelta;
        if (entry.kind === "stco" && (nextVal < 0n || nextVal > 0xffffffffn)) {
          return {
            ok: false,
            alreadyValid: false,
            reason:
              "Missing ftyp header could not be safely prepended because an stco chunk offset would overflow 32 bits.",
          };
        }
        if (entry.kind === "co64" && (nextVal < 0n || nextVal > 0xffffffffffffffffn)) {
          return {
            ok: false,
            alreadyValid: false,
            reason:
              "Missing ftyp header could not be safely prepended because a co64 chunk offset would overflow 64 bits.",
          };
        }
      }
    }

    const out = new Uint8Array(delta + bytes.length);
    out.set(ftypBox, 0);
    out.set(bytes, delta);

    if (appliedDelta !== 0n) {
      const outDv = new DataView(out.buffer, out.byteOffset, out.byteLength);
      for (const entry of scan.entries) {
        const nextVal = entry.value + appliedDelta;
        if (entry.kind === "stco") {
          outDv.setUint32(entry.pos + delta, Number(nextVal), false);
        } else {
          outDv.setBigUint64(entry.pos + delta, nextVal, false);
        }
      }
    }

    let message = "Prepended the missing MP4 header box (ftyp).";
    if (scan.tableCount > 0 && appliedDelta !== 0n) {
      message = `Prepended the missing MP4 header box (ftyp) and shifted ${scan.tableCount} chunk offset table(s) by +${delta} bytes.`;
    } else if (scan.tableCount > 0) {
      message = `Prepended the missing MP4 header box (ftyp) and preserved ${scan.tableCount} existing chunk offset table(s).`;
    }

    return {
      ok: true,
      repairedBytes: out,
      message,
    };
  }

  return {
    ok: false,
    alreadyValid: true,
    reason: "This MP4 already contains a valid MOOV atom, so there is nothing to repair.",
  };
}
