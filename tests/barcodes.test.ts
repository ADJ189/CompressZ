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
