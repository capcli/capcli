import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { type EngineStoreHandle, FROZEN_LIMITS, type SqlScalar, createCapcliError } from "@capcli/protocol";
import type { BootPragmaSnapshot } from "./driver.types.js";
import type { DbSession } from "./sqlite-row.types.js";

interface DbPair {
  readonly rw: Database;
  readonly ro: Database;
}

const POOLS = new WeakMap<EngineStoreHandle, DbPair>();

const getPair = (store: EngineStoreHandle): DbPair => {
  const pair = POOLS.get(store);
  if (pair === undefined) throw createCapcliError("E_SCHEMA_DRIFT", "unregistered or closed store handle", "engine");
  return pair;
};

const toDbSession = (db: Database): DbSession => ({
  run: (sql, params = []) => ({ changes: db.run(sql, [...params]).changes }),
  exec: (sql) => db.exec(sql),
  get: <T>(sql: string, params: readonly SqlScalar[] = []): T | null => db.query<T, SqlScalar[]>(sql).get(...params),
  all: <T>(sql: string, params: readonly SqlScalar[] = []): readonly T[] => db.query<T, SqlScalar[]>(sql).all(...params),
});

export function withEngineDbAdapter<T>(store: EngineStoreHandle, mode: "ro" | "rw" | "immediate", fn: (db: DbSession) => T): T {
  const pair = getPair(store);
  if (mode === "ro") return fn(toDbSession(pair.ro));
  if (mode === "rw") return fn(toDbSession(pair.rw));
  return pair.rw.transaction(() => fn(toDbSession(pair.rw))).immediate();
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

export function readBootPragmasAdapter(store: EngineStoreHandle): BootPragmaSnapshot {
  return withEngineDbAdapter(store, "rw", (db) => {
    const jm = db.get<{ journal_mode: SqlScalar }>("PRAGMA journal_mode")?.journal_mode ?? null;
    const sync = db.get<{ synchronous: SqlScalar }>("PRAGMA synchronous")?.synchronous ?? null;
    const ver = db.get<{ user_version: SqlScalar }>("PRAGMA user_version")?.user_version ?? null;
    if (typeof jm !== "string" || typeof sync !== "number" || typeof ver !== "number") {
      throw createCapcliError("E_SCHEMA_DRIFT", "corrupt sqlite boot pragmas", "engine");
    }
    return { journalMode: jm, synchronous: sync, userVersion: ver };
  });
}

export function openEngineDbAdapter(dbPath: string): EngineStoreHandle {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const rw = new Database(dbPath, { create: true });
  rw.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  const ver = rw.query<{ user_version: SqlScalar }, []>("PRAGMA user_version").get();
  if (ver !== null && ver.user_version === 0) rw.exec(`PRAGMA user_version = ${FROZEN_LIMITS.DB_SCHEMA_VERSION};`);
  const ro = new Database(dbPath, { readonly: true });
  ro.exec("PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;");
  const handle: EngineStoreHandle = {
    dbPath,
    close: () => {
      const pair = POOLS.get(handle);
      if (pair === undefined) return;
      POOLS.delete(handle);
      pair.ro.close();
      pair.rw.close();
    },
  };
  POOLS.set(handle, { rw, ro });
  return handle;
}

export function vacuumIntoFileAdapter(store: EngineStoreHandle, destDir: string, filePath: string): void {
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  withEngineDbAdapter(store, "rw", (db) => db.exec(`VACUUM INTO '${filePath.replace(/'/g, "''")}'`));
}

export function stageVerifiedSnapshotCopyAdapter(snapshotPath: string, tmpPath: string): void {
  if (!existsSync(snapshotPath)) throw createCapcliError("E_CONTRACT_VIOLATION", `snapshot not found ${snapshotPath}`, "caller");
  const check = new Database(snapshotPath, { readonly: true });
  try {
    const row = check.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get();
    if (row === null || row.integrity_check !== "ok")
      throw createCapcliError("E_SCHEMA_DRIFT", "snapshot failed integrity_check", "caller");
  } finally {
    check.close();
  }
  copyFileSync(snapshotPath, tmpPath);
}

export function renameSnapshotFileAdapter(tmpPath: string, dbPath: string): void {
  renameSync(tmpPath, dbPath);
}

export function checkpointSqliteTruncateAdapter(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA wal_checkpoint(TRUNCATE);");
  } finally {
    db.close();
  }
}

export function readDbInstanceIdAdapter(dbPath: string): string {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.query<{ instance_id: string }, []>("SELECT instance_id FROM runtime_meta WHERE id = 1").get();
    if (row === null) throw createCapcliError("E_SCHEMA_DRIFT", "missing runtime_meta", "engine");
    return row.instance_id;
  } finally {
    db.close();
  }
}
