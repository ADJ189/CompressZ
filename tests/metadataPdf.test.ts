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

  const mockLib = {
    PDFName: { of: (name: string) => name },
    PDFDocument: {
      load: async (bytes: Uint8Array, opts?: { updateMetadata?: boolean }) => {
        const st: StoredMetaState = JSON.parse(new TextDecoder().decode(bytes));
        st.updateMetadataArg = opts?.updateMetadata;
        const infoDict = {
          keys: () => Object.keys(st.info),
          delete: (k: string) => {
            delete st.info[k];
          },
        };
        return {
          isEncrypted: false,
          getPageCount: () => 1,
          getPages: () => [],
          getTitle: () => st.info.Title,
          getAuthor: () => st.info.Author,
          getSubject: () => st.info.Subject,
          getKeywords: () => st.info.Keywords,
          getCreator: () => st.info.Creator,
          getProducer: () => st.info.Producer,
          getCreationDate: () => (st.info.CreationDate ? new Date(st.info.CreationDate) : undefined),
          getModificationDate: () => (st.info.ModDate ? new Date(st.info.ModDate) : undefined),
          setTitle: (v: string) => { st.info.Title = v; },
          setAuthor: (v: string) => { st.info.Author = v; },
          setSubject: (v: string) => { st.info.Subject = v; },
          setKeywords: (v: string[]) => { st.info.Keywords = v.join(", "); },
          setCreator: (v: string) => { st.info.Creator = v; },
          setProducer: (v: string) => { st.info.Producer = v; },
          setModificationDate: (d: Date) => { st.info.ModDate = d.toISOString(); },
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
          save: async () => new TextEncoder().encode(JSON.stringify(st)),
        };
      },
    },
  };

  setPdfLibForTesting(mockLib);
  try {
    const inputBytes = new TextEncoder().encode(JSON.stringify(initialState));
    const sanitizedBytes = await updatePdfMetadata(inputBytes, {}, true);
    const parsed: StoredMetaState = JSON.parse(new TextDecoder().decode(sanitizedBytes));

    assert.deepStrictEqual(parsed.updateMetadataArg, false);
    assert.deepStrictEqual(Object.keys(parsed.info), []);
    assert.deepStrictEqual(parsed.catalogHasMetadata, false);
    assert.deepStrictEqual(parsed.xmpDeletedFromContext, true);
    assert.deepStrictEqual(parsed.infoDeletedFromContext, true);

    const readBack = await readPdfMetadata(sanitizedBytes);
    assert.deepStrictEqual(readBack.title, undefined);
    assert.deepStrictEqual(readBack.author, undefined);
    assert.deepStrictEqual(readBack.subject, undefined);
    assert.deepStrictEqual(readBack.keywords, undefined);
    assert.deepStrictEqual(readBack.creator, undefined);
    assert.deepStrictEqual(readBack.producer, undefined);
    assert.deepStrictEqual(readBack.creationDate, undefined);
    assert.deepStrictEqual(readBack.modificationDate, undefined);
  } finally {
    resetPdfLibForTesting();
  }
});

test("metadata: parseMetadataKeywords preserves multi-word comma-separated phrases across save and read", async () => {
  assert.deepStrictEqual(parseMetadataKeywords("annual report, Q4; tax filing"), [
    "annual report",
    "Q4",
    "tax filing",
  ]);
  assert.deepStrictEqual(parseMetadataKeywords("   "), []);

  let storedKeywords: string | undefined;
  const mockLib = {
    PDFName: { of: (name: string) => name },
    PDFDocument: {
      load: async () => ({
        isEncrypted: false,
        getPageCount: () => 1,
        getPages: () => [],
        getTitle: () => "",
        getAuthor: () => "",
        getSubject: () => "",
        getKeywords: () => storedKeywords,
        getCreator: () => "",
        getProducer: () => "",
        getCreationDate: () => undefined,
        getModificationDate: () => undefined,
        setTitle: () => {},
        setAuthor: () => {},
        setSubject: () => {},
        // Replicate real pdf-lib setKeywords behavior (joins array entries with space)
        setKeywords: (v: string[]) => {
          storedKeywords = v.join(" ");
        },
        setCreator: () => {},
        setProducer: () => {},
        setModificationDate: () => {},
        save: async () => new Uint8Array([1, 2, 3]),
      }),
    },
  };

  setPdfLibForTesting(mockLib);
  try {
    const saved = await updatePdfMetadata(new Uint8Array([1]), {
      keywords: parseMetadataKeywords("annual report, Q4"),
    });
    const reopened = await readPdfMetadata(saved);
    assert.deepStrictEqual(reopened.keywords, ["annual report", "Q4"]);
  } finally {
    resetPdfLibForTesting();
  }
});

