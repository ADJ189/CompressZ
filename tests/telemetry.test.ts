import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isTelemetryOptedOut,
  isTelemetryActive,
  isTelemetryLocallySuppressed,
  setTelemetryOptOut,
  scrubDiagnosticText,
  sanitizeSentryEvent,
  clearStoragePreservingTelemetry,
  isLocalPreviewOrigin,
  initTelemetry,
  enableTelemetry,
  TELEMETRY_STORAGE_KEY,
} from "../src/lib/telemetry.ts";

function setStorageMock(mock: unknown) {
  Object.defineProperty(globalThis, "localStorage", {
    value: mock,
    configurable: true,
    writable: true,
  });
}

interface StorageMock {
  getItem: (k: string) => string | null;
  setItem: (k: string, v: string) => void;
  removeItem: (k: string) => void;
  clear: () => void;
}

function withMockStorage(
  fn: (store: Record<string, string>, mockStorage: StorageMock) => void,
) {
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  try {
    setTelemetryOptOut(false);
    const store: Record<string, string> = {};
    const mockStorage: StorageMock = {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => { store[k] = v; },
      removeItem: (k: string) => { delete store[k]; },
      clear: () => {
        for (const k of Object.keys(store)) delete store[k];
      },
    };
    setStorageMock(mockStorage);
    fn(store, mockStorage);
  } finally {
    setTelemetryOptOut(false);
    if (origDesc) {
      Object.defineProperty(globalThis, "localStorage", origDesc);
    } else {
      Reflect.deleteProperty(globalThis, "localStorage");
    }
  }
}

function assertScrubbedCases(
  cases: ReadonlyArray<readonly [input: string, expected: string]>,
): void {
  for (const [input, expected] of cases) {
    assert.deepStrictEqual(scrubDiagnosticText(input), expected);
  }
}

function assertSanitizedEventCases(
  messageCase: readonly [input: string, expected: string],
  exceptionCases: ReadonlyArray<readonly [input: string, expected: string]>,
): void {
  withMockStorage(() => {
    const clean = sanitizeSentryEvent({
      message: messageCase[0],
      exception: {
        values: exceptionCases.map(([value]) => ({ value })),
      },
    });
    assert.deepStrictEqual(clean?.message, messageCase[1]);
    for (const [index, [, expected]] of exceptionCases.entries()) {
      assert.deepStrictEqual(clean?.exception?.values?.[index]?.value, expected);
    }
  });
}

test("telemetry: isTelemetryOptedOut and setTelemetryOptOut safely handle localStorage", () => {
  withMockStorage((_store) => {
    // Defaults to false (telemetry enabled)
    assert.deepStrictEqual(isTelemetryOptedOut(), false);

    // Persist opt-out
    const written = setTelemetryOptOut(true);
    assert.deepStrictEqual(written, true);
    assert.deepStrictEqual(isTelemetryOptedOut(), true);

    // Reset opt-out
    setTelemetryOptOut(false);
    assert.deepStrictEqual(isTelemetryOptedOut(), false);

    // 2. Storage throws SecurityError (restricted browser environment)
    setStorageMock({
      getItem: () => { throw new Error("SecurityError: Access denied"); },
      setItem: () => { throw new Error("SecurityError: Access denied"); },
      removeItem: () => { throw new Error("SecurityError: Access denied"); },
      clear: () => { throw new Error("SecurityError: Access denied"); },
    });

    // When storage throws, runtimeOptOut was set to false above, so it remains false
    assert.deepStrictEqual(isTelemetryOptedOut(), false);
    // Setting opt out updates runtime preference, but storage persistence returns false
    assert.deepStrictEqual(setTelemetryOptOut(true), false);
    assert.deepStrictEqual(isTelemetryOptedOut(), true);
  });
});

test("telemetry: scrubDiagnosticText redacts paths, unfamiliar extensions, spaces, and Unicode", () => {
  // 1. Windows path and file with spaces
  const win = scrubDiagnosticText("Error reading C:\\Users\\Administrator\\Documents\\My Tax 2024.pdf: corrupt");
  assert.deepStrictEqual(win.includes("C:\\Users"), false);
  assert.deepStrictEqual(win.includes("Administrator"), false);
  assert.deepStrictEqual(win.includes("Documents"), false);
  assert.deepStrictEqual(win.includes("My Tax 2024.pdf"), false);
  assert.deepStrictEqual(win.includes("My Tax"), false);
  assert.deepStrictEqual(win.includes("[path]"), true);

  // Spaced Unix path with directory and file names containing spaces
  const unix = scrubDiagnosticText("Error in /Users/jane doe/personal finances/Confidential Tax 2024.pdf: corrupt stream");
  assert.deepStrictEqual(unix.includes("jane"), false);
  assert.deepStrictEqual(unix.includes("doe"), false);
  assert.deepStrictEqual(unix.includes("personal"), false);
  assert.deepStrictEqual(unix.includes("finances"), false);
  assert.deepStrictEqual(unix.includes("Confidential"), false);
  assert.deepStrictEqual(unix.includes("Tax"), false);
  assert.deepStrictEqual(unix.includes("2024"), false);
  assert.deepStrictEqual(unix.includes("[path]"), true);

  const fileSpaces = scrubDiagnosticText("Failed to process My Tax 2024.pdf");
  assert.deepStrictEqual(fileSpaces.includes("My Tax 2024.pdf"), false);
  assert.deepStrictEqual(fileSpaces.includes("My Tax"), false);
  assert.deepStrictEqual(fileSpaces.includes("2024"), false);
  assert.deepStrictEqual(fileSpaces.includes("[filename]"), true);

  // 2. Unfamiliar extensions (HEIC, HEIF, MOV, FLAC)
  const standaloneHeic = scrubDiagnosticText("Failed decoding vacation_photo.heic (unsupported)");
  assert.deepStrictEqual(standaloneHeic.includes("vacation_photo.heic"), false);
  assert.deepStrictEqual(standaloneHeic.includes("[filename]"), true);

  const mov = scrubDiagnosticText("Demuxer failed on sample_video.mov");
  assert.deepStrictEqual(mov.includes("sample_video.mov"), false);
  assert.deepStrictEqual(mov.includes("[filename]"), true);

  // 3. Quoted strings (common container for user filenames in errors)
  const quoted = scrubDiagnosticText('Failed to process "Confidential Report.docx"');
  assert.deepStrictEqual(quoted.includes("Confidential Report"), false);
  assert.deepStrictEqual(quoted.includes('"[redacted]"'), true);

  // 4. Non-ASCII and Unicode filenames
  const unicodeJpg = scrubDiagnosticText("Cannot read image 写真_2026.jpg");
  assert.deepStrictEqual(unicodeJpg.includes("写真_2026.jpg"), false);
  assert.deepStrictEqual(unicodeJpg.includes("[filename]"), true);

  const unicodePdf = scrubDiagnosticText("Parser error in résumé_final.pdf");
  assert.deepStrictEqual(unicodePdf.includes("résumé_final.pdf"), false);
  assert.deepStrictEqual(unicodePdf.includes("[filename]"), true);
});

