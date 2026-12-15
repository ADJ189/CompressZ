import { toast } from "../toast";

/**
 * Copy text to the system clipboard and display a confirmation toast only
 * after `navigator.clipboard.writeText()` resolves.
 */
export async function copyTextWithToast(
  text: string,
  successMessage: string,
): Promise<boolean> {
  if (
    typeof navigator === "undefined" ||
    !navigator.clipboard ||
    typeof navigator.clipboard.writeText !== "function"
  ) {
    toast("Clipboard API unavailable", "error");
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    toast(successMessage, "success");
    return true;
  } catch {
    toast("Failed to copy to clipboard", "error");
    return false;
  }
}
