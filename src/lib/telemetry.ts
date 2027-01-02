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
    const wasOptedOut =
      isTelemetryOptedOut() || target.getItem(TELEMETRY_STORAGE_KEY) === "true";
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
  "tar\\.gz|tar\\.bz2|tar\\.xz|tar\\.zst|heic|heif|mov|m4v|mp4|webm|mkv|avi|wav|mp3|flac|aac|ogg|pdf|docx|xlsx|pptx|odt|ods|odp|png|jpe?g|webp|gif|svg|tiff?|bmp|zip|tar|gz|7z|[a-zA-Z0-9]{2,6}";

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
    // Never consume a leading single-quote delimiter before the email address
    // (interior apostrophes such as o'brien@example.com or bob.o'conn@example.org remain intact).
    while (start < at && text[start] === "'") start++;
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

function redactIpv6Linear(text: string, preserveHexScopeCalls = true): string {
  if (!text.includes(":")) return text;
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/[0-9a-fA-F:]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[0-9a-fA-F:]/.test(text[j])) j++;
      const token = text.slice(i, j);
      // Trim a single leading/trailing colon delimiter (e.g. Error:fe80::abcd or fe80::1: failed)
      // without trimming valid IPv6 double-colon markers (::1, 2001:db8::, ::).
      const leadingTrim = token.length >= 2 && token[0] === ":" && token[1] !== ":" ? 1 : 0;
      const trailingTrim =
        token.length - leadingTrim >= 2 &&
        token[token.length - 1] === ":" &&
        token[token.length - 2] !== ":"
          ? 1
          : 0;
      const s = i + leadingTrim;
      const e = j - trailingTrim;
      const candidate = token.slice(leadingTrim, token.length - trailingTrim);
      // Avoid redacting IPv6-like substrings inside C++ scope-qualified names (e.g. std::bad_alloc, foo::bar)
      // or purely alphabetic, non-reserved scope-qualified function calls (e.g. dead::beef()).
      const prevWord = s > 0 && isWordChar(text[s - 1]);
      if (!prevWord && trailingTrim === 0 && text[j] === ".") {
        const lastColon = token.lastIndexOf(":");
        if (lastColon >= leadingTrim) {
          const prefix = token.slice(leadingTrim, lastColon + 1);
          const groupStart = i + lastColon + 1;
          const tailMatch = /^((?:\d{1,3}\.){3}\d{1,3})(?![\p{L}\p{N}_]|\.\d)/u.exec(
            text.slice(groupStart),
          );
          if (tailMatch && isValidIpv6Candidate(prefix + "0:0")) {
            if (leadingTrim) out += ":";
            out += "[ip]";
            i = groupStart + tailMatch[1].length;
            continue;
          }
        }
      }
      const nextWord = e < text.length && isWordChar(text[e]);
      const isHexScopeCall =
        preserveHexScopeCalls &&
        text[e] === "(" &&
        /^[a-fA-F]{1,4}::[a-fA-F]{1,4}$/.test(candidate) &&
        !/^f(?:[cdf][0-9a-f]|e[89a-f])[0-9a-f]::/i.test(candidate);
      if (!prevWord && !nextWord && !isHexScopeCall && isValidIpv6Candidate(candidate)) {
        if (leadingTrim) out += ":";
        out += "[ip]";
        if (trailingTrim) out += ":";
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

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);
}

