export interface UniversalStagedItem {
  file: File;
  actionId?: string;
  sourceHub?: string;
  targetRoute?: string;
}

export interface StagedWritable {
  subscribe: (fn: (value: UniversalStagedItem | null) => void) => () => void;
  set: (value: UniversalStagedItem | null) => void;
  update: (
    fn: (current: UniversalStagedItem | null) => UniversalStagedItem | null,
  ) => void;
  get: () => UniversalStagedItem | null;
}

function matchesRoutePrefix(
  targetRoute: string | undefined,
  routePrefix: string,
): boolean {
  if (!targetRoute) return true;
  const normTarget = targetRoute.replace(/^\//, "").split("?")[0];
  const normPrefix = routePrefix.replace(/^\//, "").split("?")[0];
  return normTarget.startsWith(normPrefix) || normPrefix.startsWith(normTarget);
}

/**
 * Create a FIFO-queued staged-file store so multiple rapid selections before a
 * lazy route mounts are preserved in order rather than overwritten.
 */
export function createStagedFileQueue(
  baseStore: StagedWritable,
): {
  store: StagedWritable;
  consume: (routePrefix?: string) => UniversalStagedItem | null;
} {
  const queue: UniversalStagedItem[] = [];

  const store: StagedWritable = {
    subscribe: baseStore.subscribe,
    get: baseStore.get,
    set(item: UniversalStagedItem | null) {
      if (item === null) {
        queue.length = 0;
        baseStore.set(null);
        return;
      }
      queue.push(item);
      baseStore.set(item);
    },
    update(updater) {
      this.set(updater(baseStore.get()));
    },
  };

  function consume(routePrefix?: string): UniversalStagedItem | null {
    if (queue.length === 0) {
      if (baseStore.get() !== null) baseStore.set(null);
      return null;
    }
    const idx = routePrefix
      ? queue.findIndex((item) => matchesRoutePrefix(item.targetRoute, routePrefix))
      : 0;
    if (idx < 0) return null;
    const [consumed] = queue.splice(idx, 1);
    baseStore.set(queue[0] ?? null);
    return consumed;
  }

  return { store, consume };
}
