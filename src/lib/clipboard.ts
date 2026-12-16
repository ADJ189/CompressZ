export type CopyTextResult =
  | { ok: true }
  | { ok: false; reason: "unavailable" | "failed" };

/**
 * Copy text to the system clipboard without touching DOM globals.
 * Safe to invoke in headless, SSR, and unit-test environments.
 */
export async function copyText(text: string): Promise<CopyTextResult> {
  if (
    typeof navigator === "undefined" ||
    !navigator.clipboard ||
    typeof navigator.clipboard.writeText !== "function"
  ) {
    return { ok: false, reason: "unavailable" };
  }
  try {
    await navigator.clipboard.writeText(text);
    return { ok: true };
  } catch {
    return { ok: false, reason: "failed" };
  }
}
