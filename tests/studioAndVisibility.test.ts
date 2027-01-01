import { test } from "node:test";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { STUDIO_LABS_HUB_TOOLS, AI_OCR_HUB_TOOLS, ARCHIVE_HUB_TOOLS } from "../src/lib/studioHub.ts";

test("studioHub: all 8 Studio & Labs routes are exposed in STUDIO_LABS_HUB_TOOLS", () => {
  const ids = STUDIO_LABS_HUB_TOOLS.map((t) => t.id);
  for (const required of [
    "studio/image",
    "studio/batch",
    "tools/color",
    "ai/images",
    "image/exif",
    "tools/compare",
    "tools/barcodes",
    "tools/utilities",
    "compress/images",
  ]) {
    assert.ok(ids.includes(required), `STUDIO_LABS_HUB_TOOLS must expose ${required}`);
  }
});

test("studioHub: AI_OCR_HUB_TOOLS and ARCHIVE_HUB_TOOLS expose cross-route tools", () => {
  const aiIds = AI_OCR_HUB_TOOLS.map((t) => t.id);
  assert.ok(aiIds.includes("compress/ocr"));
  assert.ok(aiIds.includes("compress/ocr?profile=handwriting"));
  assert.ok(aiIds.includes("ai/images"));
  assert.ok(aiIds.includes("convert/pdf-markdown"));

  const archIds = ARCHIVE_HUB_TOOLS.map((t) => t.id);
  assert.ok(archIds.includes("tools/archives"));
  assert.ok(archIds.includes("tools/archives?mode=recover"));
  assert.ok(archIds.includes("tools/vault"));
  assert.ok(archIds.includes("tools/utilities?tab=hash"));
});

test("visibility: all 8 Studio & Labs routes mount StudioShell with STUDIO_LABS_HUB_TOOLS", async () => {
  const studioRoutes = [
    "../src/routes/ImageStudio.svelte",
    "../src/routes/LayoutLab.svelte",
    "../src/routes/ColorVectorLab.svelte",
    "../src/routes/AiVisionLab.svelte",
    "../src/routes/ExifEditor.svelte",
    "../src/routes/Compare.svelte",
    "../src/routes/Barcodes.svelte",
    "../src/routes/Utilities.svelte",
  ];
  for (const rel of studioRoutes) {
    const src = await readFile(new URL(rel, import.meta.url), "utf-8");
    assert.ok(src.includes("StudioShell"), `${rel} must use StudioShell`);
    assert.ok(
      /<StudioShell\b[\s\S]*?\btools=\{STUDIO_LABS_HUB_TOOLS\}/.test(src),
      `${rel} must pass tools={STUDIO_LABS_HUB_TOOLS} to StudioShell`,
    );
  }
});

test("visibility: StudioShell adheres to CSS floor (no transition: all, reduced-motion, focus-visible)", async () => {
  const shell = await readFile(new URL("../src/components/StudioShell.svelte", import.meta.url), "utf-8");
  assert.ok(!shell.includes("transition: all"), "StudioShell must never use transition: all");
  assert.ok(shell.includes("prefers-reduced-motion: reduce"), "StudioShell must respect reduced motion");
  assert.ok(shell.includes(":focus-visible"), "StudioShell must include :focus-visible styles");
  assert.ok(shell.includes("env(safe-area-inset-bottom"), "StudioShell mobile dock must respect safe-area insets");
});

test("visibility: ToolsDialog, Home, Ocr, and PdfSuite expose previously hidden categories and links", async () => {
  const [toolsDialog, home, toolRegistry, ocr, pdfSuite, colorLab, compare] = await Promise.all([
    readFile(new URL("../src/app/ToolsDialog.svelte", import.meta.url), "utf-8"),
    readFile(new URL("../src/routes/Home.svelte", import.meta.url), "utf-8"),
    readFile(new URL("../src/lib/toolRegistry.ts", import.meta.url), "utf-8"),
    readFile(new URL("../src/routes/Ocr.svelte", import.meta.url), "utf-8"),
    readFile(new URL("../src/routes/PdfSuite.svelte", import.meta.url), "utf-8"),
    readFile(new URL("../src/routes/ColorVectorLab.svelte", import.meta.url), "utf-8"),
    readFile(new URL("../src/routes/Compare.svelte", import.meta.url), "utf-8"),
  ]);

  const toolsCatalog = `${toolsDialog}\n${toolRegistry}`;
  assert.ok(toolsCatalog.includes('id: "studio"') && toolsCatalog.includes('title: "Studio & Labs"'), "ToolsDialog must have a dedicated Studio & Labs category");
  assert.ok(toolsCatalog.includes('route: "tools/compare?kind=pdf"'), "ToolsDialog must expose Compare PDFs");
  assert.ok(toolsCatalog.includes('route: "tools/archives?mode=recover"'), "ToolsDialog must expose PAR2 Verify & Repair");

  assert.ok(home.includes('{ id: "studio", label: "Studio & Labs" }'), "Home must expose Studio & Labs category pill");
  assert.ok((home + "\n" + toolRegistry).includes("JSON/CSV/YAML/XML"), "Home Utilities card must advertise Structured Data formatter & diff");

  assert.ok(ocr.includes("HubHeader") && ocr.includes("AI_OCR_HUB_TOOLS"), "Ocr must render AI_OCR_HUB_TOOLS HubHeader");
  assert.ok(pdfSuite.includes('id: "compare-pdf"') && pdfSuite.includes('route: "tools/compare?kind=pdf"'), "PdfSuite must expose Compare PDFs");
  assert.ok(pdfSuite.includes('sub === "sign"') && pdfSuite.includes('studioTool: "stamp"'), "PdfSuite /pdf/sign must select stamp tool");

  assert.ok(colorLab.includes('r === "tools/vector"') && colorLab.includes('activeTab = "tracer"'), "ColorVectorLab must open tracer tab on tools/vector");
  assert.ok(compare.includes("syncCompareKindFromUrl"), "Compare must sync ?kind=pdf query parameter");
  assert.deepStrictEqual(STUDIO_LABS_HUB_TOOLS.length, 9);
});

test("shortcuts: full-screen width chord requires Shift and no Alt+F hint remains", async () => {
  const files = [
    "../src/app/AppShell.svelte",
    "../src/app/Header.svelte",
    "../src/app/SettingsDialog.svelte",
    "../src/components/StudioShell.svelte",
    "../src/routes/Docs.svelte",
    "../README.md",
    "../CHANGELOG.md",
  ];
  const sources = await Promise.all(
    files.map((rel) => readFile(new URL(rel, import.meta.url), "utf-8")),
  );
  const appShell = sources[0];
  const handler = appShell.slice(appShell.indexOf("function handleWindowKeydown"));
  const chord = handler.slice(handler.indexOf("e.altKey &&"), handler.indexOf("workspaceWidth ="));
  assert.ok(chord.includes("e.shiftKey"), "Alt+F must not be the full-screen chord: the handler has to require Shift");
  for (let i = 0; i < files.length; i++) {
    assert.ok(
      !/Alt ?\+ ?F\b/.test(sources[i]),
      `${files[i]} must reference Alt+Shift+F, not plain Alt+F`,
    );
  }
});
