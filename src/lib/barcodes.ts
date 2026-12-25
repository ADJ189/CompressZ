/**
 * barcodes.ts — Client-side QR & 1D/2D Barcode scanning and generation.
 *
 * Scanning uses native `BarcodeDetector` where supported and falls back to
 * lazy-loaded `zxing-wasm` (pinned to `cdn.jsdelivr.net` to satisfy CSP).
 * Generation uses `zxing-wasm` for 13 symbologies (SVG + PNG output).
 */

import { fetchVerifiedBlobUrl } from "./cdnIntegrity";
import { importCdnModule, isPagesProxyActive, toPagesCdnUrl } from "./cfCdn";

export const ZXING_WASM_VERSION = "2.2.2";
export const ZXING_WASM_ESM_URL =
  `https://cdn.jsdelivr.net/npm/zxing-wasm@${ZXING_WASM_VERSION}/dist/es/full/index.js`;
export const ZXING_WASM_FULL_BIN_URL =
  `https://cdn.jsdelivr.net/npm/zxing-wasm@${ZXING_WASM_VERSION}/dist/full/zxing_full.wasm`;

export type BarcodeFormatName =
  | "QRCode"
  | "Aztec"
  | "DataMatrix"
  | "PDF417"
  | "Code128"
  | "Code39"
  | "Code93"
  | "Codabar"
  | "EAN13"
  | "EAN8"
  | "ITF"
  | "UPCA"
  | "UPCE";

export type BarcodePayloadKind =
  | "plain"
  | "url"
  | "wifi"
  | "email"
  | "geo"
  | "phone"
  | "sms"
  | "vcard"
  | "ical";

export interface ParsedBarcodePayload {
  kind: BarcodePayloadKind;
  raw: string;
  fields: Record<string, string>;
}

export interface BarcodeScanResult {
  text: string;
  format: string;
  parsed: ParsedBarcodePayload;
}

export interface BarcodeGenerateOptions {
  text: string;
  format?: BarcodeFormatName;
  scale?: number;
  margin?: number;
  ecLevel?: "L" | "M" | "Q" | "H";
}