function isLikelyContraction(text: string, quoteIdx: number): boolean {
  const rest = text.slice(quoteIdx + 1, quoteIdx + 5);
  return /^(?:s|t|d|m|re|ve|ll)(?:$|[^\p{L}\p{N}_'])/iu.test(rest);
}

const QUOTE_ADJ_PLACEHOLDERS = ["[email]", "[path]", "[url]"] as const;

function hasPlaceholderBefore(line: string, idx: number): boolean {
  for (const ph of QUOTE_ADJ_PLACEHOLDERS) {
    if (idx >= ph.length && line.startsWith(ph, idx - ph.length)) return true;
  }
  return false;
}

function hasPlaceholderAfter(line: string, idx: number): boolean {
  for (const ph of QUOTE_ADJ_PLACEHOLDERS) {
    if (line.startsWith(ph, idx)) return true;
  }
  return false;
}

function redactSingleQuotedLineLinear(line: string): string {
  if (!line.includes("'")) return line;

  const quotes: number[] = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "'") quotes.push(i);
  }
  const qLen = quotes.length;
  if (qLen < 2) return line;

  const canStrongOpen = new Uint8Array(qLen);
  const canClose = new Uint8Array(qLen);
  const isWordAdj = new Uint8Array(qLen);
  const prevPh = new Uint8Array(qLen);
  const nextPh = new Uint8Array(qLen);
  for (let k = 0; k < qLen; k++) {
    const idx = quotes[k];
    // Treat redacted placeholders ([email], [path], [url]) as word-like inside active spans
    // so interior or doubled quotes adjacent to masked values are not mistaken for delimiters.
    if (idx > 0 && hasPlaceholderBefore(line, idx)) prevPh[k] = 1;
    if (idx + 1 < line.length && hasPlaceholderAfter(line, idx + 1)) nextPh[k] = 1;
    const prevWord = idx > 0 && (isWordChar(line[idx - 1]) || prevPh[k] === 1);
    const nextWord = idx + 1 < line.length && (isWordChar(line[idx + 1]) || nextPh[k] === 1);
    if (!prevWord) canStrongOpen[k] = 1;
    if (!nextWord) canClose[k] = 1;
    if (prevWord && nextWord) isWordAdj[k] = 1;
  }

  const nextClose = new Int32Array(qLen);
  let lastClose = -1;
  for (let k = qLen - 1; k >= 0; k--) {
    if (canClose[k]) lastClose = k;
    nextClose[k] = lastClose;
  }

  const nextStrongOpen = new Int32Array(qLen);
  let lastStrong = -1;
  for (let k = qLen - 1; k >= 0; k--) {
    if (canStrongOpen[k]) lastStrong = k;
    nextStrongOpen[k] = lastStrong;
  }

  const prevWordClose = new Int32Array(qLen);
  let lastWordAdj = -1;
  for (let k = 0; k < qLen; k++) {
    if (isWordAdj[k] || nextPh[k]) lastWordAdj = k;
    prevWordClose[k] = lastWordAdj;
  }

  let out = "";
  let emitPos = 0;
  let k = 0;
  while (k < qLen) {
    const idx = quotes[k];

    // Allow a top-level quote immediately after a placeholder (e.g. [url]' secret value')
    // to open a separate span without weakening interior placeholder closing behavior.
    if (canStrongOpen[k] || (prevPh[k] && canClose[k])) {
      if (k + 1 < qLen && quotes[k + 1] === idx + 1 && canClose[k + 1]) {
        k += 2;
        continue;
      }
      let closeK = -1;
      if (k + 1 < qLen && nextClose[k + 1] !== -1) {
        let depth = 1;
        let lastClose = -1;
        for (let j = k + 1; j < qLen; j++) {
          // Skip immediately adjacent opener (e.g. value=''hello'') so it does not double-open.
          if (j === k + 1 && quotes[j] === idx + 1 && !canClose[j]) {
            continue;
          }
          // Treat a space-prefixed ''word sequence as an inner opener rather than closing the outer span.
          if (
            canStrongOpen[j] &&
            canClose[j] &&
            j + 1 < qLen &&
            quotes[j + 1] === quotes[j] + 1 &&
            canStrongOpen[j + 1] &&
            !canClose[j + 1]
          ) {
            depth++;
            j++;
            continue;
          }
          if (canStrongOpen[j] && !canClose[j]) {
            depth++;
          } else if (canClose[j]) {
            lastClose = j;
            depth--;
            if (depth === 0) {
              closeK = j;
              break;
            }
          }
        }
        if (closeK === -1) closeK = lastClose;
      }
      if (closeK === -1) {
        const fallbackK = prevWordClose[qLen - 1];
        if (fallbackK > k && (isWordAdj[fallbackK] || quotes[fallbackK] > idx + 1)) {
          closeK = fallbackK;
        }
      }
      if (closeK === -1) break;
      out += line.slice(emitPos, idx) + "'[redacted]'";
      emitPos = quotes[closeK] + 1;
      k = closeK + 1;
      continue;
    }

    if (isWordAdj[k]) {
      if (isLikelyContraction(line, idx)) {
        k++;
        continue;
      }
      const closeK = k + 1 < qLen ? nextClose[k + 1] : -1;
      const strongK = k + 1 < qLen ? nextStrongOpen[k + 1] : -1;
      if (strongK !== -1 && (closeK === -1 || strongK < closeK)) {
        k = strongK;
        continue;
      }
      if (closeK === -1) break;
      out += line.slice(emitPos, idx) + "'[redacted]'";
      emitPos = quotes[closeK] + 1;
      k = closeK + 1;
      continue;
    }

    k++;
  }

  return emitPos === 0 ? line : out + line.slice(emitPos);
}