test("telemetry: sanitizeSentryEvent strips user, headers, URLs, and drops when opted out", () => {
  withMockStorage((_store) => {
    const mockEvent: NonNullable<Parameters<typeof sanitizeSentryEvent>[0]> = {
      user: { id: "user-123", ip_address: "192.168.1.1" },
      request: {
        url: "https://compressz.pages.dev/compress/images?secret=token&file=test.png",
        headers: { Cookie: "session=xyz", Authorization: "Bearer 123" },
      },
      message: 'Crash while processing "financial_data.xlsx"',
      exception: {
        values: [
          { value: "Error in /Users/jane doe/personal finances/Confidential Tax 2024.pdf: parsing failed" },
        ],
      },
      extra: { leakedData: "secret" },
      tags: { customUserTag: "tag" },
    };

    // When telemetry is enabled, event is sanitized and returned
    const sanitized = sanitizeSentryEvent(mockEvent);
    assert.deepStrictEqual(sanitized !== null, true);
    assert.deepStrictEqual(sanitized?.user, undefined);
    assert.deepStrictEqual(sanitized?.request?.headers, undefined);
    assert.deepStrictEqual(sanitized?.request?.url, "https://compressz.pages.dev/");
    assert.deepStrictEqual(sanitized?.extra, {});
    assert.deepStrictEqual(sanitized?.tags, {});
    assert.deepStrictEqual(sanitized?.message?.includes("financial_data.xlsx"), false);
    const excVal = sanitized?.exception?.values?.[0]?.value ?? "";
    assert.deepStrictEqual(excVal.includes("jane"), false);
    assert.deepStrictEqual(excVal.includes("doe"), false);
    assert.deepStrictEqual(excVal.includes("personal"), false);
    assert.deepStrictEqual(excVal.includes("finances"), false);
    assert.deepStrictEqual(excVal.includes("Confidential"), false);
    assert.deepStrictEqual(excVal.includes("Tax"), false);
    assert.deepStrictEqual(excVal.includes("2024"), false);
    assert.deepStrictEqual(excVal.includes("[path]"), true);
    assert.deepStrictEqual(sanitized?.exception?.values?.[0]?.value?.includes("notes.txt"), false);

    // When opted out, sanitizeSentryEvent immediately drops the event (returns null)
    setTelemetryOptOut(true);
    const dropped = sanitizeSentryEvent(mockEvent);
    assert.deepStrictEqual(dropped, null);
  });
});

test("telemetry: clearStoragePreservingTelemetry preserves opt-out across clear operations", () => {
  withMockStorage((store, mockStorage) => {
    // 1. User opted out -> Clear data -> opt-out preserved
    setTelemetryOptOut(true);
    store["cz-recent-tools"] = JSON.stringify(["image", "pdf"]);
    store["cz-recommendations-v1"] = JSON.stringify(["dismiss1"]);
    store["other-cached-key"] = "123";

    assert.deepStrictEqual(isTelemetryOptedOut(), true);
    clearStoragePreservingTelemetry(mockStorage as unknown as Storage);

    // Other keys deleted, telemetry opt-out preserved
    assert.deepStrictEqual(store["cz-recent-tools"], undefined);
    assert.deepStrictEqual(store["cz-recommendations-v1"], undefined);
    assert.deepStrictEqual(store["other-cached-key"], undefined);
    assert.deepStrictEqual(store[TELEMETRY_STORAGE_KEY], "true");
    assert.deepStrictEqual(isTelemetryOptedOut(), true);

    // 2. User did not opt out -> Clear data -> no spurious opt-out added
    setTelemetryOptOut(false);
    store["cz-recent-tools"] = JSON.stringify(["video"]);
    assert.deepStrictEqual(isTelemetryOptedOut(), false);

    clearStoragePreservingTelemetry(mockStorage as unknown as Storage);
    assert.deepStrictEqual(store["cz-recent-tools"], undefined);
    assert.deepStrictEqual(store[TELEMETRY_STORAGE_KEY], undefined);
    assert.deepStrictEqual(isTelemetryOptedOut(), false);
  });
});

test("telemetry: isLocalPreviewOrigin detects loopback hosts and initTelemetry skips default DSN on localhost", () => {
  assert.deepStrictEqual(isLocalPreviewOrigin("127.0.0.1"), true);
  assert.deepStrictEqual(isLocalPreviewOrigin("127.0.0.2"), true);
  assert.deepStrictEqual(isLocalPreviewOrigin("127.255.255.254"), true);
  assert.deepStrictEqual(isLocalPreviewOrigin("127.0.0.256"), false);
  assert.deepStrictEqual(isLocalPreviewOrigin("localhost"), true);
  assert.deepStrictEqual(isLocalPreviewOrigin("::1"), true);
  assert.deepStrictEqual(isLocalPreviewOrigin("[::1]"), true);
  assert.deepStrictEqual(isLocalPreviewOrigin("preview.localhost"), true);
  assert.deepStrictEqual(isLocalPreviewOrigin("compressz.pages.dev"), false);

  const origWindow = (globalThis as Record<string, unknown>).window;
  try {
    (globalThis as Record<string, unknown>).window = {
      location: { hostname: "127.0.0.2" },
    };
    assert.deepStrictEqual(initTelemetry(), false);
    assert.deepStrictEqual(isTelemetryLocallySuppressed(), true);
    assert.deepStrictEqual(isTelemetryActive(), false);
    assert.deepStrictEqual(enableTelemetry(), false);
    assert.deepStrictEqual(isTelemetryLocallySuppressed(), true);
    assert.deepStrictEqual(isTelemetryActive(), false);
  } finally {
    if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = origWindow;
  }
});

