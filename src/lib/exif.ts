/**
 * exif.ts — Lossless binary metadata inspector, editor, and privacy stripper
 * for JPEG, PNG, and WebP images.
 *
 * Operates directly on container segments/chunks without decoding or re-encoding
 * image pixel data (zero quality loss). Pure TypeScript, zero Svelte/DOM imports.
 */

import {
  concatUint8Arrays,
  isPngSignature,
  isWebpSignature,
  makePngChunk,
  readFourCC,
} from "./bytes";
import { stripContainerMetadataCoreWasmSync } from "./wasm/coreWasm";

export type MetadataContainerFormat = "jpeg" | "png" | "webp" | "unknown";

export interface ImageMetadataReport {
  format: MetadataContainerFormat;
  hasExif: boolean;
  hasGps: boolean;
  hasXmp: boolean;
  hasIptc: boolean;
  hasIcc: boolean;
  segments: string[];
  tags: Record<string, string>;
  gps?: { latitude: number; longitude: number };
}

export interface ExifTagPatch {
  make?: string;
  model?: string;
  artist?: string;
  copyright?: string;
  description?: string;
  software?: string;
  dateTime?: string;
  orientation?: number;
}

export const MAX_EXIF_BYTES = 200 * 1024 * 1024;
/** Maximum ASCII characters decoded from any single metadata tag/comment to prevent OOM and DOM freezes. */
export const MAX_EXIF_TEXT_CHARS = 128 * 1024;
/** Maximum number of metadata tags retained in `report.tags` during inspection. */
export const MAX_EXIF_TAG_COUNT = 256;
/** Maximum aggregate characters (keys + values) retained in `report.tags` during inspection. */
export const MAX_EXIF_TOTAL_TEXT_CHARS = 512 * 1024;

interface TagBudget {
  count: number;
  chars: number;
}

function recordTag(
  tags: Record<string, string>,
  budget: TagBudget,
  key: string,
  value: string,
): void {
  if (!key) return;
  const hasExisting = Object.prototype.hasOwnProperty.call(tags, key);
  const existingLen = hasExisting ? tags[key].length : 0;
  if (!hasExisting && budget.count >= MAX_EXIF_TAG_COUNT) return;
  const keyCost = hasExisting ? 0 : key.length;
  const valueAllowance = MAX_EXIF_TOTAL_TEXT_CHARS - (budget.chars - existingLen) - keyCost;
  if (valueAllowance < 0) return;
  const capped = value.length > valueAllowance ? value.slice(0, valueAllowance) : value;
  if (!hasExisting) {
    budget.count++;
    budget.chars += key.length + capped.length;
  } else {
    budget.chars += capped.length - existingLen;
  }
  tags[key] = capped;
}

function readAscii(
  bytes: Uint8Array,
  start: number,
  len: number,
  maxChars = MAX_EXIF_TEXT_CHARS,
): string {
  const end = Math.min(bytes.length, start + len, start + maxChars);
  let out = "";
  for (let i = start; i < end; i++) {
    const ch = bytes[i];
    if (ch === 0) break;
    if (ch >= 32 && ch <= 126) out += String.fromCharCode(ch);
  }
  return out.trim();
}

function detectContainerFormat(bytes: Uint8Array, mime?: string): MetadataContainerFormat {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return "jpeg";
  if (isPngSignature(bytes)) return "png";
  if (isWebpSignature(bytes)) return "webp";
  if (mime === "image/jpeg") return "jpeg";
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  return "unknown";
}

// ── TIFF/EXIF IFD Reader ───────────────────────────────────────────────

const IFD0_TAG_NAMES: Record<number, string> = {
  0x010e: "ImageDescription",
  0x010f: "Make",
  0x0110: "Model",
  0x0112: "Orientation",
  0x0131: "Software",
  0x0132: "DateTime",
  0x013b: "Artist",
  0x8298: "Copyright",
};

const EXIF_SUB_TAG_NAMES: Record<number, string> = {
  0x9003: "DateTimeOriginal",
  0x9004: "CreateDate",
  0xa431: "SerialNumber",
  0xa434: "LensModel",
};

function readRational(view: DataView, offset: number, le: boolean): number | null {
  if (offset < 0 || offset + 8 > view.byteLength) return null;
  const num = view.getUint32(offset, le);
  const den = view.getUint32(offset + 4, le);
  if (den === 0) return null;
  return num / den;
}

