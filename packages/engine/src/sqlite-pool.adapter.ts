import { Database } from "bun:sqlite";
import { dirname } from "node:path";
import { CapcliDomainError, DiagCode, type EngineStoreHandle, type SqlScalar, createCapcliError, decodeUtf8Lossy } from "@capcli/protocol";
import { closeSync, ensureDirSync, existsSync, nowMs, openSync, readSync, renamePathSync, statSync } from "@capcli/runtime";
import type { DbSession, EngineRegistry } from "./driver.types.js";
import { parseEngineRegistryCore as parseEngineRegistry } from "./registry.core.js";
import { type VaultCache, createVaultCacheCore } from "./vault-policy.core.js";

/** Per-handle cache slots; zero module-global singletons (WeakMap keyed by handle lifetime). */
export interface EngineHandleCaches {
  readonly registry: Map<string, EngineRegistry>;
  configLoaded: boolean;
  configValue: unknown;
  registryJsonLoaded: boolean;
  registryJsonValue: unknown;
  readonly vaultCache: VaultCache;
  readonly viewSql: Map<string, string>;
  verifySlot: { readonly holder: symbol | null };
}

const CACHES = new WeakMap<EngineStoreHandle, EngineHandleCaches>();

export function handleCaches(handle: EngineStoreHandle): EngineHandleCaches {
  let c = CACHES.get(handle);
  if (c === undefined) {
    c = {
      registry: new Map(),
      configLoaded: false,
      configValue: undefined,
      registryJsonLoaded: false,
      registryJsonValue: undefined,
      vaultCache: createVaultCacheCore(),
      viewSql: new Map(),
      verifySlot: { holder: null },
    };
    CACHES.set(handle, c);
  }
  return c;
}

interface DbPair {
  readonly rw: Database;
  readonly ro: Database;
}

const POOLS = new WeakMap<EngineStoreHandle, DbPair>();
const LAZY = new WeakMap<EngineStoreHandle, () => void>();

const mapSqliteErrorAdapter = (err: Error | null, dbPath: string): Error => {
  if (err === null) return createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `unreadable database ${dbPath}`, culprit: "engine" });
  if (err instanceof CapcliDomainError) return err;
  const msg = err.message;
  if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(msg))
    return createCapcliError({
      code: DiagCode.E_TXN_TIMEOUT,
      remedy: `database locked at ${dbPath}; retry after the writer finishes`,
      culprit: "engine",
    });
  if (/SQLITE_READONLY|readonly database|attempt to write a readonly/i.test(msg))
    return createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `database at ${dbPath} is read-only; fix file permissions or restore a writable copy`,
      culprit: "engine",
    });
  if (/SQLITE_CORRUPT|SQLITE_NOTADB|not a database|malformed|file is encrypted/i.test(msg))
    return createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `corrupt database at ${dbPath}: ${msg}; restore from backup or mirror`,
      culprit: "engine",
    });
  if (/duplicate column|already exists|no such table|no such column/i.test(msg))
    return createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `schema drift in database at ${dbPath}: ${msg}`, culprit: "engine" });
  if (/SQLITE_CANTOPEN|unable to open database/i.test(msg))
    return createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `cannot open database at ${dbPath}: ${msg}`, culprit: "engine" });
  return err;
};

const guardSqliteAdapter = <T>(dbPath: string, fn: () => T): T => {
  try {
    return fn();
  } catch (err) {
    throw mapSqliteErrorAdapter(err instanceof Error ? err : null, dbPath);
  }
};

const SQLITE_MAGIC = "SQLite format 3\0";

const assertDbFileShapeAdapter = (dbPath: string, mustExist: boolean): void => {
  const exists = existsSync(dbPath);
  if (!exists) {
    const wal = `${dbPath}-wal`;
    if (existsSync(wal) && statSync(wal).size > 0) {
      const quarantine = `${dbPath}.orphan-wal-${nowMs()}`;
      renamePathSync(wal, quarantine);
      if (existsSync(`${dbPath}-shm`)) renamePathSync(`${dbPath}-shm`, `${quarantine}-shm`);
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `orphan WAL without database at ${dbPath}; quarantined to ${quarantine}; restore the database file or run capcli init in a fresh workspace`,
        culprit: "engine",
      });
    }
    if (mustExist)
      throw createCapcliError({
        code: DiagCode.E_NEEDS_INPUT,
        remedy: `workspace not initialized: no database at ${dbPath}; run capcli init`,
        culprit: "caller",
        nextCommand: "capcli init",
      });
    return;
  }
  const size = statSync(dbPath).size;
  if (size === 0) {
    if (mustExist)
      throw createCapcliError({
        code: DiagCode.E_NEEDS_INPUT,
        remedy: `workspace not initialized: empty database at ${dbPath}; run capcli init`,
        culprit: "caller",
        nextCommand: "capcli init",
      });
    return;
  }
  const fd = openSync(dbPath, "r");
  try {
    const buf = new Uint8Array(16);
    const read = readSync(fd, buf, 0, 16, 0);
    if (read !== 16 || decodeUtf8Lossy(buf) !== SQLITE_MAGIC)
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `corrupt database at ${dbPath}: bad sqlite header; restore from backup or mirror`,
        culprit: "engine",
      });
  } finally {
    closeSync(fd);
  }
};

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