test("telemetry: sanitizeSentryEvent allowlists fields and scrubs stack frames, breadcrumbs, request extras, and URLs (H-4)", () => {
  withMockStorage((_store) => {
    const dirtyEvent = {
      event_id: "abc123",
      level: "error",
      server_name: "private-host.local",
      transaction: "/secret/tax-return.pdf",
      fingerprint: ["user-secret-id"],
      logentry: { formatted: "leaked logentry" },
      modules: { privatePkg: "1.0.0" },
      breadcrumbs: [{ message: "clicked Confidential.pdf", category: "ui" }],
      contexts: {
        state: { filename: "secret.pdf" },
        os: { name: "Windows", version: "11" },
        device: { model: "Personal-PC" },
      },
      request: {
        url: "https://compressz.pages.dev/convert?file=secret.pdf&token=xyz",
        headers: { Cookie: "a=b" },
        data: { secret: "payload" },
        cookies: "session=123",
        query_string: "file=secret.pdf",
        env: { REMOTE_ADDR: "10.0.0.1" },
      },
      exception: {
        values: [
          {
            type: "Error",
            value: "Failed fetching https://example.com/private/tax.pdf?token=secret from file:///C:/Users/Jane/tax.pdf",
            mechanism: { type: "generic", handled: true, data: { leak: "nope" } },
            stacktrace: {
              frames: [
                {
                  filename: "/Users/jane/Documents/secret.pdf",
                  abs_path: "file:///Users/jane/Documents/secret.pdf",
                  module: "secretModule",
                  package: "secretPkg",
                  context_line: "const token = 'hunter2';",
                  pre_context: ["line1"],
                  post_context: ["line3"],
                  vars: { password: "secret" },
                  function: 'parse("My Taxes 2026.pdf")',
                  lineno: 42,
                  colno: 7,
                  in_app: true,
                },
              ],
            },
          },
        ],
      },
      unknownSecretProp: "must-be-dropped",
    } as unknown as NonNullable<Parameters<typeof sanitizeSentryEvent>[0]>;

    const clean = sanitizeSentryEvent(dirtyEvent) as Record<string, unknown> | null;
    assert.deepStrictEqual(clean !== null, true);
    assert.deepStrictEqual(clean?.event_id, "abc123");
    assert.deepStrictEqual(clean?.server_name, undefined);
    assert.deepStrictEqual(clean?.transaction, undefined);
    assert.deepStrictEqual(clean?.fingerprint, undefined);
    assert.deepStrictEqual(clean?.logentry, undefined);
    assert.deepStrictEqual(clean?.modules, undefined);
    assert.deepStrictEqual(clean?.breadcrumbs, undefined);
    assert.deepStrictEqual(clean?.contexts, undefined);
    assert.deepStrictEqual(clean?.unknownSecretProp, undefined);

    const req = clean?.request as Record<string, unknown>;
    assert.deepStrictEqual(req?.url, "https://compressz.pages.dev/");
    assert.deepStrictEqual(req?.data, undefined);
    assert.deepStrictEqual(req?.cookies, undefined);
    assert.deepStrictEqual(req?.query_string, undefined);
    assert.deepStrictEqual(req?.env, undefined);
    assert.deepStrictEqual(req?.headers, undefined);

    assert.ok(clean);
    const exc = (clean.exception as { values: Array<Record<string, unknown>> }).values[0];
    const excVal = String(exc.value ?? "");
    assert.deepStrictEqual(excVal.includes("token=secret"), false);
    assert.deepStrictEqual(excVal.includes("tax.pdf"), false);
    assert.deepStrictEqual(excVal.includes("[url]"), true);

    const frame = ((exc.stacktrace as { frames: Array<Record<string, unknown>> }).frames)[0];
    assert.deepStrictEqual(frame.filename, "[app]");
    assert.deepStrictEqual(frame.abs_path, "[app]");
    assert.deepStrictEqual(frame.module, undefined);
    assert.deepStrictEqual(frame.package, undefined);
    assert.deepStrictEqual(frame.context_line, undefined);
    assert.deepStrictEqual(frame.pre_context, undefined);
    assert.deepStrictEqual(frame.post_context, undefined);
    assert.deepStrictEqual(frame.vars, undefined);
    assert.deepStrictEqual(String(frame.function ?? "").includes("My Taxes"), false);
    assert.deepStrictEqual(frame.lineno, 42);
    assert.deepStrictEqual(frame.colno, 7);
    assert.deepStrictEqual(frame.in_app, true);
  });
});

test("telemetry: scrubDiagnosticText scrubs parenthesized URLs and queries while preserving prose parens", () => {
  const inPath = scrubDiagnosticText("Failed at https://example.com/wiki/Foo_(bar)?token=secret#frag");
  assert.deepStrictEqual(inPath.includes("token=secret"), false);
  assert.deepStrictEqual(inPath.includes("Foo_"), false);
  assert.deepStrictEqual(inPath.includes("(bar)"), false);
  assert.deepStrictEqual(inPath, "Failed at [url]");

  const wrappedProse = scrubDiagnosticText("Error (see https://example.com/wiki/Foo_(bar)?token=secret#frag)");
  assert.deepStrictEqual(wrappedProse.includes("token=secret"), false);
  assert.deepStrictEqual(wrappedProse, "Error (see [url])");

  const simpleWrapped = scrubDiagnosticText("(https://example.com/api/v1?secret=xyz)");
  assert.deepStrictEqual(simpleWrapped.includes("secret=xyz"), false);
  assert.deepStrictEqual(simpleWrapped, "([url])");

  const queryParens = scrubDiagnosticText("Ref (https://example.com/search?q=(a+b)&token=secret)");
  assert.deepStrictEqual(queryParens.includes("token=secret"), false);
  assert.deepStrictEqual(queryParens, "Ref ([url])");
});

