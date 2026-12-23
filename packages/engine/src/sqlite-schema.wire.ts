import type { EngineStoreHandle, SqlScalar } from "@capcli/protocol";
import { DiagCode, createCapcliError } from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import type { BootPragmaSnapshot } from "./driver.types.js";
import { inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter.js";
import { buildCellIndexDdlCore } from "./store-schema.core.js";
import type { MigrationStepCore, SchemaStateCore } from "./store.types.js";

export function reconcileCellIndexes(
  store: EngineStoreHandle,
  cellId: string,
  indexes: readonly (string | readonly string[])[],
  maxIndexes?: number,
): readonly string[] {
  const statements = buildCellIndexDdlCore(cellId, indexes, sha256Hex, maxIndexes);
  execSqliteDdl(store, statements);
  return statements;
}

export function readBootPragmasAdapter(store: EngineStoreHandle): BootPragmaSnapshot {
  return withEngineDb(store, "rw", (db) => {
    const jm = db.get<{ journal_mode: SqlScalar }>("PRAGMA journal_mode")?.journal_mode ?? null;
    const sync = db.get<{ synchronous: SqlScalar }>("PRAGMA synchronous")?.synchronous ?? null;
    const ver = db.get<{ user_version: SqlScalar }>("PRAGMA user_version")?.user_version ?? null;
    if (typeof jm !== "string" || typeof sync !== "number" || typeof ver !== "number") {
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt sqlite boot pragmas", culprit: "engine" });
    }
    return { journalMode: jm, synchronous: sync, userVersion: ver };
  });
}

export function readSchemaStateAdapter(store: EngineStoreHandle): SchemaStateCore {
  return withEngineDb(store, "rw", (db) => {
    try {
      const ver = db.get<{ user_version: SqlScalar }>("PRAGMA user_version")?.user_version;
      if (typeof ver !== "number")
        throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt sqlite user_version", culprit: "engine" });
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
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `unreadable database schema: ${err instanceof Error ? err.message : String(err)}`,
        culprit: "engine",
      });
    }
  });
}

export function applyBootPragmasAdapter(store: EngineStoreHandle): void {
  withEngineDb(store, "rw", (db) => db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;"));
}

export function applyMigrationStepAdapter(store: EngineStoreHandle, step: MigrationStepCore): void {
  inImmediateTxn(store, (db) => {
    for (const stmt of step.statements) db.exec(stmt);
    for (const update of step.updates ?? []) db.run(update.sql, [...update.params]);
    db.exec(`PRAGMA user_version = ${step.toVersion};`);
  });
}

export function applyFreshSchemaAdapter(store: EngineStoreHandle, statements: readonly string[], version: number): void {
  inImmediateTxn(store, (db) => {
    for (const stmt of statements) db.exec(stmt);
    db.exec(`PRAGMA user_version = ${version};`);
  });
}

export function touchHeartbeat(store: EngineStoreHandle, nowMs: number): void {
  withEngineDb(store, "rw", (db) => db.run("UPDATE runtime_meta SET heartbeat_ts = ? WHERE id = 1 AND heartbeat_ts < ?", [nowMs, nowMs]));
}

export function clearHeartbeat(store: EngineStoreHandle): void {
  withEngineDb(store, "rw", (db) => db.run("UPDATE runtime_meta SET heartbeat_ts = 0 WHERE id = 1"));
}

export function execSqliteDdl(store: EngineStoreHandle, statements: readonly string[]): void {
  withEngineDb(store, "rw", (db) => {
    for (const sql of statements) db.exec(sql);
  });
}