function readDmsCoordinate(view: DataView, offset: number, le: boolean): number | null {
  const deg = readRational(view, offset, le);
  const min = readRational(view, offset + 8, le);
  const sec = readRational(view, offset + 16, le);
  if (deg === null || min === null || sec === null) return null;
  return deg + min / 60 + sec / 3600;
}

function parseIfdEntries(
  tiff: Uint8Array,
  view: DataView,
  ifdOffset: number,
  le: boolean,
  tagMap: Record<number, string>,
  outTags: Record<string, string>,
  budget: TagBudget,
): { exifOffset?: number; gpsOffset?: number } {
  if (ifdOffset < 8 || ifdOffset + 2 > tiff.length) return {};
  const count = view.getUint16(ifdOffset, le);
  if (count > 512 || ifdOffset + 2 + count * 12 > tiff.length) return {};

  let exifOffset: number | undefined;
  let gpsOffset: number | undefined;

  for (let i = 0; i < count; i++) {
    const entryOff = ifdOffset + 2 + i * 12;
    const tag = view.getUint16(entryOff, le);
    const type = view.getUint16(entryOff + 2, le);
    const valueCount = view.getUint32(entryOff + 4, le);
    const valueOrOffset = view.getUint32(entryOff + 8, le);

    if (tag === 0x8769 && type === 4) {
      exifOffset = valueOrOffset;
      continue;
    }
    if (tag === 0x8825 && type === 4) {
      gpsOffset = valueOrOffset;
      continue;
    }

    const name = tagMap[tag];
    if (!name) continue;

    if (type === 2 && valueCount > 0) {
      const strStart = valueCount <= 4 ? entryOff + 8 : valueOrOffset;
      if (strStart >= 0 && strStart + valueCount <= tiff.length) {
        const hasExisting = Object.prototype.hasOwnProperty.call(outTags, name);
        if (!hasExisting && budget.count >= MAX_EXIF_TAG_COUNT) continue;
        const existingLen = hasExisting ? outTags[name].length : 0;
        const keyCost = hasExisting ? 0 : name.length;
        const maxChars = Math.min(
          MAX_EXIF_TEXT_CHARS,
          MAX_EXIF_TOTAL_TEXT_CHARS - (budget.chars - existingLen) - keyCost,
        );
        if (maxChars <= 0) continue;
        const val = readAscii(tiff, strStart, valueCount, maxChars);
        if (val) recordTag(outTags, budget, name, val);
      }
    } else if (type === 3 && valueCount === 1) {
      recordTag(outTags, budget, name, String(view.getUint16(entryOff + 8, le)));
    }
  }

  return { exifOffset, gpsOffset };
}

function parseTiffExifBlock(
  tiff: Uint8Array,
  tags: Record<string, string>,
  budget: TagBudget,
): { hasGps: boolean; gps?: { latitude: number; longitude: number } } {
  if (tiff.length < 8) return { hasGps: false };
  const le = tiff[0] === 0x49 && tiff[1] === 0x49;
  const be = tiff[0] === 0x4d && tiff[1] === 0x4d;
  if (!le && !be) return { hasGps: false };

  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  if (view.getUint16(2, le) !== 42) return { hasGps: false };
  const firstIfd = view.getUint32(4, le);

  const { exifOffset, gpsOffset } = parseIfdEntries(
    tiff,
    view,
    firstIfd,
    le,
    IFD0_TAG_NAMES,
    tags,
    budget,
  );

  if (exifOffset !== undefined) {
    parseIfdEntries(tiff, view, exifOffset, le, EXIF_SUB_TAG_NAMES, tags, budget);
  }

  if (gpsOffset === undefined || gpsOffset < 8 || gpsOffset + 2 > tiff.length) {
    return { hasGps: false };
  }

  const gpsCount = view.getUint16(gpsOffset, le);
  if (gpsCount > 128 || gpsOffset + 2 + gpsCount * 12 > tiff.length) {
    return { hasGps: true };
  }

  let latRef = "N";
  let lonRef = "E";
  let lat: number | null = null;
  let lon: number | null = null;

  for (let i = 0; i < gpsCount; i++) {
    const off = gpsOffset + 2 + i * 12;
    const tag = view.getUint16(off, le);
    const type = view.getUint16(off + 2, le);
    const count = view.getUint32(off + 4, le);
    const valOff = view.getUint32(off + 8, le);

    if (tag === 0x0001 && type === 2) latRef = String.fromCharCode(tiff[off + 8] || 78);
    if (tag === 0x0003 && type === 2) lonRef = String.fromCharCode(tiff[off + 8] || 69);
    if (tag === 0x0002 && type === 5 && count === 3) {
      lat = readDmsCoordinate(view, valOff, le);
    }
    if (tag === 0x0004 && type === 5 && count === 3) {
      lon = readDmsCoordinate(view, valOff, le);
    }
  }

  if (lat !== null && lon !== null) {
    const signedLat = latRef === "S" ? -lat : lat;
    const signedLon = lonRef === "W" ? -lon : lon;
    recordTag(tags, budget, "GPS", `${signedLat.toFixed(6)}, ${signedLon.toFixed(6)}`);
    return { hasGps: true, gps: { latitude: signedLat, longitude: signedLon } };
  }

  return { hasGps: true };
}

