import { DiagCode, type EngineStoreHandle, createCapcliError } from "@capcli/protocol";

const MAX_CONCURRENT_VERIFY = 2;

/** Per-handle cache slots; zero module-global singletons (WeakMap keyed by handle lifetime). */
interface SurfaceHandleCaches {
  readonly viewSql: Map<string, string>;
  verifyActive: number;
}

const CACHES = new WeakMap<EngineStoreHandle, SurfaceHandleCaches>();

function cachesOf(handle: EngineStoreHandle): SurfaceHandleCaches {
  let c = CACHES.get(handle);
  if (c === undefined) {
    c = { viewSql: new Map(), verifyActive: 0 };
    CACHES.set(handle, c);
  }
  return c;
}

export function viewSqlCacheOf(store: EngineStoreHandle): Map<string, string> {
  return cachesOf(store).viewSql;
}

export function acquireVerifySlot(store: EngineStoreHandle): () => void {
  const slot = cachesOf(store);
  if (slot.verifyActive >= MAX_CONCURRENT_VERIFY) {
    throw createCapcliError({
      code: DiagCode.E_IO_RATE_LIMIT,
      remedy: "verify concurrency limit reached; retry shortly",
      culprit: "engine",
    });
  }
  slot.verifyActive += 1;
  return () => {
    if (slot.verifyActive > 0) slot.verifyActive -= 1;
  };
}
