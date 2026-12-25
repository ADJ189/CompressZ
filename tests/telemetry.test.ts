import { assertEquals } from "./assert.ts";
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

Deno.test("telemetry: isTelemetryOptedOut and setTelemetryOptOut safely handle localStorage", () => {
  withMockStorage((_store) => {
    // Defaults to false (telemetry enabled)
    assertEquals(isTelemetryOptedOut(), false);

    // Persist opt-out
    const written = setTelemetryOptOut(true);
    assertEquals(written, true);
    assertEquals(isTelemetryOptedOut(), true);

    // Reset opt-out
    setTelemetryOptOut(false);
    assertEquals(isTelemetryOptedOut(), false);

    // 2. Storage throws SecurityError (restricted browser environment)
    setStorageMock({
      getItem: () => { throw new Error("SecurityError: Access denied"); },
      setItem: () => { throw new Error("SecurityError: Access denied"); },
      removeItem: () => { throw new Error("SecurityError: Access denied"); },
      clear: () => { throw new Error("SecurityError: Access denied"); },
    });

    // When storage throws, runtimeOptOut was set to false above, so it remains false
    assertEquals(isTelemetryOptedOut(), false);
    // Setting opt out updates runtime preference, but storage persistence returns false
    assertEquals(setTelemetryOptOut(true), false);
    assertEquals(isTelemetryOptedOut(), true);
  });
});

Deno.test("telemetry: scrubDiagnosticText redacts paths, unfamiliar extensions, spaces, and Unicode", () => {
  // 1. Windows path and file with spaces
  const win = scrubDiagnosticText("Error reading C:\\Users\\Administrator\\Documents\\My Tax 2024.pdf: corrupt");
  assertEquals(win.includes("C:\\Users"), false);
  assertEquals(win.includes("Administrator"), false);
  assertEquals(win.includes("Documents"), false);
  assertEquals(win.includes("My Tax 2024.pdf"), false);
  assertEquals(win.includes("My Tax"), false);
  assertEquals(win.includes("[path]"), true);

  // Spaced Unix path with directory and file names containing spaces
  const unix = scrubDiagnosticText("Error in /Users/jane doe/personal finances/Confidential Tax 2024.pdf: corrupt stream");
  assertEquals(unix.includes("jane"), false);
  assertEquals(unix.includes("doe"), false);
  assertEquals(unix.includes("personal"), false);
  assertEquals(unix.includes("finances"), false);
  assertEquals(unix.includes("Confidential"), false);
  assertEquals(unix.includes("Tax"), false);
  assertEquals(unix.includes("2024"), false);
  assertEquals(unix.includes("[path]"), true);

  const fileSpaces = scrubDiagnosticText("Failed to process My Tax 2024.pdf");
  assertEquals(fileSpaces.includes("My Tax 2024.pdf"), false);
  assertEquals(fileSpaces.includes("My Tax"), false);
  assertEquals(fileSpaces.includes("2024"), false);
  assertEquals(fileSpaces.includes("[filename]"), true);

  // 2. Unfamiliar extensions (HEIC, HEIF, MOV, FLAC)
  const standaloneHeic = scrubDiagnosticText("Failed decoding vacation_photo.heic (unsupported)");
  assertEquals(standaloneHeic.includes("vacation_photo.heic"), false);
  assertEquals(standaloneHeic.includes("[filename]"), true);

  const mov = scrubDiagnosticText("Demuxer failed on sample_video.mov");
  assertEquals(mov.includes("sample_video.mov"), false);
  assertEquals(mov.includes("[filename]"), true);

  // 3. Quoted strings (common container for user filenames in errors)
  const quoted = scrubDiagnosticText('Failed to process "Confidential Report.docx"');
  assertEquals(quoted.includes("Confidential Report"), false);
  assertEquals(quoted.includes('"[redacted]"'), true);

  // 4. Non-ASCII and Unicode filenames
  const unicodeJpg = scrubDiagnosticText("Cannot read image 写真_2026.jpg");
  assertEquals(unicodeJpg.includes("写真_2026.jpg"), false);
  assertEquals(unicodeJpg.includes("[filename]"), true);

  const unicodePdf = scrubDiagnosticText("Parser error in résumé_final.pdf");
  assertEquals(unicodePdf.includes("résumé_final.pdf"), false);
  assertEquals(unicodePdf.includes("[filename]"), true);
});

