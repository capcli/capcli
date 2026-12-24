import type { Database } from "bun:sqlite";
import { dirname } from "node:path";
import {
  DiagCode,
  type EngineStoreHandle,
  type InstanceConfig,
  type RegistryJson,
  type SqlScalar,
  createCapcliError,
} from "@capcli/protocol";
import {
  type SqliteSession,
  assertSqliteFileShape,
  assertSqliteQuickCheck,
  ensureDirSync,
  guardSqlite,
  openSqliteDatabase,
  toSqliteSession,
  vacuumSqliteInto,
} from "@capcli/runtime";
import type { EngineRegistry } from "./driver.types.js";
import { parseEngineRegistryCore } from "./registry.core.js";
import { type VaultCache, createVaultCacheCore } from "./vault-policy.core.js";

/** Per-handle cache slots; zero module-global singletons (WeakMap keyed by handle lifetime). */
export interface EngineHandleCaches {
  readonly registry: Map<string, EngineRegistry>;
  config: InstanceConfig | null;
  registryJson: RegistryJson | null;
  readonly vaultCache: VaultCache;
  readonly viewSql: Map<string, string>;
  verifyActive: number;
}

const CACHES = new WeakMap<EngineStoreHandle, EngineHandleCaches>();

export function handleCaches(handle: EngineStoreHandle): EngineHandleCaches {
  let c = CACHES.get(handle);
  if (c === undefined) {
    c = {
      registry: new Map(),
      config: null,
      registryJson: null,
      vaultCache: createVaultCacheCore(),
      viewSql: new Map(),
      verifyActive: 0,
    };
    CACHES.set(handle, c);
  }
  return c;
}

const MAX_CONCURRENT_VERIFY = 2;

export function acquireVerifySlot(store: EngineStoreHandle): () => void {
  const caches = handleCaches(store);
  if (caches.verifyActive >= MAX_CONCURRENT_VERIFY) {
    throw createCapcliError({
      code: DiagCode.E_IO_RATE_LIMIT,
      remedy: "verify concurrency limit reached; retry shortly",
      culprit: "engine",
    });
  }
  caches.verifyActive += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (caches.verifyActive > 0) caches.verifyActive -= 1;
  };
}

interface DbPair {
  readonly rw: Database;
  readonly ro: Database;
}

const POOLS = new WeakMap<EngineStoreHandle, DbPair>();
const LAZY = new WeakMap<EngineStoreHandle, () => void>();

const getPair = (store: EngineStoreHandle): DbPair => {
  const pair = POOLS.get(store);
  if (pair !== undefined) return pair;
  const materialize = LAZY.get(store);
  if (materialize !== undefined) {
    LAZY.delete(store);
    try {
      materialize();
    } catch (err) {
      LAZY.set(store, materialize);
      throw err;
    }
    const opened = POOLS.get(store);
    if (opened !== undefined) return opened;
  }
  throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "unregistered or closed store handle", culprit: "engine" });
};

export function withEngineDb<T>(store: EngineStoreHandle, mode: "ro" | "rw" | "immediate", fn: (db: SqliteSession) => T): T {
  const pair = getPair(store);
  if (mode === "ro") return fn(toSqliteSession(pair.ro, store.dbPath));
  if (mode === "rw") return fn(toSqliteSession(pair.rw, store.dbPath));
  return guardSqlite(store.dbPath, () => pair.rw.transaction(() => fn(toSqliteSession(pair.rw, store.dbPath))).immediate());
}

export function inImmediateTxn<T>(store: EngineStoreHandle, fn: (db: SqliteSession) => T): T {
  return withEngineDb(store, "immediate", fn);
}

export function disableWalAutocheckpoint(store: EngineStoreHandle): void {
  withEngineDb(store, "rw", (db) => db.exec("PRAGMA wal_autocheckpoint = 0;"));
}

export function countRows(db: SqliteSession, sql: string, params: readonly SqlScalar[] = []): number {
  const row = db.get<{ cnt: number }>(sql, params);
  if (row === null)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `count query returned no row: ${sql}`, culprit: "engine" });
  return row.cnt;
}

export function bumpWriteSeq(db: SqliteSession): void {
  db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
}

export function activeRegistryJson(db: SqliteSession): string | null {
  const row = db.get<{ registry_json: string | null }>(
    "SELECT b.registry_json FROM runtime_meta m LEFT JOIN applied_bundles b ON b.bundle_sha256 = m.active_bundle_sha WHERE m.id = 1",
  );
  return row === null ? null : row.registry_json;
}

const makeHandle = (dbPath: string): EngineStoreHandle => ({
  dbPath,
  close() {
    closeHandle(this);
  },
});

const closeHandle = (handle: EngineStoreHandle): void => {
  LAZY.delete(handle);
  const pair = POOLS.get(handle);
  if (pair === undefined) return;
  POOLS.delete(handle);
  pair.ro.close();
  pair.rw.close();
};

export function attachEngineDbAdapter(handle: EngineStoreHandle, mustExist: boolean): void {
  const dbPath = handle.dbPath;
  assertSqliteFileShape(dbPath, {
    mustExist,
    missingRemedy: `workspace not initialized: no database at ${dbPath}; run capcli init`,
    missingNextCommand: "capcli init",
  });
  if (!mustExist) ensureDirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  let rw: Database | undefined;
  try {
    rw = openSqliteDatabase(dbPath, { create: !mustExist, pragmas: { foreignKeys: true, busyTimeoutMs: 500 } });
    const ro = openSqliteDatabase(dbPath, { readonly: true, pragmas: { busyTimeoutMs: 500, queryOnly: true } });
    POOLS.set(handle, { rw, ro });
  } catch (err) {
    try {
      rw?.close();
    } catch {
      void 0;
    }
    throw err;
  }
}

export function openEngineDbAdapter(dbPath: string, mustExist = false): EngineStoreHandle {
  const handle = makeHandle(dbPath);
  attachEngineDbAdapter(handle, mustExist);
  return handle;
}

export function materializeLazyDbAdapter(handle: EngineStoreHandle): void {
  getPair(handle);
}

export function lazyEngineDbHandleAdapter(dbPath: string, materialize: (handle: EngineStoreHandle) => void): EngineStoreHandle {
  const handle = makeHandle(dbPath);
  LAZY.set(handle, () => materialize(handle));
  return handle;
}

export function assertDbIntegrityAdapter(store: EngineStoreHandle): void {
  withEngineDb(store, "rw", (db) => assertSqliteQuickCheck(store.dbPath, db));
}

export function vacuumIntoFileAdapter(store: EngineStoreHandle, destDir: string, filePath: string): void {
  withEngineDb(store, "rw", (db) => vacuumSqliteInto(db, destDir, filePath));
}

const REGISTRY_CACHE_MAX = 4;

/** Single cached registry path: per-handle LRU keyed by bundle sha when known, else the raw registry json. */
export function cachedEngineRegistry(store: EngineStoreHandle, registryJson: string | null, key?: string | null): EngineRegistry | null {
  if (registryJson === null) return null;
  const cache = handleCaches(store).registry;
  const cacheKey = key ?? registryJson;
  const hit = cache.get(cacheKey);
  if (hit !== undefined) return hit;
  const parsed = parseEngineRegistryCore(registryJson);
  cache.set(cacheKey, parsed);
  for (const oldest of cache.keys()) if (cache.size > REGISTRY_CACHE_MAX) cache.delete(oldest);
  return parsed;
}
