import { test } from "node:test";
import { assert, assertEquals } from "./assert.ts";
import {
  appendEngineLog,
  clearEngineLogs,
  formatEngineLogsText,
  getEngineLogs,
  subscribeEngineLogs,
} from "../src/lib/engineLog.ts";

test("engineLog: appends, filters, formats, sanitizes and clears", () => {
  clearEngineLogs();
  let notified = 0;
  const unsub = subscribeEngineLogs(() => { notified++; });

  appendEngineLog({ scope: "ocr", engine: "tesseract", level: "info", message: "Loading core\nwith newline" });
  appendEngineLog({ scope: "ocr", engine: "paddle", level: "warn", message: "Fallback to Tesseract" });
  appendEngineLog({ scope: "cache", engine: "asset-cache", level: "error", message: "Network offline" });

  assertEquals(getEngineLogs().length, 3);
  assertEquals(getEngineLogs({ scope: "ocr" }).length, 2);
  assertEquals(getEngineLogs({ scope: "ocr", minLevel: "warn" }).length, 1);
  assert(!getEngineLogs({ scope: "ocr" })[0].message.includes("\n"), "Newlines must be stripped");

  const txt = formatEngineLogsText(getEngineLogs({ scope: "ocr" }));
  assert(txt.includes("[INFO] [ocr:tesseract]"), "Formatted log missing header");
  assert(notified >= 3, "Subscriber must be notified");

  clearEngineLogs("ocr");
  assertEquals(getEngineLogs({ scope: "ocr" }).length, 0);
  assertEquals(getEngineLogs({ scope: "cache" }).length, 1);

  unsub();
  clearEngineLogs();
});

test("engineLog: enforces per-scope ring buffer cap", () => {
  clearEngineLogs();
  for (let i = 0; i < 560; i++) {
    appendEngineLog({ scope: "images", engine: "canvas", level: "debug", message: `msg ${i}` });
  }
  const logs = getEngineLogs({ scope: "images" });
  assertEquals(logs.length, 500);
  assertEquals(logs[0].message, "msg 60");
  clearEngineLogs();
});