Deno.test("telemetry: sanitizeSentryEvent strips user, headers, URLs, and drops when opted out", () => {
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
    assertEquals(sanitized !== null, true);
    assertEquals(sanitized?.user, undefined);
    assertEquals(sanitized?.request?.headers, undefined);
    assertEquals(sanitized?.request?.url, "https://compressz.pages.dev/");
    assertEquals(sanitized?.extra, {});
    assertEquals(sanitized?.tags, {});
    assertEquals(sanitized?.message?.includes("financial_data.xlsx"), false);
    const excVal = sanitized?.exception?.values?.[0]?.value ?? "";
    assertEquals(excVal.includes("jane"), false);
    assertEquals(excVal.includes("doe"), false);
    assertEquals(excVal.includes("personal"), false);
    assertEquals(excVal.includes("finances"), false);
    assertEquals(excVal.includes("Confidential"), false);
    assertEquals(excVal.includes("Tax"), false);
    assertEquals(excVal.includes("2024"), false);
    assertEquals(excVal.includes("[path]"), true);
    assertEquals(sanitized?.exception?.values?.[0]?.value?.includes("notes.txt"), false);

    // When opted out, sanitizeSentryEvent immediately drops the event (returns null)
    setTelemetryOptOut(true);
    const dropped = sanitizeSentryEvent(mockEvent);
    assertEquals(dropped, null);
  });
});

Deno.test("telemetry: clearStoragePreservingTelemetry preserves opt-out across clear operations", () => {
  withMockStorage((store, mockStorage) => {
    // 1. User opted out -> Clear data -> opt-out preserved
    setTelemetryOptOut(true);
    store["cz-recent-tools"] = JSON.stringify(["image", "pdf"]);
    store["cz-recommendations-v1"] = JSON.stringify(["dismiss1"]);
    store["other-cached-key"] = "123";

    assertEquals(isTelemetryOptedOut(), true);
    clearStoragePreservingTelemetry(mockStorage as unknown as Storage);

    // Other keys deleted, telemetry opt-out preserved
    assertEquals(store["cz-recent-tools"], undefined);
    assertEquals(store["cz-recommendations-v1"], undefined);
    assertEquals(store["other-cached-key"], undefined);
    assertEquals(store[TELEMETRY_STORAGE_KEY], "true");
    assertEquals(isTelemetryOptedOut(), true);

    // 2. User did not opt out -> Clear data -> no spurious opt-out added
    setTelemetryOptOut(false);
    store["cz-recent-tools"] = JSON.stringify(["video"]);
    assertEquals(isTelemetryOptedOut(), false);

    clearStoragePreservingTelemetry(mockStorage as unknown as Storage);
    assertEquals(store["cz-recent-tools"], undefined);
    assertEquals(store[TELEMETRY_STORAGE_KEY], undefined);
    assertEquals(isTelemetryOptedOut(), false);
  });
});

Deno.test("telemetry: isLocalPreviewOrigin detects loopback hosts and initTelemetry skips default DSN on localhost", () => {
  assertEquals(isLocalPreviewOrigin("127.0.0.1"), true);
  assertEquals(isLocalPreviewOrigin("127.0.0.2"), true);
  assertEquals(isLocalPreviewOrigin("127.255.255.254"), true);
  assertEquals(isLocalPreviewOrigin("127.0.0.256"), false);
  assertEquals(isLocalPreviewOrigin("localhost"), true);
  assertEquals(isLocalPreviewOrigin("::1"), true);
  assertEquals(isLocalPreviewOrigin("[::1]"), true);
  assertEquals(isLocalPreviewOrigin("preview.localhost"), true);
  assertEquals(isLocalPreviewOrigin("compressz.pages.dev"), false);

  const origWindow = (globalThis as Record<string, unknown>).window;
  try {
    (globalThis as Record<string, unknown>).window = {
      location: { hostname: "127.0.0.2" },
    };
    assertEquals(initTelemetry(), false);
    assertEquals(isTelemetryLocallySuppressed(), true);
    assertEquals(isTelemetryActive(), false);
    assertEquals(enableTelemetry(), false);
    assertEquals(isTelemetryLocallySuppressed(), true);
    assertEquals(isTelemetryActive(), false);
  } finally {
    if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = origWindow;
  }
});

