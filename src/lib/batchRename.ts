/**
 * batchRename.ts — Safe pattern-based batch filename compiler with collision resolution.
 */

export type RenameCaseTransform = "none" | "lower" | "upper" | "kebab" | "snake";

export interface RenameContext {
  originalName: string;
  index: number; // 1-based sequence index
  width?: number;
  height?: number;
  size?: number;
  date?: Date;
  sha256Hex?: string;
  caseTransform?: RenameCaseTransform;
}

export interface RenamePreviewInput {
  originalName: string;
  size: number;
  width?: number;
  height?: number;
  sha256Hex?: string;
}

export interface RenamePreviewItem {
  originalName: string;
  renamed: string;
}

const WINDOWS_RESERVED_STEMS = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function splitStemExt(filename: string): { stem: string; ext: string } {
  const leaf = filename.split(/[/\\]/).pop() || "file";
  const dot = leaf.lastIndexOf(".");
  if (dot <= 0) return { stem: leaf, ext: "" };
  return { stem: leaf.slice(0, dot), ext: leaf.slice(dot + 1) };
}

function applyCaseTransform(str: string, mode: RenameCaseTransform = "none"): string {
  switch (mode) {
    case "lower":
      return str.toLowerCase();
    case "upper":
      return str.toUpperCase();
    case "kebab":
      return str.trim().toLowerCase().replace(/[\s_]+/g, "-").replace(/-+/g, "-");
    case "snake":
      return str.trim().toLowerCase().replace(/[\s-]+/g, "_").replace(/_+/g, "_");
    default:
      return str;
  }
}

export function sanitizeFilenameLeaf(raw: string): string {
  // Strip directory traversal & invalid filename characters
  let cleaned = raw
    .replace(/\.\.+/g, ".")
    .replace(/[/\\:\0*?"<>|]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  if (!cleaned) cleaned = "file";

  const { stem, ext } = splitStemExt(cleaned);
  const safeStem = WINDOWS_RESERVED_STEMS.test(stem) ? `${stem}_file` : stem;
  return ext ? `${safeStem}.${ext}` : safeStem;
}

/** Expand a single rename pattern into a sanitized filename. */
export function buildRenamedFilename(pattern: string, ctx: RenameContext): string {
  const { stem, ext } = splitStemExt(ctx.originalName);
  const date = ctx.date ?? new Date();
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const dateStr = `${yyyy}-${mm}-${dd}`;

  const effectivePattern = pattern.trim() || "{name}.{ext}";
  let out = effectivePattern
    .replace(/\{name\}/gi, stem)
    .replace(/\{ext\}/gi, ext || "bin")
    .replace(/\{w\}/gi, ctx.width ? String(ctx.width) : "0")
    .replace(/\{h\}/gi, ctx.height ? String(ctx.height) : "0")
    .replace(/\{size\}/gi, ctx.size !== undefined ? String(ctx.size) : "0")
    .replace(/\{date\}/gi, dateStr)
    .replace(/\{n(?::(\d+))?\}/gi, (_m, padStr) => {
      const pad = padStr ? Math.min(8, Math.max(1, Number(padStr))) : 1;
      return String(ctx.index).padStart(pad, "0");
    })
    .replace(/\{sha256(?::(\d+))?\}/gi, (_m, lenStr) => {
      const len = lenStr ? Math.min(64, Math.max(4, Number(lenStr))) : 8;
      return (ctx.sha256Hex || "0".repeat(64)).slice(0, len);
    })
    .replace(/\{rand(?::(\d+))?\}/gi, (_m, lenStr) => {
      const len = lenStr ? Math.min(16, Math.max(2, Number(lenStr))) : 6;
      const bytes = new Uint8Array(len);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => (b % 36).toString(36)).join("");
    });

  out = applyCaseTransform(out, ctx.caseTransform);
  return sanitizeFilenameLeaf(out);
}

/** Compute live collision-free preview names for a batch of files. */
export function previewBatchRename(
  items: RenamePreviewInput[],
  pattern: string,
  opts: { caseTransform?: RenameCaseTransform; startIndex?: number } = {},
): RenamePreviewItem[] {
  const start = opts.startIndex ?? 1;
  const seen = new Map<string, number>();

  return items.map((item, idx) => {
    const candidate = buildRenamedFilename(pattern, {
      originalName: item.originalName,
      index: start + idx,
      width: item.width,
      height: item.height,
      size: item.size,
      sha256Hex: item.sha256Hex,
      caseTransform: opts.caseTransform,
    });

    const lower = candidate.toLowerCase();
    const count = seen.get(lower) ?? 0;
    if (count === 0) {
      seen.set(lower, 1);
      return { originalName: item.originalName, renamed: candidate };
    }

    const { stem, ext } = splitStemExt(candidate);
    let n = count + 1;
    let unique = ext ? `${stem} (${n}).${ext}` : `${stem} (${n})`;
    while (seen.has(unique.toLowerCase())) {
      n++;
      unique = ext ? `${stem} (${n}).${ext}` : `${stem} (${n})`;
    }
    seen.set(lower, n);
    seen.set(unique.toLowerCase(), 1);
    return { originalName: item.originalName, renamed: unique };
  });
}
