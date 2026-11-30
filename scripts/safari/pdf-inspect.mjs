import { inflateRawSync, inflateSync } from "node:zlib";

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
