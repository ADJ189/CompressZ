import { test } from "node:test";
import { assertEquals } from "./assert.ts";
import { copyText } from "../src/lib/clipboard.ts";

test("clipboard: copyText returns unavailable without throwing when navigator is undefined", async () => {
  const originalDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    Object.defineProperty(globalThis, "navigator", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    const res = await copyText("hello");
    assertEquals(res, { ok: false, reason: "unavailable" });
  } finally {
    if (originalDesc) {
      Object.defineProperty(globalThis, "navigator", originalDesc);
    }
  }
});

test("clipboard: copyText returns unavailable without throwing when navigator.clipboard is absent", async () => {
  const originalDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    Object.defineProperty(globalThis, "navigator", {
      value: {},
      configurable: true,
      writable: true,
    });
    const res = await copyText("hello");
    assertEquals(res, { ok: false, reason: "unavailable" });
  } finally {
    if (originalDesc) {
      Object.defineProperty(globalThis, "navigator", originalDesc);
    }
  }
});

test("clipboard: copyText returns failed when writeText rejects", async () => {
  const originalDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    Object.defineProperty(globalThis, "navigator", {
      value: {
        clipboard: {
          writeText: async () => {
            throw new Error("denied");
          },
        },
      },
      configurable: true,
      writable: true,
    });
    const res = await copyText("secret");
    assertEquals(res, { ok: false, reason: "failed" });
  } finally {
    if (originalDesc) {
      Object.defineProperty(globalThis, "navigator", originalDesc);
    }
  }
});

test("clipboard: copyText returns ok when writeText resolves", async () => {
  const originalDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let copied = "";
  try {
    Object.defineProperty(globalThis, "navigator", {
      value: {
        clipboard: {
          writeText: async (value: string) => {
            copied = value;
          },
        },
      },
      configurable: true,
      writable: true,
    });
    const res = await copyText("compressz");
    assertEquals(res, { ok: true });
    assertEquals(copied, "compressz");
  } finally {
    if (originalDesc) {
      Object.defineProperty(globalThis, "navigator", originalDesc);
    }
  }
});
