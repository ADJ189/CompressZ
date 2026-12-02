import { inflateRawSync, inflateSync } from "node:zlib";

const STREAM_TOKEN = Buffer.from("stream", "latin1");
const END_STREAM_TOKEN = Buffer.from("endstream", "latin1");

function isPdfSpace(ch) {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\0";
}

function isAsciiDigit(ch) {
  return ch >= "0" && ch <= "9";
}

function isPdfBoundary(ch) {
  return (
    isPdfSpace(ch) ||
    ch === "/" ||
    ch === "<" ||
    ch === ">" ||
    ch === "[" ||
    ch === "]" ||
    ch === "(" ||
    ch === ")" ||
    ch === "%" ||
    ch === "{" ||
    ch === "}"
  );
}

/**
 * Walk backward from `keywordIdx` to parse `<objNum> <genNum> <ws>` preceding a PDF keyword
 * (`obj` or `R`) in strictly linear time without regex backtracking.
 */
function parsePrecedingObjGenPair(text, keywordIdx) {
  let p = keywordIdx - 1;
  const ws2End = p;
  while (p >= 0 && isPdfSpace(text[p])) p--;
  if (p === ws2End) return null;

  const genEnd = p;
  while (p >= 0 && isAsciiDigit(text[p])) p--;
  if (p === genEnd) return null;

  const ws1End = p;
  while (p >= 0 && isPdfSpace(text[p])) p--;
  if (p === ws1End) return null;

  const numEnd = p;
  while (p >= 0 && isAsciiDigit(text[p])) p--;
  if (p === numEnd) return null;
  if (p >= 0 && !isPdfBoundary(text[p])) return null;

  return Number(text.slice(p + 1, numEnd + 1));
}

function extractIndirectRefIds(segment) {
  const ids = [];
  let pos = 0;
  while (pos < segment.length) {
    const rIdx = segment.indexOf("R", pos);
    if (rIdx < 0) break;
    const after = rIdx + 1;
    pos = after;
    if (after < segment.length && !isPdfBoundary(segment[after])) continue;
    const objNum = parsePrecedingObjGenPair(segment, rIdx);
    if (objNum !== null) ids.push(objNum);
  }
  return ids;
}

function tryDecompressDeflate(slice) {
  const trimmed =
    slice.length > 0 && (slice[slice.length - 1] === 0x0a || slice[slice.length - 1] === 0x0d)
      ? slice.subarray(0, slice.length - 1)
      : slice;
  try {
    return inflateSync(trimmed).toString("latin1");
  } catch {
    try {
      return inflateRawSync(trimmed).toString("latin1");
    } catch {
      // Not deflate-compressed (e.g. raw ASCII or font stream)
      return null;
    }
  }
}

function appendHexDecodedChunks(chunks) {
  const decodedHex = [];
  for (const chunk of chunks) {
    for (const match of chunk.matchAll(/<([0-9a-fA-F]{4,})>/g)) {
      const hex = match[1];
      if (!hex || hex.length % 2 !== 0) continue;
      const rawBuf = Buffer.from(hex, "hex");
      if (hex.toUpperCase().startsWith("FEFF") && rawBuf.length >= 4) {
        const swapped = Buffer.from(rawBuf.subarray(2));
        swapped.swap16();
        decodedHex.push(swapped.toString("utf16le"));
      } else {
        decodedHex.push(rawBuf.toString("latin1"));
      }
    }
  }
  return [...chunks, ...decodedHex].join("\n");
}

function findNextStreamSlice(bytes, fromIndex, maxEnd = bytes.length) {
  const sIdx = bytes.indexOf(STREAM_TOKEN, fromIndex);
  if (sIdx < 0 || sIdx >= maxEnd) return null;
  let dataStart = sIdx + STREAM_TOKEN.length;
  if (bytes[dataStart] === 0x0d && bytes[dataStart + 1] === 0x0a) dataStart += 2;
  else if (bytes[dataStart] === 0x0a || bytes[dataStart] === 0x0d) dataStart += 1;
  const eIdx = bytes.indexOf(END_STREAM_TOKEN, dataStart);
  if (eIdx < 0 || eIdx > maxEnd) return null;
  return {
    slice: bytes.subarray(dataStart, eIdx),
    nextPos: eIdx + END_STREAM_TOKEN.length,
  };
}

function decodeStreamChunk(slice) {
  const candidates = [slice.toString("latin1")];
  const inflated = tryDecompressDeflate(slice);
  if (inflated !== null) candidates.push(inflated);
  return appendHexDecodedChunks(candidates);
}

function extractObjStmStream(dict, slice) {
  if (/\/Filter\b/.test(dict)) {
    return tryDecompressDeflate(slice);
  }
  return slice.toString("latin1");
}