test("telemetry: scrubDiagnosticText and sanitizeSentryEvent redact emails with trailing sentence punctuation", () => {
  const scrubbed = scrubDiagnosticText("Failed to contact alice@example.technology.");
  assert.deepStrictEqual(scrubbed.includes("alice@example.technology"), false);
  assert.deepStrictEqual(scrubbed, "Failed to contact [email].");

  const multiDot = scrubDiagnosticText("Addresses: bob@sub.example.co.uk... and carol@example.org-");
  assert.deepStrictEqual(multiDot.includes("bob@sub.example.co.uk"), false);
  assert.deepStrictEqual(multiDot.includes("carol@example.org"), false);
  assert.deepStrictEqual(multiDot, "Addresses: [email]... and [email]-");

  const invalid = scrubDiagnosticText("Malformed alice@example. left alone");
  assert.deepStrictEqual(invalid, "Malformed alice@example. left alone");

  withMockStorage(() => {
    const clean = sanitizeSentryEvent({
      message: "Failed to contact alice@example.technology.",
    });
    assert.deepStrictEqual(clean !== null, true);
    assert.deepStrictEqual(clean?.message, "Failed to contact [email].");
  });
});

test("telemetry: scrubDiagnosticText redacts single-quoted values containing apostrophes", () => {
  const msg = scrubDiagnosticText("Cannot open 'O'Brien' alongside 'Private Customer Record'");
  assert.deepStrictEqual(msg.includes("Brien"), false);
  assert.deepStrictEqual(msg.includes("Private Customer Record"), false);
  assert.deepStrictEqual(msg, "Cannot open '[redacted]' alongside '[redacted]'");

  const possessive = scrubDiagnosticText("It's broken on 'user's report.pdf'");
  assert.deepStrictEqual(possessive.includes("report.pdf"), false);
  assert.deepStrictEqual(possessive, "It's broken on '[redacted]'");
});

test("telemetry: scrubDiagnosticText and sanitizeSentryEvent redact single-quoted values starting with emails as a unit", () => {
  const msg = "Failed on 'alice@example.com private notes' and o'brien@example.com";
  const scrubbed = scrubDiagnosticText(msg);
  assert.deepStrictEqual(scrubbed.includes("alice@example.com"), false);
  assert.deepStrictEqual(scrubbed.includes("private notes"), false);
  assert.deepStrictEqual(scrubbed.includes("o'brien@example.com"), false);
  assert.deepStrictEqual(scrubbed, "Failed on '[redacted]' and [email]");

  const apostropheEmail = "Failed on 'o'brien@example.com private notes'";
  assert.deepStrictEqual(scrubDiagnosticText(apostropheEmail), "Failed on '[redacted]'");

  withMockStorage(() => {
    const clean = sanitizeSentryEvent({
      message: msg,
      exception: {
        values: [{ value: apostropheEmail }],
      },
    });
    assert.deepStrictEqual(clean !== null, true);
    assert.deepStrictEqual(clean?.message, "Failed on '[redacted]' and [email]");
    assert.deepStrictEqual(clean?.exception?.values?.[0]?.value, "Failed on '[redacted]'");
  });
});

test("telemetry: scrubDiagnosticText redacts quoted values immediately followed by a word character", () => {
  assert.deepStrictEqual(scrubDiagnosticText("tag='secret'suffix"), "tag='[redacted]'suffix");
  assert.deepStrictEqual(scrubDiagnosticText("'secret'suffix and 'another'"), "'[redacted]'");
  assert.deepStrictEqual(scrubDiagnosticText("O'Brien saw 'secret'suffix"), "O'Brien saw '[redacted]'suffix");
  assert.deepStrictEqual(scrubDiagnosticText("O'Brien and D'Angelo"), "O'Brien and D'Angelo");
});

test("telemetry: scrubDiagnosticText preserves whole single-quoted spans with interior apostrophes and decade abbreviations", () => {
  const decade = scrubDiagnosticText("Cannot open 'O'Brien project '24 budget'");
  assert.deepStrictEqual(decade.includes("Brien"), false);
  assert.deepStrictEqual(decade.includes("budget"), false);
  assert.deepStrictEqual(decade, "Cannot open '[redacted]'");

  const nestedQuotes = scrubDiagnosticText("Cannot open 'secret 'inner' trailing'");
  assert.deepStrictEqual(nestedQuotes.includes("trailing"), false);
  assert.deepStrictEqual(nestedQuotes, "Cannot open '[redacted]'");

  const doubleOpenDecade = scrubDiagnosticText("Cannot open 'O'Brien ''24' budget'");
  assert.deepStrictEqual(doubleOpenDecade.includes("Brien"), false);
  assert.deepStrictEqual(doubleOpenDecade.includes("budget"), false);
  assert.deepStrictEqual(doubleOpenDecade, "Cannot open '[redacted]'");

  const separateWithDecade = scrubDiagnosticText(
    "Cannot open 'secret' and 'O'Brien project '24 budget'",
  );
  assert.deepStrictEqual(separateWithDecade, "Cannot open '[redacted]' and '[redacted]'");

  const nestedOuterTail = scrubDiagnosticText("Cannot open 'a 'b' c' d");
  assert.deepStrictEqual(nestedOuterTail, "Cannot open '[redacted]' d");

  const doubleWithApostrophe = scrubDiagnosticText(
    `Failed to load "Private Customer Record O'Brien" (users' files)`,
  );
  assert.deepStrictEqual(doubleWithApostrophe.includes("Private Customer Record"), false);
  assert.deepStrictEqual(doubleWithApostrophe.includes("O'Brien"), false);
  assert.deepStrictEqual(doubleWithApostrophe, `Failed to load "[redacted]" (users' files)`);

  const apostropheEmailTrailingQuote = scrubDiagnosticText(
    "Failed for bob.o'conn@example.org' during export",
  );
  assert.deepStrictEqual(apostropheEmailTrailingQuote.includes("bob.o"), false);
  assert.deepStrictEqual(apostropheEmailTrailingQuote, "Failed for [email]' during export");

  assertSanitizedEventCases(
    [
      `Failed to load "Private Customer Record O'Brien" (users' files)`,
      `Failed to load "[redacted]" (users' files)`,
    ],
    [
      [
        "Failed for bob.o'conn@example.org' during export",
        "Failed for [email]' during export",
      ],
    ],
  );
});

