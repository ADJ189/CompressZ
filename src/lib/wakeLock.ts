/**
 * wakeLock.ts — Safe Screen Wake Lock guard for long client-side jobs.
 *
 * Prevents mobile and laptop OS sleep mid-transcode/OCR/archive without
 * throwing if the browser blocks or lacks `navigator.wakeLock`.
 */

interface WakeLockSentinelLike {
  released?: boolean;
  release: () => Promise<void>;
}

export async function acquireWakeLock(): Promise<() => Promise<void>> {
  if (typeof navigator === "undefined") {
    return async () => {};
  }
  const wl = (navigator as Navigator & {
    wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinelLike> };
  }).wakeLock;

  if (!wl || typeof wl.request !== "function") {
    return async () => {};
  }

  let sentinel: WakeLockSentinelLike | null = null;
  try {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      return async () => {};
    }
    sentinel = await wl.request("screen");
  } catch {
    return async () => {};
  }

  let released = false;
  return async () => {
    if (released || !sentinel || sentinel.released) return;
    released = true;
    try {
      await sentinel.release();
    } catch {
      // Ignore release errors if page already unloaded or hidden
    }
  };
}