function unpackObjectStream(dict, slice, objects) {
  const nMatch = dict.match(/\/N\s+(\d+)/);
  const firstMatch = dict.match(/\/First\s+(\d+)/);
  if (!nMatch || !firstMatch) return;
  const n = Number(nMatch[1]);
  const first = Number(firstMatch[1]);
  if (!Number.isFinite(n) || !Number.isFinite(first) || n <= 0 || first <= 0) return;

  const decoded = extractObjStmStream(dict, slice);
  if (decoded === null || first > decoded.length) return;

  const headerTokens = decoded.slice(0, first).trim().split(/\s+/);
  if (headerTokens.length < n * 2) return;

  const entries = [];
  for (let i = 0; i < n; i++) {
    const objNum = Number(headerTokens[i * 2]);
    const relOff = Number(headerTokens[i * 2 + 1]);
    if (!Number.isFinite(objNum) || !Number.isFinite(relOff) || relOff < 0) continue;
    const absStart = first + relOff;
    if (absStart >= decoded.length) continue;
    entries.push({ objNum, absStart });
  }
  if (entries.length === 0) return;

  entries.sort((a, b) => a.absStart - b.absStart);
  for (let i = 0; i < entries.length; i++) {
    const start = entries[i].absStart;
    const end = i + 1 < entries.length ? entries[i + 1].absStart : decoded.length;
    if (end <= start) continue;
    objects.set(entries[i].objNum, {
      dict: decoded.slice(start, end),
      streamText: "",
    });
  }
}

function parsePdfObjects(bytes) {
  const raw = bytes.toString("latin1");
  const objects = new Map();
  const objStreams = [];
  let pos = 0;

  while (pos < raw.length) {
    const objIdx = raw.indexOf("obj", pos);
    if (objIdx < 0) break;
    const bodyStart = objIdx + 3;
    pos = bodyStart;
    if (bodyStart < raw.length && !isPdfBoundary(raw[bodyStart])) continue;

    const objNum = parsePrecedingObjGenPair(raw, objIdx);
    if (objNum === null) continue;

    const endObjIdx = raw.indexOf("endobj", bodyStart);
    if (endObjIdx < 0) continue;
    const objRaw = raw.slice(bodyStart, endObjIdx);
    const foundStream = findNextStreamSlice(bytes, bodyStart, endObjIdx);
    const streamText = foundStream ? decodeStreamChunk(foundStream.slice) : "";
    objects.set(objNum, { dict: objRaw, streamText });
    if (foundStream && /\/Type\s*\/ObjStm\b/.test(objRaw)) {
      objStreams.push({ dict: objRaw, slice: foundStream.slice });
    }
  }

  for (const stm of objStreams) {
    unpackObjectStream(stm.dict, stm.slice, objects);
  }
  return objects;
}

/** Walk the PDF /Pages tree in /Kids order and return decoded content stream text per page. */
export function extractPdfPageTexts(bytes) {
  const raw = bytes.toString("latin1");
  const objects = parsePdfObjects(bytes);

  // Locate Root catalog -> Pages root object number, or fall back to first /Type /Pages object
  let pagesRootId = null;
  const rootMatches = Array.from(raw.matchAll(/\/Root\s+(\d+)\s+\d+\s+R/g));
  const lastRoot = rootMatches.length > 0 ? rootMatches[rootMatches.length - 1] : null;
  if (lastRoot) {
    const catalog = objects.get(Number(lastRoot[1]));
    const pagesMatch = catalog?.dict.match(/\/Pages\s+(\d+)\s+\d+\s+R/);
    if (pagesMatch) pagesRootId = Number(pagesMatch[1]);
  }
  if (pagesRootId === null) {
    for (const [id, obj] of objects.entries()) {
      if (/\/Type\s*\/Pages\b/.test(obj.dict)) {
        pagesRootId = id;
        break;
      }
    }
  }
  if (pagesRootId === null) return [];

  const pageTexts = [];
  const visited = new Set();

  const walkNode = (nodeId) => {
    if (visited.has(nodeId)) return;
    visited.add(nodeId);
    const node = objects.get(nodeId);
    if (!node) return;
    if (/\/Type\s*\/Pages\b/.test(node.dict) || /\/Kids\s*\[/.test(node.dict)) {
      const kidsMatch = node.dict.match(/\/Kids\s*\[([^\]]*)\]/);
      if (!kidsMatch) return;
      for (const kidId of extractIndirectRefIds(kidsMatch[1])) {
        walkNode(kidId);
      }
      return;
    }
    const contentRefs = [];
    const arrMatch = node.dict.match(/\/Contents\s*\[([^\]]*)\]/);
    if (arrMatch) {
      contentRefs.push(...extractIndirectRefIds(arrMatch[1]));
    } else {
      const singleMatch = node.dict.match(/\/Contents\s+(\d+)\s+\d+\s+R/);
      if (singleMatch) contentRefs.push(Number(singleMatch[1]));
    }
    const text = contentRefs
      .map((cid) => objects.get(cid)?.streamText ?? "")
      .join("\n");
    pageTexts.push(text);
  };

  walkNode(pagesRootId);
  return pageTexts;
}

/** Extract uncompressed and Flate-decoded stream text from a PDF Buffer for verification. */
export function extractPdfStreamText(bytes) {
  const chunks = [bytes.toString("latin1")];
  let pos = 0;
  while (pos < bytes.length) {
    const found = findNextStreamSlice(bytes, pos);
    if (!found) break;
    const inflated = tryDecompressDeflate(found.slice);
    if (inflated !== null) chunks.push(inflated);
    pos = found.nextPos;
  }
  return appendHexDecodedChunks(chunks);
}