test("metadata: stripAll deletes PieceInfo, LastModified, SpiderInfo, and nested private refs from catalog and pages", async () => {
  const deletedRefs: number[] = [];
  const catalogEntries = new Map<string, unknown>();
  const pageEntries = new Map<string, unknown>();

  const catalogXmpRef = { objectNumber: 101, generationNumber: 0 };
  const catalogPieceRef = { objectNumber: 102, generationNumber: 0 };
  const catalogPrivateRef = { objectNumber: 103, generationNumber: 0 };
  const catalogSpiderRef = { objectNumber: 104, generationNumber: 0 };
  const pageXmpRef = { objectNumber: 201, generationNumber: 0 };
  const pageAppRef = { objectNumber: 202, generationNumber: 0 };
  const pagePrivateRef = { objectNumber: 203, generationNumber: 0 };

  catalogEntries.set("Metadata", catalogXmpRef);
  catalogEntries.set("PieceInfo", catalogPieceRef);
  catalogEntries.set("LastModified", "D:20260101000000Z");
  catalogEntries.set("SpiderInfo", catalogSpiderRef);

  pageEntries.set("Metadata", pageXmpRef);
  // Inline PieceInfo dictionary pointing to indirect app/private objects (Illustrator/InDesign pattern)
  pageEntries.set("PieceInfo", {
    entries: () => [["Illustrator", pageAppRef]],
  });
  pageEntries.set("LastModified", "D:20260202123000Z");

  const indirectObjects = new Map<number, unknown>([
    [102, { entries: () => [["InDesign", { entries: () => [["Private", catalogPrivateRef]] }]] }],
    [202, { entries: () => [["Private", pagePrivateRef]] }],
  ]);

  const mockLib = {
    PDFName: { of: (name: string) => name },
    PDFDocument: {
      load: async () => ({
        isEncrypted: false,
        getPageCount: () => 1,
        getPages: () => [
          {
            node: {
              get: (k: string) => pageEntries.get(k),
              delete: (k: string) => pageEntries.delete(k),
            },
          },
        ],
        catalog: {
          get: (k: string) => catalogEntries.get(k),
          delete: (k: string) => catalogEntries.delete(k),
        },
        context: {
          trailerInfo: {},
          lookup: (ref: { objectNumber?: number }) =>
            typeof ref?.objectNumber === "number" ? indirectObjects.get(ref.objectNumber) : undefined,
          delete: (ref: { objectNumber?: number }) => {
            if (typeof ref?.objectNumber === "number") {
              deletedRefs.push(ref.objectNumber);
            }
          },
        },
        save: async () => new Uint8Array([1, 2, 3]),
      }),
    },
  };

  setPdfLibForTesting(mockLib);
  try {
    await updatePdfMetadata(new Uint8Array([1]), {}, true);
    assert.deepStrictEqual(catalogEntries.has("Metadata"), false);
    assert.deepStrictEqual(catalogEntries.has("PieceInfo"), false);
    assert.deepStrictEqual(catalogEntries.has("LastModified"), false);
    assert.deepStrictEqual(catalogEntries.has("SpiderInfo"), false);
    assert.deepStrictEqual(pageEntries.has("Metadata"), false);
    assert.deepStrictEqual(pageEntries.has("PieceInfo"), false);
    assert.deepStrictEqual(pageEntries.has("LastModified"), false);

    assert.deepStrictEqual(deletedRefs.includes(101), true);
    assert.deepStrictEqual(deletedRefs.includes(102), true);
    assert.deepStrictEqual(deletedRefs.includes(103), true);
    assert.deepStrictEqual(deletedRefs.includes(104), true);
    assert.deepStrictEqual(deletedRefs.includes(201), true);
    assert.deepStrictEqual(deletedRefs.includes(202), true);
    assert.deepStrictEqual(deletedRefs.includes(203), true);
  } finally {
    resetPdfLibForTesting();
  }
});

