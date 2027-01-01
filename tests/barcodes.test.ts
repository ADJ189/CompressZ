import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBarcodePayload, parseBarcodePayload } from "../src/lib/barcodes.ts";

test("barcodes: Wi-Fi payload builds, escapes special chars, and round-trips", () => {
  const raw = buildBarcodePayload("wifi", {
    ssid: "My;Net:1",
    password: "p\\a;s:s",
    security: "WPA",
    hidden: "true",
  });
  assert.deepStrictEqual(raw, "WIFI:T:WPA;S:My\\;Net\\:1;P:p\\\\a\\;s\\:s;H:true;;");

  const parsed = parseBarcodePayload(raw);
  assert.deepStrictEqual(parsed.kind, "wifi");
  assert.deepStrictEqual(parsed.fields.ssid, "My;Net:1");
  assert.deepStrictEqual(parsed.fields.password, "p\\a;s:s");
  assert.deepStrictEqual(parsed.fields.security, "WPA");
  assert.deepStrictEqual(parsed.fields.hidden, "true");
});

test("barcodes: geo, mailto, sms, vcard, and url payloads parse cleanly", () => {
  const geo = buildBarcodePayload("geo", { lat: "37.7749", lon: "-122.4194" });
  assert.deepStrictEqual(geo, "geo:37.7749,-122.4194");
  assert.deepStrictEqual(parseBarcodePayload(geo).kind, "geo");

  const vcard = buildBarcodePayload("vcard", {
    name: "Ada Lovelace",
    phone: "+15551234",
    email: "ada@example.com",
    org: "Analytical Engine",
  });
  assert.ok(vcard.includes("BEGIN:VCARD") && vcard.includes("FN:Ada Lovelace"));
  assert.deepStrictEqual(parseBarcodePayload(vcard).kind, "vcard");
  assert.deepStrictEqual(parseBarcodePayload("https://compressz.pages.dev").kind, "url");
});

test("barcodes: ical no-crypto fallback generates unique UIDs within the same millisecond", () => {
  const origCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  const origNow = Date.now;
  try {
    Object.defineProperty(globalThis, "crypto", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    Date.now = () => 1700000000000;
    const a = buildBarcodePayload("ical", { summary: "Meeting A" });
    const b = buildBarcodePayload("ical", { summary: "Meeting B" });
    const uidA = a.match(/^UID:(.+)$/m)?.[1]?.trim();
    const uidB = b.match(/^UID:(.+)$/m)?.[1]?.trim();
    assert.ok(Boolean(uidA) && Boolean(uidB), "Expected UIDs in both iCal payloads");
    assert.ok(uidA !== uidB, `Expected unique UIDs in same ms, got duplicate ${uidA}`);
  } finally {
    Date.now = origNow;
    if (origCryptoDesc) {
      Object.defineProperty(globalThis, "crypto", origCryptoDesc);
    }
  }
});

test("barcodes: parseBarcodePayload stops after the first VEVENT in a multi-event VCALENDAR", () => {
  const multiEvent = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:evt-1@compressz",
    "SUMMARY:First Event",
    "DTSTART:20261224T090000Z",
    "BEGIN:VALARM",
    "SUMMARY:Alarm Noise",
    "END:VALARM",
    "LOCATION:Room A",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:evt-2@compressz",
    "SUMMARY:Second Event",
    "DTSTART:20261225T100000Z",
    "DTEND:20261225T110000Z",
    "LOCATION:Room B",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const parsed = parseBarcodePayload(multiEvent);
  assert.deepStrictEqual(parsed.kind, "ical");
  assert.deepStrictEqual(parsed.fields.uid, "evt-1@compressz");
  assert.deepStrictEqual(parsed.fields.summary, "First Event");
  assert.deepStrictEqual(parsed.fields.start, "20261224T090000Z");
  assert.deepStrictEqual(parsed.fields.location, "Room A");
  assert.deepStrictEqual(parsed.fields.end, undefined);
});

test("barcodes: parseBarcodePayload treats trailing backslash inside quoted iCal parameter literally", () => {
  const trailingBackslash = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    'SUMMARY;ALTREP="https://example.com/path\\":Quarterly Review',
    'LOCATION;ALTREP="C:\\Rooms\\":Room 7: West',
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const parsed = parseBarcodePayload(trailingBackslash);
  assert.deepStrictEqual(parsed.kind, "ical");
  assert.deepStrictEqual(parsed.fields.summary, "Quarterly Review");
  assert.deepStrictEqual(parsed.fields.location, "Room 7: West");
});