// ── JPEG Segment Walker ────────────────────────────────────────────────

interface JpegSegment {
  marker: number;
  start: number;
  end: number;
  payload: Uint8Array;
}

function parseJpegSegments(bytes: Uint8Array): {
  segments: JpegSegment[];
  tailStart: number;
} {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new Error("Not a valid JPEG file (missing SOI marker)");
  }
  const segments: JpegSegment[] = [];
  let pos = 2;
  while (pos < bytes.length) {
    if (bytes[pos] !== 0xff) {
      throw new Error(`Malformed JPEG marker alignment at offset ${pos}`);
    }
    // Skip fill bytes (0xFF padding)
    while (pos < bytes.length && bytes[pos] === 0xff) {
      pos++;
    }
    if (pos >= bytes.length) break;
    const marker = bytes[pos++];

    if (marker === 0x00) continue;
    if (marker === 0xd9) {
      // EOI reached before SOS
      return { segments, tailStart: pos - 2 };
    }
    if (marker === 0xda) {
      // Start of Scan: copy rest of file verbatim
      return { segments, tailStart: pos - 2 };
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      segments.push({
        marker,
        start: pos - 2,
        end: pos,
        payload: new Uint8Array(0),
      });
      continue;
    }

    if (pos + 2 > bytes.length) {
      throw new Error(`Truncated JPEG segment 0xFF${marker.toString(16)}`);
    }
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    if (segLen < 2 || pos + segLen > bytes.length) {
      throw new Error(`Invalid JPEG segment length (${segLen}) at offset ${pos}`);
    }
    const payload = bytes.subarray(pos + 2, pos + segLen);
    segments.push({
      marker,
      start: pos - 2,
      end: pos + segLen,
      payload,
    });
    pos += segLen;
  }
  return { segments, tailStart: bytes.length };
}

function matchesAsciiSig(payload: Uint8Array, sig: string): boolean {
  if (payload.length < sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (payload[i] !== sig.charCodeAt(i)) return false;
  }
  return true;
}

function isExifApp1(payload: Uint8Array): boolean {
  return matchesAsciiSig(payload, "Exif\0\0");
}

function isXmpApp1(payload: Uint8Array): boolean {
  return (
    matchesAsciiSig(payload, "http://ns.adobe.com/xap/1.0/\0") ||
    matchesAsciiSig(payload, "http://ns.adobe.com/xmp/extension/\0")
  );
}

function isIccApp2(payload: Uint8Array): boolean {
  return matchesAsciiSig(payload, "ICC_PROFILE\0");
}

function isMpfApp2(payload: Uint8Array): boolean {
  return matchesAsciiSig(payload, "MPF\0");
}

/**
 * Extract valid non-default EXIF Orientation (tag 0x0112, SHORT, 2..8) from an
 * APP1 TIFF block so rotated photos display upright after metadata stripping.
 */
function readTiffOrientation(tiff: Uint8Array): number | null {
  if (tiff.length < 8) return null;
  const le = tiff[0] === 0x49 && tiff[1] === 0x49;
  const be = tiff[0] === 0x4d && tiff[1] === 0x4d;
  if (!le && !be) return null;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  if (view.getUint16(2, le) !== 42) return null;
  const ifdOffset = view.getUint32(4, le);
  if (ifdOffset < 8 || ifdOffset + 2 > tiff.length) return null;
  const count = view.getUint16(ifdOffset, le);
  if (count > 512 || ifdOffset + 2 + count * 12 > tiff.length) return null;
  for (let i = 0; i < count; i++) {
    const off = ifdOffset + 2 + i * 12;
    const tag = view.getUint16(off, le);
    const type = view.getUint16(off + 2, le);
    const valueCount = view.getUint32(off + 4, le);
    if (tag === 0x0112 && type === 3 && valueCount === 1) {
      const val = view.getUint16(off + 8, le);
      return val >= 2 && val <= 8 ? val : null;
    }
  }
  return null;
}