function escapeWifiField(val: string): string {
  return val.replace(/([\\;,:"])/g, "\\$1");
}

function unescapeWifiField(val: string): string {
  return val.replace(/\\([\\;,:"])/g, "$1");
}

let fallbackIcalUidCounter = 0;

/** Build a standard QR/barcode payload string from structured user fields. */
export function buildBarcodePayload(
  kind: BarcodePayloadKind,
  fields: Record<string, string>,
): string {
  switch (kind) {
    case "url": {
      const raw = (fields.url ?? "").trim();
      return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    }
    case "wifi": {
      const sec = escapeWifiField((fields.security ?? "WPA").trim() || "WPA");
      const ssid = escapeWifiField(fields.ssid ?? "");
      const pass = escapeWifiField(fields.password ?? "");
      const hidden = fields.hidden === "true" ? ";H:true" : "";
      return `WIFI:T:${sec};S:${ssid};P:${pass}${hidden};;`;
    }
    case "email": {
      const to = (fields.to ?? "").trim();
      const params = new URLSearchParams();
      if (fields.subject?.trim()) params.set("subject", fields.subject.trim());
      if (fields.body?.trim()) params.set("body", fields.body.trim());
      const qs = params.toString();
      return qs ? `mailto:${to}?${qs}` : `mailto:${to}`;
    }
    case "geo": {
      const lat = (fields.lat ?? "0").trim();
      const lon = (fields.lon ?? "0").trim();
      const q = fields.query?.trim();
      return q ? `geo:${lat},${lon}?q=${encodeURIComponent(q)}` : `geo:${lat},${lon}`;
    }
    case "phone":
      return `tel:${(fields.phone ?? "").trim()}`;
    case "sms": {
      const phone = (fields.phone ?? "").trim();
      const msg = (fields.message ?? "").trim();
      return msg ? `SMSTO:${phone}:${msg}` : `SMSTO:${phone}`;
    }
    case "vcard": {
      const clean = (v: string) =>
        v.replace(/\\/g, "\\\\").replace(/\r\n|\r|\n/g, "\\n").replace(/;/g, "\\;").replace(/,/g, "\\,").trim();
      const lines = ["BEGIN:VCARD", "VERSION:3.0"];
      if (fields.name?.trim()) lines.push(`FN:${clean(fields.name)}`);
      if (fields.org?.trim()) lines.push(`ORG:${clean(fields.org)}`);
      if (fields.phone?.trim()) lines.push(`TEL:${fields.phone.replace(/[\r\n]/g, "").trim()}`);
      if (fields.email?.trim()) lines.push(`EMAIL:${fields.email.replace(/[\r\n]/g, "").trim()}`);
      if (fields.url?.trim()) lines.push(`URL:${fields.url.replace(/[\r\n]/g, "").trim()}`);
      lines.push("END:VCARD");
      return lines.join("\n");
    }
    case "ical": {
      const clean = (v: string) =>
        v.replace(/\\/g, "\\\\").replace(/\r\n|\r|\n/g, "\\n").replace(/;/g, "\\;").replace(/,/g, "\\,").trim();
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
      let generatedUidSuffix: string;
      if (typeof globalThis.crypto?.getRandomValues === "function") {
        const randBytes = new Uint8Array(6);
        globalThis.crypto.getRandomValues(randBytes);
        generatedUidSuffix = Array.from(randBytes, (b) => b.toString(16).padStart(2, "0")).join("");
      } else {
        fallbackIcalUidCounter = (fallbackIcalUidCounter + 1) >>> 0;
        generatedUidSuffix = `${Date.now().toString(36)}-${fallbackIcalUidCounter.toString(36)}`;
      }
      const uid = fields.uid?.trim()
        ? clean(fields.uid)
        : `${stamp}-${generatedUidSuffix}@compressz`;
      const lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//CompressZ//Barcode Studio//EN",
        "BEGIN:VEVENT",
        `UID:${uid}`,
        `DTSTAMP:${stamp}`,
      ];
      if (fields.summary?.trim()) lines.push(`SUMMARY:${clean(fields.summary)}`);
      if (fields.start?.trim()) lines.push(`DTSTART:${fields.start.replace(/[\r\n]/g, "").trim()}`);
      if (fields.end?.trim()) lines.push(`DTEND:${fields.end.replace(/[\r\n]/g, "").trim()}`);
      if (fields.location?.trim()) lines.push(`LOCATION:${clean(fields.location)}`);
      lines.push("END:VEVENT", "END:VCALENDAR");
      return lines.join("\r\n");
    }
    case "plain":
    default:
      return fields.text ?? "";
  }
}

/** Parse scanned barcode text into a structured kind + extracted fields. */
export function parseBarcodePayload(raw: string): ParsedBarcodePayload {
  const trimmed = raw.trim();
  if (/^WIFI:/i.test(trimmed)) {
    const fields: Record<string, string> = {};
    const body = trimmed.slice(5).replace(/;;$/, "");
    // Split on unescaped semicolons
    const parts = body.split(/(?<!\\);/);
    for (const part of parts) {
      const colonIdx = part.indexOf(":");
      if (colonIdx <= 0) continue;
      const key = part.slice(0, colonIdx).toUpperCase();
      const val = unescapeWifiField(part.slice(colonIdx + 1));
      if (key === "T") fields.security = val;
      else if (key === "S") fields.ssid = val;
      else if (key === "P") fields.password = val;
      else if (key === "H") fields.hidden = val;
    }
    return { kind: "wifi", raw, fields };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return { kind: "url", raw, fields: { url: trimmed } };
  }
  if (/^mailto:/i.test(trimmed)) {
    const [addrPart, qs] = trimmed.slice(7).split("?");
    const params = new URLSearchParams(qs ?? "");
    return {
      kind: "email",
      raw,
      fields: {
        to: addrPart,
        subject: params.get("subject") ?? "",
        body: params.get("body") ?? "",
      },
    };
  }
  if (/^geo:/i.test(trimmed)) {
    const [coords] = trimmed.slice(4).split("?");
    const [lat = "", lon = ""] = coords.split(",");
    return { kind: "geo", raw, fields: { lat, lon } };
  }
  if (/^tel:/i.test(trimmed)) {
    return { kind: "phone", raw, fields: { phone: trimmed.slice(4) } };
  }
  if (/^SMSTO:/i.test(trimmed)) {
    const rest = trimmed.slice(6);
    const idx = rest.indexOf(":");
    return {
      kind: "sms",
      raw,
      fields: {
        phone: idx >= 0 ? rest.slice(0, idx) : rest,
        message: idx >= 0 ? rest.slice(idx + 1) : "",
      },
    };
  }
  if (/^BEGIN:VCARD/i.test(trimmed)) {
    const unescapeVCard = (v: string) =>
      v.replace(/\\([nN,;\\])/g, (_m, ch: string) => (ch === "n" || ch === "N" ? "\n" : ch));
    const fields: Record<string, string> = {};
    for (const line of trimmed.split(/\r\n|\r|\n/)) {
      const idx = line.indexOf(":");
      if (idx <= 0) continue;
      const k = line.slice(0, idx).toUpperCase();
      const v = line.slice(idx + 1).trim();
      if (k.startsWith("FN")) fields.name = unescapeVCard(v);
      else if (k.startsWith("TEL")) fields.phone = v;
      else if (k.startsWith("EMAIL")) fields.email = v;
      else if (k.startsWith("ORG")) fields.org = unescapeVCard(v);
    }
    return { kind: "vcard", raw, fields };
  }
  if (/^BEGIN:(?:VCALENDAR|VEVENT)/i.test(trimmed)) {
    const unescapeIcal = (v: string) =>
      v.replace(/\\([nN,;\\])/g, (_m, ch: string) => (ch === "n" || ch === "N" ? "\n" : ch));
    const unfolded = trimmed.replace(/(?:\r\n|\r|\n)[ \t]/g, "");
    const fields: Record<string, string> = {};
    let eventDepth = 0;
    let nestedDepth = 0;
    for (const line of unfolded.split(/\r\n|\r|\n/)) {
      if (/^BEGIN:VEVENT$/i.test(line)) {
        eventDepth++;
        continue;
      }
      if (/^END:VEVENT$/i.test(line)) {
        if (eventDepth > 0) eventDepth--;
        nestedDepth = 0;
        if (eventDepth === 0) break;
        continue;
      }
      if (eventDepth > 0) {
        if (/^BEGIN:/i.test(line)) {
          nestedDepth++;
          continue;
        }
        if (/^END:/i.test(line)) {
          if (nestedDepth > 0) nestedDepth--;
          continue;
        }
      }
      if (eventDepth !== 1 || nestedDepth > 0) continue;
      let idx = -1;
      let inQuotes = false;
      let backslashes = 0;
      for (let c = 0; c < line.length; c++) {
        const ch = line[c];
        if (ch === "\\") {
          backslashes++;
          continue;
        }
        if (ch === '"' && backslashes % 2 === 0) {
          inQuotes = !inQuotes;
        } else if (ch === ":" && !inQuotes) {
          idx = c;
          break;
        }
        backslashes = 0;
      }
      if (idx <= 0) continue;
      const k = line.slice(0, idx).split(";")[0].toUpperCase();
      const v = line.slice(idx + 1).trim();
      if (k === "SUMMARY") fields.summary = unescapeIcal(v);
      else if (k === "UID") fields.uid = unescapeIcal(v);
      else if (k === "DTSTART") fields.start = v;
      else if (k === "DTEND") fields.end = v;
      else if (k === "LOCATION") fields.location = unescapeIcal(v);
    }
    if (!fields.summary) fields.summary = trimmed;
    return { kind: "ical", raw, fields };
  }
  return { kind: "plain", raw, fields: { text: raw } };
}

interface ZXingWasmModule {
  prepareZXingModule: (opts: {
    overrides?: { locateFile?: (path: string, prefix: string) => string };
  }) => void;
  readBarcodes: (
    input: Blob | ImageData,
    opts?: { tryHarder?: boolean; maxNumberOfSymbols?: number },
  ) => Promise<Array<{ text: string; format: string; isValid?: boolean }>>;
  writeBarcode: (
    input: string,
    opts?: Record<string, unknown>,
  ) => Promise<{ svg: string; image: Blob | null; error?: string }>;
}

let _zxingPromise: Promise<ZXingWasmModule> | null = null;
let _zxingWasmBlobUrl: string | null = null;
let _zxingRetry = 0;

async function getZXing(): Promise<ZXingWasmModule> {
  if (!_zxingPromise) {
    _zxingPromise = Promise.all([
      importCdnModule<ZXingWasmModule>(ZXING_WASM_ESM_URL, {
        probeUrl: ZXING_WASM_FULL_BIN_URL,
        retryCount: _zxingRetry,
      }),
      _zxingWasmBlobUrl
        ? Promise.resolve(_zxingWasmBlobUrl)
        : fetchVerifiedBlobUrl(ZXING_WASM_FULL_BIN_URL, "application/wasm").then((b) => {
            _zxingWasmBlobUrl = b;
            return b;
          }),
    ])
      .then(([mod, verifiedBlobUrl]) => {
        if (typeof mod.prepareZXingModule === "function") {
          mod.prepareZXingModule({
            overrides: {
              locateFile: (path: string, prefix: string) => {
                if (path.endsWith("zxing_full.wasm")) {
                  return verifiedBlobUrl;
                }
                const fileNameStart = path.lastIndexOf("/") + 1;
                const underIdx = path.indexOf("_", fileNameStart);
                if (underIdx >= 0 && path.endsWith(".wasm") && path.length > underIdx + 6) {
                  const flavor = path.slice(underIdx + 1, -5);
                  const cdnFlavorUrl = `https://cdn.jsdelivr.net/npm/zxing-wasm@${ZXING_WASM_VERSION}/dist/${flavor}/${path}`;
                  return isPagesProxyActive()
                    ? (toPagesCdnUrl(cdnFlavorUrl) ?? cdnFlavorUrl)
                    : cdnFlavorUrl;
                }
                return prefix + path;
              },
            },
          });
        }
        return mod;
      })
      .catch((err) => {
        _zxingPromise = null;
        _zxingRetry += 1;
        throw err;
      });
  }
  return _zxingPromise;
}

/** Decode QR codes and barcodes from an ImageBitmap, Blob, or ImageData. */
export async function scanBarcodesFromImage(
  input: Blob | ImageData,
): Promise<BarcodeScanResult[]> {
  // Try native BarcodeDetector first when available (zero WASM download)
  if (typeof globalThis !== "undefined" && "BarcodeDetector" in globalThis) {
    try {
      const DetectorCtor = (
        globalThis as unknown as {
          BarcodeDetector: new () => {
            detect: (src: ImageBitmapSource) => Promise<Array<{ rawValue: string; format: string }>>;
          };
        }
      ).BarcodeDetector;
      const source: ImageBitmapSource =
        input instanceof Blob && typeof createImageBitmap === "function"
          ? await createImageBitmap(input)
          : input;
      try {
        const detector = new DetectorCtor();
        const hits = await detector.detect(source);
        if (hits.length > 0) {
          return hits.map((h) => ({
            text: h.rawValue,
            format: h.format,
            parsed: parseBarcodePayload(h.rawValue),
          }));
        }
      } finally {
        if (source !== input && source && "close" in source && typeof source.close === "function") {
          source.close();
        }
      }
    } catch {
      /* fall through to zxing-wasm */
    }
  }

  const zxing = await getZXing();
  const res = await zxing.readBarcodes(input, {
    tryHarder: true,
    maxNumberOfSymbols: 8,
  });
  return res
    .filter((r) => r.text && (r as { isValid?: boolean }).isValid !== false)
    .map((r) => ({
      text: r.text,
      format: r.format,
      parsed: parseBarcodePayload(r.text),
    }));
}

/** Generate a barcode / QR code as both clean SVG markup and PNG Blob. */
export async function generateBarcode(
  opts: BarcodeGenerateOptions,
): Promise<{ svg: string; png: Blob | null }> {
  if (!opts.text) {
    throw new Error("Barcode content cannot be empty");
  }
  const zxing = await getZXing();
  const out = await zxing.writeBarcode(opts.text, {
    format: opts.format ?? "QRCode",
    scale: opts.scale ?? 6,
    quietZone: opts.margin ?? 4,
    ecLevel: opts.ecLevel ?? "M",
    withHRT: false,
  });
  if (out.error) {
    throw new Error(out.error);
  }
  return { svg: out.svg, png: out.image };
}
