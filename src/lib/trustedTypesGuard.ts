export interface TrustedTypesPolicyLike {
  createHTML: (s: string) => unknown;
}

export interface TrustedTypesFactoryLike {
  defaultPolicy?: unknown;
  createPolicy: (
    name: string,
    rules: {
      createHTML?: (s: string) => string;
      createScriptURL?: (s: string) => string;
      createScript?: () => string;
    },
  ) => TrustedTypesPolicyLike;
}

export const ALLOWED_TRUSTED_SCRIPT_HOSTS: ReadonlySet<string> = new Set([
  "cdn.jsdelivr.net",
  "esm.sh",
]);

const ALLOWED_JSDELIVR_SCRIPT_PREFIXES: readonly string[] = [
  "/npm/mammoth@1.11.0/",
  "/npm/html2canvas@1.4.1/",
  "/npm/tesseract.js@5.1.1/",
  "/npm/tesseract.js-core@5.1.0/",
  "/npm/7z-wasm@1.2.0/",
  "/npm/@neslinesli93/qpdf-wasm@0.3.0/",
  "/npm/pdfjs-dist@4.4.168/",
  "/npm/pdf-lib@1.17.1/",
  "/npm/@pdf-lib/fontkit@1.1.1/",
  "/npm/@pdf-lib/standard-fonts@1.0.0/",
  "/npm/@pdf-lib/upng@1.0.1/",
  "/npm/pako@1.0.11/",
  "/npm/tslib@1.14.1/",
  "/npm/@ffmpeg/ffmpeg@0.12.10/",
  "/npm/@ffmpeg/core@0.12.6/",
  "/npm/@ffmpeg/core-mt@0.12.6/",
  "/npm/zxing-wasm@2.2.2/",
];

const ALLOWED_ESM_SH_SCRIPT_PREFIXES: readonly string[] = [
  "/@ffmpeg/ffmpeg@0.12.10",
  "/@ffmpeg/util@0.12.2",
  "/@jsquash/avif@1.3.0",
  "/@jsquash/jxl@1.3.0",
  "/@jsquash/jpeg@1.6.0",
  "/@jsquash/webp@1.5.0",
  "/@jsquash/oxipng@2.3.0",
  "/utif@3.1.0",
  "/upng-js@2.1.0",
  "/heic2any@0.0.4",
  "/mediabunny@1.62.1",
  "/node/process.mjs",
  "/pako@%5E1.0.5",
  "/wasm-feature-detect@%5E1.2.11",
];

function isAllowedCdnScriptPath(hostname: string, pathname: string): boolean {
  if (hostname === "cdn.jsdelivr.net") {
    return ALLOWED_JSDELIVR_SCRIPT_PREFIXES.some((p) => pathname.startsWith(p));
  }
  if (hostname === "esm.sh") {
    return ALLOWED_ESM_SH_SCRIPT_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
  }
  return false;
}

/**
 * Validate a script URL against the app's Trusted Types allowlist.
 * Mirrors the classic-worker bootstrap snippet in `WORKER_TRUSTED_TYPES_SHIM`.
 */
export function isTrustedScriptUrl(url: string, origin?: string): boolean {
  if (!url || /[\\\t\r\n]/.test(url)) return false;
  const hasOrigin = Boolean(origin && origin !== "null");
  if (url.startsWith("/") && !url.startsWith("//")) {
    if (!hasOrigin) return true;
    try {
      return new URL(url, origin).origin === origin;
    } catch {
      return false;
    }
  }
  try {
    const parsed = new URL(url, hasOrigin ? origin : undefined);
    if (parsed.protocol === "blob:") {
      if (!hasOrigin) return false;
      const inner = parsed.pathname;
      if (!inner || inner.startsWith("null")) return false;
      const innerParsed = new URL(inner);
      return innerParsed.origin === origin;
    }
    if (hasOrigin && parsed.origin === origin) {
      return true;
    }
    if (
      parsed.protocol === "https:" &&
      ALLOWED_TRUSTED_SCRIPT_HOSTS.has(parsed.hostname) &&
      isAllowedCdnScriptPath(parsed.hostname, parsed.pathname)
    ) {
      return true;
    }
  } catch {
    /* fall through */
  }
  return false;
}

