/**
 * engineWarmup.ts — Concurrent-safe reactive warmup progress tracker for lazy CDN/WASM engines.
 *
 * Maintains active warmups per engine so overlapping initializations never overwrite
 * or prematurely clear another engine's visible status inside ProgressStatus and ToolLoadingView.
 */

export interface EngineWarmupState {
  engine: string;
  label: string;
  progress: number | null; // 0..100 or null for indeterminate
}

const activeWarmups = new Map<string, EngineWarmupState>();
const listeners = new Set<(state: EngineWarmupState | null) => void>();

function currentWarmup(): EngineWarmupState | null {
  let latest: EngineWarmupState | null = null;
  for (const state of activeWarmups.values()) {
    latest = state;
  }
  return latest;
}

function notify(): void {
  const snapshot = currentWarmup();
  for (const fn of listeners) {
    try {
      fn(snapshot);
    } catch {
      /* ignore listener errors */
    }
  }
}

export function getEngineWarmup(): EngineWarmupState | null {
  return currentWarmup();
}

export function subscribeEngineWarmup(fn: (state: EngineWarmupState | null) => void): () => void {
  listeners.add(fn);
  try {
    fn(currentWarmup());
  } catch {
    /* ignore listener errors */
  }
  return () => {
    listeners.delete(fn);
  };
}

function clampPct(progress: number | null): number | null {
  if (progress === null) return null;
  return Math.max(0, Math.min(100, Math.round(progress)));
}

export function beginEngineWarmup(engine: string, label: string, progress: number | null = null): void {
  activeWarmups.delete(engine);
  activeWarmups.set(engine, { engine, label, progress: clampPct(progress) });
  notify();
}

export function updateEngineWarmup(engine: string, progress: number | null, label?: string): void {
  const existing = activeWarmups.get(engine);
  activeWarmups.delete(engine);
  activeWarmups.set(engine, {
    engine,
    label: label ?? existing?.label ?? `Loading ${engine}…`,
    progress: clampPct(progress),
  });
  notify();
}

export function endEngineWarmup(engine?: string): void {
  if (activeWarmups.size === 0) return;
  if (!engine) {
    activeWarmups.clear();
    notify();
    return;
  }
  if (activeWarmups.delete(engine)) {
    notify();
  }
}