/** Build a minimal privacy-clean APP1 EXIF segment containing only Orientation. */
function buildOrientationOnlyApp1(orientation: number): Uint8Array {
  // 2 (marker) + 2 (length=34) + 6 ("Exif\0\0") + 8 (TIFF hdr) + 2 (count=1) + 12 (entry) + 4 (nextIFD=0) = 36
  const seg = new Uint8Array(36);
  const view = new DataView(seg.buffer);
  seg[0] = 0xff;
  seg[1] = 0xe1;
  view.setUint16(2, 34, false);
  seg.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4);
  // Little-endian TIFF header
  seg[10] = 0x49;
  seg[11] = 0x49;
  view.setUint16(12, 42, true);
  view.setUint32(14, 8, true);
  // IFD0: 1 entry (Orientation 0x0112, SHORT=3, count=1, value=orientation)
  view.setUint16(18, 1, true);
  view.setUint16(20, 0x0112, true);
  view.setUint16(22, 3, true);
  view.setUint32(24, 1, true);
  view.setUint16(28, orientation, true);
  // Next IFD = 0 (already zeroed)
  return seg;
}

/**
 * Walk JPEG entropy-coded scan data from `tailStart` (SOS 0xFF 0xDA or EOI 0xFF 0xD9)
 * to the end of the first real EOI marker. Any trailing bytes (appended Ultra HDR,
 * Motion Photo, or MPF secondary images containing hidden EXIF/GPS) are excluded.
 */
function findJpegPrimaryImageEnd(bytes: Uint8Array, tailStart: number): number {
  let pos = tailStart;
  while (pos < bytes.length) {
    if (bytes[pos] !== 0xff) {
      // Entropy-coded byte; scan forward to next 0xFF marker prefix.
      const next = bytes.indexOf(0xff, pos + 1);
      if (next === -1) return bytes.length;
      pos = next;
      continue;
    }
    const markerStart = pos;
    while (pos < bytes.length && bytes[pos] === 0xff) pos++;
    if (pos >= bytes.length) return markerStart;
    const marker = bytes[pos++];
    if (marker === 0x00) {
      // Byte-stuffed literal 0xFF inside entropy data
      continue;
    }
    if (marker === 0xd9) {
      // Real End Of Image for the primary JPEG
      return pos;
    }
    if (marker === 0xd8) {
      // Appended secondary JPEG SOI without a preceding primary EOI — drop tail
      return markerStart;
    }
    if (marker >= 0xd0 && marker <= 0xd7) {
      // Restart marker RST0..RST7 (no length field)
      continue;
    }
    if (marker === 0x01) {
      // TEM marker (no length field)
      continue;
    }
    // Markers with a 2-byte length field (SOS 0xDA for progressive scans, DHT, DQT, DRI, etc.)
    // If truncated or malformed, discard the unparseable tail rather than retaining appended secrets.
    if (pos + 2 > bytes.length) return markerStart;
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    if (segLen < 2 || pos + segLen > bytes.length) return markerStart;
    pos += segLen;
  }
  return bytes.length;
}

// ── PNG & WebP Chunk Helpers ───────────────────────────────────────────

function parsePngChunks(bytes: Uint8Array): Array<{ type: string; data: Uint8Array; raw: Uint8Array }> {
  if (bytes.length < 8) throw new Error("Truncated PNG file");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: Array<{ type: string; data: Uint8Array; raw: Uint8Array }> = [];
  let pos = 8;
  while (pos + 12 <= bytes.length) {
    const len = view.getUint32(pos, false);
    if (len > MAX_EXIF_BYTES || pos + 12 + len > bytes.length) {
      throw new Error(`Invalid PNG chunk length (${len}) at offset ${pos}`);
    }
    const type = readFourCC(bytes, pos + 4);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    const raw = bytes.subarray(pos, pos + 12 + len);
    chunks.push({ type, data, raw });
    pos += 12 + len;
    if (type === "IEND") break;
  }
  return chunks;
}