const toDbSession = (db: Database, dbPath: string): DbSession => ({
  run: (sql, params = []) => guardSqliteAdapter(dbPath, () => ({ changes: db.run(sql, [...params]).changes })),
  exec: (sql) => guardSqliteAdapter(dbPath, () => db.exec(sql)),
  get: <T>(sql: string, params: readonly SqlScalar[] = []): T | null =>
    guardSqliteAdapter(dbPath, () => db.query<T, SqlScalar[]>(sql).get(...params)),
  all: <T>(sql: string, params: readonly SqlScalar[] = []): readonly T[] =>
    guardSqliteAdapter(dbPath, () => db.query<T, SqlScalar[]>(sql).all(...params)),
});

export function withEngineDb<T>(store: EngineStoreHandle, mode: "ro" | "rw" | "immediate", fn: (db: DbSession) => T): T {
  const pair = getPair(store);
  if (mode === "ro") return fn(toDbSession(pair.ro, store.dbPath));
  if (mode === "rw") return fn(toDbSession(pair.rw, store.dbPath));
  return guardSqliteAdapter(store.dbPath, () => pair.rw.transaction(() => fn(toDbSession(pair.rw, store.dbPath))).immediate());
}

export function inImmediateTxn<T>(store: EngineStoreHandle, fn: (db: DbSession) => T): T {
  return withEngineDb(store, "immediate", fn);
}

export function disableWalAutocheckpoint(store: EngineStoreHandle): void {
  withEngineDb(store, "rw", (db) => db.exec("PRAGMA wal_autocheckpoint = 0;"));
}

export function countRows(db: DbSession, sql: string, params: readonly SqlScalar[] = []): number {
  const row = db.get<{ cnt: number }>(sql, params);
  if (row === null)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `count query returned no row: ${sql}`, culprit: "engine" });
  return row.cnt;
}

export function bumpWriteSeq(db: DbSession): void {
  db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
}

export function activeRegistryJson(db: DbSession): string | null {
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
  assertDbFileShapeAdapter(dbPath, mustExist);
  if (!mustExist) ensureDirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  let rw: Database | undefined;
  try {
    rw = guardSqliteAdapter(dbPath, () => new Database(dbPath, { create: !mustExist }));
    guardSqliteAdapter(dbPath, () => rw?.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 500;"));
    const ro = guardSqliteAdapter(dbPath, () => new Database(dbPath, { readonly: true }));
    guardSqliteAdapter(dbPath, () => ro.exec("PRAGMA busy_timeout = 500; PRAGMA query_only = ON;"));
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
  withEngineDb(store, "rw", (db) => {
    const rows = db.all<{ quick_check: string }>("PRAGMA quick_check");
    if (rows.length !== 1 || rows[0]?.quick_check !== "ok")
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `corrupt database at ${store.dbPath}: quick_check ${rows.map((r) => r.quick_check).join("; ")}; restore from backup or mirror`,
        culprit: "engine",
      });
  });
}

export function vacuumIntoFileAdapter(store: EngineStoreHandle, destDir: string, filePath: string): void {
  ensureDirSync(destDir, { recursive: true, mode: 0o700 });
  withEngineDb(store, "rw", (db) => db.exec(`VACUUM INTO '${filePath.replace(/'/g, "''")}'`));
}

const REGISTRY_CACHE_MAX = 4;

/** Per-handle LRU registry cache; `key` is the bundle sha when known, else the raw registry json. */
export function cachedEngineRegistryAdapter(store: EngineStoreHandle, key: string, load: () => EngineRegistry): EngineRegistry {
  const cache = handleCaches(store).registry;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const parsed = load();
  cache.set(key, parsed);
  for (const oldest of cache.keys()) if (cache.size > REGISTRY_CACHE_MAX) cache.delete(oldest);
  return parsed;
}

export function cachedEngineRegistryJsonAdapter(store: EngineStoreHandle, registryJson: string | null): EngineRegistry | null {
  if (registryJson === null) return null;
  return cachedEngineRegistryAdapter(store, registryJson, () => parseEngineRegistry(registryJson));
}
