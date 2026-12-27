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

  withMockStorage(() => {
    const clean = sanitizeSentryEvent({
      message: "Failed to contact alice@example.technology.",
    });
    assertEquals(clean !== null, true);
    assertEquals(clean?.message, "Failed to contact [email].");
  });
});

Deno.test("telemetry: scrubDiagnosticText redacts single-quoted values containing apostrophes", () => {
  const msg = scrubDiagnosticText("Cannot open 'O'Brien' alongside 'Private Customer Record'");
  assertEquals(msg.includes("Brien"), false);
  assertEquals(msg.includes("Private Customer Record"), false);
  assertEquals(msg, "Cannot open '[redacted]' alongside '[redacted]'");

  const possessive = scrubDiagnosticText("It's broken on 'user's report.pdf'");
  assertEquals(possessive.includes("report.pdf"), false);
  assertEquals(possessive, "It's broken on '[redacted]'");
});

Deno.test("telemetry: scrubDiagnosticText and sanitizeSentryEvent redact single-quoted values starting with emails as a unit", () => {
  const msg = "Failed on 'alice@example.com private notes' and o'brien@example.com";
  const scrubbed = scrubDiagnosticText(msg);
  assertEquals(scrubbed.includes("alice@example.com"), false);
  assertEquals(scrubbed.includes("private notes"), false);
  assertEquals(scrubbed.includes("o'brien@example.com"), false);
  assertEquals(scrubbed, "Failed on '[redacted]' and [email]");

  const apostropheEmail = "Failed on 'o'brien@example.com private notes'";
  assertEquals(scrubDiagnosticText(apostropheEmail), "Failed on '[redacted]'");

  withMockStorage(() => {
    const clean = sanitizeSentryEvent({
      message: msg,
      exception: {
        values: [{ value: apostropheEmail }],
      },
    });
    assertEquals(clean !== null, true);
    assertEquals(clean?.message, "Failed on '[redacted]' and [email]");
    assertEquals(clean?.exception?.values?.[0]?.value, "Failed on '[redacted]'");
  });
});

Deno.test("telemetry: scrubDiagnosticText redacts quoted values immediately followed by a word character", () => {
  assertEquals(scrubDiagnosticText("tag='secret'suffix"), "tag='[redacted]'suffix");
  assertEquals(scrubDiagnosticText("'secret'suffix and 'another'"), "'[redacted]'");
  assertEquals(scrubDiagnosticText("O'Brien saw 'secret'suffix"), "O'Brien saw '[redacted]'suffix");
  assertEquals(scrubDiagnosticText("O'Brien and D'Angelo"), "O'Brien and D'Angelo");
});

Deno.test("telemetry: scrubDiagnosticText preserves whole single-quoted spans with interior apostrophes and decade abbreviations", () => {
  const decade = scrubDiagnosticText("Cannot open 'O'Brien project '24 budget'");
  assertEquals(decade.includes("Brien"), false);
  assertEquals(decade.includes("budget"), false);
  assertEquals(decade, "Cannot open '[redacted]'");

  const nestedQuotes = scrubDiagnosticText("Cannot open 'secret 'inner' trailing'");
  assertEquals(nestedQuotes.includes("trailing"), false);
  assertEquals(nestedQuotes, "Cannot open '[redacted]'");

  const doubleOpenDecade = scrubDiagnosticText("Cannot open 'O'Brien ''24' budget'");
  assertEquals(doubleOpenDecade.includes("Brien"), false);
  assertEquals(doubleOpenDecade.includes("budget"), false);
  assertEquals(doubleOpenDecade, "Cannot open '[redacted]'");

  const separateWithDecade = scrubDiagnosticText(
    "Cannot open 'secret' and 'O'Brien project '24 budget'",
  );
  assertEquals(separateWithDecade, "Cannot open '[redacted]' and '[redacted]'");

  const nestedOuterTail = scrubDiagnosticText("Cannot open 'a 'b' c' d");
  assertEquals(nestedOuterTail, "Cannot open '[redacted]' d");

  const doubleWithApostrophe = scrubDiagnosticText(
    `Failed to load "Private Customer Record O'Brien" (users' files)`,
  );
  assertEquals(doubleWithApostrophe.includes("Private Customer Record"), false);
  assertEquals(doubleWithApostrophe.includes("O'Brien"), false);
  assertEquals(doubleWithApostrophe, `Failed to load "[redacted]" (users' files)`);

  const apostropheEmailTrailingQuote = scrubDiagnosticText(
    "Failed for bob.o'conn@example.org' during export",
  );
  assertEquals(apostropheEmailTrailingQuote.includes("bob.o"), false);
  assertEquals(apostropheEmailTrailingQuote, "Failed for [email]' during export");

  withMockStorage(() => {
    const clean = sanitizeSentryEvent({
      message: `Failed to load "Private Customer Record O'Brien" (users' files)`,
      exception: {
        values: [{ value: "Failed for bob.o'conn@example.org' during export" }],
      },
    });
    assertEquals(clean?.message, `Failed to load "[redacted]" (users' files)`);
    assertEquals(
      clean?.exception?.values?.[0]?.value,
      "Failed for [email]' during export",
    );
  });
});