/**
 * Self-contained bootstrap prepended to classic Web Worker blob scripts (e.g.
 * Tesseract.js `worker.min.js`, FFmpeg `ffmpeg-core.worker.js`) so their
 * `importScripts()` calls satisfy `require-trusted-types-for 'script'`.
 * Dedicated workers inherit CSP enforcement without inheriting
 * `window.trustedTypes.defaultPolicy`.
 */
export const WORKER_TRUSTED_TYPES_SHIM =
  '(function(){var t=self.trustedTypes;if(!t||t.defaultPolicy)return;try{var o=self.location&&self.location.origin,jp=["/npm/tesseract.js@5.1.1/","/npm/tesseract.js-core@5.1.0/","/npm/7z-wasm@1.2.0/","/npm/@neslinesli93/qpdf-wasm@0.3.0/","/npm/pdfjs-dist@4.4.168/","/npm/@ffmpeg/ffmpeg@0.12.10/","/npm/@ffmpeg/core@0.12.6/","/npm/@ffmpeg/core-mt@0.12.6/","/npm/zxing-wasm@2.2.2/"],ep=["/@ffmpeg/ffmpeg@0.12.10","/@ffmpeg/util@0.12.2","/@jsquash/avif@1.3.0","/@jsquash/jxl@1.3.0","/@jsquash/jpeg@1.6.0","/@jsquash/webp@1.5.0","/@jsquash/oxipng@2.3.0","/utif@3.1.0","/upng-js@2.1.0","/heic2any@0.0.4","/mediabunny@1.62.1","/node/process.mjs","/pako@%5E1.0.5","/wasm-feature-detect@%5E1.2.11"];function ok(h,pn){if(h==="cdn.jsdelivr.net"){for(var i=0;i<jp.length;i++)if(pn.indexOf(jp[i])===0)return true;return false;}if(h==="esm.sh"){for(var j=0;j<ep.length;j++)if(pn===ep[j]||pn.indexOf(ep[j]+"/")===0)return true;return false;}return false;}t.createPolicy("default",{createScriptURL:function(u){var s=String(u);if(!s||/[\\\\\\t\\r\\n]/.test(s))throw new TypeError("Blocked untrusted script URL under Trusted Types policy: "+s);var h=Boolean(o&&o!=="null");try{if(s.charAt(0)==="/"&&s.charAt(1)!=="/"){if(!h||new URL(s,o).origin===o)return s;throw new TypeError("Blocked cross-origin relative script URL");}var p=new URL(s,h?o:undefined);if(p.protocol==="blob:"){if(h&&p.pathname&&p.pathname.indexOf("null")!==0&&new URL(p.pathname).origin===o)return p.toString();throw new TypeError("Blocked cross-origin blob script URL");}if(h&&p.origin===o)return p.toString();if(p.protocol==="https:"&&ok(p.hostname,p.pathname))return p.toString();}catch(e){}throw new TypeError("Blocked untrusted script URL under Trusted Types policy: "+s);},createScript:function(){throw new TypeError("Inline string script execution is disabled by Trusted Types policy.");}});}catch(e){}})();\n';

/**
 * Wrap already-verified worker bytes in a same-origin `blob:` URL prefixed
 * with `WORKER_TRUSTED_TYPES_SHIM`. Callers must verify integrity (e.g. via
 * `fetchVerifiedCdnBytes`) before invoking this helper and own URL revocation.
 */
export function createTrustedWorkerBlobUrl(
  verifiedBytes: Uint8Array | ArrayBuffer,
  mimeType = "text/javascript",
): string {
  const payload =
    verifiedBytes instanceof ArrayBuffer
      ? new Uint8Array(verifiedBytes)
      : verifiedBytes.buffer instanceof ArrayBuffer
        ? new Uint8Array(verifiedBytes.buffer, verifiedBytes.byteOffset, verifiedBytes.byteLength)
        : verifiedBytes.slice();
  return URL.createObjectURL(new Blob([WORKER_TRUSTED_TYPES_SHIM, payload], { type: mimeType }));
}

