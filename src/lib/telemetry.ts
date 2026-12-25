/**
 * telemetry.ts — Anonymous error reporting and diagnostics lifecycle.
 *
 * Configures Sentry for pure crash and exception tracking:
 * - Session tracking, replays, performance tracing, DOM scraping, and console interceptors are disabled.
 * - Client-side event payloads are stripped of personal identifiers, user IPs, cookies, headers,
 *   system paths, query parameters, and filenames (including spaces, Unicode, and all extensions).
 * - Live opt-out immediately disables the in-memory Sentry client and drops queued events without requiring a reload.
 * - Re-enabling in Settings initializes the client on-the-fly.
 * - All localStorage reads/writes are wrapped in try/catch to protect startup in restricted browser environments.
 */

import type * as Sentry from "@sentry/svelte";

let _sentryMod: typeof Sentry | null = null;
let _sentryLoadPromise: Promise<typeof Sentry | null> | null = null;
let _hasInitPending = false;
let _lastInitFailed = false;
const _earlyErrorQueue: unknown[] = [];
let _earlyCaptureInstalled = false;

async function loadSentry(): Promise<typeof Sentry | null> {
  if (_sentryMod) return _sentryMod;
  if (!_sentryLoadPromise) {
    _sentryLoadPromise = import("@sentry/svelte")
      .then((m) => {
        _sentryMod = m;
        return m;
      })
      .catch(() => {
        _sentryLoadPromise = null;
        return null;
      });
  }
  return _sentryLoadPromise;
}

/**
 * Buffer unhandled runtime/mount errors before lazy Sentry initialization settles.
 */
export function captureStartupError(err: unknown): void {
  if (isTelemetryOptedOut() || isTelemetryLocallySuppressed()) return;
  if (_sentryMod && isInitialized) {
    try {
      _sentryMod.captureException(err);
      return;
    } catch {
      // Fall through to queue
    }
  }
  if (_earlyErrorQueue.length < 16) {
    _earlyErrorQueue.push(err);
  }
  if (!_hasInitPending && !isInitialized) {
    initTelemetry();
  }
}

export function installEarlyErrorCapture(): void {
  if (_earlyCaptureInstalled || typeof window === "undefined") return;
  _earlyCaptureInstalled = true;
  window.addEventListener("error", (ev) => {
    if (ev?.error) captureStartupError(ev.error);
  });
  window.addEventListener("unhandledrejection", (ev) => {
    if (ev?.reason !== undefined) captureStartupError(ev.reason);
  });
}

export const TELEMETRY_STORAGE_KEY = "cz-telemetry-opt-out";

export const DEFAULT_SENTRY_DSN =
  "https://8acc8037c5074ed5bfcc11793aff8c8e@o4512456407515136.ingest.us.sentry.io/4512456419770368";

function getStorage(): Storage | null {
  try {
    if (typeof globalThis !== "undefined" && (globalThis as any).localStorage) {
      return (globalThis as any).localStorage;
    }
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    if (typeof localStorage !== "undefined") {
      return localStorage;
    }
    return null;
  } catch {
    return null;
  }
}

let runtimeOptOut = false;

/**
 * Safely check if the user has opted out of error diagnostics.
 * Returns false by default (error diagnostics enabled), or true if opted out.
 * Never throws, even if storage access is restricted.
 */
export function isTelemetryOptedOut(): boolean {
  if (runtimeOptOut) return true;
  try {
    const storage = getStorage();
    if (storage?.getItem(TELEMETRY_STORAGE_KEY) === "true") {
      runtimeOptOut = true;
      return true;
    }
    return runtimeOptOut;
  } catch {
    return runtimeOptOut;
  }
}

/**
 * Safely persist the user's error diagnostics opt-out preference.
 * Records the runtime choice immediately, then persists to storage if available.
 * Returns true if written successfully to storage, false if storage was blocked.
 */
