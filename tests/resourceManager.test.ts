import { test } from "node:test";
import assert from "node:assert/strict";
import {
  estimateJob,
  getResourcePolicy,
  invalidateResourcePolicy,
  isAllocationFailure,
  resetAdaptiveState,
  runScheduled,
  WeightedSemaphore,
} from "../src/lib/resourceManager.ts";
import { runBatch } from "../src/lib/batch.ts";
import { createWorkerBridge } from "../src/lib/codecs/workerBridge.ts";
import { resetSettings, updateSettings } from "../src/lib/settings.ts";

test("resourceManager: estimates weight properly for image jobs", () => {
  const job = estimateJob({
    kind: "image",
    label: "test.png",
    bytes: 2 * 1024 * 1024,
    pixels: 1920 * 1080,
  });
  assert.deepStrictEqual(job.workload, "light");
  assert.ok(job.level !== undefined);
});

test("resourceManager: routes heavy jobs (video/ocr) to heavy workload", () => {
  const vidJob = estimateJob({
    kind: "video",
    label: "test.mp4",
    bytes: 50 * 1024 * 1024,
  });
  assert.deepStrictEqual(vidJob.workload, "heavy");

  const ocrJobMedium = estimateJob({
    kind: "ocr",
    label: "doc.pdf",
    pages: 5,
  });
  assert.deepStrictEqual(ocrJobMedium.workload, "medium");

  const ocrJobHeavy = estimateJob({
    kind: "ocr",
    label: "large-doc.pdf",
    pages: 30,
  });
  assert.deepStrictEqual(ocrJobHeavy.workload, "heavy");
});

test("resourceManager: allocation failure detection recognizes OOM and quota errors", () => {
  assert.deepStrictEqual(isAllocationFailure(new Error("Out of memory")), true);
  assert.deepStrictEqual(isAllocationFailure(new Error("Array buffer allocation failed")), true);
  assert.deepStrictEqual(isAllocationFailure(new RangeError("invalid array length")), true);
  assert.deepStrictEqual(isAllocationFailure(new Error("SyntaxError in code")), false);
});

test("resourceManager: temporary capacity decrease does not permanently downgrade queued requests", async () => {
  const sem = new WeightedSemaphore(4);
  const release1 = await sem.acquire(4); // full capacity used
  assert.deepStrictEqual(sem.load, 4);

  // Queue a request for weight 2 while capacity is full
  let acquiredWeight2 = false;
  let release2: (() => void) | null = null;
  const p2 = sem.acquire(2).then((rel) => {
    acquiredWeight2 = true;
    release2 = rel;
  });

  // Temporarily shrink capacity to 1
  sem.setCapacity(1);

  // Restore capacity back to 4 before the job is admitted
  sem.setCapacity(4);

  // Release the first job
  release1();
  await p2;

  // The queued job must have acquired its original weight 2, not permanently downgraded to 1
  assert.deepStrictEqual(acquiredWeight2, true);
  assert.deepStrictEqual(sem.load, 2);

  // Clean up
  release2!();
  assert.deepStrictEqual(sem.load, 0);
});

test("resourceManager: explicit manual concurrency overrides Balanced ceiling and allows non-deadlocking nested runBatch", async () => {
  resetSettings();
  resetAdaptiveState();
  try {
    updateSettings((s) => {
      s.resourceMode = "balanced";
      s.resourceLimits.concurrency = 6;
    });
    invalidateResourcePolicy();

    const policy = getResourcePolicy();
    assert.deepStrictEqual(policy.lightCapacity, 6);

    const medImg = estimateJob({
      kind: "image",
      label: "photo.jpg",
      bytes: 12 * 1024 * 1024,
      pixels: 12_000_000,
    });
    assert.deepStrictEqual(medImg.workload, "medium");

    let active = 0;
    let peak = 0;
    await runBatch(
      [0, 1, 2, 3, 4, 5],
      async (n) => {
        await runScheduled({ kind: "image", label: `item-${n}`, bytes: 1024 }, async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 25));
          active--;
        });
      },
      6,
      { schedule: false },
    );
    assert.deepStrictEqual(peak, 6);
  } finally {
    resetSettings();
    resetAdaptiveState();
  }
});

test("workerBridge: dispatches across multi-worker pool concurrently and isolates slot failures", async () => {
  const g = globalThis as unknown as { Worker?: unknown };
  const origWorker = g.Worker;
  let spawned = 0;

  class MockWorker {
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onerror: ((ev: ErrorEvent) => void) | null = null;
    readonly index = ++spawned;

    postMessage(msg: { id: number; fail?: boolean }) {
      setTimeout(() => {
        if (msg.fail) {
          this.onmessage?.({
            data: { id: msg.id, ok: false, error: "boom" },
          } as MessageEvent);
        } else {
          const out = new Uint8Array([this.index]).buffer;
          this.onmessage?.({
            data: { id: msg.id, ok: true, buffer: out, width: 1, height: 1 },
          } as MessageEvent);
        }
      }, 25);
    }

    terminate() {
      /* noop */
    }
  }

  g.Worker = MockWorker;
  const run = createWorkerBridge(
    () => new (g.Worker as new () => Worker)(),
    "test-pool",
    {
      maxWorkers: 3,
      idleTimeoutMs: 0,
    },
  );

  try {
    const start = Date.now();
    const outcomes = await Promise.allSettled([
      run({ tag: 1 }, []),
      run({ tag: 2, fail: true }, []),
      run({ tag: 3 }, []),
      run({ tag: 4 }, []),
    ]);
    const elapsed = Date.now() - start;
    assert.deepStrictEqual(outcomes[0].status, "fulfilled");
    assert.deepStrictEqual(outcomes[1].status, "rejected");
    assert.deepStrictEqual(outcomes[2].status, "fulfilled");
    assert.deepStrictEqual(outcomes[3].status, "fulfilled");
    assert.deepStrictEqual(spawned, 3);
    assert.ok(elapsed < 120, `Expected pooled dispatch <120ms, got ${elapsed}ms`);
  } finally {
    run.terminateAll();
    g.Worker = origWorker;
  }
});