function redactSingleQuotedLinear(text: string): string {
  if (!text.includes("'")) return text;
  let out = "";
  let lineStart = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text[i] === "\n" || text[i] === "\r") {
      if (i > lineStart) {
        out += redactSingleQuotedLineLinear(text.slice(lineStart, i));
      }
      if (i < text.length) out += text[i];
      lineStart = i + 1;
    }
  }
  return out;
}

function isDqBoundaryDelim(ch: string | undefined): boolean {
  return ch === undefined || /[\s,;:)\]}]/.test(ch);
}

function isDqOpenPrefix(ch: string | undefined): boolean {
  return ch === undefined || /[\s([{"'<>.,;:=–—!?/\\+*&|^%$#@~`)\]}-]/.test(ch);
}

function isDqEmptyPrefix(ch: string | undefined): boolean {
  return ch === undefined || /[\s=:([{,;]/.test(ch);
}

function isDqCloseBoundary(line: string, afterIdx: number): boolean {
  const ch = line[afterIdx];
  if (isDqBoundaryDelim(ch)) return true;
  // Treat sentence-ending period(s) (e.g. got "". Expected "foo", file "foo-".)
  // as a closing boundary, while keeping dot-prefixed values (e.g. file "".env"") redacted.
  if (ch === ".") {
    let i = afterIdx + 1;
    while (line[i] === ".") i++;
    return isDqBoundaryDelim(line[i]);
  }
  return false;
}

function redactDoubleQuotedLineLinear(line: string): string {
  if (!line.includes('"')) return line;

  const quotes: number[] = [];
  let backslashRun = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\") {
      backslashRun++;
      continue;
    }
    if (ch === '"' && (backslashRun & 1) === 0) {
      quotes.push(i);
    }
    backslashRun = 0;
  }
  const qLen = quotes.length;
  if (qLen < 2) return line;

  let out = "";
  let emitPos = 0;
  let k = 0;
  while (k < qLen) {
    const idx = quotes[k];
    const nextIdx = k + 1 < qLen ? quotes[k + 1] : -1;

    // Preserve genuinely empty "" (e.g. name="" secret="foo", got "". Expected "bar").
    // Do NOT preserve "" when content immediately follows (e.g. ""secret"", "".env"").
    if (nextIdx === idx + 1 && isDqCloseBoundary(line, idx + 2)) {
      k += 2;
      continue;
    }

    // Consume an opening quote run (e.g. ", "", """) and scan linearly for matching closes.
    let depth = 1;
    let j = k + 1;
    let openingRun = true;
    while (j < qLen && quotes[j] === quotes[j - 1] + 1 && !isDqCloseBoundary(line, quotes[j] + 1)) {
      depth++;
      j++;
    }

    let closeK = -1;
    let lastClose = -1;
    while (j < qLen) {
      const qIdx = quotes[j];
      const prev = line[qIdx - 1];
      const adjacentToPrevQuote = qIdx === quotes[j - 1] + 1;

      if (openingRun && adjacentToPrevQuote && !isDqCloseBoundary(line, qIdx + 1)) {
        depth++;
        j++;
        continue;
      }

      if (!adjacentToPrevQuote && isDqOpenPrefix(prev)) {
        let runEnd = j;
        while (runEnd + 1 < qLen && quotes[runEnd + 1] === quotes[runEnd] + 1) {
          runEnd++;
        }
        const endsAtCloseBoundary = isDqCloseBoundary(line, quotes[runEnd] + 1);

        // Skip standalone empty "" inside an already-open outer quoted span
        // (e.g. "outer name="" secret"), while remembering lastClose as a fallback.
        if (runEnd === j + 1 && endsAtCloseBoundary && isDqEmptyPrefix(prev)) {
          lastClose = runEnd;
          j = runEnd + 1;
          continue;
        }

        if (!endsAtCloseBoundary) {
          openingRun = true;
          depth++;
          j++;
          continue;
        }
      }

      openingRun = false;
      lastClose = j;
      depth--;
      if (depth === 0) {
        closeK = j;
        break;
      }
      j++;
    }

    if (closeK === -1) {
      if (lastClose === -1) break;
      out += line.slice(emitPos, idx) + '"[redacted]"';
      emitPos = quotes[lastClose] + 1;
      break;
    }

    out += line.slice(emitPos, idx) + '"[redacted]"';
    emitPos = quotes[closeK] + 1;
    k = closeK + 1;
  }

  return emitPos === 0 ? line : out + line.slice(emitPos);
}

function redactDoubleQuotedLinear(text: string): string {
  if (!text.includes('"')) return text;
  let out = "";
  let lineStart = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text[i] === "\n" || text[i] === "\r") {
      if (i > lineStart) {
        out += redactDoubleQuotedLineLinear(text.slice(lineStart, i));
      }
      if (i < text.length) out += text[i];
      lineStart = i + 1;
    }
  }
  return out;
}

const TEMPLATE_LEAD_RE = /\b(Entry|File|Document|Archive)\s+/gi;
const TEMPLATE_PLACEHOLDER_RE = /^\[(?:filename|path|url|email|ip|redacted)\]/i;
const TEMPLATE_VERB_RE =
  /^\s+(?:is\s+too\s+large|exceeds\b|is\s+invalid|is\s+corrupt(?:ed)?|is\s+truncated|not\s+found|could\s+not\b|failed\b|was\s+skipped|cannot\b)/i;

/**
 * Linear-time replacement for unquoted entry/file names inside common diagnostic
 * templates (avoids overlapping-quantifier regex backtracking flagged by SonarCloud).
 */
function redactTemplateEntityNamesLinear(text: string): string {
  TEMPLATE_LEAD_RE.lastIndex = 0;
  let out = "";
  let cursor = 0;
  for (;;) {
    const lead = TEMPLATE_LEAD_RE.exec(text);
    if (!lead) break;
    const nameStart = lead.index + lead[0].length;
    if (nameStart < cursor) continue;
    const remaining = text.slice(nameStart);
    if (TEMPLATE_PLACEHOLDER_RE.test(remaining)) continue;

    // Scan at most 120 non-break/non-quote characters and try verb match at whitespace boundaries.
    const maxEnd = Math.min(text.length, nameStart + 120);
    let matchedEnd = -1;
    let verbStart = -1;
    for (let i = nameStart; i < maxEnd; i++) {
      const ch = text[i];
      if (ch === "\r" || ch === "\n" || ch === '"' || ch === "'" || ch === "`") {
        break;
      }
      if (/\s/.test(ch) && i > nameStart) {
        const vm = TEMPLATE_VERB_RE.exec(text.slice(i, i + 32));
        if (vm) {
          matchedEnd = i + vm[0].length;
          verbStart = i;
          break;
        }
      }
    }
    if (matchedEnd < 0 || verbStart < 0) continue;
    out += text.slice(cursor, nameStart) + "[redacted]" + text.slice(verbStart, matchedEnd);
    cursor = matchedEnd;
    TEMPLATE_LEAD_RE.lastIndex = matchedEnd;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

function scrubDiagnosticTextInternal(text: string, preserveHexScopeCalls: boolean): string {
  if (!text) return "";

  // 0. Strip URLs (http/https/ws/wss/ftp/file/blob/data) including balanced-paren paths, query strings, and fragments
  const withoutUrls = replaceUrlsBalanced(
    replaceUrlsBalanced(text, /\b(?:https?|file|blob|wss?|ftp):\/\//gi, true),
    /\bdata:[a-z0-9.+-]+\/[a-z0-9.+-]+/gi,
    false,
  );

  // Run double-quote, path, and email (preserving leading quote delimiters) passes
  // before single-quote pairing so apostrophes inside double quotes (e.g. "Record O'Brien")
  // or emails (e.g. bob.o'conn@example.org') never break surrounding delimiters.
  // Run IPv6 masking after single-quote pairing so interior quotes before word-starting
  // IPv6 literals are not turned into closing delimiters by the [ip] placeholder.
  const preScrubbed = redactEmailsLinear(
    // 1. Strip double quoted strings first so interior apostrophes cannot pair externally;
    //    preserve genuinely empty "" while redacting wrapped values like ""secret"".
    redactDoubleQuotedLinear(withoutUrls)
      // 2. Strip complete Windows filesystem paths with spaces (e.g. C:\Users\Jane Doe\Docs\My Tax 2024.pdf)
      .replace(/[a-zA-Z]:\\(?:[^"'\n\r\t<>:*?/|:\\]+\\)*[^"'\n\r\t<>:*?/|\\:]+/g, "[path]")
      // 2b. Strip Windows UNC paths (e.g. \\server\share\Jane Doe\My Tax 2024.pdf)
      .replace(
        /(^|[\s([{"'<>,;:=–—-])(\\\\[^"'\s<>:*?/|\\]+\\[^"'\n\r\t<>:*?/|\\]+(?:\\[^"'\n\r\t<>:*?/|\\]+)*)/g,
        "$1[path]",
      )
      // 3. Strip complete Unix filesystem paths with spaces (e.g. /Users/jane doe/docs/My Tax 2024.pdf)
      .replace(/(^|[\s(,:])((?:~|\.{1,2})?\/(?:[^"'\n\r\t<>:*?|/:]+\/)+[^"'\n\r\t<>:*?|/:]+)/g, "$1[path]")
      // 3a. Strip single-segment root-slash paths ending in a file extension (e.g. /Alice Brown resignation letter.docx)
      .replace(
        new RegExp(`(^|[\\s(,:])(\\/[^"'\\r\\n\\t<>:*?|/]+?\\.(?:${KNOWN_FILE_EXTENSIONS}))\\b`, "giu"),
        "$1[path]",
      ),
  );
  return redactTemplateEntityNamesLinear(
    redactIpv6Linear(redactSingleQuotedLinear(preScrubbed), preserveHexScopeCalls)
      // 3b. Strip IPv4 literals (Unicode email & IPv6 scrubbed in linear passes above, no lookbehind for Safari 14/15)
      .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[ip]"),
  )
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
    // 6. Strip standalone filenames with extensions (avoid corrupting [placeholder].ext tokens)
    .replace(
      new RegExp(`\\b[^\\s/\\\\:?*"<>|]{1,80}\\.(?:${KNOWN_FILE_EXTENSIONS})\\b`, "giu"),
      (match, offset: number, source: string) => {
        if (
          offset > 0 &&
          source[offset - 1] === "[" &&
          /^(?:filename|path|url|email|ip|redacted)\]\./i.test(match)
        ) {
          return match;
        }
        return "[filename]";
      },
    )
    // 7. Collapse any redundant placeholders
    .replace(/(\[filename\]\s*)+/g, "[filename] ")
    .replace(/(\[path\]\s*)+/g, "[path] ")
    .replace(/\[url\](?:\s*\[url\])+/g, "[url]")
    .trim();
}

/**
 * Thoroughly scrub filenames, system paths, and user-controlled strings from error text.
 * Handles Unicode, spaces, Windows/Unix paths, and unfamiliar extensions (e.g. HEIC, MOV, FLAC).
 */
export function scrubDiagnosticText(text: string): string {
  return scrubDiagnosticTextInternal(text, true);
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

  // 4. Scrub error message (do not exempt hex-only scope calls in free-form message text)
  if (typeof event.message === "string" && event.message) {
    sanitized.message = scrubDiagnosticTextInternal(event.message, false);
  }

  // 5. Scrub exception values and stack frames (dropping paths, vars, context_line, module, package)
  if (Array.isArray(event.exception?.values)) {
    sanitized.exception = {
      values: event.exception.values.map((val) => {
        const cleanVal: Sentry.Exception = {};
        if (typeof val.type === "string" && val.type) {
          cleanVal.type = scrubDiagnosticTextInternal(val.type, false);
        }
        if (typeof val.value === "string" && val.value) {
          cleanVal.value = scrubDiagnosticTextInternal(val.value, false);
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