Deno.test("telemetry: sanitizeSentryEvent allowlists fields and scrubs stack frames, breadcrumbs, request extras, and URLs (H-4)", () => {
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
    assertEquals(clean !== null, true);
    assertEquals(clean?.event_id, "abc123");
    assertEquals(clean?.server_name, undefined);
    assertEquals(clean?.transaction, undefined);
    assertEquals(clean?.fingerprint, undefined);
    assertEquals(clean?.logentry, undefined);
    assertEquals(clean?.modules, undefined);
    assertEquals(clean?.breadcrumbs, undefined);
    assertEquals(clean?.contexts, undefined);
    assertEquals(clean?.unknownSecretProp, undefined);

    const req = clean?.request as Record<string, unknown>;
    assertEquals(req?.url, "https://compressz.pages.dev/");
    assertEquals(req?.data, undefined);
    assertEquals(req?.cookies, undefined);
    assertEquals(req?.query_string, undefined);
    assertEquals(req?.env, undefined);
    assertEquals(req?.headers, undefined);

    const exc = (clean?.exception as { values: Array<Record<string, unknown>> }).values[0];
    const excVal = String(exc.value ?? "");
    assertEquals(excVal.includes("token=secret"), false);
    assertEquals(excVal.includes("tax.pdf"), false);
    assertEquals(excVal.includes("[url]"), true);

    const frame = ((exc.stacktrace as { frames: Array<Record<string, unknown>> }).frames)[0];
    assertEquals(frame.filename, "[app]");
    assertEquals(frame.abs_path, "[app]");
    assertEquals(frame.module, undefined);
    assertEquals(frame.package, undefined);
    assertEquals(frame.context_line, undefined);
    assertEquals(frame.pre_context, undefined);
    assertEquals(frame.post_context, undefined);
    assertEquals(frame.vars, undefined);
    assertEquals(String(frame.function ?? "").includes("My Taxes"), false);
    assertEquals(frame.lineno, 42);
    assertEquals(frame.colno, 7);
    assertEquals(frame.in_app, true);
  });
});

Deno.test("telemetry: scrubDiagnosticText scrubs parenthesized URLs and queries while preserving prose parens", () => {
  const inPath = scrubDiagnosticText("Failed at https://example.com/wiki/Foo_(bar)?token=secret#frag");
  assertEquals(inPath.includes("token=secret"), false);
  assertEquals(inPath.includes("Foo_"), false);
  assertEquals(inPath.includes("(bar)"), false);
  assertEquals(inPath, "Failed at [url]");

  const wrappedProse = scrubDiagnosticText("Error (see https://example.com/wiki/Foo_(bar)?token=secret#frag)");
  assertEquals(wrappedProse.includes("token=secret"), false);
  assertEquals(wrappedProse, "Error (see [url])");

  const simpleWrapped = scrubDiagnosticText("(https://example.com/api/v1?secret=xyz)");
  assertEquals(simpleWrapped.includes("secret=xyz"), false);
  assertEquals(simpleWrapped, "([url])");

  const queryParens = scrubDiagnosticText("Ref (https://example.com/search?q=(a+b)&token=secret)");
  assertEquals(queryParens.includes("token=secret"), false);
  assertEquals(queryParens, "Ref ([url])");
});

