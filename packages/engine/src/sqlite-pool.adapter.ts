import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { type EngineStoreHandle, type SqlScalar, createCapcliError } from "@capcli/protocol";
import type { BootPragmaSnapshot } from "./driver.types.js";
import type { EngineRegistry } from "./engine-registry.types.js";
import type { DbSession } from "./sqlite-row.types.js";
import type { MigrationStepCore, SchemaStateCore } from "./store.types.js";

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
  rw.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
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

interface CheckpointRow {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

const assertCheckpointDone = (row: CheckpointRow | null, mode: string): void => {
  if (row === null) throw createCapcliError("E_MIRROR_IO", `wal_checkpoint(${mode}) returned no row`, "engine");
  if (row.busy !== 0) throw createCapcliError("E_MIRROR_IO", `wal_checkpoint(${mode}) busy`, "engine");
  if (row.log >= 0 && row.log !== row.checkpointed) {
    throw createCapcliError("E_MIRROR_IO", `wal_checkpoint(${mode}) checkpointed ${row.checkpointed} of ${row.log} frames`, "engine");
  }
};

export function checkpointSqliteTruncateAdapter(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    assertCheckpointDone(db.query<CheckpointRow, []>("PRAGMA wal_checkpoint(FULL)").get(), "FULL");
    assertCheckpointDone(db.query<CheckpointRow, []>("PRAGMA wal_checkpoint(TRUNCATE)").get(), "TRUNCATE");
  } finally {
    db.close();
  }
}

export function readSchemaStateAdapter(store: EngineStoreHandle): SchemaStateCore {
  return withEngineDbAdapter(store, "rw", (db) => {
    try {
      const ver = db.get<{ user_version: SqlScalar }>("PRAGMA user_version")?.user_version;
      if (typeof ver !== "number") throw createCapcliError("E_SCHEMA_DRIFT", "corrupt sqlite user_version", "engine");
      const tables = db.all<{ sql: string | null }>(
        "SELECT sql FROM sqlite_master WHERE type IN ('table','index') AND name != 'sqlite_sequence' AND name NOT LIKE 'idx\\_cell\\_%' ESCAPE '\\'",
      );
      const tableCount = db.get<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name != 'sqlite_sequence'",
      );
      return {
        userVersion: ver,
        tableCount: tableCount?.cnt ?? 0,
        schemaSql: tables.flatMap((r) => (r.sql === null ? [] : [r.sql])),
      };
    } catch (err) {
      if (err instanceof Error && err.name === "CapcliDomainError") throw err;
      throw createCapcliError(
        "E_SCHEMA_DRIFT",
        `unreadable database schema: ${err instanceof Error ? err.message : String(err)}`,
        "engine",
      );
    }
  });
}

export function applyBootPragmasAdapter(store: EngineStoreHandle): void {
  withEngineDbAdapter(store, "rw", (db) => db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;"));
}

export function applyMigrationStepAdapter(store: EngineStoreHandle, step: MigrationStepCore): void {
  const pair = getPair(store);
  pair.rw
    .transaction(() => {
      for (const stmt of step.statements) pair.rw.exec(stmt);
      for (const update of step.updates ?? []) pair.rw.run(update.sql, [...update.params]);
      pair.rw.exec(`PRAGMA user_version = ${step.toVersion};`);
    })
    .immediate();
}

export function applyFreshSchemaAdapter(store: EngineStoreHandle, statements: readonly string[], version: number): void {
  const pair = getPair(store);
  pair.rw
    .transaction(() => {
      for (const stmt of statements) pair.rw.exec(stmt);
      pair.rw.exec(`PRAGMA user_version = ${version};`);
    })
    .immediate();
}

export function vacuumDbFileIntoAdapter(dbPath: string, destPath: string): void {
  mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });
  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec(`VACUUM INTO '${destPath.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
}

export function verifyDbFileAdapter(dbPath: string): void {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
    if (rows.length !== 1 || rows[0]?.integrity_check !== "ok") {
      throw createCapcliError(
        "E_SCHEMA_DRIFT",
        `database failed integrity_check: ${rows.map((r) => r.integrity_check).join("; ")}`,
        "engine",
      );
    }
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
