/**
 * metadataPdf.test.ts — Unit tests for PDF metadata inspection and sanitization helpers.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  sanitizeMetadataString,
  formatPdfDate,
  parseMetadataKeywords,
  updatePdfMetadata,
  readPdfMetadata,
} from "../src/lib/pdfTools/metadataPdf.ts";
import { setPdfLibForTesting, resetPdfLibForTesting } from "../src/lib/pdfLibs.ts";

const pdfRef = (objectNumber: number) => ({ objectNumber, generationNumber: 0 });

function makePdfLibWrapper(
  load: (bytes: Uint8Array, opts?: { updateMetadata?: boolean }) => Promise<Record<string, unknown>>,
) {
  return {
    PDFName: { of: (name: string) => name },
    PDFDocument: { load },
  };
}

async function withMockPdfLib(mockLib: unknown, run: () => Promise<void>): Promise<void> {
  setPdfLibForTesting(mockLib);
  try {
    await run();
  } finally {
    resetPdfLibForTesting();
  }
}

function createInfoDocStub(hooks: {
  get?: (field: string) => unknown;
  set?: (field: string, value: unknown) => void;
  setModificationDate?: (d: Date) => void;
  extra?: Record<string, unknown>;
  save?: () => Promise<Uint8Array>;
}) {
  return {
    isEncrypted: false,
    getPageCount: () => 1,
    getPages: () => [],
    getTitle: () => hooks.get?.("Title") ?? "",
    getAuthor: () => hooks.get?.("Author") ?? "",
    getSubject: () => hooks.get?.("Subject") ?? "",
    getKeywords: () => hooks.get?.("Keywords"),
    getCreator: () => hooks.get?.("Creator") ?? "",
    getProducer: () => hooks.get?.("Producer") ?? "",
    getCreationDate: () => hooks.get?.("CreationDate"),
    getModificationDate: () => hooks.get?.("ModDate"),
    setTitle: (v: string) => hooks.set?.("Title", v),
    setAuthor: (v: string) => hooks.set?.("Author", v),
    setSubject: (v: string) => hooks.set?.("Subject", v),
    setKeywords: (v: string[]) => hooks.set?.("Keywords", v),
    setCreator: (v: string) => hooks.set?.("Creator", v),
    setProducer: (v: string) => hooks.set?.("Producer", v),
    setModificationDate: (d: Date) => hooks.setModificationDate?.(d),
    save: hooks.save ?? (async () => new Uint8Array([1, 2, 3])),
    ...hooks.extra,
  };
}

function assertDeletedFlags(deletedRefs: number[], expectedDeleted: number[], expectedKept: number[] = []): void {
  for (const id of expectedDeleted) {
    assert.deepStrictEqual(deletedRefs.includes(id), true, `Expected ref ${id} to be deleted`);
  }
  for (const id of expectedKept) {
    assert.deepStrictEqual(deletedRefs.includes(id), false, `Expected ref ${id} to be retained`);
  }
}

function createMockMetadataPdfLib(opts: {
  catalogEntries: Map<string, unknown>;
  pageEntries: Map<string, unknown>;
  indirectObjects: Map<number, unknown>;
  deletedRefs: number[];
  trailerInfo?: Record<string, unknown>;
  pageRef?: { objectNumber: number; generationNumber: number };
}) {
  return makePdfLibWrapper(async () => ({
    isEncrypted: false,
    getPageCount: () => 1,
    getPages: () => [
      {
        ...(opts.pageRef ? { ref: opts.pageRef } : {}),
        node: {
          get: (k: string) => opts.pageEntries.get(k),
          delete: (k: string) => opts.pageEntries.delete(k),
          entries: () => Array.from(opts.pageEntries.entries()),
        },
      },
    ],
    catalog: {
      get: (k: string) => opts.catalogEntries.get(k),
      delete: (k: string) => opts.catalogEntries.delete(k),
      entries: () => Array.from(opts.catalogEntries.entries()),
    },
    context: {
      trailerInfo: opts.trailerInfo ?? {},
      lookup: (ref: { objectNumber?: number }) =>
        typeof ref?.objectNumber === "number"
          ? opts.indirectObjects.get(ref.objectNumber)
          : undefined,
      delete: (ref: { objectNumber?: number }) => {
        if (typeof ref?.objectNumber === "number") {
          opts.deletedRefs.push(ref.objectNumber);
        }
      },
    },
    save: async () => new Uint8Array([1, 2, 3]),
  }));
}

test("metadata: sanitizeMetadataString strips unprintable and control codes", () => {
  assert.deepStrictEqual(sanitizeMetadataString("Clean Title"), "Clean Title");
  assert.deepStrictEqual(sanitizeMetadataString("  Spaces Around  "), "Spaces Around");
  // Null bytes and control codes
  assert.deepStrictEqual(sanitizeMetadataString("Hello\x00World\x08"), "HelloWorld");
  assert.deepStrictEqual(sanitizeMetadataString(undefined), "");
  assert.deepStrictEqual(sanitizeMetadataString(""), "");
});

test("metadata: formatPdfDate formats valid Dates and handles invalid dates", () => {
  const d = new Date("2026-05-15T10:30:00.000Z");
  assert.deepStrictEqual(formatPdfDate(d), "2026-05-15T10:30:00.000Z");

  assert.deepStrictEqual(formatPdfDate(undefined), undefined);
  assert.deepStrictEqual(formatPdfDate(new Date("invalid")), undefined);
});

test("metadata: stripAll deletes Info fields, dates, custom entries, and XMP Metadata stream", async () => {
  interface StoredMetaState {
    info: Record<string, string>;
    catalogHasMetadata: boolean;
    xmpDeletedFromContext: boolean;
    infoDeletedFromContext: boolean;
    updateMetadataArg?: boolean;
  }

  const initialState: StoredMetaState = {
    info: {
      Title: "Private Contract",
      Author: "Jane Doe",
      Subject: "NDA",
      Keywords: "secret, legal",
      Creator: "Word",
      Producer: "Acrobat",
      CreationDate: "2026-01-01T00:00:00.000Z",
      ModDate: "2026-02-01T00:00:00.000Z",
      CustomCompany: "Acme Corp",
    },
    catalogHasMetadata: true,
    xmpDeletedFromContext: false,
    infoDeletedFromContext: false,
  };

  const xmpRef = { objectNumber: 99, generationNumber: 0 };
  const infoRef = { objectNumber: 88, generationNumber: 0 };

  const mockLib = makePdfLibWrapper(async (bytes, opts) => {
    const st: StoredMetaState = JSON.parse(new TextDecoder().decode(bytes));
    st.updateMetadataArg = opts?.updateMetadata;
    const infoDict = {
      keys: () => Object.keys(st.info),
      delete: (k: string) => {
        delete st.info[k];
      },
    };
    return createInfoDocStub({
      get: (field) => {
        if (field === "CreationDate" || field === "ModDate") {
          return st.info[field] ? new Date(st.info[field]) : undefined;
        }
        return st.info[field];
      },
      set: (field, value) => {
        st.info[field] = Array.isArray(value) ? value.join(", ") : String(value);
      },
      setModificationDate: (d) => {
        st.info.ModDate = d.toISOString();
      },
      save: async () => new TextEncoder().encode(JSON.stringify(st)),
      extra: {
        catalog: {
          get: (k: string) => (k === "Metadata" && st.catalogHasMetadata ? xmpRef : undefined),
          delete: (k: string) => {
            if (k === "Metadata") st.catalogHasMetadata = false;
          },
        },
        context: {
          trailerInfo: Object.keys(st.info).length > 0 ? { Info: infoRef } : ({} as Record<string, unknown>),
          lookup: (ref: unknown) => (ref === infoRef ? infoDict : undefined),
          delete: (ref: unknown) => {
            if (ref === xmpRef) st.xmpDeletedFromContext = true;
            if (ref === infoRef) st.infoDeletedFromContext = true;
          },
        },
      },
    });
  });

  await withMockPdfLib(mockLib, async () => {
    const inputBytes = new TextEncoder().encode(JSON.stringify(initialState));
    const sanitizedBytes = await updatePdfMetadata(inputBytes, {}, true);
    const parsed: StoredMetaState = JSON.parse(new TextDecoder().decode(sanitizedBytes));

    assert.deepStrictEqual(parsed.updateMetadataArg, false);
    assert.deepStrictEqual(Object.keys(parsed.info), []);
    assert.deepStrictEqual(parsed.catalogHasMetadata, false);
    assert.deepStrictEqual(parsed.xmpDeletedFromContext, true);
    assert.deepStrictEqual(parsed.infoDeletedFromContext, true);

    const readBack = await readPdfMetadata(sanitizedBytes);
    for (const key of [
      "title",
      "author",
      "subject",
      "keywords",
      "creator",
      "producer",
      "creationDate",
      "modificationDate",
    ] as const) {
      assert.deepStrictEqual(readBack[key], undefined);
    }
  });
});

test("metadata: parseMetadataKeywords preserves multi-word comma-separated phrases across save and read", async () => {
  assert.deepStrictEqual(parseMetadataKeywords("annual report, Q4; tax filing"), [
    "annual report",
    "Q4",
    "tax filing",
  ]);
  assert.deepStrictEqual(parseMetadataKeywords("   "), []);

  let storedKeywords: string | undefined;
  const mockLib = makePdfLibWrapper(async () =>
    createInfoDocStub({
      get: (field) => (field === "Keywords" ? storedKeywords : ""),
      set: (field, value) => {
        // Replicate real pdf-lib setKeywords behavior (joins array entries with space)
        if (field === "Keywords" && Array.isArray(value)) {
          storedKeywords = value.join(" ");
        }
      },
    }),
  );

  await withMockPdfLib(mockLib, async () => {
    const saved = await updatePdfMetadata(new Uint8Array([1]), {
      keywords: parseMetadataKeywords("annual report, Q4"),
    });
    const reopened = await readPdfMetadata(saved);
    assert.deepStrictEqual(reopened.keywords, ["annual report", "Q4"]);
  });
});

test("metadata: stripAll deletes PieceInfo, LastModified, SpiderInfo, and nested private refs from catalog and pages", async () => {
  const deletedRefs: number[] = [];
  const catalogEntries = new Map<string, unknown>([
    ["Metadata", pdfRef(101)],
    ["PieceInfo", pdfRef(102)],
    ["LastModified", "D:20260101000000Z"],
    ["SpiderInfo", pdfRef(104)],
  ]);
  const pageEntries = new Map<string, unknown>([
    ["Metadata", pdfRef(201)],
    // Inline PieceInfo dictionary pointing to indirect app/private objects (Illustrator/InDesign pattern)
    ["PieceInfo", { entries: () => [["Illustrator", pdfRef(202)]] }],
    ["LastModified", "D:20260202123000Z"],
  ]);

  const indirectObjects = new Map<number, unknown>([
    [102, { entries: () => [["InDesign", { entries: () => [["Private", pdfRef(103)]] }]] }],
    [202, { entries: () => [["Private", pdfRef(203)]] }],
  ]);

  const mockLib = createMockMetadataPdfLib({
    catalogEntries,
    pageEntries,
    indirectObjects,
    deletedRefs,
  });

  await withMockPdfLib(mockLib, async () => {
    await updatePdfMetadata(new Uint8Array([1]), {}, true);
    for (const key of ["Metadata", "PieceInfo", "LastModified", "SpiderInfo"]) {
      assert.deepStrictEqual(catalogEntries.has(key), false);
    }
    for (const key of ["Metadata", "PieceInfo", "LastModified"]) {
      assert.deepStrictEqual(pageEntries.has(key), false);
    }
    assertDeletedFlags(deletedRefs, [101, 102, 103, 104, 201, 202, 203]);
  });
});

test("metadata: updatePdfMetadata loads with updateMetadata: false when editing and preserves untouched fields", async () => {
  let seenUpdateMetadata: boolean | undefined;
  let title = "Old Title";
  let producer = "Existing Producer";
  let modDateUpdated = false;

  const mockLib = makePdfLibWrapper(async (_bytes, opts) => {
    seenUpdateMetadata = opts?.updateMetadata;
    return createInfoDocStub({
      set: (field, value) => {
        if (field === "Title") title = String(value);
        if (field === "Producer") producer = String(value);
      },
      setModificationDate: () => {
        modDateUpdated = true;
      },
    });
  });

  await withMockPdfLib(mockLib, async () => {
    await updatePdfMetadata(new Uint8Array([1]), { title: "New Title" }, false);
    assert.deepStrictEqual(seenUpdateMetadata, false);
    assert.deepStrictEqual(title, "New Title");
    assert.deepStrictEqual(producer, "Existing Producer");
    assert.deepStrictEqual(modDateUpdated, true);
  });
});

test("metadata: stripAll preserves objects reached via PieceInfo/SpiderInfo if still used by retained pages", async () => {
  const deletedRefs: number[] = [];
  const sharedFontRef = pdfRef(301);
  const sharedImageRef = pdfRef(302);
  const exclusivePrivateRef = pdfRef(303);
  const pagePieceAppRef = pdfRef(304);
  const catalogSpiderRef = pdfRef(305);
  const pageRef = pdfRef(310);
  const catalogRef = pdfRef(311);

  const pageMap = new Map<string, unknown>([
    [
      "Resources",
      {
        entries: () => [
          ["Font", { entries: () => [["F1", sharedFontRef]] }],
          ["XObject", { entries: () => [["Im1", sharedImageRef]] }],
        ],
      },
    ],
    ["PieceInfo", { entries: () => [["Illustrator", pagePieceAppRef]] }],
  ]);

  const catalogMap = new Map<string, unknown>([
    ["Pages", { entries: () => [["Kids", { asArray: () => [pageRef] }]] }],
    ["SpiderInfo", catalogSpiderRef],
  ]);

  const indirectObjects = new Map<number, unknown>([
    [catalogRef.objectNumber, { entries: () => Array.from(catalogMap.entries()) }],
    [pageRef.objectNumber, { entries: () => Array.from(pageMap.entries()) }],
    [sharedFontRef.objectNumber, { entries: () => [["BaseFont", "Helvetica"]] }],
    [sharedImageRef.objectNumber, { dict: { entries: () => [["Subtype", "Image"]] } }],
    [exclusivePrivateRef.objectNumber, { entries: () => [["AppVersion", "27.0"]] }],
    [
      pagePieceAppRef.objectNumber,
      {
        entries: () => [
          ["Private", exclusivePrivateRef],
          ["SharedFont", sharedFontRef],
        ],
      },
    ],
    [
      catalogSpiderRef.objectNumber,
      {
        entries: () => [["SharedThumb", sharedImageRef]],
      },
    ],
  ]);

  const mockLib = createMockMetadataPdfLib({
    catalogEntries: catalogMap,
    pageEntries: pageMap,
    indirectObjects,
    deletedRefs,
    trailerInfo: { Root: catalogRef },
    pageRef,
  });

  await withMockPdfLib(mockLib, async () => {
    await updatePdfMetadata(new Uint8Array([1]), {}, true);
    assert.deepStrictEqual(pageMap.has("PieceInfo"), false);
    assert.deepStrictEqual(catalogMap.has("SpiderInfo"), false);

    // Exclusive private objects are deleted; shared page font & image objects remain intact
    assertDeletedFlags(
      deletedRefs,
      [exclusivePrivateRef.objectNumber, pagePieceAppRef.objectNumber, catalogSpiderRef.objectNumber],
      [sharedFontRef.objectNumber, sharedImageRef.objectNumber],
    );
  });
});