test("telemetry: scrubDiagnosticText handles non-word delimiters, word-adjacent quotes, apostrophes, and unclosed runs", () => {
  // Non-word delimiter boundaries (-, >, /)
  assert.deepStrictEqual(scrubDiagnosticText("flag-'my secret'-end"), "flag-'[redacted]'-end");
  assert.deepStrictEqual(scrubDiagnosticText("<tag>'my secret'</tag>"), "<tag>'[redacted]'</tag>");
  assert.deepStrictEqual(scrubDiagnosticText("dir/'private file'/next"), "dir/'[redacted]'/next");

  // Word-adjacent quoted values
  assert.deepStrictEqual(scrubDiagnosticText("key'my secret value'"), "key'[redacted]'");
  assert.deepStrictEqual(scrubDiagnosticText("key'O'Brien'"), "key'[redacted]'");
  assert.deepStrictEqual(scrubDiagnosticText("don't leak key'my secret value'"), "don't leak key'[redacted]'");
  assert.deepStrictEqual(scrubDiagnosticText("key'my secret value' and 'another'"), "key'[redacted]' and '[redacted]'");

  // Interior apostrophes remain intact
  assert.deepStrictEqual(scrubDiagnosticText("O'Brien"), "O'Brien");
  assert.deepStrictEqual(scrubDiagnosticText("O'Brien's file"), "O'Brien's file");
  assert.deepStrictEqual(scrubDiagnosticText("O'Brien saw 'secret'"), "O'Brien saw '[redacted]'");

  // Empty quoted pairs must not swallow intervening diagnostics before later quotes
  assert.deepStrictEqual(scrubDiagnosticText("value='' err='secret'"), "value='' err='[redacted]'");
  assert.deepStrictEqual(scrubDiagnosticText("value=''"), "value=''");
  assert.deepStrictEqual(scrubDiagnosticText("value='''secret'''"), "value='''[redacted]'''");
  assert.deepStrictEqual(scrubDiagnosticText("value=''hello''"), "value='[redacted]''");

  // Adversarial unclosed quotes terminate cleanly and leave output unchanged
  const manyUnclosed = "'a ".repeat(20000);
  assert.deepStrictEqual(scrubDiagnosticText(manyUnclosed), manyUnclosed.trim());
});

test("telemetry: scrubDiagnosticText preserves C++ scope names while redacting IPv6 literals", () => {
  assertScrubbedCases([
    ["Native error: std::bad_alloc", "Native error: std::bad_alloc"],
    ["Symbol lookup failed in foo::bar", "Symbol lookup failed in foo::bar"],
    ["Crash in dead::beef()", "Crash in dead::beef()"],
    ["Frame cafe::babe(int)", "Frame cafe::babe(int)"],
    ["Peer ::1,::2 disconnected", "Peer [ip],[ip] disconnected"],
    ["Endpoint 2001:db8::1() and fe80::1()", "Endpoint [ip]() and [ip]()"],
    ["Endpoint fe80::abcd(disconnected)", "Endpoint [ip](disconnected)"],
    ["Endpoint fc00::abcd(disconnected)", "Endpoint [ip](disconnected)"],
    ["Endpoint fd12::beef(timeout)", "Endpoint [ip](timeout)"],
    ["Endpoint ff02::fb(mDNS)", "Endpoint [ip](mDNS)"],
    ["Endpoint feaa::bbbb(disconnected)", "Endpoint [ip](disconnected)"],
    ["Endpoint fdaa::bbbb(disconnected)", "Endpoint [ip](disconnected)"],
    ["Endpoint ffaa::bbcc(err)", "Endpoint [ip](err)"],
    ["Endpoint a0::b1(timeout)", "Endpoint [ip](timeout)"],
    ["Error:fe80::abcd", "Error:[ip]"],
    ["IPv6 with trailing colon fe80::1: failed", "IPv6 with trailing colon [ip]: failed"],
    [
      "Failed in std::bad_alloc connecting to [2001:db8::1] and fe80::1",
      "Failed in std::bad_alloc connecting to [[ip]] and [ip]",
    ],
  ]);
});

test("telemetry: sanitizeSentryEvent masks hex-only IPv6 in messages while preserving stack frame scope calls", () => {
  withMockStorage(() => {
    const clean = sanitizeSentryEvent({
      message: "Endpoint fe80::abcd(disconnected)",
      exception: {
        values: [
          {
            type: "NetworkError",
            value: "Endpoint dead::beef(disconnected)",
            stacktrace: {
              frames: [
                { function: "dead::beef()" },
                { function: "cafe::babe(int)" },
                { function: "fe80::abcd(disconnected)" },
              ],
            },
          },
        ],
      },
    });
    assert.deepStrictEqual(clean?.message, "Endpoint [ip](disconnected)");
    const exc = clean?.exception?.values?.[0];
    assert.deepStrictEqual(exc?.value, "Endpoint [ip](disconnected)");
    const frames = exc?.stacktrace?.frames ?? [];
    assert.deepStrictEqual(frames[0]?.function, "dead::beef()");
    assert.deepStrictEqual(frames[1]?.function, "cafe::babe(int)");
    assert.deepStrictEqual(frames[2]?.function, "[ip](disconnected)");
  });
});

