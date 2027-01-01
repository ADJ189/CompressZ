import { test } from "node:test";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
test("tool landing: ToolCard and ToolGrid components exist and comply with CSS floor", async () => {
  const cardSvelte = await readFile(new URL("../src/components/ToolCard.svelte", import.meta.url), "utf-8");
  const gridSvelte = await readFile(new URL("../src/components/ToolGrid.svelte", import.meta.url), "utf-8");

  // Must not have transition: all
  assert.ok(!cardSvelte.includes("transition: all"), "ToolCard must never use transition: all");
  assert.ok(!gridSvelte.includes("transition: all"), "ToolGrid must never use transition: all");

  // Must respect prefers-reduced-motion
  assert.ok(
    cardSvelte.includes("prefers-reduced-motion: reduce"),
    "ToolCard must include prefers-reduced-motion: reduce rules"
  );

  // Must have focus-visible
  assert.ok(
    cardSvelte.includes(":focus-visible"),
    "ToolCard must include :focus-visible styling"
  );

  // Must have accessibility attributes
  assert.ok(cardSvelte.includes('role="button"'), 'ToolCard must have role="button"');
  assert.ok(cardSvelte.includes("tabindex="), "ToolCard must be keyboard focusable");
  assert.ok(gridSvelte.includes('role="list"'), 'ToolGrid must have role="list"');

  // Badge must sit inline beside the title inside the card body, never floating over the icon
  assert.ok(
    cardSvelte.includes("cz-tool-card-title-group") &&
      !cardSvelte.includes("top: -6px"),
    "ToolCard badge must be placed inline beside the title, not floating above the icon"
  );
});

test("tool landing: PdfSuite and Convert implement tool-first interactive landings", async () => {
  const pdfSuite = await readFile(new URL("../src/routes/PdfSuite.svelte", import.meta.url), "utf-8");
  const convert = await readFile(new URL("../src/routes/Convert.svelte", import.meta.url), "utf-8");

  // Both must import and mount ToolGrid
  assert.ok(pdfSuite.includes("ToolGrid"), "PdfSuite must import and render ToolGrid");
  assert.ok(convert.includes("ToolGrid"), "Convert must import and render ToolGrid");

  // Must have tool-first landing container
  assert.ok(pdfSuite.includes("cz-suite-landing"), "PdfSuite must have cz-suite-landing container");
  assert.ok(convert.includes("cz-convert-landing"), "Convert must have cz-convert-landing container");

  // Check that all essential PDF subtools are present in TOOLS definition
  const requiredPdfTools = [
    "split",
    "remove",
    "page-numbers",
    "nup",
    "metadata",
    "organize",
    "studio",
    "watermark",
    "crop",
    "forms",
    "security",
    "repair",
    "redact",
  ];
  for (const t of requiredPdfTools) {
    assert.ok(
      pdfSuite.includes(`id: "${t}"`),
      `PdfSuite must define tool with id "${t}"`
    );
  }

  // Check that all essential conversion groups are present
  assert.ok(convert.includes("DOC_CONVERT_TOOLS"), "Convert must define DOC_CONVERT_TOOLS");
  assert.ok(convert.includes("OFFICE_CONVERT_TOOLS"), "Convert must define OFFICE_CONVERT_TOOLS");
  assert.ok(convert.includes("MEDIA_CONVERT_TOOLS"), "Convert must define MEDIA_CONVERT_TOOLS");

  // Check that Convert pre-upload landing retains category selector, options bar, and drawer
  assert.ok(convert.includes("cz-cat-segmented"), "Convert pre-upload landing must retain cz-cat-segmented");
  assert.ok(convert.includes("cz-options-pill-bar"), "Convert pre-upload landing must retain cz-options-pill-bar");
  assert.ok(convert.includes("cz-advanced-drawer"), "Convert pre-upload landing must retain cz-advanced-drawer");
});

test("tool landing: ToolsMegaMenu aligns with plain-English naming", async () => {
  const [megaMenu, toolRegistry] = await Promise.all([
    readFile(new URL("../src/components/ToolsMegaMenu.svelte", import.meta.url), "utf-8"),
    readFile(new URL("../src/lib/toolRegistry.ts", import.meta.url), "utf-8"),
  ]);
  const combined = `${megaMenu}\n${toolRegistry}`;

  const plainEnglishNames = [
    "Edit & Annotate",
    "Fill & Sign",
    "Add Watermark",
    "Crop Pages",
    "Redact Content",
    "Password Protect",
    "Repair File",
    "Extract to Markdown",
  ];

  for (const name of plainEnglishNames) {
    assert.ok(
      combined.includes(`"${name}"`),
      `ToolsMegaMenu/toolRegistry must include plain-English name "${name}"`
    );
  }
});

