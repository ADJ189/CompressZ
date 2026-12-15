import type { CubeLut, FilterStep } from "../filters/filterCatalog";

export type StudioCurveChannel = "master" | "red" | "green" | "blue";

export type StudioCurveState = Record<
  StudioCurveChannel,
  { shadows: number; mid: number; highlights: number }
>;

export interface StudioSnapshot {
  baseRgba: Uint8ClampedArray;
  workingRgba: Uint8ClampedArray;
  width: number;
  height: number;
  activeFilters: FilterStep[];
  lutInfo: CubeLut | null;
  lutStrength: number;
  curveState: StudioCurveState;
  rotateSteps: 0 | 1 | 2 | 3;
  flipH: boolean;
  flipV: boolean;
  shaderSource: string;
  shaderIntensity: number;
}

export interface UndoHistoryLimits {
  maxEntries?: number;
  maxBytes?: number;
}

export const DEFAULT_DESKTOP_UNDO_MAX_BYTES = 48 * 1024 * 1024;
export const DEFAULT_MOBILE_UNDO_MAX_BYTES = 24 * 1024 * 1024;
export const DEFAULT_UNDO_MAX_ENTRIES = 8;

export function cloneCurveState(c: StudioCurveState): StudioCurveState {
  return {
    master: { ...c.master },
    red: { ...c.red },
    green: { ...c.green },
    blue: { ...c.blue },
  };
}

/**
 * Estimates unique byte memory pinned by `stack`, counting shared backing
 * `ArrayBuffer`s only once so reused base/working buffers are not double-counted.
 */
export function estimateUndoBytes(stack: readonly StudioSnapshot[]): number {
  const seen = new Set<ArrayBufferLike>();
  let total = 0;
  for (const snap of stack) {
    if (!seen.has(snap.baseRgba.buffer)) {
      seen.add(snap.baseRgba.buffer);
      total += snap.baseRgba.byteLength;
    }
    if (!seen.has(snap.workingRgba.buffer)) {
      seen.add(snap.workingRgba.buffer);
      total += snap.workingRgba.byteLength;
    }
  }
  return total;
}

function sameBytesRef(a: Uint8ClampedArray | null | undefined, b: Uint8ClampedArray): boolean {
  return (
    Boolean(a) &&
    a!.buffer === b.buffer &&
    a!.byteOffset === b.byteOffset &&
    a!.byteLength === b.byteLength
  );
}

/**
 * Creates an immutable `StudioSnapshot`, reusing existing `Uint8ClampedArray`
 * references from the previous snapshot (or sharing `baseRgba` when `workingRgba`
 * is identical) so repeated edits do not duplicate unchanged multi-MB buffers.
 */
export function createStudioSnapshot(
  state: {
    baseRgba: Uint8ClampedArray;
    workingRgba: Uint8ClampedArray | null;
    width: number;
    height: number;
    activeFilters: readonly FilterStep[];
    lutInfo: CubeLut | null;
    lutStrength: number;
    curveState: StudioCurveState;
    rotateSteps: 0 | 1 | 2 | 3;
    flipH: boolean;
    flipV: boolean;
    shaderSource: string;
    shaderIntensity: number;
  },
  previous?: StudioSnapshot,
): StudioSnapshot {
  const baseRef =
    previous && sameBytesRef(previous.baseRgba, state.baseRgba)
      ? previous.baseRgba
      : state.baseRgba;

  const rawWorking = state.workingRgba ?? state.baseRgba;
  let workingRef: Uint8ClampedArray;
  if (sameBytesRef(baseRef, rawWorking)) {
    workingRef = baseRef;
  } else if (previous && sameBytesRef(previous.workingRgba, rawWorking)) {
    workingRef = previous.workingRgba;
  } else {
    workingRef = rawWorking;
  }

  return {
    baseRgba: baseRef,
    workingRgba: workingRef,
    width: state.width,
    height: state.height,
    activeFilters: state.activeFilters.map((f) => ({ ...f })),
    lutInfo: state.lutInfo,
    lutStrength: state.lutStrength,
    curveState: cloneCurveState(state.curveState),
    rotateSteps: state.rotateSteps,
    flipH: state.flipH,
    flipV: state.flipV,
    shaderSource: state.shaderSource,
    shaderIntensity: state.shaderIntensity,
  };
}

/**
 * Appends `snapshot` to `stack` and evicts the oldest snapshots until both
 * `maxEntries` and `maxBytes` are respected (always retaining at least the
 * newest snapshot when `maxEntries >= 1`).
 */
export function pushBoundedUndoSnapshot(
  stack: readonly StudioSnapshot[],
  snapshot: StudioSnapshot,
  limits: UndoHistoryLimits = {},
): StudioSnapshot[] {
  const maxEntries = Math.max(1, limits.maxEntries ?? DEFAULT_UNDO_MAX_ENTRIES);
  const maxBytes = Math.max(1, limits.maxBytes ?? DEFAULT_DESKTOP_UNDO_MAX_BYTES);

  const next = [...stack, snapshot];
  if (next.length > maxEntries) {
    next.splice(0, next.length - maxEntries);
  }
  while (next.length > 1 && estimateUndoBytes(next) > maxBytes) {
    next.shift();
  }
  return next;
}
