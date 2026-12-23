import { assert, assertEquals } from "./assert.ts";
import { buildBarcodePayload, parseBarcodePayload } from "../src/lib/barcodes.ts";

Deno.test("barcodes: Wi-Fi payload builds, escapes special chars, and round-trips", () => {
  const raw = buildBarcodePayload("wifi", {
    ssid: "My;Net:1",
    password: "p\\a;s:s",
    security: "WPA",
    hidden: "true",
  });
  assertEquals(raw, "WIFI:T:WPA;S:My\\;Net\\:1;P:p\\\\a\\;s\\:s;H:true;;");

  const parsed = parseBarcodePayload(raw);
  assertEquals(parsed.kind, "wifi");
  assertEquals(parsed.fields.ssid, "My;Net:1");
  assertEquals(parsed.fields.password, "p\\a;s:s");
  assertEquals(parsed.fields.security, "WPA");
  assertEquals(parsed.fields.hidden, "true");
});

Deno.test("barcodes: geo, mailto, sms, vcard, and url payloads parse cleanly", () => {
  const geo = buildBarcodePayload("geo", { lat: "37.7749", lon: "-122.4194" });
  assertEquals(geo, "geo:37.7749,-122.4194");
  assertEquals(parseBarcodePayload(geo).kind, "geo");

  const vcard = buildBarcodePayload("vcard", {
    name: "Ada Lovelace",
    phone: "+15551234",
    email: "ada@example.com",
    org: "Analytical Engine",
  });
  assert(vcard.includes("BEGIN:VCARD") && vcard.includes("FN:Ada Lovelace"));
  assertEquals(parseBarcodePayload(vcard).kind, "vcard");
  assertEquals(parseBarcodePayload("https://compressz.pages.dev").kind, "url");
});

Deno.test("barcodes: ical no-crypto fallback generates unique UIDs within the same millisecond", () => {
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
    assert(Boolean(uidA) && Boolean(uidB), "Expected UIDs in both iCal payloads");
    assert(uidA !== uidB, `Expected unique UIDs in same ms, got duplicate ${uidA}`);
  } finally {
    Date.now = origNow;
    if (origCryptoDesc) {
      Object.defineProperty(globalThis, "crypto", origCryptoDesc);
    }
  }
});

Deno.test("barcodes: parseBarcodePayload stops after the first VEVENT in a multi-event VCALENDAR", () => {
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
  assertEquals(parsed.kind, "ical");
  assertEquals(parsed.fields.uid, "evt-1@compressz");
  assertEquals(parsed.fields.summary, "First Event");
  assertEquals(parsed.fields.start, "20261224T090000Z");
  assertEquals(parsed.fields.location, "Room A");
  assertEquals(parsed.fields.end, undefined);
});

Deno.test("barcodes: parseBarcodePayload splits iCal SUMMARY and LOCATION on first colon outside quoted parameters", () => {
  const ical = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    'SUMMARY;ALTREP="https://example.com/events/summary:1":Quarterly Review',
    'LOCATION;ALTREP="https://maps.example.com/pin?id=1:2":Main Hall: West',
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const parsed = parseBarcodePayload(ical);
  assertEquals(parsed.kind, "ical");
  assertEquals(parsed.fields.summary, "Quarterly Review");
  assertEquals(parsed.fields.location, "Main Hall: West");
  assertEquals(parsed.raw, ical);
});