Deno.test("telemetry: scrubDiagnosticText handles non-word delimiters, word-adjacent quotes, apostrophes, and unclosed runs", () => {
  // Non-word delimiter boundaries (-, >, /)
  assertEquals(scrubDiagnosticText("flag-'my secret'-end"), "flag-'[redacted]'-end");
  assertEquals(scrubDiagnosticText("<tag>'my secret'</tag>"), "<tag>'[redacted]'</tag>");
  assertEquals(scrubDiagnosticText("dir/'private file'/next"), "dir/'[redacted]'/next");

  // Word-adjacent quoted values
  assertEquals(scrubDiagnosticText("key'my secret value'"), "key'[redacted]'");
  assertEquals(scrubDiagnosticText("key'O'Brien'"), "key'[redacted]'");
  assertEquals(scrubDiagnosticText("don't leak key'my secret value'"), "don't leak key'[redacted]'");
  assertEquals(scrubDiagnosticText("key'my secret value' and 'another'"), "key'[redacted]' and '[redacted]'");

  // Interior apostrophes remain intact
  assertEquals(scrubDiagnosticText("O'Brien"), "O'Brien");
  assertEquals(scrubDiagnosticText("O'Brien's file"), "O'Brien's file");
  assertEquals(scrubDiagnosticText("O'Brien saw 'secret'"), "O'Brien saw '[redacted]'");

  // Empty quoted pairs must not swallow intervening diagnostics before later quotes
  assertEquals(scrubDiagnosticText("value='' err='secret'"), "value='' err='[redacted]'");
  assertEquals(scrubDiagnosticText("value=''"), "value=''");
  assertEquals(scrubDiagnosticText("value='''secret'''"), "value='''[redacted]'''");
  assertEquals(scrubDiagnosticText("value=''hello''"), "value='[redacted]''");

  // Adversarial unclosed quotes terminate cleanly and leave output unchanged
  const manyUnclosed = "'a ".repeat(20000);
  assertEquals(scrubDiagnosticText(manyUnclosed), manyUnclosed.trim());
});

