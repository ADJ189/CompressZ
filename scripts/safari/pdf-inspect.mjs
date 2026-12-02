import { inflateRawSync, inflateSync } from "node:zlib";

function decodeStreamChunk(slice) {
  const trimmed =
    slice.length > 0 && (slice[slice.length - 1] === 0x0a || slice[slice.length - 1] === 0x0d)
      ? slice.subarray(0, slice.length - 1)
      : slice;
  const rawText = slice.toString("latin1");
  const candidates = [rawText];
  try {
    candidates.push(inflateSync(trimmed).toString("latin1"));
  } catch {
    try {
      candidates.push(inflateRawSync(trimmed).toString("latin1"));
    } catch {
      // Not deflate-compressed (e.g. raw ASCII or font stream)
    }
  }
  const decodedHex = [];
  for (const chunk of candidates) {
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
  return [...candidates, ...decodedHex].join("\n");
}

function parsePdfObjects(bytes) {
  const raw = bytes.toString("latin1");
  const objects = new Map();
  const objRx = /(\d+)\s+(\d+)\s+obj\b/g;
  const streamToken = Buffer.from("stream", "latin1");
  const endStreamToken = Buffer.from("endstream", "latin1");

  for (const match of raw.matchAll(objRx)) {
    const objNum = Number(match[1]);
    const bodyStart = (match.index ?? 0) + match[0].length;
    const endObjIdx = raw.indexOf("endobj", bodyStart);
    if (endObjIdx < 0) continue;
    const objRaw = raw.slice(bodyStart, endObjIdx);
    const sIdx = bytes.indexOf(streamToken, bodyStart);
    let streamText = "";
    if (sIdx >= 0 && sIdx < endObjIdx) {
      let dataStart = sIdx + streamToken.length;
      if (bytes[dataStart] === 0x0d && bytes[dataStart + 1] === 0x0a) dataStart += 2;
      else if (bytes[dataStart] === 0x0a || bytes[dataStart] === 0x0d) dataStart += 1;
      const eIdx = bytes.indexOf(endStreamToken, dataStart);
      if (eIdx >= 0 && eIdx <= endObjIdx) {
        streamText = decodeStreamChunk(bytes.subarray(dataStart, eIdx));
      }
    }
    objects.set(objNum, { dict: objRaw, streamText });
  }
  return objects;
}

/** Walk the PDF /Pages tree in /Kids order and return decoded content stream text per page. */
export function extractPdfPageTexts(bytes) {
  const raw = bytes.toString("latin1");
  const objects = parsePdfObjects(bytes);

  // Locate Root catalog -> Pages root object number, or fall back to first /Type /Pages object
  let pagesRootId = null;
  const rootMatch = raw.match(/\/Root\s+(\d+)\s+\d+\s+R/);
  if (rootMatch) {
    const catalog = objects.get(Number(rootMatch[1]));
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
      for (const ref of kidsMatch[1].matchAll(/(\d+)\s+\d+\s+R/g)) {
        walkNode(Number(ref[1]));
      }
      return;
    }
    const contentRefs = [];
    const arrMatch = node.dict.match(/\/Contents\s*\[([^\]]*)\]/);
    if (arrMatch) {
      for (const ref of arrMatch[1].matchAll(/(\d+)\s+\d+\s+R/g)) {
        contentRefs.push(Number(ref[1]));
      }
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
  const raw = bytes.toString("latin1");
  const chunks = [raw];
  const streamToken = Buffer.from("stream", "latin1");
  const endStreamToken = Buffer.from("endstream", "latin1");
  let pos = 0;
  while (pos < bytes.length) {
    const sIdx = bytes.indexOf(streamToken, pos);
    if (sIdx < 0) break;
    let dataStart = sIdx + streamToken.length;
    if (bytes[dataStart] === 0x0d && bytes[dataStart + 1] === 0x0a) dataStart += 2;
    else if (bytes[dataStart] === 0x0a || bytes[dataStart] === 0x0d) dataStart += 1;
    const eIdx = bytes.indexOf(endStreamToken, dataStart);
    if (eIdx < 0) break;
    const slice = bytes.subarray(dataStart, eIdx);
    const trimmed =
      slice.length > 0 && (slice[slice.length - 1] === 0x0a || slice[slice.length - 1] === 0x0d)
        ? slice.subarray(0, slice.length - 1)
        : slice;
    try {
      chunks.push(inflateSync(trimmed).toString("latin1"));
    } catch {
      try {
        chunks.push(inflateRawSync(trimmed).toString("latin1"));
      } catch {
        // Not deflate-compressed (e.g. raw ASCII or font stream)
      }
    }
    pos = eIdx + endStreamToken.length;
  }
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
