import { test } from "node:test";
import assert from "node:assert/strict";
import { downloadBatch, MAX_ZIP_MEMORY_BUDGET, type BatchFileItem } from "../src/lib/batchDownload.ts";
import { readZip, estimateZipArchiveSize, exceedsZipLimit } from "../src/lib/zip.ts";

interface MockDownloadHarness {
  clickedCount: number;
  downloadedNames: string[];
  capturedBlobs: Blob[];
}

async function withMockDownload(
  fn: (harness: MockDownloadHarness) => Promise<void>,
) {
  const harness: MockDownloadHarness = {
    clickedCount: 0,
    downloadedNames: [],
    capturedBlobs: [],
  };

  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  const origDoc = (globalThis as any).document;

  try {
    URL.createObjectURL = (b: Blob) => {
      harness.capturedBlobs.push(b);
      return `blob:mock-${harness.capturedBlobs.length}`;
    };
    URL.revokeObjectURL = () => {};

    (globalThis as any).document = {
      createElement: (tag: string) => {
        if (tag === "a") {
          return {
            set href(_val: string) { /* mock */ },
            set download(val: string) {
              harness.downloadedNames.push(val);
            },
            click: () => {
              harness.clickedCount++;
            },
          };
        }
        return {};
      },
    };

    await fn(harness);
  } finally {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
    (globalThis as any).document = origDoc;
  }
}

test("batchDownload: single file downloads directly without zip", async () => {
  await withMockDownload(async (harness) => {
    const item: BatchFileItem = {
      name: "test.pdf",
      blob: new Blob(["sample content"], { type: "application/pdf" }),
    };

    await downloadBatch([item], "bundle.zip");

    assert.deepStrictEqual(harness.clickedCount, 1);
    assert.deepStrictEqual(harness.downloadedNames, ["test.pdf"]);
  });
});

test("batchDownload: multiple files package into single zip archive", async () => {
  await withMockDownload(async (harness) => {
    const items: BatchFileItem[] = [
      { name: "track1.mp3", blob: new Blob(["audio-1"], { type: "audio/mp3" }) },
      { name: "track2.mp3", blob: new Blob(["audio-2"], { type: "audio/mp3" }) },
    ];

    await downloadBatch(items, "audio-compressed.zip");

    assert.deepStrictEqual(harness.clickedCount, 1);
    assert.deepStrictEqual(harness.downloadedNames, ["audio-compressed.zip"]);
    assert.deepStrictEqual(harness.capturedBlobs.length, 1);

    // Verify zip contains both files
    const zipBuf = await harness.capturedBlobs[0].arrayBuffer();
    const extracted = await readZip(zipBuf);
    assert.deepStrictEqual(extracted.size, 2);
    assert.deepStrictEqual(extracted.has("track1.mp3"), true);
    assert.deepStrictEqual(extracted.has("track2.mp3"), true);
  });
});

test("batchDownload: oversized batch exceeding 4 GiB limit falls back to individual downloads", async () => {
  await withMockDownload(async (harness) => {
    // Create 2 mock blobs whose sizes sum to > 4 GiB (0xffffffff = 4,294,967,295 bytes)
    const blob1 = new Blob(["part1"]);
    Object.defineProperty(blob1, "size", { value: 2.5 * 1024 * 1024 * 1024 });

    const blob2 = new Blob(["part2"]);
    Object.defineProperty(blob2, "size", { value: 2.5 * 1024 * 1024 * 1024 });

    const items: BatchFileItem[] = [
      { name: "video1-compressed.mp4", blob: blob1 },
      { name: "video2-compressed.mp4", blob: blob2 },
    ];

    await downloadBatch(items, "video-compressed.zip");

    // Both files should have been clicked individually instead of creating an oversized zip
    assert.deepStrictEqual(harness.clickedCount, 2);
    assert.deepStrictEqual(harness.downloadedNames, ["video1-compressed.mp4", "video2-compressed.mp4"]);
  });
});

test("batchDownload: batch exceeding in-memory budget falls back to individual downloads", async () => {
  assert.deepStrictEqual(MAX_ZIP_MEMORY_BUDGET, 512 * 1024 * 1024);
  await withMockDownload(async (harness) => {
    // 2 files of 300 MiB each (total 600 MiB, passing 4 GiB zip limit but exceeding 512 MiB memory budget)
    const blob1 = new Blob(["part1"]);
    Object.defineProperty(blob1, "size", { value: 300 * 1024 * 1024 });

    const blob2 = new Blob(["part2"]);
    Object.defineProperty(blob2, "size", { value: 300 * 1024 * 1024 });

    const items: BatchFileItem[] = [
      { name: "movie-part1.mp4", blob: blob1 },
      { name: "movie-part2.mp4", blob: blob2 },
    ];

    await downloadBatch(items, "movies.zip");

    assert.deepStrictEqual(harness.clickedCount, 2);
    assert.deepStrictEqual(harness.downloadedNames, ["movie-part1.mp4", "movie-part2.mp4"]);
  });
});

test("batchDownload: entry overhead accounts for archives near 4 GiB threshold", () => {
  const fileCount = 100;
  const rawBytes = 0xffffffff - 5000;
  const perFileSize = Math.floor(rawBytes / fileCount);

  const items = Array.from({ length: fileCount }, (_, i) => ({
    name: `video_segment_${i}.mp4`,
    size: perFileSize,
  }));

  const estimated = estimateZipArchiveSize(items);
  assert.deepStrictEqual(estimated >= 0xffffffff, true);
  assert.deepStrictEqual(exceedsZipLimit(items), true);
});

test("batchDownload: 0xffff or more items fall back to individual downloads to prevent 16-bit entry overflow", async () => {
  await withMockDownload(async (harness) => {
    const dummyBlob = new Blob(["test"]);
    const items: BatchFileItem[] = Array.from({ length: 0xffff }, (_, i) => ({
      name: `item_${i}.txt`,
      blob: dummyBlob,
    }));

    await downloadBatch(items, "huge-batch.zip");
    assert.deepStrictEqual(harness.clickedCount, 0xffff);
  });
});