export function setTelemetryOptOut(optOut: boolean): boolean {
  runtimeOptOut = optOut;
  if (optOut) {
    _earlyErrorQueue.length = 0;
  }
  try {
    const storage = getStorage();
    if (!storage) return false;
    if (optOut) {
      storage.setItem(TELEMETRY_STORAGE_KEY, "true");
    } else {
      storage.removeItem(TELEMETRY_STORAGE_KEY);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Safely clear local storage while preserving the user's telemetry opt-out preference.
 * If the user has opted out, the opt-out preference key is preserved so error diagnostics
 * do not unexpectedly resume reporting after clearing cache or reloading.
 */
export function clearStoragePreservingTelemetry(storage?: Storage | null): void {
  const target = storage ?? getStorage();
  if (!target) return;
  try {
    const wasOptedOut = isTelemetryOptedOut();
    target.clear();
    if (wasOptedOut) {
      target.setItem(TELEMETRY_STORAGE_KEY, "true");
    }
  } catch {
    // Gracefully ignore storage restrictions
  }
}

const CONTEXT_PREFIX_WORDS =
  "process(?:ing)?|read(?:ing)?|load(?:ing)?|pars(?:e|ing|er)|open(?:ing)?|convert(?:ing)?|compress(?:ing)?|decod(?:e|ing|er)|handl(?:e|ing)|fetch(?:ing)?|in|on|at|for|from|into|with|file|document|image|photo|picture|audio|video|clip|archive|target|source|name|error|exception|failed|failure";

const KNOWN_FILE_EXTENSIONS =
  "heic|heif|mov|m4v|mp4|webm|mkv|avi|wav|mp3|flac|aac|ogg|pdf|docx|xlsx|pptx|odt|ods|odp|png|jpe?g|webp|gif|svg|tiff?|bmp|zip|tar|gz|7z|[a-zA-Z0-9]{2,6}";

function replaceUrlsBalanced(
  text: string,
  startPattern: RegExp,
  requireBody: boolean,
): string {
  let out = "";
  let pos = 0;
  startPattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = startPattern.exec(text)) !== null) {
    const start = match.index;
    const bodyStart = start + match[0].length;
    if (start < pos) continue;
    let i = bodyStart;
    let openParens = 0;
    while (i < text.length) {
      const ch = text[i];
      if (
        ch === " " ||
        ch === "\t" ||
        ch === "\r" ||
        ch === "\n" ||
        ch === '"' ||
        ch === "'" ||
        ch === "<" ||
        ch === ">"
      ) {
        break;
      }
      if (ch === "(") {
        openParens++;
        i++;
        continue;
      }
      if (ch === ")") {
        if (openParens > 0) {
          openParens--;
          i++;
          continue;
        }
        break;
      }
      i++;
    }
    if (requireBody && i === bodyStart) {
      out += text.slice(pos, bodyStart);
      pos = bodyStart;
      startPattern.lastIndex = bodyStart;
      continue;
    }
    out += text.slice(pos, start) + "[url]";
    pos = i;
    startPattern.lastIndex = i;
  }
  if (pos < text.length) out += text.slice(pos);
  return out;
}

function isEmailLocalChar(ch: string): boolean {
  return /[\p{L}\p{N}._%+'-]/u.test(ch);
}

function isEmailDomainChar(ch: string): boolean {
  return /[\p{L}\p{N}.-]/u.test(ch);
}

function redactEmailsLinear(text: string): string {
  if (!text.includes("@")) return text;
  let out = "";
  let pos = 0;
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const at = text.indexOf("@", searchFrom);
    if (at === -1) break;
    let start = at;
    while (start > pos && isEmailLocalChar(text[start - 1])) start--;
    let end = at + 1;
    while (end < text.length && isEmailDomainChar(text[end])) end++;
    // Exclude trailing sentence punctuation (e.g. "alice@example.technology.")
    while (end > at + 1 && (text[end - 1] === "." || text[end - 1] === "-")) end--;
    const domain = text.slice(at + 1, end);
    const dot = domain.lastIndexOf(".");
    const tld = dot >= 0 ? domain.slice(dot + 1) : "";
    const valid =
      start < at &&
      dot > 0 &&
      /^[\p{L}]{2,}$/u.test(tld);
    if (valid) {
      out += text.slice(pos, start) + "[email]";
      pos = end;
      searchFrom = end;
    } else {
      searchFrom = at + 1;
    }
  }
  return pos === 0 ? text : out + text.slice(pos);
}

function isValidIpv6Candidate(raw: string): boolean {
  if (!raw.includes(":")) return false;
  const dbl = raw.split("::");
  if (dbl.length > 2) return false;
  const left = dbl[0] ? dbl[0].split(":") : [];
  const right = dbl.length === 2 && dbl[1] ? dbl[1].split(":") : [];
  const groupOk = (g: string) => /^[0-9a-fA-F]{1,4}$/.test(g);
  if (!left.every(groupOk) || !right.every(groupOk)) return false;
  if (dbl.length === 2) {
    return left.length + right.length <= 7;
  }
  return left.length === 8;
}

function findEmailEndAtApostrophe(text: string, quoteIdx: number): number {
  if (quoteIdx === 0 || !isEmailLocalChar(text[quoteIdx - 1])) return -1;
  let j = quoteIdx + 1;
  while (j < text.length && isEmailLocalChar(text[j])) j++;
  if (j >= text.length || text[j] !== "@") return -1;
  let end = j + 1;
  while (end < text.length && isEmailDomainChar(text[end])) end++;
  while (end > j + 1 && (text[end - 1] === "." || text[end - 1] === "-")) end--;
  const domain = text.slice(j + 1, end);
  const dot = domain.lastIndexOf(".");
  const tld = dot >= 0 ? domain.slice(dot + 1) : "";
  if (dot > 0 && /^[\p{L}]{2,}$/u.test(tld)) {
    return end;
  }
  return -1;
}

function isContractionApostrophe(text: string, quoteIdx: number): boolean {
  if (quoteIdx === 0 || !/\p{L}/u.test(text[quoteIdx - 1])) return false;
  const tail = text.slice(quoteIdx + 1, quoteIdx + 5);
  const m = tail.match(/^(?:t|s|m|d|re|ve|ll)/i);
  if (!m) return false;
  const afterIdx = quoteIdx + 1 + m[0].length;
  if (afterIdx >= text.length) return true;
  const after = text[afterIdx];
  if (after === ".") {
    const next = text[afterIdx + 1];
    return !next || !/[\p{L}\p{N}]/u.test(next);
  }
  return /[\s,;:!?)\]}"]/.test(after);
}

