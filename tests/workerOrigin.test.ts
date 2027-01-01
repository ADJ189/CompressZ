/**
 * workerOrigin.test.ts — Verifies Dedicated Web Worker `onmessage` handlers
 * allow DedicatedWorker empty origin (`""`) and matching same-origin messages,
 * while dropping opaque (`"null"`) and cross-origin messages before processing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
interface MockMessageEvent {
  origin: string;
  data: unknown;
}

interface MockWorkerSelf {
  location: { origin: string };
  onmessage: ((ev: MockMessageEvent) => unknown) | null;
  postMessage: (msg: unknown) => void;
}

const WORKER_PATHS = [
  "../src/lib/recoveryWorker.ts",
  "../src/lib/sevenZipWorker.ts",
  "../src/lib/qpdfWorker.ts",
  "../src/lib/conversions/officeWorker.ts",
  "../src/lib/codecs/jxlWorker.ts",
  "../src/lib/avifWorker.ts",
  "../src/lib/argon2Worker.ts",
  "../src/lib/ai/aiWorker.ts",
] as const;

async function withMockedWorkerSelf(
  workerRelPath: string,
  fn: (mockSelf: MockWorkerSelf, posted: unknown[]) => Promise<void>,
): Promise<void> {
  const g = globalThis as unknown as { self?: unknown };
  const hadSelf = Object.prototype.hasOwnProperty.call(g, "self");
  const prevSelf = g.self;

  const posted: unknown[] = [];
  const mockSelf: MockWorkerSelf = {
    location: { origin: "https://compressz.pages.dev" },
    onmessage: null,
    postMessage: (msg: unknown) => {
      posted.push(msg);
    },
  };

  g.self = mockSelf;
  try {
    const resolved = new URL(`${workerRelPath.replace(/\.ts$/, ".js")}?origin-test=${Date.now()}-${Math.random()}`, import.meta.url).href;
    await import(resolved);
    assert.ok(typeof mockSelf.onmessage === "function", `${workerRelPath} must register self.onmessage`);
    await fn(mockSelf, posted);
  } finally {
    if (hadSelf) {
      g.self = prevSelf;
    } else {
      delete g.self;
    }
  }
}

test("workers: all dedicated worker onmessage handlers reject cross-origin and opaque 'null' origins", async () => {
  for (const workerPath of WORKER_PATHS) {
    await withMockedWorkerSelf(workerPath, async (mockSelf, posted) => {
      const handler = mockSelf.onmessage!;
      const payload =
        workerPath === "../src/lib/recoveryWorker.ts"
          ? { id: 0, op: "verify", par2Buffers: [], targetFiles: [] }
          : null;
      await handler({ origin: "https://attacker.example", data: payload });

      // Set location.origin to "null" so the test proves the explicit "null" guard,
      // not merely origin !== "https://compressz.pages.dev".
      mockSelf.location.origin = "null";
      await handler({ origin: "null", data: payload });
      mockSelf.location.origin = "https://compressz.pages.dev";

      assert.deepStrictEqual(posted.length, 0, `${workerPath} must ignore untrusted origins`);
    });
  }
});

test("recoveryWorker: processes empty DedicatedWorker origin ('') and same-origin messages, rejects cross-origin", async () => {
  await withMockedWorkerSelf("../src/lib/recoveryWorker.ts", async (mockSelf, posted) => {
    const handler = mockSelf.onmessage!;

    await handler({
      origin: "https://attacker.example",
      data: { id: 1, op: "verify", par2Buffers: [], targetFiles: [] },
    });
    mockSelf.location.origin = "null";
    await handler({
      origin: "null",
      data: { id: 2, op: "verify", par2Buffers: [], targetFiles: [] },
    });
    mockSelf.location.origin = "https://compressz.pages.dev";
    assert.deepStrictEqual(posted.length, 0, "Untrusted origins must not reach recoveryWorker handler");

    // DedicatedWorker parent messages have event.origin === ""
    await handler({
      origin: "",
      data: { id: 3, op: "verify", par2Buffers: [], targetFiles: [] },
    });
    assert.deepStrictEqual(posted.length, 1, "DedicatedWorker empty origin must be accepted");
    assert.deepStrictEqual((posted[0] as { id: number }).id, 3);

    // Same-origin messages must also be accepted
    await handler({
      origin: "https://compressz.pages.dev",
      data: { id: 4, op: "verify", par2Buffers: [], targetFiles: [] },
    });
    assert.deepStrictEqual(posted.length, 2, "Same-origin message must be accepted");
    assert.deepStrictEqual((posted[1] as { id: number }).id, 4);

    // Unknown/prototype ops and invalid shapes must be ignored; invalid payloads return clean error
    await handler({ origin: "", data: { id: 5, op: "toString" } });
    await handler({ origin: "", data: { id: "bad", op: "verify" } });
    assert.deepStrictEqual(posted.length, 2, "Unknown or prototype ops must be ignored");

    await handler({ origin: "", data: { id: 6, op: "verify", par2Buffers: "invalid", targetFiles: [] } });
    assert.deepStrictEqual(posted.length, 3, "Invalid payload must post structured error response");
    assert.deepStrictEqual((posted[2] as { id: number; ok: boolean }).id, 6);
    assert.deepStrictEqual((posted[2] as { ok: boolean }).ok, false);
  });
});