Deno.test("telemetry: scrubDiagnosticText preserves C++ scope names while redacting IPv6 literals", () => {
  assertEquals(scrubDiagnosticText("Native error: std::bad_alloc"), "Native error: std::bad_alloc");
  assertEquals(scrubDiagnosticText("Symbol lookup failed in foo::bar"), "Symbol lookup failed in foo::bar");
  assertEquals(scrubDiagnosticText("Crash in dead::beef()"), "Crash in dead::beef()");
  assertEquals(scrubDiagnosticText("Frame cafe::babe(int)"), "Frame cafe::babe(int)");
  assertEquals(scrubDiagnosticText("Peer ::1,::2 disconnected"), "Peer [ip],[ip] disconnected");
  assertEquals(scrubDiagnosticText("Endpoint 2001:db8::1() and fe80::1()"), "Endpoint [ip]() and [ip]()");
  assertEquals(scrubDiagnosticText("Endpoint fe80::abcd(disconnected)"), "Endpoint [ip](disconnected)");
  assertEquals(scrubDiagnosticText("Endpoint fc00::abcd(disconnected)"), "Endpoint [ip](disconnected)");
  assertEquals(scrubDiagnosticText("Endpoint fd12::beef(timeout)"), "Endpoint [ip](timeout)");
  assertEquals(scrubDiagnosticText("Endpoint ff02::fb(mDNS)"), "Endpoint [ip](mDNS)");
  assertEquals(scrubDiagnosticText("Endpoint feaa::bbbb(disconnected)"), "Endpoint [ip](disconnected)");
  assertEquals(scrubDiagnosticText("Endpoint fdaa::bbbb(disconnected)"), "Endpoint [ip](disconnected)");
  assertEquals(scrubDiagnosticText("Endpoint ffaa::bbcc(err)"), "Endpoint [ip](err)");
  assertEquals(scrubDiagnosticText("Endpoint a0::b1(timeout)"), "Endpoint [ip](timeout)");
  assertEquals(scrubDiagnosticText("Error:fe80::abcd"), "Error:[ip]");
  assertEquals(scrubDiagnosticText("IPv6 with trailing colon fe80::1: failed"), "IPv6 with trailing colon [ip]: failed");
  assertEquals(
    scrubDiagnosticText("Failed in std::bad_alloc connecting to [2001:db8::1] and fe80::1"),
    "Failed in std::bad_alloc connecting to [[ip]] and [ip]",
  );
});

Deno.test("telemetry: sanitizeSentryEvent masks hex-only IPv6 in messages while preserving stack frame scope calls", () => {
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
    assertEquals(clean?.message, "Endpoint [ip](disconnected)");
    const exc = clean?.exception?.values?.[0];
    assertEquals(exc?.value, "Endpoint [ip](disconnected)");
    const frames = exc?.stacktrace?.frames ?? [];
    assertEquals(frames[0]?.function, "dead::beef()");
    assertEquals(frames[1]?.function, "cafe::babe(int)");
    assertEquals(frames[2]?.function, "[ip](disconnected)");
  });
});

Deno.test("telemetry: scrubDiagnosticText handles IPv4-embedded IPv6, empty double quotes, UNC paths, ws/wss/ftp URLs, and compound extensions", () => {
  // IPv4-mapped / IPv4-embedded IPv6 addresses
  assertEquals(scrubDiagnosticText("Error from ::ffff:192.0.2.1"), "Error from [ip]");
  assertEquals(scrubDiagnosticText("Error from ::ffff:192.168.1.50 failed"), "Error from [ip] failed");
  assertEquals(scrubDiagnosticText("Error from 0:0:0:0:0:ffff:192.168.1.50"), "Error from [ip]");
  assertEquals(scrubDiagnosticText("Error from ::192.168.1.50"), "Error from [ip]");
  assertEquals(scrubDiagnosticText("IPv4 with port 192.168.1.50:8080"), "IPv4 with port [ip]:8080");

  // Empty double quotes must not mispair with subsequent quoted strings
  const emptyDq = scrubDiagnosticText('name="" secret="My Tax 2024"');
  assertEquals(emptyDq.includes("My Tax 2024"), false);
  assertEquals(emptyDq, 'name="" secret="[redacted]"');

  // UNC Windows paths
  const unc = scrubDiagnosticText("Error: failed to read \\\\server\\share\\Jane\\Tax.pdf");
  assertEquals(unc.includes("server"), false);
  assertEquals(unc.includes("Jane"), false);
  assertEquals(unc, "Error: failed to read [path]");

  // Additional URL schemes
  assertEquals(scrubDiagnosticText("ws://192.168.1.1:8080/secret?token=abc"), "[url]");
  assertEquals(scrubDiagnosticText("wss://example.com/secret?token=abc"), "[url]");
  assertEquals(scrubDiagnosticText("ftp://user:pass@example.com/secret.pdf"), "[url]");

  // Compound extensions and placeholder protection
  assertEquals(scrubDiagnosticText("Filename with double ext archive.tar.gz"), "Filename with [filename]");
  assertEquals(scrubDiagnosticText("Key foo=secret.tar.gz"), "[filename]");
  assertEquals(scrubDiagnosticText('Error: "x" [filename].gz').includes("[[filename]"), false);
});