function parseWebpChunks(
  bytes: Uint8Array,
): Array<{ fourcc: string; data: Uint8Array }> {
  if (bytes.length < 12) throw new Error("Truncated WebP file");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: Array<{ fourcc: string; data: Uint8Array }> = [];
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const fourcc = readFourCC(bytes, pos);
    const size = view.getUint32(pos + 4, true);
    if (size > MAX_EXIF_BYTES || pos + 8 + size > bytes.length) {
      throw new Error(`Invalid WebP chunk "${fourcc}" size (${size}) at offset ${pos}`);
    }
    chunks.push({ fourcc, data: bytes.subarray(pos + 8, pos + 8 + size) });
    pos += 8 + size + (size & 1);
  }
  return chunks;
}

// ── Public API ─────────────────────────────────────────────────────────

/** Inspect EXIF, GPS, XMP, IPTC, and ICC metadata without altering pixels. */
export function inspectImageMetadata(
  bytes: Uint8Array,
  mime?: string,
): ImageMetadataReport {
  const format = detectContainerFormat(bytes, mime);
  const report: ImageMetadataReport = {
    format,
    hasExif: false,
    hasGps: false,
    hasXmp: false,
    hasIptc: false,
    hasIcc: false,
    segments: [],
    tags: {},
  };
  const budget: TagBudget = { count: 0, chars: 0 };
  const pushSegment = (label: string) => {
    if (report.segments.length < MAX_EXIF_TAG_COUNT) report.segments.push(label);
  };

  if (format === "jpeg") {
    const { segments } = parseJpegSegments(bytes);
    for (const seg of segments) {
      if (seg.marker === 0xe1 && isExifApp1(seg.payload)) {
        report.hasExif = true;
        pushSegment("APP1 (EXIF)");
        const res = parseTiffExifBlock(seg.payload.subarray(6), report.tags, budget);
        if (res.hasGps) report.hasGps = true;
        if (res.gps) report.gps = res.gps;
      } else if (seg.marker === 0xe1 && isXmpApp1(seg.payload)) {
        report.hasXmp = true;
        pushSegment("APP1 (XMP)");
      } else if (seg.marker === 0xed) {
        report.hasIptc = true;
        pushSegment("APP13 (IPTC)");
      } else if (seg.marker === 0xe2 && isIccApp2(seg.payload)) {
        report.hasIcc = true;
        pushSegment("APP2 (ICC)");
      } else if (seg.marker === 0xfe) {
        pushSegment("COM (Comment)");
        const hasExisting = Object.prototype.hasOwnProperty.call(report.tags, "Comment");
        const existingLen = hasExisting ? report.tags.Comment.length : 0;
        const keyCost = hasExisting ? 0 : "Comment".length;
        const remaining = MAX_EXIF_TOTAL_TEXT_CHARS - (budget.chars - existingLen) - keyCost;
        if ((hasExisting || budget.count < MAX_EXIF_TAG_COUNT) && remaining > 0) {
          const comment = readAscii(
            seg.payload,
            0,
            seg.payload.length,
            Math.min(MAX_EXIF_TEXT_CHARS, remaining),
          );
          if (comment) recordTag(report.tags, budget, "Comment", comment);
        }
      }
    }
  } else if (format === "png") {
    const chunks = parsePngChunks(bytes);
    for (const c of chunks) {
      if (c.type === "eXIf") {
        report.hasExif = true;
        pushSegment("eXIf");
        const res = parseTiffExifBlock(c.data, report.tags, budget);
        if (res.hasGps) report.hasGps = true;
        if (res.gps) report.gps = res.gps;
      } else if (c.type === "tEXt") {
        pushSegment("tEXt");
        const nul = c.data.indexOf(0);
        if (nul > 0 && nul <= 256) {
          const key = readAscii(c.data, 0, nul, 256);
          if (key) {
            const fullKey = `tEXt:${key}`;
            const hasExisting = Object.prototype.hasOwnProperty.call(report.tags, fullKey);
            if (
              hasExisting ||
              (budget.count < MAX_EXIF_TAG_COUNT && budget.chars < MAX_EXIF_TOTAL_TEXT_CHARS)
            ) {
              const existingLen = hasExisting ? report.tags[fullKey].length : 0;
              const keyCost = hasExisting ? 0 : fullKey.length;
              const valBudget = Math.min(
                MAX_EXIF_TEXT_CHARS,
                MAX_EXIF_TOTAL_TEXT_CHARS - (budget.chars - existingLen) - keyCost,
              );
              if (valBudget >= 0) {
                const val =
                  valBudget > 0
                    ? readAscii(c.data, nul + 1, c.data.length - (nul + 1), valBudget)
                    : "";
                recordTag(report.tags, budget, fullKey, val);
              }
            }
          }
        }
      } else if (c.type === "iTXt" || c.type === "zTXt") {
        pushSegment(c.type);
        if (c.type === "iTXt") {
          const rawStr = readAscii(c.data, 0, Math.min(256, c.data.length));
          if (rawStr.includes("XML:com.adobe.xmp")) report.hasXmp = true;
        }
      } else if (c.type === "iCCP") {
        report.hasIcc = true;
        pushSegment("iCCP");
      }
    }
  } else if (format === "webp") {
    const chunks = parseWebpChunks(bytes);
    for (const c of chunks) {
      if (c.fourcc === "EXIF") {
        report.hasExif = true;
        pushSegment("EXIF");
        const tiff =
          c.data.length >= 6 && isExifApp1(c.data) ? c.data.subarray(6) : c.data;
        const res = parseTiffExifBlock(tiff, report.tags, budget);
        if (res.hasGps) report.hasGps = true;
        if (res.gps) report.gps = res.gps;
      } else if (c.fourcc === "XMP ") {
        report.hasXmp = true;
        pushSegment("XMP ");
      } else if (c.fourcc === "ICCP") {
        report.hasIcc = true;
        pushSegment("ICCP");
      }
    }
  }

  return report;
}