test("telemetry: scrubDiagnosticText handles IPv4-embedded IPv6, empty double quotes, UNC paths, ws/wss/ftp URLs, and compound extensions", () => {
  // IPv4-mapped / IPv4-embedded IPv6 addresses
  assert.deepStrictEqual(scrubDiagnosticText("Error from ::ffff:192.0.2.1"), "Error from [ip]");
  assert.deepStrictEqual(scrubDiagnosticText("Error from ::ffff:192.168.1.50 failed"), "Error from [ip] failed");
  assert.deepStrictEqual(scrubDiagnosticText("Error from 0:0:0:0:0:ffff:192.168.1.50"), "Error from [ip]");
  assert.deepStrictEqual(scrubDiagnosticText("Error from ::192.168.1.50"), "Error from [ip]");
  assert.deepStrictEqual(scrubDiagnosticText("IPv4 with port 192.168.1.50:8080"), "IPv4 with port [ip]:8080");

  // Empty double quotes must not mispair with subsequent quoted strings
  const emptyDq = scrubDiagnosticText('name="" secret="My Tax 2024"');
  assert.deepStrictEqual(emptyDq.includes("My Tax 2024"), false);
  assert.deepStrictEqual(emptyDq, 'name="" secret="[redacted]"');

  // UNC Windows paths
  const unc = scrubDiagnosticText("Error: failed to read \\\\server\\share\\Jane\\Tax.pdf");
  assert.deepStrictEqual(unc.includes("server"), false);
  assert.deepStrictEqual(unc.includes("Jane"), false);
  assert.deepStrictEqual(unc, "Error: failed to read [path]");

  // Additional URL schemes
  assert.deepStrictEqual(scrubDiagnosticText("ws://192.168.1.1:8080/secret?token=abc"), "[url]");
  assert.deepStrictEqual(scrubDiagnosticText("wss://example.com/secret?token=abc"), "[url]");
  assert.deepStrictEqual(scrubDiagnosticText("ftp://user:pass@example.com/secret.pdf"), "[url]");

  // Compound extensions and placeholder protection
  assert.deepStrictEqual(scrubDiagnosticText("Filename with double ext archive.tar.gz"), "Filename with [filename]");
  assert.deepStrictEqual(scrubDiagnosticText("Key foo=secret.tar.gz"), "[filename]");
  assert.deepStrictEqual(scrubDiagnosticText('Error: "x" [filename].gz').includes("[[filename]"), false);
});

test("telemetry: clearStoragePreservingTelemetry honors opt-out stored directly in target storage", () => {
  withMockStorage((_store) => {
    const customStore: Record<string, string> = {
      [TELEMETRY_STORAGE_KEY]: "true",
      "other-key": "value",
    };
    const customStorage: StorageMock = {
      getItem: (k: string) => customStore[k] ?? null,
      setItem: (k: string, v: string) => { customStore[k] = v; },
      removeItem: (k: string) => { delete customStore[k]; },
      clear: () => {
        for (const k of Object.keys(customStore)) delete customStore[k];
      },
    };
    assert.deepStrictEqual(isTelemetryOptedOut(), false);
    clearStoragePreservingTelemetry(customStorage as unknown as Storage);
    assert.deepStrictEqual(customStore["other-key"], undefined);
    assert.deepStrictEqual(customStore[TELEMETRY_STORAGE_KEY], "true");
  });
});

test("telemetry: scrubDiagnosticText keeps doubled opening apostrophes with emails and interior apostrophes before IPv6 intact", () => {
  const doubledEmail = scrubDiagnosticText("Failed: ''alice@example.com secret tail''");
  assert.deepStrictEqual(doubledEmail.includes("alice@example.com"), false);
  assert.deepStrictEqual(doubledEmail.includes("secret tail"), false);
  assert.deepStrictEqual(doubledEmail, "Failed: '[redacted]''");

  const doubledEmailAssign = scrubDiagnosticText("value=''alice@example.com secret tail''");
  assert.deepStrictEqual(doubledEmailAssign.includes("secret tail"), false);
  assert.deepStrictEqual(doubledEmailAssign, "value='[redacted]''");

  const interiorIpv6 = scrubDiagnosticText("Cannot open 'O'Brien addr '2001:db8::1 private tail'");
  assert.deepStrictEqual(interiorIpv6.includes("private tail"), false);
  assert.deepStrictEqual(interiorIpv6.includes("2001:db8::1"), false);
  assert.deepStrictEqual(interiorIpv6, "Cannot open '[redacted]'");

  // Windows path masking and URL masking must not break enclosing single-quote pairing
  const nestedWinPath = scrubDiagnosticText("Cannot open 'prefix 'C:\\Users\\O'Brien' private tail'");
  assert.deepStrictEqual(nestedWinPath.includes("private tail"), false);
  assert.deepStrictEqual(nestedWinPath.includes("Brien"), false);
  assert.deepStrictEqual(nestedWinPath, "Cannot open '[redacted]'");

  const doubledWinPath = scrubDiagnosticText("Cannot open ''C:\\Users\\Alice: private tail''");
  assert.deepStrictEqual(doubledWinPath.includes("private tail"), false);
  assert.deepStrictEqual(doubledWinPath, "Cannot open '[redacted]''");

  const doubledUrl = scrubDiagnosticText("Cannot open ''https://example.com private tail''");
  assert.deepStrictEqual(doubledUrl.includes("private tail"), false);
  assert.deepStrictEqual(doubledUrl, "Cannot open '[redacted]''");

  assertSanitizedEventCases(
    ["Failed: ''alice@example.com secret tail''", "Failed: '[redacted]''"],
    [
      ["Cannot open 'O'Brien addr '2001:db8::1 private tail'", "Cannot open '[redacted]'"],
      ["Cannot open 'prefix 'C:\\Users\\O'Brien' private tail'", "Cannot open '[redacted]'"],
    ],
  );
});

