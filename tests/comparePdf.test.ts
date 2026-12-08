import { assert, assertEquals } from "./assert.ts";
import { diffPdfTextStrings } from "../src/lib/pdfTools/comparePdf.ts";

Deno.test("comparePdf: diffPdfTextStrings detects unchanged, removed, and added lines", async () => {
  const diff = await diffPdfTextStrings(
    "Contract v1\nSection A: $100\nFooter",
    "Contract v1\nSection A: $150\nSection B: Added\nFooter",
  );
  assert(diff.some((l) => l.kind === "eq" && l.text === "Contract v1"));
  assert(diff.some((l) => l.kind === "del" && l.text.includes("$100")));
  assert(diff.some((l) => l.kind === "add" && l.text.includes("$150")));
  assert(diff.some((l) => l.kind === "add" && l.text.includes("Section B: Added")));
  assertEquals(diff.filter((l) => l.kind === "eq").length, 2);
});