/**
 * Losslessly strip EXIF, GPS, XMP, IPTC, MPF, appended trailing images, and text
 * metadata chunks while keeping compressed image pixel data untouched.
 * Preserves ICC profiles unless `stripIcc` is true.
 * Preserves only the non-default EXIF Orientation tag (values 2..8) unless
 * `preserveOrientation` is explicitly false.
 */
export function stripImageMetadataLossless(
  bytes: Uint8Array,
  mime?: string,
  options: { stripIcc?: boolean; preserveOrientation?: boolean } = {},
): { bytes: Uint8Array; strippedSegments: string[] } {
  if (bytes.byteLength > MAX_EXIF_BYTES) {
    throw new Error(`Input file exceeds ${Math.round(MAX_EXIF_BYTES / (1024 * 1024))} MiB metadata limit.`);
  }
  const preserveOrientation = options.preserveOrientation !== false;
  const format = detectContainerFormat(bytes, mime);
  if (format !== "unknown") {
    const wasmRes = stripContainerMetadataCoreWasmSync(
      bytes,
      Boolean(options.stripIcc),
      preserveOrientation,
    );
    if (wasmRes) return wasmRes;
  }
  const strippedSegments: string[] = [];

  if (format === "jpeg") {
    const { segments, tailStart } = parseJpegSegments(bytes);
    const kept: Uint8Array[] = [new Uint8Array([0xff, 0xd8])];
    let savedOrientation: number | null = null;
    let insertOrientAt = 1;
    let sawApp0 = false;

    for (const seg of segments) {
      const isExif = seg.marker === 0xe1 && isExifApp1(seg.payload);
      const isXmp = seg.marker === 0xe1 && isXmpApp1(seg.payload);
      const isIptc = seg.marker === 0xed;
      const isCom = seg.marker === 0xfe;
      const isApp12 = seg.marker === 0xec;
      const isIcc = seg.marker === 0xe2 && isIccApp2(seg.payload);
      const isMpf = seg.marker === 0xe2 && isMpfApp2(seg.payload);

      if (isExif) {
        if (preserveOrientation && savedOrientation === null) {
          savedOrientation = readTiffOrientation(seg.payload.subarray(6));
        }
        strippedSegments.push("APP1 (EXIF)");
      } else if (isXmp) strippedSegments.push("APP1 (XMP)");
      else if (isIptc) strippedSegments.push("APP13 (IPTC)");
      else if (isCom) strippedSegments.push("COM");
      else if (isApp12) strippedSegments.push("APP12");
      else if (isMpf) strippedSegments.push("APP2 (MPF)");
      else if (isIcc && options.stripIcc) strippedSegments.push("APP2 (ICC)");
      else {
        kept.push(bytes.subarray(seg.start, seg.end));
        if (seg.marker === 0xe0 && !sawApp0) {
          sawApp0 = true;
          insertOrientAt = kept.length;
        }
      }
    }
    if (preserveOrientation && savedOrientation !== null) {
      kept.splice(insertOrientAt, 0, buildOrientationOnlyApp1(savedOrientation));
    }
    const primaryEnd = findJpegPrimaryImageEnd(bytes, tailStart);
    if (primaryEnd < bytes.length) {
      strippedSegments.push("Trailing data");
    }
    kept.push(bytes.subarray(tailStart, primaryEnd));
    return { bytes: concatUint8Arrays(kept), strippedSegments };
  }

  if (format === "png") {
    const chunks = parsePngChunks(bytes);
    const sig = bytes.subarray(0, 8);
    const kept: Uint8Array[] = [sig];
    const metaTypes = new Set(["eXIf", "tEXt", "iTXt", "zTXt", "tIME"]);
    if (options.stripIcc) metaTypes.add("iCCP");

    for (const c of chunks) {
      if (metaTypes.has(c.type)) {
        strippedSegments.push(c.type);
      } else {
        kept.push(c.raw);
      }
    }
    return { bytes: concatUint8Arrays(kept), strippedSegments };
  }

  if (format === "webp") {
    const chunks = parseWebpChunks(bytes);
    const dropTypes = new Set(["EXIF", "XMP "]);
    if (options.stripIcc) dropTypes.add("ICCP");

    const keptChunks: Uint8Array[] = [];
    for (const c of chunks) {
      if (dropTypes.has(c.fourcc)) {
        strippedSegments.push(c.fourcc.trim());
        continue;
      }
      const dataCopy = new Uint8Array(c.data);
      if (c.fourcc === "VP8X" && dataCopy.length >= 1) {
        // Clear EXIF (0x08), XMP (0x04), and optionally ICC (0x20) flags
        dataCopy[0] &= ~(0x08 | 0x04 | (options.stripIcc ? 0x20 : 0));
      }
      const pad = dataCopy.length & 1;
      const chunkBuf = new Uint8Array(8 + dataCopy.length + pad);
      for (let i = 0; i < 4; i++) chunkBuf[i] = c.fourcc.charCodeAt(i);
      new DataView(chunkBuf.buffer).setUint32(4, dataCopy.length, true);
      chunkBuf.set(dataCopy, 8);
      keptChunks.push(chunkBuf);
    }

    const bodyLen = 4 + keptChunks.reduce((sum, ch) => sum + ch.length, 0);
    const out = new Uint8Array(8 + bodyLen);
    out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    new DataView(out.buffer).setUint32(4, bodyLen, true);
    out.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
    let p = 12;
    for (const ch of keptChunks) {
      out.set(ch, p);
      p += ch.length;
    }
    return { bytes: out, strippedSegments };
  }

  throw new Error("Lossless metadata stripping is supported for JPEG, PNG, and WebP files.");
}

