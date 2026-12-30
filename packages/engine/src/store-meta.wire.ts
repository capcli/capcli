import {
  type BundleRow,
  DiagCode,
  type HashFn,
  type RuntimeMetaRow,
  type SqlScalar,
  assertBundleSha64,
  createCapcliError,
} from "@capcli/protocol";
import type { BootPragmaSnapshot } from "./driver.types.js";
import { errMessageCore } from "./fault.core.js";
import { assertMirrorNotFenced, assertMirrorSyncVerifiableSync } from "./store-policy.core.js";
import { buildCellIndexDdlCore } from "./store-schema.core.js";
import type { EngineStore, RuntimeMetaSqlRow, SchemaStateCore } from "./store.types.js";

export function readRuntimeMeta(store: EngineStore): RuntimeMetaRow {
  const row = store.txn.withDb("ro", (db) => db.get<RuntimeMetaSqlRow>("SELECT * FROM runtime_meta WHERE id = 1"));
  if (row === null) throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "runtime_meta uninitialized", culprit: "engine" });
  return {
    id: 1,
    instance_id: row.instance_id,
    write_seq: row.write_seq,
    commit_seq: row.commit_seq,
    active_bundle_sha: row.active_bundle_sha,
    verified_bundle_sha: row.verified_bundle_sha,
    instance_config_json: row.instance_config_json,
    mirror_epoch: row.mirror_epoch,
    mirror_gen: row.mirror_gen,
    heartbeat_ts: row.heartbeat_ts,
  };
}
export function recordVerifiedBundleSha(store: EngineStore, bundleSha: string): void {
  const sha = assertBundleSha64(bundleSha, "engine");
  store.txn.inImmediate((db) => {
    const res = db.run("UPDATE runtime_meta SET verified_bundle_sha = ? WHERE id = 1", [sha]);
    if (res.changes === 0)
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "runtime_meta uninitialized", culprit: "engine" });
  });
}
export function seedRuntimeMeta(store: EngineStore, instanceId: string, instanceConfigJson: string, nowMs: number): void {
  store.txn.inImmediate((db) => {
    const existing = db.get<{ instance_id: string; instance_config_json: string }>(
      "SELECT instance_id, instance_config_json FROM runtime_meta WHERE id = 1",
    );
    if (existing !== null) {
      if (existing.instance_id !== instanceId || existing.instance_config_json !== instanceConfigJson)
        throw createCapcliError({
          code: DiagCode.E_CAS_DRIFT,
          remedy: `runtime_meta already seeded for instance ${existing.instance_id}; refusing to re-seed as ${instanceId} with different config`,
          culprit: "caller",
        });
      return;
    }
    db.run(
      "INSERT INTO runtime_meta (id, instance_id, write_seq, active_bundle_sha, instance_config_json, mirror_epoch, mirror_gen, heartbeat_ts) VALUES (1, ?, 0, NULL, ?, 0, 0, ?)",
      [instanceId, instanceConfigJson, nowMs],
    );
  });
}
export function readAppliedBundle(store: EngineStore, bundleSha: string): BundleRow | null {
  const row = store.txn.withDb("ro", (db) => db.get<BundleRow>("SELECT * FROM applied_bundles WHERE bundle_sha256 = ?", [bundleSha]));
  return row === null
    ? null
    : {
        bundle_sha256: row.bundle_sha256,
        registry_json: row.registry_json,
        contracts_dts: row.contracts_dts,
        artifacts_zst: row.artifacts_zst,
        created_at: row.created_at,
      };
}
export function setCutoverLocked(store: EngineStore, locked: boolean, nowMs: number): void {
  assertMirrorSyncVerifiableSync(store);
  store.txn.inImmediate((db) => {
    db.run("UPDATE runtime_meta SET cutover_locked = ?, heartbeat_ts = ? WHERE id = 1", [locked ? 1 : 0, nowMs]);
    store.txn.bumpSeq(db, "meta");
  });
}
export function assertRuntimeMetaSeeded(store: EngineStore): void {
  const n = store.txn.withDb("ro", (db) => store.txn.countRows(db, "SELECT COUNT(*) AS cnt FROM runtime_meta WHERE id = 1"));
  if (n === 0)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "runtime_meta uninitialized; run capcli init", culprit: "engine" });
}

export function reconcileCellIndexes(
  store: EngineStore,
  cellId: string,
  indexes: readonly (string | readonly string[])[],
  sha256: HashFn,
  maxIndexes?: number,
): readonly string[] {
  const statements = buildCellIndexDdlCore(cellId, indexes, sha256, maxIndexes);
  execSqliteDdl(store, statements);
  return statements;
}

export function readBootPragmas(store: EngineStore): BootPragmaSnapshot {
  return store.txn.withDb("rw", (db) => {
    const jm = db.get<{ journal_mode: SqlScalar }>("PRAGMA journal_mode")?.journal_mode ?? null;
    const sync = db.get<{ synchronous: SqlScalar }>("PRAGMA synchronous")?.synchronous ?? null;
    const ver = db.get<{ user_version: SqlScalar }>("PRAGMA user_version")?.user_version ?? null;
    if (typeof jm !== "string" || typeof sync !== "number" || typeof ver !== "number") {
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt sqlite boot pragmas", culprit: "engine" });
    }
    return { journalMode: jm, synchronous: sync, userVersion: ver };
  });
}

export function readSchemaState(store: EngineStore): SchemaStateCore {
  return store.txn.withDb("rw", (db) => {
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
        remedy: `unreadable database schema: ${errMessageCore(err)}`,
        culprit: "engine",
      });
    }
  });
}

export function applyBootPragmas(store: EngineStore): void {
  store.txn.withDb("rw", (db) => db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;"));
}

export function applyFreshSchema(store: EngineStore, statements: readonly string[], version: number): void {
  store.txn.inImmediate((db) => {
    for (const stmt of statements) db.exec(stmt);
    db.exec(`PRAGMA user_version = ${version};`);
  });
}

export function touchHeartbeat(store: EngineStore, nowMs: number): void {
  assertMirrorNotFenced(store);
  store.txn.withDb("rw", (db) => db.run("UPDATE runtime_meta SET heartbeat_ts = ? WHERE id = 1 AND heartbeat_ts < ?", [nowMs, nowMs]));
}

export function clearHeartbeat(store: EngineStore): void {
  store.txn.withDb("rw", (db) => db.run("UPDATE runtime_meta SET heartbeat_ts = 0 WHERE id = 1"));
}

export function execSqliteDdl(store: EngineStore, statements: readonly string[]): void {
  assertMirrorSyncVerifiableSync(store);
  store.txn.inImmediate((db) => {
    for (const sql of statements) db.exec(sql);
    store.txn.bumpSeq(db, "meta");
  });
}