Deno.test("telemetry: clearStoragePreservingTelemetry honors opt-out stored directly in target storage", () => {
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
    assertEquals(isTelemetryOptedOut(), false);
    clearStoragePreservingTelemetry(customStorage as unknown as Storage);
    assertEquals(customStore["other-key"], undefined);
    assertEquals(customStore[TELEMETRY_STORAGE_KEY], "true");
  });
});

Deno.test("telemetry: scrubDiagnosticText keeps doubled opening apostrophes with emails and interior apostrophes before IPv6 intact", () => {
  const doubledEmail = scrubDiagnosticText("Failed: ''alice@example.com secret tail''");
  assertEquals(doubledEmail.includes("alice@example.com"), false);
  assertEquals(doubledEmail.includes("secret tail"), false);
  assertEquals(doubledEmail, "Failed: '[redacted]''");

  const doubledEmailAssign = scrubDiagnosticText("value=''alice@example.com secret tail''");
  assertEquals(doubledEmailAssign.includes("secret tail"), false);
  assertEquals(doubledEmailAssign, "value='[redacted]''");

  const interiorIpv6 = scrubDiagnosticText("Cannot open 'O'Brien addr '2001:db8::1 private tail'");
  assertEquals(interiorIpv6.includes("private tail"), false);
  assertEquals(interiorIpv6.includes("2001:db8::1"), false);
  assertEquals(interiorIpv6, "Cannot open '[redacted]'");

  // Windows path masking and URL masking must not break enclosing single-quote pairing
  const nestedWinPath = scrubDiagnosticText("Cannot open 'prefix 'C:\\Users\\O'Brien' private tail'");
  assertEquals(nestedWinPath.includes("private tail"), false);
  assertEquals(nestedWinPath.includes("Brien"), false);
  assertEquals(nestedWinPath, "Cannot open '[redacted]'");

  const doubledWinPath = scrubDiagnosticText("Cannot open ''C:\\Users\\Alice: private tail''");
  assertEquals(doubledWinPath.includes("private tail"), false);
  assertEquals(doubledWinPath, "Cannot open '[redacted]''");

  const doubledUrl = scrubDiagnosticText("Cannot open ''https://example.com private tail''");
  assertEquals(doubledUrl.includes("private tail"), false);
  assertEquals(doubledUrl, "Cannot open '[redacted]''");

  withMockStorage(() => {
    const clean = sanitizeSentryEvent({
      message: "Failed: ''alice@example.com secret tail''",
      exception: {
        values: [
          { value: "Cannot open 'O'Brien addr '2001:db8::1 private tail'" },
          { value: "Cannot open 'prefix 'C:\\Users\\O'Brien' private tail'" },
        ],
      },
    });
    assertEquals(clean?.message, "Failed: '[redacted]''");
    assertEquals(clean?.exception?.values?.[0]?.value, "Cannot open '[redacted]'");
    assertEquals(clean?.exception?.values?.[1]?.value, "Cannot open '[redacted]'");
  });
});

