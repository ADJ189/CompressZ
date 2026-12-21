/**
 * engineLog.ts — Bounded, zero-PII in-memory activity log bus for CompressZ engines.
 *
 * Strictly in-memory (no localStorage persistence, never forwarded to Sentry).
 * Capped at 500 entries per scope and 2000 entries globally to keep RAM bounded.
 */

export type EngineLogLevel = "debug" | "info" | "warn" | "error";

export type EngineLogScope =
  | "ocr"
  | "pdf-markdown"
  | "images"
  | "pdf"
  | "video"
  | "audio"
  | "gif"
  | "convert"
  | "archives"
  | "vault"
  | "ai"
  | "cache"
  | "system";

export interface EngineLogEntry {
  id: number;
  ts: number;
  level: EngineLogLevel;
  scope: EngineLogScope;
  engine: string;
  fileId?: string;
  message: string;
}

const MAX_PER_SCOPE = 500;
const MAX_TOTAL = 2000;
const MAX_MSG_LEN = 300;

const LEVEL_RANK: Record<EngineLogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

let nextId = 1;
const entries: EngineLogEntry[] = [];
const listeners = new Set<(entry: EngineLogEntry | null) => void>();

function sanitizeMessage(raw: string): string {
  // Strip control characters except tab/space and bound length.
  let out = "";
  for (let i = 0; i < raw.length && out.length < MAX_MSG_LEN; i++) {
    const code = raw.charCodeAt(i);
    if (code === 10 || code === 13) out += " ";
    else if (code >= 32 && code !== 127) out += raw[i];
  }
  return out.trim();
}

function notify(entry: EngineLogEntry | null): void {
  for (const fn of listeners) {
    try {
      fn(entry);
    } catch {
      /* ignore subscriber errors */
    }
  }
}

export function appendEngineLog(
  input: Omit<EngineLogEntry, "id" | "ts">,
): EngineLogEntry {
  const message = sanitizeMessage(input.message);
  const entry: EngineLogEntry = {
    id: nextId++,
    ts: Date.now(),
    level: input.level,
    scope: input.scope,
    engine: input.engine.slice(0, 48),
    ...(input.fileId ? { fileId: input.fileId } : {}),
    message,
  };
  entries.push(entry);

  // Enforce per-scope cap
  let scopeCount = 0;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].scope === entry.scope) scopeCount++;
  }
  if (scopeCount > MAX_PER_SCOPE) {
    const idx = entries.findIndex((e) => e.scope === entry.scope);
    if (idx >= 0) entries.splice(idx, 1);
  }

  // Enforce global cap
  if (entries.length > MAX_TOTAL) {
    entries.splice(0, entries.length - MAX_TOTAL);
  }

  notify(entry);
  return entry;
}

export function getEngineLogs(filter?: {
  scope?: EngineLogScope;
  fileId?: string;
  minLevel?: EngineLogLevel;
}): EngineLogEntry[] {
  const minRank = filter?.minLevel ? LEVEL_RANK[filter.minLevel] : 0;
  return entries.filter((e) => {
    if (filter?.scope && e.scope !== filter.scope) return false;
    if (filter?.fileId && e.fileId !== filter.fileId) return false;
    if (LEVEL_RANK[e.level] < minRank) return false;
    return true;
  });
}

export function clearEngineLogs(scope?: EngineLogScope): void {
  if (!scope) {
    entries.length = 0;
  } else {
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].scope === scope) entries.splice(i, 1);
    }
  }
  notify(null);
}

export function formatEngineLogsText(list: readonly EngineLogEntry[]): string {
  return list
    .map((e) => {
      const time = new Date(e.ts).toISOString().slice(11, 23);
      return `[${time}] [${e.level.toUpperCase()}] [${e.scope}:${e.engine}] ${e.message}`;
    })
    .join("\n");
}

export function subscribeEngineLogs(
  fn: (entry: EngineLogEntry | null) => void,
): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
