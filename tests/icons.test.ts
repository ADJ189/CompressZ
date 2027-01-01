import { test } from "node:test";
import { readdir, readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { MAC_ICON_NAMES, isMacIconName } from "../src/lib/iconRegistry.ts";
import { HOME_TOOL_ENTRIES, TOOL_MENU_CATEGORIES } from "../src/lib/toolRegistry.ts";
import { STUDIO_LABS_HUB_TOOLS, AI_OCR_HUB_TOOLS } from "../src/lib/studioHub.ts";

async function collectSvelteFiles(dirUrl: URL): Promise<URL[]> {
  const results: URL[] = [];
  for (const entry of await readdir(dirUrl, { withFileTypes: true })) {
    const childUrl = new URL(entry.name + (entry.isDirectory() ? "/" : ""), dirUrl);
    if (entry.isDirectory()) {
      results.push(...(await collectSvelteFiles(childUrl)));
    } else if (entry.name.endsWith(".svelte")) {
      results.push(childUrl);
    }
  }
  return results;
}

test("icon registry: every MAC_ICON_NAMES entry is handled in MacIcon.svelte and has a squircle gradient", async () => {
  const macIconSrc = await readFile(new URL("../src/components/MacIcon.svelte", import.meta.url), "utf-8");
  const missingBranch: string[] = [];
  const missingGradient: string[] = [];

  for (const name of MAC_ICON_NAMES) {
    const branchRegex = new RegExp(`iconName\\s*===\\s*"${name.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}"`);
    if (!branchRegex.test(macIconSrc)) {
      missingBranch.push(name);
    }
    const gradRegex = new RegExp(`\\.cz-sq-${name.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}(?![a-z0-9-])`);
    if (!gradRegex.test(macIconSrc)) {
      missingGradient.push(name);
    }
  }

  assert.ok(
    missingBranch.length === 0,
    `Missing iconPaths branch in MacIcon.svelte for: ${missingBranch.join(", ")}`,
  );
  assert.ok(
    missingGradient.length === 0,
    `Missing .cz-sq-* gradient rule in MacIcon.svelte for: ${missingGradient.join(", ")}`,
  );
});

test("icon registry: all literal <MacIcon name=\"...\"> and FileDropzone icon=\"...\" resolve cleanly", async () => {
  const files = await collectSvelteFiles(new URL("../src/", import.meta.url));
  const invalidMacIcons: string[] = [];
  const invalidDropzoneIcons: string[] = [];

  for (const fileUrl of files) {
    const src = await readFile(fileUrl, "utf-8");
    const shortPath = fileUrl.pathname.split("/src/")[1] ?? fileUrl.pathname;

    const macRegex = /<MacIcon\b[^>]*\bname="([^"]+)"/g;
    let m: RegExpExecArray | null;
    while ((m = macRegex.exec(src)) !== null) {
      if (!isMacIconName(m[1])) {
        invalidMacIcons.push(`${shortPath}: "${m[1]}"`);
      }
    }

    const dzRegex = /<FileDropzone\b[\s\S]*?\/>/g;
    let dz: RegExpExecArray | null;
    while ((dz = dzRegex.exec(src)) !== null) {
      const iconAttr = /\bicon="([^"]+)"/.exec(dz[0]);
      if (iconAttr && !isMacIconName(iconAttr[1])) {
        invalidDropzoneIcons.push(`${shortPath}: "${iconAttr[1]}"`);
      }
    }
  }

  assert.ok(
    invalidMacIcons.length === 0,
    `Unknown <MacIcon name="..."> usages found:\n${invalidMacIcons.join("\n")}`,
  );
  assert.ok(
    invalidDropzoneIcons.length === 0,
    `FileDropzone icon="..." values must be registered MacIcon names:\n${invalidDropzoneIcons.join("\n")}`,
  );
});

test("icon registry: toolRegistry, studioHub, and Convert CATS icons are all valid", async () => {
  const invalid: string[] = [];

  for (const tool of HOME_TOOL_ENTRIES) {
    if (!isMacIconName(tool.iconName)) {
      invalid.push(`HOME_TOOL_ENTRIES[${tool.id}].iconName = "${tool.iconName}"`);
    }
  }
  for (const cat of TOOL_MENU_CATEGORIES) {
    if (!isMacIconName(cat.icon)) {
      invalid.push(`TOOL_MENU_CATEGORIES[${cat.title}].icon = "${cat.icon}"`);
    }
    for (const item of cat.items) {
      if (!isMacIconName(item.icon)) {
        invalid.push(`TOOL_MENU_CATEGORIES[${cat.title}].items[${item.name}].icon = "${item.icon}"`);
      }
    }
  }
  for (const item of STUDIO_LABS_HUB_TOOLS) {
    if (!isMacIconName(item.icon)) {
      invalid.push(`STUDIO_LABS_HUB_TOOLS[${item.id}].icon = "${item.icon}"`);
    }
  }
  for (const item of AI_OCR_HUB_TOOLS) {
    if (!isMacIconName(item.icon)) {
      invalid.push(`AI_OCR_HUB_TOOLS[${item.id}].icon = "${item.icon}"`);
    }
  }

  const convertSrc = await readFile(new URL("../src/routes/Convert.svelte", import.meta.url), "utf-8");
  const catsBlock = /const CATS[\s\S]*?^\s*};/m.exec(convertSrc)?.[0] ?? "";
  assert.ok(catsBlock.length > 0, "Could not locate CATS definition in Convert.svelte");
  const iconFieldRegex = /\bicon:\s*"([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = iconFieldRegex.exec(catsBlock)) !== null) {
    if (!isMacIconName(match[1])) {
      invalid.push(`Convert.svelte CATS icon = "${match[1]}"`);
    }
  }

  assert.ok(
    invalid.length === 0,
    `Invalid dynamic icon registry entries:\n${invalid.join("\n")}`,
  );
});

test("icon registry: FileDropzone renders MacIcon and Convert uses hard-drive icon", async () => {
  const dzSrc = await readFile(new URL("../src/components/FileDropzone.svelte", import.meta.url), "utf-8");
  assert.ok(dzSrc.includes("import MacIcon from"), "FileDropzone must import MacIcon");
  assert.ok(dzSrc.includes("<MacIcon"), "FileDropzone must render MacIcon for icon names");
  assert.ok(isMacIconName("hard-drive"), "hard-drive must be registered in MAC_ICON_NAMES");
});