Deno.test("telemetry: scrubDiagnosticText redacts double-quoted values wrapped in outer double quotes", () => {
  // Real error templates from zip.ts, archives.ts, ocrPipeline.ts, pageNumbersPdf.ts
  const zipErr = scrubDiagnosticText('""secret name"" Zip64 extra field is truncated');
  assertEquals(zipErr.includes("secret name"), false);
  assertEquals(zipErr, '"[redacted]" Zip64 extra field is truncated');

  const archiveErr = scrubDiagnosticText(
    'Unsupported archive format for file ""private archive"". Expected .zip, .tar.gz, .tar, .gz, or .7z.',
  );
  assertEquals(archiveErr.includes("private archive"), false);
  assertEquals(
    archiveErr,
    'Unsupported archive format for file "[redacted]". Expected .zip, .[filename] , .tar, .gz, or .7z.',
  );

  const ocrErr = scrubDiagnosticText('Invalid page range ""my secret token"".');
  assertEquals(ocrErr.includes("my secret token"), false);
  assertEquals(ocrErr, 'Invalid page range "[redacted]".');

  const pageNumErr = scrubDiagnosticText(
    'Invalid page range ""confidential"": start page cannot exceed end page.',
  );
  assertEquals(pageNumErr.includes("confidential"), false);
  assertEquals(pageNumErr, 'Invalid page range "[redacted]": start page cannot exceed end page.');

  // Dot-prefixed, nested, triple-wrapped, and mixed empty/non-empty cases
  assertEquals(scrubDiagnosticText('file "".env""'), 'file "[redacted]"');
  assertEquals(scrubDiagnosticText('file ""a" "b""'), 'file "[redacted]"');
  assertEquals(scrubDiagnosticText('file ""secret" tail"'), 'file "[redacted]"');
  assertEquals(scrubDiagnosticText('file """secret"""'), 'file "[redacted]"');
  assertEquals(scrubDiagnosticText('file ""secret"" and "other"'), 'file "[redacted]" and "[redacted]"');
  assertEquals(scrubDiagnosticText('file ""secret"" note=""'), 'file "[redacted]" note=""');
  assertEquals(scrubDiagnosticText('name="", secret="My Tax 2024"'), 'name="", secret="[redacted]"');
  assertEquals(scrubDiagnosticText('got "". Expected "foo"'), 'got "". Expected "[redacted]"');
  assertEquals(scrubDiagnosticText('value="a""b"'), 'value="[redacted]""[redacted]"');
  assertEquals(scrubDiagnosticText('file ""a" "b""suffix'), 'file "[redacted]"suffix');

  // Ensure adversarial unclosed double quotes terminate cleanly in linear time
  const manyUnclosedDq = '"a '.repeat(20000);
  assertEquals(scrubDiagnosticText(manyUnclosedDq), manyUnclosedDq.trim());

  withMockStorage(() => {
    const clean = sanitizeSentryEvent({
      message: '""private entry"" Zip64 extra field is truncated',
      exception: {
        values: [{ value: 'Invalid page range ""secret token"".' }],
      },
    });
    assertEquals(clean?.message, '"[redacted]" Zip64 extra field is truncated');
    assertEquals(clean?.exception?.values?.[0]?.value, 'Invalid page range "[redacted]".');
  });
});

Deno.test("telemetry: scrubDiagnosticText redacts separate single quotes touching [url], [path], or [email]", () => {
  // Separate quote starting immediately after a redacted URL, path, or email
  assertEquals(
    scrubDiagnosticText("Failed: https://example.com/a' secret value'"),
    "Failed: [url]'[redacted]'",
  );
  assertEquals(
    scrubDiagnosticText("Failed: C:\\Users\\Alice' secret value'"),
    "Failed: [path] '[redacted]'",
  );
  assertEquals(
    scrubDiagnosticText("Failed: alice@example.com' secret value'"),
    "Failed: [email]'[redacted]'",
  );

  // Separate quote ending immediately before a redacted path, URL, or email (no trailing close quote)
  assertEquals(
    scrubDiagnosticText("Cannot open 'secret 'C:\\Users\\Alice"),
    "Cannot open '[redacted]'[path]",
  );
  assertEquals(
    scrubDiagnosticText("Cannot open 'secret 'https://example.com/a"),
    "Cannot open '[redacted]'[url]",
  );
  assertEquals(
    scrubDiagnosticText("Cannot open 'secret 'alice@example.com"),
    "Cannot open '[redacted]'[email]",
  );

  // Empty doubled quote before placeholder with no closing quote stays untouched
  assertEquals(scrubDiagnosticText("Cannot open ''alice@example.com"), "Cannot open ''[email]");
  // Empty pair immediately after a placeholder stays untouched
  assertEquals(scrubDiagnosticText("Failed: https://example.com/a''"), "Failed: [url]''");

  // Nested/doubled placeholder cases continue to redact full spans
  assertEquals(
    scrubDiagnosticText("Cannot open 'prefix 'C:\\Users\\O'Brien' private tail'"),
    "Cannot open '[redacted]'",
  );
  assertEquals(
    scrubDiagnosticText("Failed: ''alice@example.com secret tail''"),
    "Failed: '[redacted]''",
  );
  assertEquals(
    scrubDiagnosticText("Cannot open ''C:\\Users\\Alice: private tail''"),
    "Cannot open '[redacted]''",
  );
  assertEquals(
    scrubDiagnosticText("Cannot open ''https://example.com private tail''"),
    "Cannot open '[redacted]''",
  );

  // Interior apostrophes before an unclosed placeholder quote still redact cleanly
  assertEquals(
    scrubDiagnosticText("Cannot open 'O'Brien 'C:\\Users\\Alice"),
    "Cannot open '[redacted]'[path]",
  );
  assertEquals(
    scrubDiagnosticText("Failed: 'prefix [path]' and 'secret'"),
    "Failed: '[redacted]' and '[redacted]'",
  );

  withMockStorage(() => {
    const clean = sanitizeSentryEvent({
      message: "Failed: https://example.com/a' secret value'",
      exception: {
        values: [
          { value: "Cannot open 'secret 'C:\\Users\\Alice" },
          { value: "Failed: alice@example.com' secret value'" },
        ],
      },
    });
    assertEquals(clean?.message, "Failed: [url]'[redacted]'");
    assertEquals(clean?.exception?.values?.[0]?.value, "Cannot open '[redacted]'[path]");
    assertEquals(clean?.exception?.values?.[1]?.value, "Failed: [email]'[redacted]'");
  });
});