export interface HtmlSafetyCheckerOptions {
  getDomParserPolicy?: () => TrustedTypesPolicyLike | null;
  hasTrustedTypes?: () => boolean;
  parseHtml?: (input: string) => Document;
}

const MAX_TEMPLATE_DEPTH = 32;

const URL_BEARING_ATTRS: ReadonlySet<string> = new Set([
  "href",
  "src",
  "action",
  "formaction",
  "xlink:href",
  "poster",
  "data",
  "background",
]);

function decodeBasicHtmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);?/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&colon;/gi, ":")
    .replace(/&tab;/gi, "\t")
    .replace(/&newline;/gi, "\n");
}

const SAFE_DATA_IMAGE_ATTRS: ReadonlySet<string> = new Set([
  "src",
  "poster",
  "background",
]);

const SAFE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)(?:;|,)/i;

function isDangerousAttrUrl(rawValue: string, attrName?: string): boolean {
  const decoded = decodeBasicHtmlEntities(rawValue);
  // Strip ASCII control characters and whitespace that browsers ignore inside URL schemes.
  let normalized = "";
  for (let i = 0; i < decoded.length; i++) {
    const code = decoded.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) continue;
    normalized += decoded[i];
  }
  const lower = normalized.toLowerCase();
  if (lower.startsWith("javascript:") || lower.startsWith("vbscript:")) {
    return true;
  }
  if (lower.startsWith("data:")) {
    if (attrName && !SAFE_DATA_IMAGE_ATTRS.has(attrName)) {
      return true;
    }
    return !SAFE_DATA_IMAGE_RE.test(lower);
  }
  return false;
}

/**
 * Quote-aware HTML tag and attribute scanner that inspects `<...>` markup
 * without touching DOM sinks (`DOMParser` / `innerHTML`).
 */
