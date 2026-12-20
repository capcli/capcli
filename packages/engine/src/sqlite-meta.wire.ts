import {
  type BundleRow,
  type CellRepairResult,
  type EngineStoreHandle,
  type JcsObject,
  type RuntimeMetaRow,
  createCapcliError,
  isJcsObject,
  parseCellRef,
  parseJcs,
} from "@capcli/protocol";
import { sha256HexAdapter } from "./crypto.adapter";
import { safeParseTargetCellPartsCore } from "./dispatch-admission.core";
import type { CellStateUpgrade, FullCutoverCommitInput, PendingCellUpcastRow, PendingSignalUpcastRow } from "./driver.types";
import { bumpWriteSeq, countRows, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
import { decodeCellRow } from "./sqlite-row.core";
import type {
  BundleSqlRow,
  CellSqlRow,
  DbSession,
  IdSqlRow,
  RuntimeMetaSqlRow,
  SignalIdTargetSqlRow,
  StaleSignalSqlRow,
} from "./sqlite-row.types";
import { buildCellIndexDdlCore } from "./store.core";
import type { CellRow } from "./store.types";

export function readRuntimeMeta(store: EngineStoreHandle): RuntimeMetaRow {
  const row = withEngineDb(store, "ro", (db) => db.get<RuntimeMetaSqlRow>("SELECT * FROM runtime_meta WHERE id = 1"));
  if (row === null) throw createCapcliError("E_SCHEMA_DRIFT", "runtime_meta uninitialized", "engine");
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

export function readPendingUpcastCells(store: EngineStoreHandle): readonly PendingCellUpcastRow[] {
  return withEngineDb(store, "ro", (db) =>
    db.all<CellSqlRow>("SELECT * FROM cells WHERE deleted_at IS NULL").map((row) => {
      const d = decodeCellRow(row);
      return {
        cellType: d.cell_type,
        scopeKey: d.scope_key,
        partitionKey: d.partition_key,
        stateEpoch: d.state_epoch,
        schemaVer: d.schema_ver,
        jsonState: d.json_state,
      };
    }),
  );
}

export function readPendingUpcastSignals(store: EngineStoreHandle): readonly PendingSignalUpcastRow[] {
  return withEngineDb(store, "ro", (db) =>
    db
      .all<SignalIdTargetSqlRow>("SELECT id, target, schema_ver, payload_ref FROM signals WHERE status IN ('queued','leased')")
      .map((r) => ({
        signalId: r.id,
        target: r.target,
        schemaVer: r.schema_ver,
        payloadRef: r.payload_ref,
      })),
  );
}

function upcastCellsInTxn(db: DbSession, upgrades: readonly CellStateUpgrade[]): void {
  for (const u of upgrades) {
    const res = db.run(
      "UPDATE cells SET schema_ver = ?, json_state = ?, state_epoch = state_epoch + 1 WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND state_epoch = ? AND deleted_at IS NULL",
      [u.toSchemaVer, u.nextJsonState, u.cellType, u.scopeKey, u.partitionKey, u.expectedEpoch],
    );
    if (res.changes !== 1) throw createCapcliError("E_CAS_DRIFT", `cell upcast epoch drift ${u.cellType}:${u.partitionKey}`, "caller");
  }
}

function upcastSignalsInTxn(
  db: DbSession,
  upgrades: readonly { readonly signalId: string; readonly toSchemaVer: number; readonly nextPayloadRef: string }[],
): void {
  for (const s of upgrades) {
    const res = db.run(
      "UPDATE signals SET schema_ver = ?, payload_ref = ? WHERE id = ? AND schema_ver < ? AND status IN ('queued','leased')",
      [s.toSchemaVer, s.nextPayloadRef, s.signalId, s.toSchemaVer],
    );
    if (res.changes !== 1) throw createCapcliError("E_CAS_DRIFT", `signal upcast drift ${s.signalId}`, "caller");
  }
}

function expireStaleQueuedSignalsInTxn(db: DbSession): number {
  const queued = db.all<StaleSignalSqlRow>("SELECT id, target, schema_ver FROM signals WHERE status = 'queued'");
  const cellVer = new Map<string, number>(
    db
      .all<{ cell_type: string; schema_ver: number }>(
        "SELECT cell_type, MAX(schema_ver) AS schema_ver FROM cells WHERE deleted_at IS NULL GROUP BY cell_type",
      )
      .map((r) => [r.cell_type, r.schema_ver]),
  );
  let expired = 0;
  for (const sig of queued) {
    const { cellType: cellId } = safeParseTargetCellPartsCore(sig.target);
    const liveVer = cellId.length > 0 ? cellVer.get(cellId) : undefined;
    if (liveVer !== undefined && sig.schema_ver < liveVer) {
      expired += db.run("UPDATE signals SET status = 'expired' WHERE id = ? AND status = 'queued'", [sig.id]).changes;
    }
  }
  return expired;
}

function reconcileIndexesInTxn(db: DbSession, cellIndexes: Readonly<Record<string, readonly (string | readonly string[])[]>>): void {
  for (const cellId of Object.keys(cellIndexes).sort()) {
    const specs = cellIndexes[cellId];
    if (specs === undefined) continue;
    for (const sql of buildCellIndexDdlCore(cellId, specs, sha256HexAdapter)) db.exec(sql);
  }
}

export function commitCutoverFullAtomicRaw(store: EngineStoreHandle, input: FullCutoverCommitInput): void {
  inImmediateTxn(store, (db) => {
    const base =
      db.get<{ active_bundle_sha: string | null }>("SELECT active_bundle_sha FROM runtime_meta WHERE id = 1")?.active_bundle_sha ?? null;
    if (base !== input.expectedBaseSha)
      throw createCapcliError("E_CAS_DRIFT", `cutover base ${base ?? "none"} != ${input.expectedBaseSha ?? "none"}`, "caller");
    db.run(
      "INSERT OR IGNORE INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, ?, ?, ?)",
      [input.bundle.bundle_sha256, input.bundle.registry_json, input.bundle.contracts_dts, input.bundle.artifacts_zst, input.nowMs],
    );
    upcastCellsInTxn(db, input.cellUpgrades);
    upcastSignalsInTxn(db, input.signalUpgrades);
    reconcileIndexesInTxn(db, input.cellIndexes);
    expireStaleQueuedSignalsInTxn(db);
    if (input.approvePendingId !== undefined) {
      const res = db.run("UPDATE pending_applies SET status = 'approved' WHERE id = ? AND status = 'pending'", [input.approvePendingId]);
      if (res.changes !== 1)
        throw createCapcliError("E_CONTRACT_VIOLATION", `pending apply not pending ${input.approvePendingId}`, "caller");
    }
    db.run("UPDATE runtime_meta SET active_bundle_sha = ?, write_seq = write_seq + 1 WHERE id = 1", [input.bundle.bundle_sha256]);
  });
}

export function setCutoverLocked(store: EngineStoreHandle, locked: boolean, nowMs: number): void {
  inImmediateTxn(store, (db) => {
    db.run("UPDATE runtime_meta SET cutover_locked = ?, heartbeat_ts = ?, write_seq = write_seq + 1 WHERE id = 1", [locked ? 1 : 0, nowMs]);
  });
}

export function expireStaleSignals(store: EngineStoreHandle): number {
  return inImmediateTxn(store, (db) => {
    const expired = expireStaleQueuedSignalsInTxn(db);
    if (expired > 0) bumpWriteSeq(db);
    return expired;
  });
}

export function repairQuarantinedCellDb(
  store: EngineStoreHandle,
  scopeKey: string,
  cellTarget: string,
  dropPoison: boolean,
  registryCellModeOf: (cellId: string) => "stateless" | "singleton" | "partitioned" | undefined,
): CellRepairResult {
  const parsed = parseCellRef(cellTarget);
  const partitionKey = parsed.partitionKey ?? (registryCellModeOf(parsed.cellId) === "singleton" ? "_singleton" : undefined);
  if (partitionKey === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `repair target missing partition key ${cellTarget}`);
  return inImmediateTxn(store, (db) => {
    const res = db.run(
      "UPDATE cells SET status = 'active', paused_until = NULL WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND status = 'quarantined' AND deleted_at IS NULL",
      [parsed.cellId, scopeKey, partitionKey],
    );
    if (res.changes === 0)
      throw createCapcliError("E_CONTRACT_VIOLATION", `quarantined cell not found ${parsed.cellId}:${partitionKey}`, "caller");
    if (dropPoison) {
      const prefix = partitionKey === "_singleton" ? `${parsed.cellId}.` : `${parsed.cellId}:${partitionKey}.`;
      db.run("UPDATE signals SET status = 'cancelled' WHERE scope_key = ? AND status = 'dlq' AND target >= ? AND target < ?", [
        scopeKey,
        prefix,
        `${prefix}\u{10FFFF}`,
      ]);
    }
    return { cell_type: parsed.cellId, scope_key: scopeKey, partition_key: partitionKey, status: "active", dropped_poison: dropPoison };
  });
}

export function readCellJsonState(store: EngineStoreHandle, cellType: string, scopeKey: string, partitionKey: string): JcsObject | null {
  const row = withEngineDb(store, "ro", (db) =>
    db.get<Pick<CellSqlRow, "json_state">>(
      "SELECT json_state FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1",
      [cellType, scopeKey, partitionKey],
    ),
  );
  if (row === null) return null;
  const parsed = parseJcs(row.json_state);
  return isJcsObject(parsed) ? parsed : null;
}

export function readActiveCells(store: EngineStoreHandle, scopeKey: string): readonly CellRow[] {
  return withEngineDb(store, "ro", (db) => {
    const rows =
      scopeKey !== "*"
        ? db.all<CellSqlRow>("SELECT * FROM cells WHERE deleted_at IS NULL AND status = 'active' AND scope_key = ?", [scopeKey])
        : db.all<CellSqlRow>("SELECT * FROM cells WHERE deleted_at IS NULL AND status = 'active'");
    return rows.map(decodeCellRow);
  });
}

export function readCellIdRows(store: EngineStoreHandle, scopeKey: string): readonly IdSqlRow[] {
  return withEngineDb(store, "ro", (db) =>
    db.all<IdSqlRow>("SELECT DISTINCT cell_type AS id FROM cells WHERE deleted_at IS NULL AND scope_key = ? ORDER BY cell_type ASC", [
      scopeKey,
    ]),
  );
}

export function assertRuntimeMetaSeeded(store: EngineStoreHandle): void {
  withEngineDb(store, "ro", (db) => countRows(db, "SELECT COUNT(*) AS cnt FROM runtime_meta WHERE id = 1"));
}

export function execSqliteDdl(store: EngineStoreHandle, statements: readonly string[]): void {
  withEngineDb(store, "rw", (db) => {
    for (const sql of statements) db.exec(sql);
  });
}