Deno.test("telemetry: scrubDiagnosticText redacts UNC paths after = and other error delimiters", () => {
  const eq = scrubDiagnosticText("path=\\\\server\\share\\Jane Doe\\Tax 2024.pdf");
  assertEquals(eq.includes("server"), false);
  assertEquals(eq.includes("share"), false);
  assertEquals(eq.includes("Jane Doe"), false);
  assertEquals(eq, "path=[path]");

  const cliFlag = scrubDiagnosticText("open failed --input=\\\\fileserver\\private\\docs\\report.pdf");
  assertEquals(cliFlag.includes("fileserver"), false);
  assertEquals(cliFlag.includes("private"), false);
  assertEquals(cliFlag, "open failed --input=[path]");

  for (const delim of [";", "[", "{", "<", "-", "–", "—", "'", '"', ">"]) {
    const input = `err${delim}\\\\srv\\shr\\dir\\file.bin`;
    const scrubbed = scrubDiagnosticText(input);
    assertEquals(scrubbed.includes("srv"), false);
    assertEquals(scrubbed.includes("shr"), false);
    assertEquals(scrubbed.includes("dir"), false);
    assertEquals(scrubbed.includes("[path]"), true);
  }

  withMockStorage(() => {
    const clean = sanitizeSentryEvent({
      message: "src=\\\\corp\\team\\Alice\\secret.pdf",
    });
    assertEquals(clean?.message, "src=[path]");
  });
});