test("telemetry: scrubDiagnosticText redacts double-quoted values wrapped in outer double quotes", () => {
  // Real error templates from zip.ts, archives.ts, ocrPipeline.ts, pageNumbersPdf.ts
  const zipErr = scrubDiagnosticText('""secret name"" Zip64 extra field is truncated');
  assert.deepStrictEqual(zipErr.includes("secret name"), false);
  assert.deepStrictEqual(zipErr, '"[redacted]" Zip64 extra field is truncated');

  const archiveErr = scrubDiagnosticText(
    'Unsupported archive format for file ""private archive"". Expected .zip, .tar.gz, .tar, .gz, or .7z.',
  );
  assert.deepStrictEqual(archiveErr.includes("private archive"), false);
  assert.deepStrictEqual(
    archiveErr,
    'Unsupported archive format for file "[redacted]". Expected .zip, .[filename] , .tar, .gz, or .7z.',
  );

  const ocrErr = scrubDiagnosticText('Invalid page range ""my secret token"".');
  assert.deepStrictEqual(ocrErr.includes("my secret token"), false);
  assert.deepStrictEqual(ocrErr, 'Invalid page range "[redacted]".');

  const pageNumErr = scrubDiagnosticText(
    'Invalid page range ""confidential"": start page cannot exceed end page.',
  );
  assert.deepStrictEqual(pageNumErr.includes("confidential"), false);
  assert.deepStrictEqual(pageNumErr, 'Invalid page range "[redacted]": start page cannot exceed end page.');

  // Dot-prefixed, nested, triple-wrapped, and mixed empty/non-empty cases
  assertScrubbedCases([
    ['file "".env""', 'file "[redacted]"'],
    ['file ""a" "b""', 'file "[redacted]"'],
    ['file ""secret" tail"', 'file "[redacted]"'],
    ['file """secret"""', 'file "[redacted]"'],
    ['file ""secret"" and "other"', 'file "[redacted]" and "[redacted]"'],
    ['file ""secret"" note=""', 'file "[redacted]" note=""'],
    ['name="", secret="My Tax 2024"', 'name="", secret="[redacted]"'],
    ['got "". Expected "foo"', 'got "". Expected "[redacted]"'],
    ['value="a""b"', 'value="[redacted]""[redacted]"'],
    ['file ""a" "b""suffix', 'file "[redacted]"suffix'],
  ]);

  // Ensure adversarial unclosed double quotes terminate cleanly in linear time
  const manyUnclosedDq = '"a '.repeat(20000);
  assert.deepStrictEqual(scrubDiagnosticText(manyUnclosedDq), manyUnclosedDq.trim());

  assertSanitizedEventCases(
    ['""private entry"" Zip64 extra field is truncated', '"[redacted]" Zip64 extra field is truncated'],
    [['Invalid page range ""secret token"".', 'Invalid page range "[redacted]".']],
  );
});

test("telemetry: scrubDiagnosticText redacts separate single quotes touching [url], [path], or [email]", () => {
  assertScrubbedCases([
    // Separate quote starting immediately after a redacted URL, path, or email
    ["Failed: https://example.com/a' secret value'", "Failed: [url]'[redacted]'"],
    ["Failed: C:\\Users\\Alice' secret value'", "Failed: [path] '[redacted]'"],
    ["Failed: alice@example.com' secret value'", "Failed: [email]'[redacted]'"],
    // Separate quote ending immediately before a redacted path, URL, or email (no trailing close quote)
    ["Cannot open 'secret 'C:\\Users\\Alice", "Cannot open '[redacted]'[path]"],
    ["Cannot open 'secret 'https://example.com/a", "Cannot open '[redacted]'[url]"],
    ["Cannot open 'secret 'alice@example.com", "Cannot open '[redacted]'[email]"],
    // Empty doubled quotes touching placeholders stay untouched
    ["Cannot open ''alice@example.com", "Cannot open ''[email]"],
    ["Failed: https://example.com/a''", "Failed: [url]''"],
    // Interior apostrophes before an unclosed placeholder quote still redact cleanly
    ["Cannot open 'O'Brien 'C:\\Users\\Alice", "Cannot open '[redacted]'[path]"],
    ["Failed: 'prefix [path]' and 'secret'", "Failed: '[redacted]' and '[redacted]'"],
  ]);

  assertSanitizedEventCases(
    ["Failed: https://example.com/a' secret value'", "Failed: [url]'[redacted]'"],
    [
      ["Cannot open 'secret 'C:\\Users\\Alice", "Cannot open '[redacted]'[path]"],
      ["Failed: alice@example.com' secret value'", "Failed: [email]'[redacted]'"],
    ],
  );
});

test("telemetry: scrubDiagnosticText redacts UNC paths after = and other error delimiters", () => {
  const eq = scrubDiagnosticText("path=\\\\server\\share\\Jane Doe\\Tax 2024.pdf");
  assert.deepStrictEqual(eq.includes("server"), false);
  assert.deepStrictEqual(eq.includes("share"), false);
  assert.deepStrictEqual(eq.includes("Jane Doe"), false);
  assert.deepStrictEqual(eq, "path=[path]");

  const cliFlag = scrubDiagnosticText("open failed --input=\\\\fileserver\\private\\docs\\report.pdf");
  assert.deepStrictEqual(cliFlag.includes("fileserver"), false);
  assert.deepStrictEqual(cliFlag.includes("private"), false);
  assert.deepStrictEqual(cliFlag, "open failed --input=[path]");

  for (const delim of [";", "[", "{", "<", "-", "–", "—", "'", '"', ">"]) {
    const input = `err${delim}\\\\srv\\shr\\dir\\file.bin`;
    const scrubbed = scrubDiagnosticText(input);
    assert.deepStrictEqual(scrubbed.includes("srv"), false);
    assert.deepStrictEqual(scrubbed.includes("shr"), false);
    assert.deepStrictEqual(scrubbed.includes("dir"), false);
    assert.deepStrictEqual(scrubbed.includes("[path]"), true);
  }

  withMockStorage(() => {
    const clean = sanitizeSentryEvent({
      message: "src=\\\\corp\\team\\Alice\\secret.pdf",
    });
    assert.deepStrictEqual(clean?.message, "src=[path]");
  });
});

