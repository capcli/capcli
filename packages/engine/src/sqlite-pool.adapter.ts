import { Database } from "bun:sqlite";
import { closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { CapcliDomainError, type EngineStoreHandle, type SqlScalar, createCapcliError } from "@capcli/protocol";
import type { EngineRegistry } from "./engine-registry.types.js";
import type { DbSession } from "./sqlite-row.types.js";

interface DbPair {
  readonly rw: Database;
  readonly ro: Database;
}

const POOLS = new WeakMap<EngineStoreHandle, DbPair>();
const LAZY = new WeakMap<EngineStoreHandle, () => void>();

const mapSqliteErrorAdapter = (err: Error | null, dbPath: string): Error => {
  if (err === null) return createCapcliError("E_SCHEMA_DRIFT", `unreadable database ${dbPath}`, "engine");
  if (err instanceof CapcliDomainError) return err;
  const msg = err.message;
  if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(msg))
    return createCapcliError("E_TXN_TIMEOUT", `database locked at ${dbPath}; retry after the writer finishes`, "engine");
  if (/SQLITE_READONLY|readonly database|attempt to write a readonly/i.test(msg))
    return createCapcliError(
      "E_SCHEMA_DRIFT",
      `database at ${dbPath} is read-only; fix file permissions or restore a writable copy`,
      "engine",
    );
  if (/SQLITE_CORRUPT|SQLITE_NOTADB|not a database|malformed|file is encrypted/i.test(msg))
    return createCapcliError("E_SCHEMA_DRIFT", `corrupt database at ${dbPath}: ${msg}; restore from backup or mirror`, "engine");
  if (/duplicate column|already exists|no such table|no such column/i.test(msg))
    return createCapcliError("E_SCHEMA_DRIFT", `schema drift in database at ${dbPath}: ${msg}`, "engine");
  if (/SQLITE_CANTOPEN|unable to open database/i.test(msg))
    return createCapcliError("E_SCHEMA_DRIFT", `cannot open database at ${dbPath}: ${msg}`, "engine");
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
      const quarantine = `${dbPath}.orphan-wal-${Date.now()}`;
      renameSync(wal, quarantine);
      if (existsSync(`${dbPath}-shm`)) renameSync(`${dbPath}-shm`, `${quarantine}-shm`);
      throw createCapcliError(
        "E_SCHEMA_DRIFT",
        `orphan WAL without database at ${dbPath}; quarantined to ${quarantine}; restore the database file or run capcli init in a fresh workspace`,
        "engine",
      );
    }
    if (mustExist)
      throw createCapcliError(
        "E_NEEDS_INPUT",
        `workspace not initialized: no database at ${dbPath}; run capcli init`,
        "caller",
        undefined,
        undefined,
        "capcli init",
      );
    return;
  }
  const size = statSync(dbPath).size;
  if (size === 0) {
    if (mustExist)
      throw createCapcliError(
        "E_NEEDS_INPUT",
        `workspace not initialized: empty database at ${dbPath}; run capcli init`,
        "caller",
        undefined,
        undefined,
        "capcli init",
      );
    return;
  }
  const fd = openSync(dbPath, "r");
  try {
    const buf = new Uint8Array(16);
    const read = readSync(fd, buf, 0, 16, 0);
    if (read !== 16 || new TextDecoder().decode(buf) !== SQLITE_MAGIC)
      throw createCapcliError(
        "E_SCHEMA_DRIFT",
        `corrupt database at ${dbPath}: bad sqlite header; restore from backup or mirror`,
        "engine",
      );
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
  throw createCapcliError("E_SCHEMA_DRIFT", "unregistered or closed store handle", "engine");
};

const toDbSession = (db: Database, dbPath: string): DbSession => ({
  run: (sql, params = []) => guardSqliteAdapter(dbPath, () => ({ changes: db.run(sql, [...params]).changes })),
  exec: (sql) => guardSqliteAdapter(dbPath, () => db.exec(sql)),
  get: <T>(sql: string, params: readonly SqlScalar[] = []): T | null =>
    guardSqliteAdapter(dbPath, () => db.query<T, SqlScalar[]>(sql).get(...params)),
  all: <T>(sql: string, params: readonly SqlScalar[] = []): readonly T[] =>
    guardSqliteAdapter(dbPath, () => db.query<T, SqlScalar[]>(sql).all(...params)),
});

export function withEngineDbAdapter<T>(store: EngineStoreHandle, mode: "ro" | "rw" | "immediate", fn: (db: DbSession) => T): T {
  const pair = getPair(store);
  if (mode === "ro") return fn(toDbSession(pair.ro, store.dbPath));
  if (mode === "rw") return fn(toDbSession(pair.rw, store.dbPath));
  return guardSqliteAdapter(store.dbPath, () => pair.rw.transaction(() => fn(toDbSession(pair.rw, store.dbPath))).immediate());
}

export function inImmediateTxn<T>(store: EngineStoreHandle, fn: (db: DbSession) => T): T {
  return withEngineDbAdapter(store, "immediate", fn);
}

export function disableWalAutocheckpointAdapter(store: EngineStoreHandle): void {
  withEngineDbAdapter(store, "rw", (db) => db.exec("PRAGMA wal_autocheckpoint = 0;"));
}

export function countRows(db: DbSession, sql: string, params: readonly SqlScalar[] = []): number {
  const row = db.get<{ cnt: number }>(sql, params);
  if (row === null) throw createCapcliError("E_SCHEMA_DRIFT", `count query returned no row: ${sql}`, "engine");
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
  if (!mustExist) mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  let rw: Database | undefined;
  try {
    rw = guardSqliteAdapter(dbPath, () => new Database(dbPath, { create: !mustExist }));
    guardSqliteAdapter(dbPath, () => rw?.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;"));
    const ro = guardSqliteAdapter(dbPath, () => new Database(dbPath, { readonly: true }));
    guardSqliteAdapter(dbPath, () => ro.exec("PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;"));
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
  withEngineDbAdapter(store, "rw", (db) => {
    const rows = db.all<{ quick_check: string }>("PRAGMA quick_check");
    if (rows.length !== 1 || rows[0]?.quick_check !== "ok")
      throw createCapcliError(
        "E_SCHEMA_DRIFT",
        `corrupt database at ${store.dbPath}: quick_check ${rows.map((r) => r.quick_check).join("; ")}; restore from backup or mirror`,
        "engine",
      );
  });
}

export function vacuumIntoFileAdapter(store: EngineStoreHandle, destDir: string, filePath: string): void {
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  withEngineDbAdapter(store, "rw", (db) => db.exec(`VACUUM INTO '${filePath.replace(/'/g, "''")}'`));
}

const REGISTRY_CACHE_MAX = 4;
const registryCache = new Map<string, EngineRegistry>();

export function cachedEngineRegistryAdapter(bundleSha: string, load: () => EngineRegistry): EngineRegistry {
  const hit = registryCache.get(bundleSha);
  if (hit !== undefined) return hit;
  const parsed = load();
  registryCache.set(bundleSha, parsed);
  for (const oldest of registryCache.keys()) if (registryCache.size > REGISTRY_CACHE_MAX) registryCache.delete(oldest);
  return parsed;
}