export const MAX_JPEG_EXIF_APP1_BYTES = 0xffff;
/** Largest UTF-16 length a single ASCII/UTF-8 IFD0 tag can have before exceeding APP1 alone. */
export const MAX_JPEG_EXIF_FIELD_CHARS = 65_500;

function mergeJpegExifEntries(
  existingTags: Record<string, string>,
  patch: ExifTagPatch,
): Array<{ tag: number; type: 2 | 3; val: string | number }> {
  const merged: Record<number, { type: 2 | 3; val: string | number }> = {};
  const setStr = (tag: number, value?: string) => {
    const clean = value?.trim();
    if (clean) merged[tag] = { type: 2, val: clean };
  };

  setStr(0x010e, patch.description ?? existingTags.ImageDescription);
  setStr(0x010f, patch.make ?? existingTags.Make);
  setStr(0x0110, patch.model ?? existingTags.Model);
  const orient =
    patch.orientation ??
    (existingTags.Orientation ? Number(existingTags.Orientation) : undefined);
  if (orient && Number.isInteger(orient) && orient >= 1 && orient <= 8) {
    merged[0x0112] = { type: 3, val: orient };
  }
  setStr(0x0131, patch.software ?? existingTags.Software);
  setStr(0x0132, patch.dateTime ?? existingTags.DateTime);
  setStr(0x013b, patch.artist ?? existingTags.Artist);
  setStr(0x8298, patch.copyright ?? existingTags.Copyright);

  return Object.entries(merged)
    .map(([k, v]) => ({ tag: Number(k), ...v }))
    .sort((a, b) => a.tag - b.tag);
}