test("telemetry: scrubDiagnosticText handles nested punctuation prefixes, escaped quotes, and hyphen-ending filenames before periods", () => {
  // Violation 1: > before nested opening quote
  const gtNested = scrubDiagnosticText('"outer >"secret" tail"');
  assert.deepStrictEqual(gtNested.includes("secret"), false);
  assert.deepStrictEqual(gtNested, '"[redacted]"');

  const tagNested = scrubDiagnosticText('err "<tag>"private" tail"');
  assert.deepStrictEqual(tagNested.includes("private"), false);
  assert.deepStrictEqual(tagNested, 'err "[redacted]"');

  // Violation 2: . and other punctuation before nested opening quote
  const dotNested = scrubDiagnosticText('""secret."inner" tail""');
  assert.deepStrictEqual(dotNested.includes("secret"), false);
  assert.deepStrictEqual(dotNested.includes("inner"), false);
  assert.deepStrictEqual(dotNested.includes("tail"), false);
  assert.deepStrictEqual(dotNested, '"[redacted]"');

  const punctNested = scrubDiagnosticText('""a/"b" c"" and ""d!"e" f"" and ""g()"h" i""');
  assert.deepStrictEqual(punctNested, '"[redacted]" and "[redacted]" and "[redacted]"');

  // Violation 3: escaped double quotes (odd vs even backslash runs)
  const escaped = scrubDiagnosticText('Failed: "outer \\"private token\\" tail"');
  assert.deepStrictEqual(escaped.includes("private token"), false);
  assert.deepStrictEqual(escaped.includes("tail"), false);
  assert.deepStrictEqual(escaped, 'Failed: "[redacted]"');

  const escapedTriple = scrubDiagnosticText('Failed: "a \\\\\\"secret\\\\\\" b"');
  assert.deepStrictEqual(escapedTriple.includes("secret"), false);
  assert.deepStrictEqual(escapedTriple, 'Failed: "[redacted]"');

  const evenBackslash = scrubDiagnosticText('"dir\\\\" "secret"');
  assert.deepStrictEqual(evenBackslash, '"[redacted]" "[redacted]"');

  const wrappedEscaped = scrubDiagnosticText('""\\"secret\\""" and "other"');
  assert.deepStrictEqual(wrappedEscaped.includes("secret"), false);
  assert.deepStrictEqual(wrappedEscaped, '"[redacted]" and "[redacted]"');

  // Adversarial backslash/quote input remains linear and safe
  const manyEscaped = '\\"'.repeat(20000);
  assert.deepStrictEqual(scrubDiagnosticText(manyEscaped), manyEscaped);

  // Violation 4: closing quote after hyphen (and other prefix punctuation) followed by terminal period(s)
  const hyphenPeriod = scrubDiagnosticText('Invalid archive "my-secret-".');
  assert.deepStrictEqual(hyphenPeriod.includes("my-secret-"), false);
  assert.deepStrictEqual(hyphenPeriod, 'Invalid archive "[redacted]".');

  const archiveErr = scrubDiagnosticText(
    'Unsupported archive format for file "my-secret-". Expected .zip, .tar.gz, .tar, .gz, or .7z.',
  );
  assert.deepStrictEqual(archiveErr.includes("my-secret-"), false);
  assert.deepStrictEqual(archiveErr.includes('file "[redacted]". Expected'), true);

  const hyphenEllipsis = scrubDiagnosticText('Invalid archive "my-secret-"...');
  assert.deepStrictEqual(hyphenEllipsis.includes("my-secret-"), false);
  assert.deepStrictEqual(hyphenEllipsis, 'Invalid archive "[redacted]"...');

  const wrappedHyphenPeriod = scrubDiagnosticText('Invalid archive ""my-secret-"". Expected "other"');
  assert.deepStrictEqual(wrappedHyphenPeriod.includes("my-secret-"), false);
  assert.deepStrictEqual(wrappedHyphenPeriod, 'Invalid archive "[redacted]". Expected "[redacted]"');

  const wrappedDotAndGt = scrubDiagnosticText('""file."" and ""<tag>""');
  assert.deepStrictEqual(wrappedDotAndGt.includes("file."), false);
  assert.deepStrictEqual(wrappedDotAndGt.includes("<tag>"), false);
  assert.deepStrictEqual(wrappedDotAndGt, '"[redacted]" and "[redacted]"');

  const wrappedInnerEmpty = scrubDiagnosticText('""outer name="" secret""');
  assert.deepStrictEqual(wrappedInnerEmpty.includes("secret"), false);
  assert.deepStrictEqual(wrappedInnerEmpty, '"[redacted]"');

  const wrappedTrailingEmpty = scrubDiagnosticText('""outer name=""');
  assert.deepStrictEqual(wrappedTrailingEmpty.includes("outer"), false);
  assert.deepStrictEqual(wrappedTrailingEmpty, '"[redacted]"');

  const dotPrefixedStillRedacted = scrubDiagnosticText('file "".env""');
  assert.deepStrictEqual(dotPrefixedStillRedacted, 'file "[redacted]"');

  assertSanitizedEventCases(
    ['Invalid archive "my-secret-".', 'Invalid archive "[redacted]".'],
    [
      ['Failed: "outer \\"private token\\" tail"', 'Failed: "[redacted]"'],
      ['""secret."inner" tail""', '"[redacted]"'],
      ['"outer >"secret" tail"', '"[redacted]"'],
    ],
  );
});

test("telemetry: scrubDiagnosticText redacts unquoted entry names and single-segment root-slash paths", () => {
  const unquoted = scrubDiagnosticText("Entry John Smith passport scan is too large");
  assert.ok(!unquoted.includes("John Smith"), `Expected name redacted, got: ${unquoted}`);
  assert.ok(!unquoted.includes("passport"), `Expected entry name redacted, got: ${unquoted}`);
  assert.ok(unquoted.includes("[redacted]"));

  const singleSlash = scrubDiagnosticText("/Alice Brown resignation letter.docx");
  assert.ok(!singleSlash.includes("Alice Brown"), `Expected name redacted, got: ${singleSlash}`);
  assert.ok(!singleSlash.includes("resignation"), `Expected filename redacted, got: ${singleSlash}`);
  assert.deepStrictEqual(singleSlash, "[path]");

  assertSanitizedEventCases(
    ["Entry John Smith passport scan is too large", "Entry [redacted] is too large"],
    [["/Alice Brown resignation letter.docx", "[path]"]],
  );
});