function isWordLikeChar(ch: string | undefined): boolean {
  return Boolean(ch) && /[\p{L}\p{N}_]/u.test(ch!);
}

function redactSingleQuotedLinear(text: string): string {
  if (!text.includes("'")) return text;
  let out = "";
  let i = 0;
  let noEmailUntil = -1;
  let lineWithoutClosingQuoteEnd = -1;
  let noWordQuoteCloseBefore = -1;
  while (i < text.length) {
    const ch = text[i];
    if (ch !== "'") {
      out += ch;
      i++;
      continue;
    }
    if (i >= noEmailUntil && i > 0 && isEmailLocalChar(text[i - 1])) {
      const emailEnd = findEmailEndAtApostrophe(text, i);
      if (emailEnd > i) {
        out += text.slice(i, emailEnd);
        i = emailEnd;
        continue;
      }
      let scan = i + 1;
      while (scan < text.length && isEmailLocalChar(text[scan])) scan++;
      noEmailUntil = scan;
    }
    if (isContractionApostrophe(text, i)) {
      out += ch;
      i++;
      continue;
    }
    if (i < lineWithoutClosingQuoteEnd) {
      out += ch;
      i++;
      continue;
    }
    const precededByWord = i > 0 && isWordLikeChar(text[i - 1]);
    if (precededByWord && i < noWordQuoteCloseBefore) {
      out += ch;
      i++;
      continue;
    }
    // Skip empty '' pairs when not followed by a word so they cannot pair with the next quote
    if (i + 1 < text.length && text[i + 1] === "'" && !isWordLikeChar(text[i + 2])) {
      out += "''";
      i += 2;
      continue;
    }
    let close = -1;
    let fallbackClose = -1;
    let hitSpaceBeforeWord = false;
    let lineEnd = text.length;
    for (let k = i + 1; k < text.length; k++) {
      const c = text[k];
      if (c === "\r" || c === "\n") {
        lineEnd = k;
        break;
      }
      if (c !== "'") continue;
      if (k === i + 1) continue;
      const prevK = text[k - 1];
      const nextK = text[k + 1];
      // Treat word'word as an interior apostrophe (e.g. 'O'Brien', 'bob.o'conn@example.org')
      if (isWordLikeChar(prevK) && isWordLikeChar(nextK)) {
        if (fallbackClose === -1) fallbackClose = k;
        continue;
      }
      // Treat whitespace'word as the opening quote of a following value rather than a close
      if ((prevK === " " || prevK === "\t") && isWordLikeChar(nextK)) {
        if (precededByWord) {
          noWordQuoteCloseBefore = k;
          hitSpaceBeforeWord = true;
          break;
        }
        if (fallbackClose === -1) fallbackClose = k;
        continue;
      }
      close = k;
      break;
    }
    if (close > i + 1) {
      out += "'[redacted]'";
      i = close + 1;
    } else if (!precededByWord && fallbackClose > i + 1) {
      out += "'[redacted]'";
      i = fallbackClose + 1;
    } else if (precededByWord && hitSpaceBeforeWord) {
      out += ch;
      i++;
    } else {
      if (fallbackClose === -1) {
        lineWithoutClosingQuoteEnd = lineEnd;
      }
      out += ch;
      i++;
    }
  }
  return out;
}