test("metadata: updatePdfMetadata loads with updateMetadata: false when editing and preserves untouched fields", async () => {
  let seenUpdateMetadata: boolean | undefined;
  let title = "Old Title";
  let producer = "Existing Producer";
  let modDateUpdated = false;

  const mockLib = {
    PDFName: { of: (name: string) => name },
    PDFDocument: {
      load: async (_bytes: Uint8Array, opts?: { updateMetadata?: boolean }) => {
        seenUpdateMetadata = opts?.updateMetadata;
        return {
          isEncrypted: false,
          getPageCount: () => 1,
          getPages: () => [],
          setTitle: (v: string) => {
            title = v;
          },
          setAuthor: () => {},
          setSubject: () => {},
          setKeywords: () => {},
          setCreator: () => {},
          setProducer: (v: string) => {
            producer = v;
          },
          setModificationDate: () => {
            modDateUpdated = true;
          },
          save: async () => new Uint8Array([1, 2, 3]),
        };
      },
    },
  };

  setPdfLibForTesting(mockLib);
  try {
    await updatePdfMetadata(new Uint8Array([1]), { title: "New Title" }, false);
    assert.deepStrictEqual(seenUpdateMetadata, false);
    assert.deepStrictEqual(title, "New Title");
    assert.deepStrictEqual(producer, "Existing Producer");
    assert.deepStrictEqual(modDateUpdated, true);
  } finally {
    resetPdfLibForTesting();
  }
});

test("metadata: stripAll preserves objects reached via PieceInfo/SpiderInfo if still used by retained pages", async () => {
  const deletedRefs: number[] = [];
  const sharedFontRef = { objectNumber: 301, generationNumber: 0 };
  const sharedImageRef = { objectNumber: 302, generationNumber: 0 };
  const exclusivePrivateRef = { objectNumber: 303, generationNumber: 0 };
  const pagePieceAppRef = { objectNumber: 304, generationNumber: 0 };
  const catalogSpiderRef = { objectNumber: 305, generationNumber: 0 };
  const pageRef = { objectNumber: 310, generationNumber: 0 };
  const catalogRef = { objectNumber: 311, generationNumber: 0 };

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

  const mockLib = {
    PDFName: { of: (name: string) => name },
    PDFDocument: {
      load: async () => ({
        isEncrypted: false,
        getPageCount: () => 1,
        getPages: () => [
          {
            ref: pageRef,
            node: {
              get: (k: string) => pageMap.get(k),
              delete: (k: string) => pageMap.delete(k),
              entries: () => Array.from(pageMap.entries()),
            },
          },
        ],
        catalog: {
          get: (k: string) => catalogMap.get(k),
          delete: (k: string) => catalogMap.delete(k),
          entries: () => Array.from(catalogMap.entries()),
        },
        context: {
          trailerInfo: { Root: catalogRef },
          lookup: (ref: { objectNumber?: number }) =>
            typeof ref?.objectNumber === "number" ? indirectObjects.get(ref.objectNumber) : undefined,
          delete: (ref: { objectNumber?: number }) => {
            if (typeof ref?.objectNumber === "number") {
              deletedRefs.push(ref.objectNumber);
            }
          },
        },
        save: async () => new Uint8Array([1, 2, 3]),
      }),
    },
  };

  setPdfLibForTesting(mockLib);
  try {
    await updatePdfMetadata(new Uint8Array([1]), {}, true);
    assert.deepStrictEqual(pageMap.has("PieceInfo"), false);
    assert.deepStrictEqual(catalogMap.has("SpiderInfo"), false);

    // Exclusive private objects are deleted
    assert.deepStrictEqual(deletedRefs.includes(exclusivePrivateRef.objectNumber), true);
    assert.deepStrictEqual(deletedRefs.includes(pagePieceAppRef.objectNumber), true);
    assert.deepStrictEqual(deletedRefs.includes(catalogSpiderRef.objectNumber), true);

    // Shared page font & image objects remain intact
    assert.deepStrictEqual(deletedRefs.includes(sharedFontRef.objectNumber), false);
    assert.deepStrictEqual(deletedRefs.includes(sharedImageRef.objectNumber), false);
  } finally {
    resetPdfLibForTesting();
  }
});