test("tool landing: ActionPalette portals to viewport and escapes transformed dialog", async () => {
  const actionPalette = await readFile(new URL("../src/components/ActionPalette.svelte", import.meta.url), "utf-8");

  assert.ok(actionPalette.includes("use:portal"), "ActionPalette must portal itself outside transformed ancestors");
  assert.ok(actionPalette.includes("document.body.appendChild"), "Portal must append to document.body");
});

test("tool landing: ToolsDialog responsive grid and handwriting route verification", async () => {
  const [toolsDialog, toolRegistry, ocrSvelte] = await Promise.all([
    readFile(new URL("../src/app/ToolsDialog.svelte", import.meta.url), "utf-8"),
    readFile(new URL("../src/lib/toolRegistry.ts", import.meta.url), "utf-8"),
    readFile(new URL("../src/routes/Ocr.svelte", import.meta.url), "utf-8"),
  ]);
  const toolsText = `${toolsDialog}\n${toolRegistry}`;

  // Responsive grid
  assert.ok(
    toolsDialog.includes("min(100%"),
    "ToolsDialog must bound grid minimum by available width"
  );
  assert.ok(
    toolsDialog.includes("@media (max-width: 520px)"),
    "ToolsDialog must provide narrow mobile responsive rules"
  );

  // Handwriting route & bare route reset
  assert.ok(
    toolsText.includes('route: "compress/ocr?profile=handwriting"'),
    "ToolsDialog Handwriting Recognition must route to OCR with handwriting profile"
  );
  assert.ok(
    ocrSvelte.includes("applyQueryParams"),
    "Ocr.svelte must read query params and select handwriting profile on entry"
  );
  assert.ok(
    ocrSvelte.includes('profile: "printed"'),
    "Ocr.svelte must restore printed profile on bare route"
  );
  assert.ok(
    ocrSvelte.includes('outputKind: "pdf"'),
    "Ocr.svelte must restore PDF output on bare route entry"
  );
});

test("tool landing: bare OCR route restores printed profile and PDF output mode", async () => {
  const ocrSvelte = await readFile(new URL("../src/routes/Ocr.svelte", import.meta.url), "utf-8");

  // Check explicit query parameter handlers
  assert.ok(
    ocrSvelte.includes('prof === "handwriting" || prof === "trocr"'),
    "Ocr.svelte must recognize handwriting/trocr query params"
  );
  assert.ok(
    ocrSvelte.includes('prof === "printed" || prof === "tesseract"'),
    "Ocr.svelte must recognize printed/tesseract query params"
  );

  // Check bare route fallback logic resets profile to printed and outputKind to pdf
  assert.ok(
    ocrSvelte.includes('current.profile !== "printed"') && ocrSvelte.includes('outputKind: "pdf"'),
    "Ocr.svelte must reset profile to printed and restore outputKind to pdf on bare route"
  );
});

test("tool landing: HubHeader re-centers active chip after late font loads and chip resizes", async () => {
  const hubHeader = await readFile(new URL("../src/components/HubHeader.svelte", import.meta.url), "utf-8");

  assert.ok(
    hubHeader.includes('addEventListener?.("loadingdone"'),
    "HubHeader must listen for document.fonts loadingdone so async webfonts re-center the active chip"
  );
  assert.ok(
    hubHeader.includes('querySelectorAll<HTMLElement>(".cz-hub-tool-chip")') &&
      hubHeader.includes("ro.observe(chip)"),
    "HubHeader ResizeObserver must observe individual chips as well as the scroll container"
  );
});

test("tool landing: Archives & Vault tools are exposed in navigation, menus, and AppShell", async () => {
  const [appShell, nav, megaMenu, toolsDialog, toolRegistry] = await Promise.all([
    readFile(new URL("../src/app/AppShell.svelte", import.meta.url), "utf-8"),
    readFile(new URL("../src/app/Navigation.svelte", import.meta.url), "utf-8"),
    readFile(new URL("../src/components/ToolsMegaMenu.svelte", import.meta.url), "utf-8"),
    readFile(new URL("../src/app/ToolsDialog.svelte", import.meta.url), "utf-8"),
    readFile(new URL("../src/lib/toolRegistry.ts", import.meta.url), "utf-8"),
  ]);
  const menuCatalog = `${megaMenu}\n${toolsDialog}\n${toolRegistry}`;

  assert.ok(appShell.includes('activeRoute === "tools/archives"'), "AppShell must route tools/archives");
  assert.ok(appShell.includes('activeRoute === "tools/vault"'), "AppShell must route tools/vault");
  assert.ok(nav.includes('route: "tools/archives"'), "Navigation must expose Archives tab");
  assert.ok(menuCatalog.includes("Archives & Vault"), "ToolsMegaMenu must expose Archives & Vault category");
  assert.ok(menuCatalog.includes("Archives & 7-Zip") && menuCatalog.includes("Encrypted Vault"), "ToolsDialog must expose Archives & 7-Zip and Encrypted Vault");
});