Deno.test("telemetry: scrubDiagnosticText handles nested punctuation prefixes, escaped quotes, and hyphen-ending filenames before periods", () => {
  // Violation 1: > before nested opening quote
  const gtNested = scrubDiagnosticText('"outer >"secret" tail"');
  assertEquals(gtNested.includes("secret"), false);
  assertEquals(gtNested, '"[redacted]"');

  const tagNested = scrubDiagnosticText('err "<tag>"private" tail"');
  assertEquals(tagNested.includes("private"), false);
  assertEquals(tagNested, 'err "[redacted]"');

  // Violation 2: . and other punctuation before nested opening quote
  const dotNested = scrubDiagnosticText('""secret."inner" tail""');
  assertEquals(dotNested.includes("secret"), false);
  assertEquals(dotNested.includes("inner"), false);
  assertEquals(dotNested.includes("tail"), false);
  assertEquals(dotNested, '"[redacted]"');

  const punctNested = scrubDiagnosticText('""a/"b" c"" and ""d!"e" f"" and ""g()"h" i""');
  assertEquals(punctNested, '"[redacted]" and "[redacted]" and "[redacted]"');

  // Violation 3: escaped double quotes (odd vs even backslash runs)
  const escaped = scrubDiagnosticText('Failed: "outer \\"private token\\" tail"');
  assertEquals(escaped.includes("private token"), false);
  assertEquals(escaped.includes("tail"), false);
  assertEquals(escaped, 'Failed: "[redacted]"');

  const escapedTriple = scrubDiagnosticText('Failed: "a \\\\\\"secret\\\\\\" b"');
  assertEquals(escapedTriple.includes("secret"), false);
  assertEquals(escapedTriple, 'Failed: "[redacted]"');

  const evenBackslash = scrubDiagnosticText('"dir\\\\" "secret"');
  assertEquals(evenBackslash, '"[redacted]" "[redacted]"');

  const wrappedEscaped = scrubDiagnosticText('""\\"secret\\""" and "other"');
  assertEquals(wrappedEscaped.includes("secret"), false);
  assertEquals(wrappedEscaped, '"[redacted]" and "[redacted]"');

  // Adversarial backslash/quote input remains linear and safe
  const manyEscaped = '\\"'.repeat(20000);
  assertEquals(scrubDiagnosticText(manyEscaped), manyEscaped);

  // Violation 4: closing quote after hyphen (and other prefix punctuation) followed by terminal period(s)
  const hyphenPeriod = scrubDiagnosticText('Invalid archive "my-secret-".');
  assertEquals(hyphenPeriod.includes("my-secret-"), false);
  assertEquals(hyphenPeriod, 'Invalid archive "[redacted]".');

  const archiveErr = scrubDiagnosticText(
    'Unsupported archive format for file "my-secret-". Expected .zip, .tar.gz, .tar, .gz, or .7z.',
  );
  assertEquals(archiveErr.includes("my-secret-"), false);
  assertEquals(archiveErr.includes('file "[redacted]". Expected'), true);

  const hyphenEllipsis = scrubDiagnosticText('Invalid archive "my-secret-"...');
  assertEquals(hyphenEllipsis.includes("my-secret-"), false);
  assertEquals(hyphenEllipsis, 'Invalid archive "[redacted]"...');

  const wrappedHyphenPeriod = scrubDiagnosticText('Invalid archive ""my-secret-"". Expected "other"');
  assertEquals(wrappedHyphenPeriod.includes("my-secret-"), false);
  assertEquals(wrappedHyphenPeriod, 'Invalid archive "[redacted]". Expected "[redacted]"');

  const wrappedDotAndGt = scrubDiagnosticText('""file."" and ""<tag>""');
  assertEquals(wrappedDotAndGt.includes("file."), false);
  assertEquals(wrappedDotAndGt.includes("<tag>"), false);
  assertEquals(wrappedDotAndGt, '"[redacted]" and "[redacted]"');

  const wrappedInnerEmpty = scrubDiagnosticText('""outer name="" secret""');
  assertEquals(wrappedInnerEmpty.includes("secret"), false);
  assertEquals(wrappedInnerEmpty, '"[redacted]"');

  const wrappedTrailingEmpty = scrubDiagnosticText('""outer name=""');
  assertEquals(wrappedTrailingEmpty.includes("outer"), false);
  assertEquals(wrappedTrailingEmpty, '"[redacted]"');

  const dotPrefixedStillRedacted = scrubDiagnosticText('file "".env""');
  assertEquals(dotPrefixedStillRedacted, 'file "[redacted]"');

  withMockStorage(() => {
    const clean = sanitizeSentryEvent({
      message: 'Invalid archive "my-secret-".',
      exception: {
        values: [
          { value: 'Failed: "outer \\"private token\\" tail"' },
          { value: '""secret."inner" tail""' },
          { value: '"outer >"secret" tail"' },
        ],
      },
    });
    assertEquals(clean?.message, 'Invalid archive "[redacted]".');
    assertEquals(clean?.exception?.values?.[0]?.value, 'Failed: "[redacted]"');
    assertEquals(clean?.exception?.values?.[1]?.value, '"[redacted]"');
    assertEquals(clean?.exception?.values?.[2]?.value, '"[redacted]"');
  });
});