/** Exact byte length of the resulting JPEG APP1 EXIF payload (including the 2-byte length field). */
export function estimateJpegExifApp1Bytes(
  existingTags: Record<string, string>,
  patch: ExifTagPatch,
): number {
  const entries = mergeJpegExifEntries(existingTags, patch);
  const enc = new TextEncoder();
  let tiffLen = 8 + 2 + entries.length * 12 + 4;
  for (const e of entries) {
    if (e.type === 2) {
      const len = enc.encode(`${String(e.val)}\0`).length;
      if (len > 4) tiffLen += len;
    }
  }
  return 2 + 6 + tiffLen;
}

/**
 * Losslessly write or update standard IFD0 EXIF tags on a JPEG file without
 * re-encoding pixel data. Replaces existing APP1 EXIF segment (dropping GPS
 * unless preserved? Wait: builds a clean IFD0 with existing non-GPS tags + patch).
 */
export function updateJpegExifTags(
  bytes: Uint8Array,
  patch: ExifTagPatch,
): Uint8Array {
  const existing = inspectImageMetadata(bytes, "image/jpeg");
  if (existing.format !== "jpeg") {
    throw new Error("Tag editing is currently supported for JPEG files.");
  }

  const entries = mergeJpegExifEntries(existing.tags, patch);

  const enc = new TextEncoder();
  const encodedVals = entries.map((e) =>
    e.type === 2 ? enc.encode(`${String(e.val)}\0`) : new Uint8Array(0),
  );

  const ifdOffset = 8;
  const dirSize = 2 + entries.length * 12 + 4;
  let dataCursor = ifdOffset + dirSize;
  const offsets: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.type === 2 && encodedVals[i].length > 4) {
      offsets.push(dataCursor);
      dataCursor += encodedVals[i].length;
    } else {
      offsets.push(0);
    }
  }

  const payloadLen = 2 + 6 + dataCursor;
  if (payloadLen > MAX_JPEG_EXIF_APP1_BYTES) {
    throw new Error(
      `EXIF metadata exceeds the maximum JPEG APP1 segment size (65,535 bytes; got ${payloadLen} bytes). Shorten text fields and try again.`,
    );
  }

  const tiff = new Uint8Array(dataCursor);
  const tv = new DataView(tiff.buffer);
  tiff[0] = 0x49;
  tiff[1] = 0x49;
  tv.setUint16(2, 42, true);
  tv.setUint32(4, ifdOffset, true);
  tv.setUint16(ifdOffset, entries.length, true);

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const p = ifdOffset + 2 + i * 12;
    tv.setUint16(p, e.tag, true);
    tv.setUint16(p + 2, e.type, true);
    if (e.type === 3) {
      tv.setUint32(p + 4, 1, true);
      tv.setUint16(p + 8, Number(e.val), true);
    } else {
      const strBytes = encodedVals[i];
      tv.setUint32(p + 4, strBytes.length, true);
      if (strBytes.length <= 4) {
        tiff.set(strBytes, p + 8);
      } else {
        tv.setUint32(p + 8, offsets[i], true);
        tiff.set(strBytes, offsets[i]);
      }
    }
  }

  const app1 = new Uint8Array(2 + payloadLen);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1[2] = (payloadLen >> 8) & 0xff;
  app1[3] = payloadLen & 0xff;
  app1.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4);
  app1.set(tiff, 10);

  const { segments, tailStart } = parseJpegSegments(bytes);
  const parts: Uint8Array[] = [new Uint8Array([0xff, 0xd8])];
  let inserted = false;
  for (const seg of segments) {
    if (seg.marker === 0xe1 && isExifApp1(seg.payload)) {
      if (!inserted) {
        parts.push(app1);
        inserted = true;
      }
      continue;
    }
    parts.push(bytes.subarray(seg.start, seg.end));
    if (seg.marker === 0xe0 && !inserted) {
      parts.push(app1);
      inserted = true;
    }
  }
  if (!inserted) {
    parts.splice(1, 0, app1);
  }
  parts.push(bytes.subarray(tailStart));
  return concatUint8Arrays(parts);
}

/** Helper to safely update a PNG chunk with a valid CRC-32 if ever needed externally. */
export { makePngChunk };