export function scanHtmlTagsForUnsafeContent(html: string): boolean {
  const len = html.length;
  let i = 0;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;

    if (html.startsWith("<!--", lt)) {
      if (html[lt + 4] === ">") {
        i = lt + 5;
      } else if (html.startsWith("->", lt + 4)) {
        i = lt + 6;
      } else {
        let c = lt + 4;
        let closeEnd = len;
        while (c < len) {
          const dash = html.indexOf("--", c);
          if (dash < 0) break;
          if (html[dash + 2] === ">") {
            closeEnd = dash + 3;
            break;
          }
          if (html[dash + 2] === "!" && html[dash + 3] === ">") {
            closeEnd = dash + 4;
            break;
          }
          c = dash + 1;
        }
        i = closeEnd;
      }
      continue;
    }

    const nextCh = html[lt + 1];
    if (!nextCh) break;
    if (nextCh === "!" || nextCh === "?") {
      const endDecl = html.indexOf(">", lt + 2);
      i = endDecl >= 0 ? endDecl + 1 : len;
      continue;
    }
    const nameStartCh = nextCh === "/" ? html[lt + 2] : nextCh;
    if (!nameStartCh || !/[a-zA-Z]/.test(nameStartCh)) {
      i = lt + 1;
      continue;
    }

    let j = lt + 1;
    let quote: '"' | "'" | null = null;
    while (j < len) {
      const ch = html[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      j++;
    }

    const rawTag = html.slice(lt + 1, j).trim();
    i = j < len ? j + 1 : len;
    if (!rawTag) continue;

    // Split tag name from attributes (supports `<svg/onload=...>` and `</script>`).
    let nameEnd = 0;
    while (nameEnd < rawTag.length && !/[\s/>]/.test(rawTag[nameEnd])) {
      nameEnd++;
    }
    const tagName = rawTag.slice(0, nameEnd).replace(/^\//, "").toLowerCase();
    if (tagName === "script") return true;

    // Scan attributes outside quotes for `on*` event handler names.
    let k = nameEnd;
    while (k < rawTag.length) {
      const iterStart = k;
      while (k < rawTag.length && /[\s/]/.test(rawTag[k])) k++;
      if (k >= rawTag.length) break;
      if (rawTag[k] === ">") return true;

      const attrStart = k;
      while (k < rawTag.length && !/[\s=/>]/.test(rawTag[k])) k++;
      if (k === attrStart) return true;
      const attrName = rawTag.slice(attrStart, k).toLowerCase();
      if (attrName === "srcdoc") return true;
      if (/^on[a-z]+/.test(attrName)) {
        // Confirm it has an `=` assignment (or is followed by whitespace/`=` in HTML).
        let look = k;
        while (look < rawTag.length && /\s/.test(rawTag[look])) look++;
        if (rawTag[look] === "=") return true;
      }

      while (k < rawTag.length && /\s/.test(rawTag[k])) k++;
      if (rawTag[k] === "=") {
        k++;
        while (k < rawTag.length && /\s/.test(rawTag[k])) k++;
        let attrVal: string;
        const q = rawTag[k];
        if (q === '"' || q === "'") {
          k++;
          const closeQ = rawTag.indexOf(q, k);
          attrVal = closeQ >= 0 ? rawTag.slice(k, closeQ) : rawTag.slice(k);
          k = closeQ >= 0 ? closeQ + 1 : rawTag.length;
        } else {
          const valStart = k;
          while (k < rawTag.length && !/[\s>]/.test(rawTag[k])) k++;
          attrVal = rawTag.slice(valStart, k);
          if (rawTag[k] === ">") return true;
        }
        if (URL_BEARING_ATTRS.has(attrName) && isDangerousAttrUrl(attrVal, attrName)) {
          return true;
        }
      }
      if (k <= iterStart) return true;
    }
  }

  return false;
}

function checkParsedDocument(root: ParentNode, depth = 0): boolean {
  if (depth > MAX_TEMPLATE_DEPTH) return true;
  const elements = root.querySelectorAll("*");
  for (const el of elements) {
    const local = el.localName.toLowerCase();
    if (local === "script") return true;
    for (const attr of el.attributes) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on") || name === "srcdoc") return true;
      if (URL_BEARING_ATTRS.has(name) && isDangerousAttrUrl(attr.value, name)) return true;
    }
    if (local === "template" && "content" in el) {
      if (checkParsedDocument((el as HTMLTemplateElement).content, depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Create a reentrancy-safe HTML safety predicate for Trusted Types `default.createHTML`.
 * If `DOMParser.parseFromString` re-enters the default policy (causing `RangeError`
 * mutual recursion in some browsers), it immediately falls back to the non-DOM scanner
 * and latches `DOMParser` inspection off for the remainder of the session.
 */
export function createHtmlSafetyChecker(
  options: HtmlSafetyCheckerOptions = {},
): (html: string) => boolean {
  let inspectingDom = false;
  let domParserReentered = false;

  const getPolicy = options.getDomParserPolicy ?? (() => null);
  const checkHasTrustedTypes =
    options.hasTrustedTypes ??
    (() =>
      typeof window !== "undefined" &&
      Boolean((window as unknown as { trustedTypes?: unknown }).trustedTypes));
  const parseHtml =
    options.parseHtml ??
    (typeof DOMParser !== "undefined"
      ? (input: string) => new DOMParser().parseFromString(input, "text/html")
      : undefined);

  return (html: string): boolean => {
    if (inspectingDom) {
      // `DOMParser.parseFromString` triggered `default.createHTML` recursively.
      domParserReentered = true;
      return scanHtmlTagsForUnsafeContent(html);
    }

    const policy = getPolicy();
    const hasTrustedTypes = checkHasTrustedTypes();

    if (!domParserReentered && parseHtml && (policy || !hasTrustedTypes)) {
      inspectingDom = true;
      try {
        const input = policy ? (policy.createHTML(html) as string) : html;
        const doc = parseHtml(input);
        return checkParsedDocument(doc);
      } catch {
        return scanHtmlTagsForUnsafeContent(html);
      } finally {
        inspectingDom = false;
      }
    }

    return scanHtmlTagsForUnsafeContent(html);
  };
}
