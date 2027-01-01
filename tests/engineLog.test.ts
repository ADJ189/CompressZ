import { test } from "node:test";
import assert from "node:assert/strict";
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

  assert.deepStrictEqual(getEngineLogs().length, 3);
  assert.deepStrictEqual(getEngineLogs({ scope: "ocr" }).length, 2);
  assert.deepStrictEqual(getEngineLogs({ scope: "ocr", minLevel: "warn" }).length, 1);
  assert.ok(!getEngineLogs({ scope: "ocr" })[0].message.includes("\n"), "Newlines must be stripped");

  const txt = formatEngineLogsText(getEngineLogs({ scope: "ocr" }));
  assert.ok(txt.includes("[INFO] [ocr:tesseract]"), "Formatted log missing header");
  assert.ok(notified >= 3, "Subscriber must be notified");

  clearEngineLogs("ocr");
  assert.deepStrictEqual(getEngineLogs({ scope: "ocr" }).length, 0);
  assert.deepStrictEqual(getEngineLogs({ scope: "cache" }).length, 1);

  unsub();
  clearEngineLogs();
});

test("engineLog: enforces per-scope ring buffer cap", () => {
  clearEngineLogs();
  for (let i = 0; i < 560; i++) {
    appendEngineLog({ scope: "images", engine: "canvas", level: "debug", message: `msg ${i}` });
  }
  const logs = getEngineLogs({ scope: "images" });
  assert.deepStrictEqual(logs.length, 500);
  assert.deepStrictEqual(logs[0].message, "msg 60");
  clearEngineLogs();
});