function redactIpv6Linear(text: string): string {
  if (!text.includes(":")) return text;
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/[0-9a-fA-F:]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[0-9a-fA-F:]/.test(text[j])) j++;
      const token = text.slice(i, j);
      const prev = i > 0 ? text[i - 1] : "";
      const next = j < text.length ? text[j] : "";
      const hasLeftBoundary = !prev || !/[\p{L}\p{N}_]/u.test(prev);
      const hasRightBoundary = !next || !/[\p{L}\p{N}_]/u.test(next);
      if (hasLeftBoundary && hasRightBoundary && isValidIpv6Candidate(token)) {
        out += "[ip]";
      } else {
        out += token;
      }
      i = j;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/**
 * Thoroughly scrub filenames, system paths, and user-controlled strings from error text.
 * Handles Unicode, spaces, Windows/Unix paths, and unfamiliar extensions (e.g. HEIC, MOV, FLAC).
 */
export function scrubDiagnosticText(text: string): string {
  if (!text) return "";

  // 0. Strip URLs (http/https/file/blob/data) including balanced-paren paths, query strings, and fragments
  const withoutUrls = replaceUrlsBalanced(
    replaceUrlsBalanced(text, /\b(?:https?|file|blob):\/\//gi, true),
    /\bdata:[a-z0-9.+-]+\/[a-z0-9.+-]+/gi,
    false,
  );

  // 1. Strip double and single quoted strings before email redaction so email
  //    local-part matching (which allows `'`) cannot consume the opening quote.
  //    Preserve email local-part apostrophes (e.g. `bob.o'conn@example.org'`)
  //    and contraction/possessive apostrophes (e.g. `Couldn't open '...'`)
  //    while still redacting quoted user-derived text following a letter.
  const withoutQuotes = redactSingleQuotedLinear(
    withoutUrls.replace(/"[^"\r\n]+"/g, '"[redacted]"'),
  );

  const preScrubbed = redactIpv6Linear(redactEmailsLinear(withoutQuotes));
  return preScrubbed
    // 2. Strip complete Windows filesystem paths with spaces (e.g. C:\Users\Jane Doe\Docs\My Tax 2024.pdf)
    .replace(/[a-zA-Z]:\\(?:[^"'\n\r\t<>:*?/|:\\]+\\)*[^"'\n\r\t<>:*?/|\\:]+/g, "[path]")
    // 3. Strip complete Unix filesystem paths with spaces (e.g. /Users/jane doe/docs/My Tax 2024.pdf)
    .replace(/(^|[\s(,:])((?:~|\.{1,2})?\/(?:[^"'\n\r\t<>:*?|/:]+\/)+[^"'\n\r\t<>:*?|/:]+)/g, "$1[path]")
    // 3b. Strip IPv4 literals (Unicode email & IPv6 scrubbed in linear passes above, no lookbehind for Safari 14/15)
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[ip]")
    // 4. Strip filenames containing spaces following context verbs, nouns or delimiters (using non-backtracking groups)
    .replace(
      new RegExp(`(\\b(?:${CONTEXT_PREFIX_WORDS})\\b[:\\s]+)([^\\r\\n/\\\\:?*"<>|]+?\\.(?:${KNOWN_FILE_EXTENSIONS}))\\b`, "giu"),
      "$1[filename]",
    )
    // 5. Strip filenames at start of text or following punctuation delimiters
    .replace(
      new RegExp(`(^|[\\r\\n]|[:\\-–—=\\t(]\\s*)([^\\r\\n/\\\\:?*"<>|\\s][^\\r\\n/\\\\:?*"<>|]*?\\.(?:${KNOWN_FILE_EXTENSIONS}))\\b`, "giu"),
      "$1[filename]",
    )
    // 6. Strip standalone filenames with extensions
    .replace(
      new RegExp(`\\b[^\\s/\\\\:?*"<>|]{1,80}\\.(?:${KNOWN_FILE_EXTENSIONS})\\b`, "giu"),
      "[filename]",
    )
    // 7. Collapse any redundant placeholders
    .replace(/(\[filename\]\s*)+/g, "[filename] ")
    .replace(/(\[path\]\s*)+/g, "[path] ")
    .replace(/\[url\](?:\s*\[url\])+/g, "[url]")
    .trim();
}

function sanitizeStackFrames(frames: unknown): Sentry.StackFrame[] | undefined {
  if (!Array.isArray(frames)) return undefined;
  return frames
    .filter((f): f is Record<string, unknown> => Boolean(f) && typeof f === "object")
    .map((frame) => {
      const clean: Sentry.StackFrame = {
        filename: "[app]",
        abs_path: "[app]",
      };
      if (typeof frame.function === "string" && frame.function) {
        clean.function = scrubDiagnosticText(frame.function);
      }
      if (typeof frame.lineno === "number" && Number.isFinite(frame.lineno)) {
        clean.lineno = frame.lineno;
      }
      if (typeof frame.colno === "number" && Number.isFinite(frame.colno)) {
        clean.colno = frame.colno;
      }
      if (typeof frame.in_app === "boolean") {
        clean.in_app = frame.in_app;
      }
      return clean;
    });
}

/**
 * Sanitize a Sentry event using a strict allowlist before sending.
 * Drops the event completely if the user opted out.
 */
export function sanitizeSentryEvent(event: Sentry.Event): Sentry.Event | null {
  // 1. Dynamic opt-out check: drop immediately if opted out at runtime
  if (isTelemetryOptedOut()) {
    return null;
  }

  // 2. Build a fresh minimal event from allowlisted fields only so user data,
  //    breadcrumbs, server_name, transaction, request cookies/data/headers,
  //    contexts, logentry, modules, fingerprint, and frame paths/vars can never leak.
  const sanitized: Sentry.Event = {
    extra: {},
    tags: {},
  };

  if (typeof event.event_id === "string") sanitized.event_id = event.event_id;
  if (typeof event.timestamp === "number" && Number.isFinite(event.timestamp)) {
    sanitized.timestamp = event.timestamp;
  }
  if (typeof event.platform === "string") sanitized.platform = event.platform;
  if (typeof event.level === "string") sanitized.level = event.level;
  if (typeof event.release === "string") sanitized.release = event.release;
  if (typeof event.environment === "string") sanitized.environment = event.environment;
  if (typeof event.type === "string") sanitized.type = event.type;

  // 3. Strip request to origin-only URL (drop headers, data, cookies, query_string, env)
  if (event.request?.url) {
    let safeUrl: string;
    try {
      const parsed = new URL(event.request.url);
      safeUrl = `${parsed.origin}/`;
    } catch {
      safeUrl = "[redacted]";
    }
    sanitized.request = { url: safeUrl };
  }

  // 4. Scrub error message
  if (typeof event.message === "string" && event.message) {
    sanitized.message = scrubDiagnosticText(event.message);
  }

  // 5. Scrub exception values and stack frames (dropping paths, vars, context_line, module, package)
  if (Array.isArray(event.exception?.values)) {
    sanitized.exception = {
      values: event.exception.values.map((val) => {
        const cleanVal: Sentry.Exception = {};
        if (typeof val.type === "string" && val.type) {
          cleanVal.type = scrubDiagnosticText(val.type);
        }
        if (typeof val.value === "string" && val.value) {
          cleanVal.value = scrubDiagnosticText(val.value);
        }
        if (val.mechanism && typeof val.mechanism === "object") {
          const mech: { type?: string; handled?: boolean } = {};
          if (typeof val.mechanism.type === "string") mech.type = val.mechanism.type;
          if (typeof val.mechanism.handled === "boolean") mech.handled = val.mechanism.handled;
          cleanVal.mechanism = mech as NonNullable<Sentry.Exception["mechanism"]>;
        }
        const frames = sanitizeStackFrames(val.stacktrace?.frames);
        if (frames) {
          cleanVal.stacktrace = { frames };
        }
        return cleanVal;
      }),
    };
  }

  return sanitized;
}

declare const __APP_VERSION__: string | undefined;

let isInitialized = false;
let hasInitAttempted = false;
let telemetrySuppressedLocally = false;

const IPV4_LOOPBACK_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/**
 * Detect loopback / local Vite dev & preview origins so local testing (`vite preview`,
 * Playwright E2E) does not report synthetic errors to the production Sentry project.
 */
export function isLocalPreviewOrigin(hostname?: string): boolean {
  let host = hostname;
  if (host === undefined) {
    try {
      if (typeof window !== "undefined" && window.location?.hostname) {
        host = window.location.hostname;
      }
    } catch {
      return false;
    }
  }
  if (!host) return false;
  const normalized = host.trim().toLowerCase();
  return (
    normalized === "localhost" ||
    IPV4_LOOPBACK_RE.test(normalized) ||
    normalized === "::1" ||
    normalized === "[::1]" ||
    normalized === "0.0.0.0" ||
    normalized.endsWith(".localhost")
  );
}

/**
 * Whether telemetry activation was suppressed due to running on a local preview origin.
 */
export function isTelemetryLocallySuppressed(): boolean {
  if (telemetrySuppressedLocally) return true;
  if (isInitialized) return false;
  const env = typeof import.meta !== "undefined" ? (import.meta as any).env : undefined;
  return isLocalPreviewOrigin() && env?.VITE_SENTRY_ENABLE_LOCAL !== "true";
}

/**
 * Whether error diagnostics are currently active (not opted out and not locally suppressed).
 */
export function isTelemetryActive(): boolean {
  if (isTelemetryOptedOut() || isTelemetryLocallySuppressed()) return false;
  if (_lastInitFailed) return false;
  if (_hasInitPending) return true;
  return hasInitAttempted ? isInitialized : true;
}

/**
 * Async initializer returning true only after Sentry import & client transport setup succeed.
 */
export async function initTelemetryAsync(dsnOverride?: string): Promise<boolean> {
  hasInitAttempted = true;
  _lastInitFailed = false;
  if (isTelemetryOptedOut()) {
    telemetrySuppressedLocally = false;
    _hasInitPending = false;
    isInitialized = false;
    return false;
  }

  const env = typeof import.meta !== "undefined" ? (import.meta as any).env : undefined;
  if (!dsnOverride && isLocalPreviewOrigin() && env?.VITE_SENTRY_ENABLE_LOCAL !== "true") {
    telemetrySuppressedLocally = true;
    _hasInitPending = false;
    isInitialized = false;
    return false;
  }
  telemetrySuppressedLocally = false;

  const dsn = dsnOverride || env?.VITE_SENTRY_DSN || DEFAULT_SENTRY_DSN;
  if (!dsn) {
    _hasInitPending = false;
    _lastInitFailed = true;
    isInitialized = false;
    return false;
  }

  const existingClient = _sentryMod?.getClient();
  if (isInitialized && existingClient && typeof (existingClient as any).getTransport === "function" && (existingClient as any).getTransport()) {
    _hasInitPending = false;
    return true;
  }

  const appVersion = typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "1.16.5";
  const envMode =
    typeof import.meta !== "undefined" && (import.meta as any).env
      ? (import.meta as any).env.MODE || ((import.meta as any).env.DEV ? "development" : "production")
      : "production";

  _hasInitPending = true;
  const SentryMod = await loadSentry();
  _hasInitPending = false;

  if (!SentryMod || isTelemetryOptedOut()) {
    if (!SentryMod) _lastInitFailed = true;
    isInitialized = false;
    return false;
  }

  const existing = SentryMod.getClient();
  if (existing && typeof (existing as any).getTransport === "function" && (existing as any).getTransport()) {
    isInitialized = true;
    return true;
  }

  try {
    SentryMod.init({
      dsn,
      sendDefaultPii: false,
      sendClientReports: false,
      attachStacktrace: false,
      maxBreadcrumbs: 0,
      release: `compressz@${appVersion}`,
      environment: envMode,
      // Drop session tracking, breadcrumb scraping, and console interceptors so zero telemetry is sent during normal usage
      integrations: (defaultIntegrations: any[]) =>
        defaultIntegrations.filter(
          (i) => i.name !== "BrowserSession" && i.name !== "Breadcrumbs" && i.name !== "Console",
        ),
      beforeBreadcrumb: () => null,
      beforeSend: sanitizeSentryEvent,
    } as any);
  } catch {
    _lastInitFailed = true;
    isInitialized = false;
    return false;
  }

  const client = SentryMod.getClient();
  const ready = Boolean(
    client && typeof (client as any).getTransport === "function" && (client as any).getTransport(),
  );
  isInitialized = ready;
  _lastInitFailed = !ready;
  if (ready && _earlyErrorQueue.length > 0) {
    const queued = _earlyErrorQueue.splice(0, _earlyErrorQueue.length);
    for (const err of queued) {
      try {
        SentryMod.captureException(err);
      } catch {
        // Ignore queued send failure
      }
    }
  }
  return ready;
}

/**
 * Start Sentry error reporting initialization without blocking startup.
 */
export function initTelemetry(dsnOverride?: string): boolean {
  hasInitAttempted = true;
  _lastInitFailed = false;
  if (isTelemetryOptedOut()) {
    telemetrySuppressedLocally = false;
    _hasInitPending = false;
    isInitialized = false;
    return false;
  }

  const env = typeof import.meta !== "undefined" ? (import.meta as any).env : undefined;
  if (!dsnOverride && isLocalPreviewOrigin() && env?.VITE_SENTRY_ENABLE_LOCAL !== "true") {
    telemetrySuppressedLocally = true;
    _hasInitPending = false;
    isInitialized = false;
    return false;
  }
  const dsn = dsnOverride || env?.VITE_SENTRY_DSN || DEFAULT_SENTRY_DSN;
  if (!dsn) {
    return false;
  }
  _hasInitPending = true;
  void initTelemetryAsync(dsnOverride);
  return isTelemetryActive();
}

/**
 * Dynamically disable error reporting at runtime: closes the Sentry client and drops in-flight events.
 */
export async function disableTelemetry(): Promise<void> {
  isInitialized = false;
  _hasInitPending = false;
  setTelemetryOptOut(true);
  try {
    const SentryMod = _sentryMod;
    if (!SentryMod) return;
    const client = SentryMod.getClient();
    if (client && typeof (client as any).getTransport === "function") {
      const transport = (client as any).getTransport();
      if (typeof transport?.abort === "function") {
        transport.abort();
      }
    }
    if (typeof SentryMod.close === "function") {
      await Promise.race([
        SentryMod.close(500),
        new Promise((resolve) => setTimeout(resolve, 500)),
      ]);
    }
  } catch {
    // Ignore close errors
  }
}

/**
 * Dynamically re-enable error reporting at runtime: resets opt-out and initializes Sentry.
 */
export function enableTelemetry(dsnOverride?: string): boolean {
  setTelemetryOptOut(false);
  return initTelemetry(dsnOverride);
}

export async function enableTelemetryAsync(dsnOverride?: string): Promise<boolean> {
  setTelemetryOptOut(false);
  return await initTelemetryAsync(dsnOverride);
}
