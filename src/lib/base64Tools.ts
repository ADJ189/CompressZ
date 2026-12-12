/**
 * base64Tools.ts — Chunk-safe Base64 / Data URI encoder & decoder with MIME sniffing.
 */
import { isPngSignature, isWebpSignature } from "./bytes";
import { EngineError } from "./engineError";

export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
    bin += String.fromCharCode.apply(null, Array.from(slice));
  }
  return btoa(bin);
}

export function bytesToDataUri(bytes: Uint8Array, mime = "application/octet-stream"): string {
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

function sniffMimeFromBytes(bytes: Uint8Array): string {
  if (isPngSignature(bytes)) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (isWebpSignature(bytes)) return "image/webp";
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return "image/gif";
  }
  if (bytes.length >= 4 && bytes[0] === 0x71 && bytes[1] === 0x6f && bytes[2] === 0x69 && bytes[3] === 0x66) {
    return "image/qoi";
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  if (bytes.length >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
    return "application/pdf";
  }
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    return "application/zip";
  }
  return "application/octet-stream";
}

/** Decode a Base64 string or `data:...;base64,...` URI into bytes + detected MIME type. */
export function decodeBase64Payload(input: string): { bytes: Uint8Array; mime: string } {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new EngineError("Base64 input is empty.", "input");
  }

  let declaredMime = "";
  let b64 = trimmed;
  const dataUriMatch = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/is.exec(trimmed);
  if (dataUriMatch) {
    declaredMime = (dataUriMatch[1] ?? "").trim().toLowerCase();
    b64 = dataUriMatch[2];
  }

  // Normalize whitespace & URL-safe Base64 alphabet (- and _)
  const normalized = b64.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!normalized || normalized.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    throw new EngineError("The text is not valid Base64 data.", "input");
  }
  const padNeeded = normalized.length % 4 === 0 ? 0 : 4 - (normalized.length % 4);
  const padded = normalized + "=".repeat(padNeeded);
  if (padded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(padded)) {
    throw new EngineError("The text is not valid Base64 data.", "input");
  }

  let bin: string;
  try {
    bin = atob(padded);
  } catch (err) {
    throw new EngineError("The text could not be decoded as Base64.", "input", {
      log: [err instanceof Error ? err.message : String(err)],
    });
  }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }

  const mime = declaredMime || sniffMimeFromBytes(bytes);
  return { bytes, mime };
}
