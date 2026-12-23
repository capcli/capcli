import { type BundleRow, DiagCode, type EngineStoreHandle, type RuntimeMetaRow, createCapcliError } from "@capcli/protocol";
import { countRows, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter.js";
import type { BundleSqlRow, RuntimeMetaSqlRow } from "./store.types.js";

export function readRuntimeMeta(store: EngineStoreHandle): RuntimeMetaRow {
  const row = withEngineDb(store, "ro", (db) => db.get<RuntimeMetaSqlRow>("SELECT * FROM runtime_meta WHERE id = 1"));
  if (row === null) throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "runtime_meta uninitialized", culprit: "engine" });
  return {
    id: 1,
    instance_id: row.instance_id,
    write_seq: row.write_seq,
    active_bundle_sha: row.active_bundle_sha,
    instance_config_json: row.instance_config_json,
    mirror_epoch: row.mirror_epoch,
    mirror_gen: row.mirror_gen,
    heartbeat_ts: row.heartbeat_ts,
  };
}
export function seedRuntimeMeta(store: EngineStoreHandle, instanceId: string, instanceConfigJson: string, nowMs: number): void {
  inImmediateTxn(store, (db) => {
    db.run(
      "INSERT OR IGNORE INTO runtime_meta (id, instance_id, write_seq, active_bundle_sha, instance_config_json, mirror_epoch, mirror_gen, heartbeat_ts) VALUES (1, ?, 0, NULL, ?, 0, 0, ?)",
      [instanceId, instanceConfigJson, nowMs],
    );
  });
}
export function readAppliedBundle(store: EngineStoreHandle, bundleSha: string): BundleRow | null {
  const row = withEngineDb(store, "ro", (db) => db.get<BundleSqlRow>("SELECT * FROM applied_bundles WHERE bundle_sha256 = ?", [bundleSha]));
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
export function setCutoverLocked(store: EngineStoreHandle, locked: boolean, nowMs: number): void {
  inImmediateTxn(store, (db) => {
    db.run("UPDATE runtime_meta SET cutover_locked = ?, heartbeat_ts = ?, write_seq = write_seq + 1 WHERE id = 1", [locked ? 1 : 0, nowMs]);
  });
}
export function assertRuntimeMetaSeeded(store: EngineStoreHandle): void {
  withEngineDb(store, "ro", (db) => countRows(db, "SELECT COUNT(*) AS cnt FROM runtime_meta WHERE id = 1"));
}