Deno.test("telemetry: scrubDiagnosticText and sanitizeSentryEvent redact emails with trailing sentence punctuation", () => {
  const scrubbed = scrubDiagnosticText("Failed to contact alice@example.technology.");
  assertEquals(scrubbed.includes("alice@example.technology"), false);
  assertEquals(scrubbed, "Failed to contact [email].");

  const multiDot = scrubDiagnosticText("Addresses: bob@sub.example.co.uk... and carol@example.org-");
  assertEquals(multiDot.includes("bob@sub.example.co.uk"), false);
  assertEquals(multiDot.includes("carol@example.org"), false);
  assertEquals(multiDot, "Addresses: [email]... and [email]-");

  const invalid = scrubDiagnosticText("Malformed alice@example. left alone");
  assertEquals(invalid, "Malformed alice@example. left alone");

  const quotedEmail = scrubDiagnosticText('Failed for user "alice@example.com" during export');
  assertEquals(quotedEmail.includes("alice@example.com"), false);
  assertEquals(quotedEmail.includes("[email]"), false);
  assertEquals(quotedEmail, 'Failed for user "[redacted]" during export');

  const singleQuotedEmail = scrubDiagnosticText("Failed for user 'bob@example.org' during export");
  assertEquals(singleQuotedEmail.includes("bob@example.org"), false);
  assertEquals(singleQuotedEmail.includes("[email]"), false);
  assertEquals(singleQuotedEmail, "Failed for user '[redacted]' during export");

  const apostropheEmail = scrubDiagnosticText("Failed for bob.o'conn@example.org' during export");
  assertEquals(apostropheEmail.includes("bob.o"), false);
  assertEquals(apostropheEmail.includes("conn@example.org"), false);
  assertEquals(apostropheEmail, "Failed for [email]' during export");

  const contractionBeforeQuote = scrubDiagnosticText("Couldn't open 'alice@example.com'");
  assertEquals(contractionBeforeQuote.includes("alice@example.com"), false);
  assertEquals(contractionBeforeQuote, "Couldn't open '[redacted]'");

  const contractionsOnly = scrubDiagnosticText("Won't save, can't load. It's ready.");
  assertEquals(contractionsOnly, "Won't save, can't load. It's ready.");

  const quotedAfterLetter = scrubDiagnosticText("Failed processing key'my secret value' and file's.pdf'");
  assertEquals(quotedAfterLetter.includes("my secret value"), false);
  assertEquals(quotedAfterLetter.includes("s.pdf"), false);
  assertEquals(quotedAfterLetter, "Failed processing key'[redacted]' and file'[redacted]'");

  const singleLetterQuotedAfterLetter = scrubDiagnosticText("Invalid flag prefix's' in config");
  assertEquals(singleLetterQuotedAfterLetter, "Invalid flag prefix'[redacted]' in config");

  const apostropheInConsecutiveQuotes = scrubDiagnosticText(
    "Cannot open 'O'Brien' alongside 'Private Customer Record'",
  );
  assertEquals(apostropheInConsecutiveQuotes.includes("Brien"), false);
  assertEquals(apostropheInConsecutiveQuotes.includes("Private Customer Record"), false);
  assertEquals(apostropheInConsecutiveQuotes, "Cannot open '[redacted]' alongside '[redacted]'");

  const nameWithContractionBeforeQuote = scrubDiagnosticText(
    "O'Brien couldn't open 'Private Customer Record'",
  );
  assertEquals(nameWithContractionBeforeQuote.includes("Private Customer Record"), false);
  assertEquals(nameWithContractionBeforeQuote, "O'Brien couldn't open '[redacted]'");

  const quotedApostropheEmailAndNext = scrubDiagnosticText(
    "Failed for 'bob.o'conn@example.org' and 'Private Customer Record'",
  );
  assertEquals(quotedApostropheEmailAndNext.includes("bob.o"), false);
  assertEquals(quotedApostropheEmailAndNext.includes("Private Customer Record"), false);
  assertEquals(quotedApostropheEmailAndNext, "Failed for '[redacted]' and '[redacted]'");

  const emptyPairBeforeQuote = scrubDiagnosticText("Error '' and 'Private Customer Record'");
  assertEquals(emptyPairBeforeQuote.includes("Private Customer Record"), false);
  assertEquals(emptyPairBeforeQuote, "Error '' and '[redacted]'");

  const cppException = scrubDiagnosticText("Native error std::bad_alloc in foo::bar");
  assertEquals(cppException, "Native error std::bad_alloc in foo::bar");

  const standaloneIpv6 = scrubDiagnosticText("Connection failed at 2001:db8::1 (loopback ::1)");
  assertEquals(standaloneIpv6.includes("2001:db8::1"), false);
  assertEquals(standaloneIpv6.includes("::1"), false);
  assertEquals(standaloneIpv6, "Connection failed at [ip] (loopback [ip])");

  const bracketedIpv6 = scrubDiagnosticText("Upstream [2001:db8::1] refused connection");
  assertEquals(bracketedIpv6, "Upstream [[ip]] refused connection");

  withMockStorage(() => {
    const clean = sanitizeSentryEvent({
      message: "Failed to contact alice@example.technology.",
      exception: {
        values: [
          {
            type: "Error",
            value: 'Failed to contact alice@example.technology. Header: "owner alice@example.com"',
          },
        ],
      },
    });
    assertEquals(clean !== null, true);
    assertEquals(clean?.message, "Failed to contact [email].");
    assertEquals(
      clean?.exception?.values?.[0]?.value,
      'Failed to contact [email]. Header: "[redacted]"',
    );

    const multiQuoted = sanitizeSentryEvent({
      message: "Cannot open 'O'Brien' alongside 'Private Customer Record'",
    });
    assertEquals(multiQuoted !== null, true);
    assertEquals(multiQuoted?.message?.includes("Brien"), false);
    assertEquals(multiQuoted?.message?.includes("Private Customer Record"), false);
    assertEquals(multiQuoted?.message, "Cannot open '[redacted]' alongside '[redacted]'");
  });
});
