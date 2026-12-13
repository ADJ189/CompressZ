/**
 * sanitize.mjs — Validation and sanitization helpers for Safari WebDriver
 * test artifacts (screenshots, browser capability dumps, and error logs)
 * before writing them to disk.
 */

const MAX_SCREENSHOT_BASE64_CHARS = 64 * 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_LUT = new Int16Array(128).fill(-1);
for (let i = 0; i < B64_ALPHABET.length; i++) {
  B64_LUT[B64_ALPHABET.charCodeAt(i)] = i;
}

const ALLOWED_PROFILES = [
  "webkit-desktop",
  "webkit-mobile",
  "chromium-desktop",
  "chromium-mobile",
  "firefox-desktop",
  "firefox-mobile",
];
const ALLOWED_ENGINES = ["webkit", "chromium", "gecko"];
const ALLOWED_FORMS = ["desktop", "mobile"];

const BOOLEAN_CAP_KEYS = [
  "crossOriginIsolated",
  "canvas2d",
  "getImageDataOk",
  "pngDataUrlOk",
  "jpegToBlobOk",
  "offscreenJpegBlobOk",
  "willReadFrequentlyOk",
  "attachedDomOk",
  "webgl2",
  "webgl2ReadPixelsOk",
  "webgpu",
  "offscreenCanvas",
  "webCodecs",
  "webpCanvasEncode",
  "wasmSimd",
  "mediaRecorderMp4",
  "mediaRecorderWebm",
];

function isAsciiWhitespace(code) {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

/**
 * Validate and decode a base64-encoded PNG screenshot returned by WebDriver.
 * Enforces strict base64 syntax, a size ceiling, and the 8-byte PNG header.
 */
export function decodeValidatedPngBase64(b64) {
  if (typeof b64 !== "string") {
    throw new Error("WebDriver screenshot returned non-string payload");
  }

  let cleanCount = 0;
  let padCount = 0;
  let seenPadding = false;

  for (let i = 0; i < b64.length; i++) {
    const code = b64.charCodeAt(i);
    if (isAsciiWhitespace(code)) continue;
    cleanCount++;
    if (cleanCount > MAX_SCREENSHOT_BASE64_CHARS) {
      throw new Error("WebDriver screenshot exceeds maximum allowed size");
    }
    if (code === 0x3d /* '=' */) {
      seenPadding = true;
      padCount++;
      if (padCount > 2) {
        throw new Error("Invalid base64 padding in WebDriver screenshot");
      }
      continue;
    }
    if (seenPadding) {
      throw new Error("Unexpected base64 character after padding in WebDriver screenshot");
    }
    if (code >= 128 || B64_LUT[code] < 0) {
      throw new Error("Invalid base64 character in WebDriver screenshot");
    }
  }

  if (cleanCount < 12 || cleanCount % 4 !== 0) {
    throw new Error("Truncated or malformed base64 WebDriver screenshot");
  }

  const outLen = (cleanCount / 4) * 3 - padCount;
  if (outLen < PNG_SIGNATURE.length) {
    throw new Error("Decoded WebDriver screenshot is smaller than a PNG header");
  }

  const out = Buffer.alloc(outLen);
  const quartet = new Int16Array(4);
  let qIdx = 0;
  let outIdx = 0;

  for (let i = 0; i < b64.length; i++) {
    const code = b64.charCodeAt(i);
    if (isAsciiWhitespace(code)) continue;
    quartet[qIdx++] = code === 0x3d ? -2 : B64_LUT[code];
    if (qIdx === 4) {
      const a = quartet[0];
      const b = quartet[1];
      const c = quartet[2];
      const d = quartet[3];
      out[outIdx++] = ((a << 2) | (b >> 4)) & 0xff;
      if (c >= 0 && outIdx < outLen) {
        out[outIdx++] = (((b & 0x0f) << 4) | (c >> 2)) & 0xff;
      }
      if (d >= 0 && outIdx < outLen) {
        out[outIdx++] = (((c & 0x03) << 6) | d) & 0xff;
      }
      qIdx = 0;
    }
  }

  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (out[i] !== PNG_SIGNATURE[i]) {
      throw new Error("WebDriver screenshot payload does not have a valid PNG signature");
    }
  }

  return out;
}

/**
 * Sanitize untrusted diagnostic text to bounded printable ASCII so logs and
 * capability JSON files never contain terminal escape codes or raw control bytes.
 */
export function sanitizeDiagnosticText(value, maxLen = 16384, allowNewlines = false) {
  if (typeof value !== "string") return "";
  const len = Math.min(value.length, maxLen);
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const code = value.charCodeAt(i);
    const isWhitespaceControl =
      allowNewlines && (code === 0x0a || code === 0x0d || code === 0x09);
    bytes[i] = isWhitespaceControl || (code >= 0x20 && code <= 0x7e) ? code : 0x3f;
  }
  return new TextDecoder("ascii").decode(bytes);
}

function sanitizeFiniteNumber(value, fallback = 0) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.round(value * 1000) / 1000;
}

function pickAllowedString(value, allowed) {
  for (const entry of allowed) {
    if (value === entry) return entry;
  }
  return "unknown";
}

/**
 * Normalize and bound browser capability metadata retrieved from WebDriver
 * before persisting `capabilities-<target>.json`.
 */
export function sanitizeCapabilities(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const out = {
    userAgent: sanitizeDiagnosticText(src.userAgent, 512, false),
    platform: sanitizeDiagnosticText(src.platform, 128, false),
    maxTouchPoints: sanitizeFiniteNumber(src.maxTouchPoints, 0),
    cores: sanitizeFiniteNumber(src.cores, 0),
    innerWidth: sanitizeFiniteNumber(src.innerWidth, 0),
    innerHeight: sanitizeFiniteNumber(src.innerHeight, 0),
    devicePixelRatio: sanitizeFiniteNumber(src.devicePixelRatio, 1),
    browserProfile: pickAllowedString(src.browserProfile, ALLOWED_PROFILES),
    browserEngine: pickAllowedString(src.browserEngine, ALLOWED_ENGINES),
    deviceForm: pickAllowedString(src.deviceForm, ALLOWED_FORMS),
    getImageDataError:
      src.getImageDataError == null ? null : sanitizeDiagnosticText(src.getImageDataError, 256, false),
    jpegDataUrlPrefix: sanitizeDiagnosticText(src.jpegDataUrlPrefix, 64, false),
    toBlobError: src.toBlobError == null ? null : sanitizeDiagnosticText(src.toBlobError, 256, false),
    offscreenError:
      src.offscreenError == null ? null : sanitizeDiagnosticText(src.offscreenError, 256, false),
    gpuRenderer: sanitizeDiagnosticText(src.gpuRenderer, 256, false),
  };

  for (const key of BOOLEAN_CAP_KEYS) {
    out[key] = src[key] === true;
  }

  return out;
}
