/**
 * engineWarmup.ts — Reactive warmup progress tracker for lazy CDN/WASM engines.
 *
 * Allows heavy loaders (FFmpeg.wasm, PDF.js, Tesseract, 7z-wasm, QPDF) to
 * surface real-time initialization stages inside ProgressStatus and ToolLoadingView.
 */

export interface EngineWarmupState {
  engine: string;
  label: string;
  progress: number | null; // 0..100 or null for indeterminate
}

let activeWarmup: EngineWarmupState | null = null;
const listeners = new Set<(state: EngineWarmupState | null) => void>();

function notify(): void {
  for (const fn of listeners) {
    try {
      fn(activeWarmup);
    } catch {
      /* ignore listener errors */
    }
  }
}

export function getEngineWarmup(): EngineWarmupState | null {
  return activeWarmup;
}

export function subscribeEngineWarmup(fn: (state: EngineWarmupState | null) => void): () => void {
  listeners.add(fn);
  fn(activeWarmup);
  return () => {
    listeners.delete(fn);
  };
}

export function beginEngineWarmup(engine: string, label: string, progress: number | null = null): void {
  activeWarmup = { engine, label, progress };
  notify();
}

export function updateEngineWarmup(engine: string, progress: number | null, label?: string): void {
  if (!activeWarmup || activeWarmup.engine !== engine) {
    activeWarmup = { engine, label: label ?? `Loading ${engine}…`, progress };
  } else {
    activeWarmup = {
      engine,
      label: label ?? activeWarmup.label,
      progress: progress === null ? null : Math.max(0, Math.min(100, progress)),
    };
  }
  notify();
}

export function endEngineWarmup(engine?: string): void {
  if (!activeWarmup) return;
  if (!engine || activeWarmup.engine === engine) {
    activeWarmup = null;
    notify();
  }
}
