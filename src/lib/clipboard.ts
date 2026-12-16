export type CopyTextResult =
  | { ok: true }
  | { ok: false; reason: "unavailable" | "failed" };

/**
 * Copy text to the system clipboard without touching DOM globals.
 * Safe to invoke in headless, SSR, and unit-test environments.
 */
export async function copyText(text: string): Promise<CopyTextResult> {
  let clip: Clipboard | undefined;
  try {
    if (typeof navigator === "undefined") {
      return { ok: false, reason: "unavailable" };
    }
    clip = navigator.clipboard;
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  if (!clip || typeof clip.writeText !== "function") {
    return { ok: false, reason: "unavailable" };
  }
  try {
    await clip.writeText(text);
    return { ok: true };
  } catch {
    return { ok: false, reason: "failed" };
  }
}
