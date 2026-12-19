import { Database } from "bun:sqlite";
import {
  type BundleRow,
  type CellRepairResult,
  type EngineStoreHandle,
  type JcsObject,
  type LiveCellSummary,
  type PendingApplyRow,
  type PendingApplyStatus,
  type PermitGrantResult,
  type PermitSummary,
  type RuntimeMetaRow,
  createCapcliError,
  parseCellRef,
} from "@capcli/protocol";
import { parseJcs } from "@capcli/sdk";
import { isJcsObject } from "@capcli/sdk";
import { sha256HexAdapter } from "./crypto.adapter";
import type { CellStateUpgrade, FullCutoverCommitInput, PendingCellUpcastRow, PendingSignalUpcastRow } from "./driver.types";
import { bumpWriteSeq, countRows, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
import {
  type CellSqlRow,
  type IdSqlRow,
  type PendingApplySqlRow,
  type PermitSqlRow,
  decodeCellRow,
  decodePendingApplyRow,
  decodePermitRow,
} from "./sqlite-row.core";
import type { CellRow, PermitRow } from "./store.types";
import { buildCellIndexDdlCore, buildCoreSchemaDdlCore, buildJournalIndexDdlCore } from "./store.core";

export function readRuntimeMetaAdapter(store: EngineStoreHandle): RuntimeMetaRow {
  const row = withEngineDb(store, "ro", (db) => db.query<RuntimeMetaSqlRow, []>("SELECT * FROM runtime_meta WHERE id = 1").get());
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
interface RuntimeMetaSqlRow {
  readonly id: number;
  readonly instance_id: string;
  readonly write_seq: number;
  readonly active_bundle_sha: string | null;
  readonly instance_config_json: string;
  readonly mirror_epoch: number;
  readonly mirror_gen: number;
  readonly heartbeat_ts: number;
}

export function seedRuntimeMetaAdapter(store: EngineStoreHandle, instanceId: string, instanceConfigJson: string, nowMs: number): void {
  inImmediateTxn(store, (db) => {
    db.run(
      "INSERT OR IGNORE INTO runtime_meta (id, instance_id, write_seq, active_bundle_sha, instance_config_json, mirror_epoch, mirror_gen, heartbeat_ts) VALUES (1, ?, 0, NULL, ?, 0, 0, ?)",
      [instanceId, instanceConfigJson, nowMs],
    );
  });
}

export function readAppliedBundleAdapter(store: EngineStoreHandle, bundleSha: string): BundleRow | null {
  const row = withEngineDb(store, "ro", (db) =>
    db.query<BundleSqlRow, [string]>("SELECT * FROM applied_bundles WHERE bundle_sha256 = ?").get(bundleSha),
  );
  if (row === null) return null;
  return {
    bundle_sha256: row.bundle_sha256,
    registry_json: row.registry_json,
    contracts_dts: row.contracts_dts,
    artifacts_zst: row.artifacts_zst,
    created_at: row.created_at,
  };
}
interface BundleSqlRow {
  readonly bundle_sha256: string;
  readonly registry_json: string;
  readonly contracts_dts: string;
  readonly artifacts_zst: Uint8Array;
  readonly created_at: number;
}

export function readPendingUpcastCellsAdapter(store: EngineStoreHandle): readonly PendingCellUpcastRow[] {
  return withEngineDb(store, "ro", (db) =>
    db
      .query<CellSqlRow, []>("SELECT * FROM cells WHERE deleted_at IS NULL")
      .all()
      .map((row) => {
        const decoded = decodeCellRow(row);
        return {
          cellType: decoded.cell_type,
          scopeKey: decoded.scope_key,
          partitionKey: decoded.partition_key,
          stateEpoch: decoded.state_epoch,
          schemaVer: decoded.schema_ver,
          jsonState: decoded.json_state,
        };
      }),
  );
}

export function readPendingUpcastSignalsAdapter(store: EngineStoreHandle): readonly PendingSignalUpcastRow[] {
  return withEngineDb(store, "ro", (db) =>
    db
      .query<SignalIdTargetSqlRow, []>("SELECT id, target, schema_ver, payload_ref FROM signals WHERE status IN ('queued','leased')")
      .all()
      .map((row) => ({
        signalId: row.id,
        target: row.target,
        schemaVer: row.schema_ver,
        payloadRef: row.payload_ref,
      })),
  );
}
interface SignalIdTargetSqlRow {
  readonly id: string;
  readonly target: string;
  readonly schema_ver: number;
  readonly payload_ref: string;
}

function upcastCellsInTxn(db: Database, upgrades: readonly CellStateUpgrade[]): void {
  for (const u of upgrades) {
    const res = db.run(
      "UPDATE cells SET schema_ver = ?, json_state = ?, state_epoch = state_epoch + 1 WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND state_epoch = ? AND deleted_at IS NULL",
      [u.toSchemaVer, u.nextJsonState, u.cellType, u.scopeKey, u.partitionKey, u.expectedEpoch],
    );
    if (res.changes !== 1) throw createCapcliError("E_CAS_DRIFT", `cell upcast epoch drift ${u.cellType}:${u.partitionKey}`, "caller");
  }
}

function upcastSignalsInTxn(db: Database, upgrades: readonly PendingSignalUpcastRow2[]): void {
  for (const s of upgrades) {
    const res = db.run(
      "UPDATE signals SET schema_ver = ?, payload_ref = ? WHERE id = ? AND schema_ver < ? AND status IN ('queued','leased')",
      [s.toSchemaVer, s.nextPayloadRef, s.signalId, s.toSchemaVer],
    );
    if (res.changes !== 1) throw createCapcliError("E_CAS_DRIFT", `signal upcast drift ${s.signalId}`, "caller");
  }
}
interface PendingSignalUpcastRow2 {
  readonly signalId: string;
  readonly toSchemaVer: number;
  readonly nextPayloadRef: string;
}

function expireStaleQueuedSignalsInTxn(db: Database): number {
  const queued = db.query<StaleSignalSqlRow, []>("SELECT id, target, schema_ver FROM signals WHERE status = 'queued'").all();
  const cellVer = new Map<string, number>(
    db
      .query<{ cell_type: string; schema_ver: number }, []>("SELECT cell_type, MAX(schema_ver) AS schema_ver FROM cells WHERE deleted_at IS NULL GROUP BY cell_type")
      .all()
      .map((r) => [r.cell_type, r.schema_ver]),
  );
  let expired = 0;
  for (const sig of queued) {
    const cellId = cellIdOfTarget(sig.target);
    const liveVer = cellId !== null ? cellVer.get(cellId) : undefined;
    if (liveVer !== undefined && sig.schema_ver < liveVer) {
      expired += db.run("UPDATE signals SET status = 'expired' WHERE id = ? AND status = 'queued'", [sig.id]).changes;
    }
  }
  return expired;
}
interface StaleSignalSqlRow {
  readonly id: string;
  readonly target: string;
  readonly schema_ver: number;
}
const cellIdOfTarget = (target: string): string | null => {
  const colon = target.indexOf(":");
  const dot = target.indexOf(".");
  const end = colon >= 0 ? colon : dot;
  return end > 0 ? target.slice(0, end) : null;
};

function reconcileIndexesInTxn(db: Database, cellIndexes: Readonly<Record<string, readonly (string | readonly string[])[]>>): void {
  for (const cellId of Object.keys(cellIndexes).sort()) {
    const specs = cellIndexes[cellId];
    if (specs === undefined) continue;
    for (const sql of buildCellIndexDdlCore(cellId, specs, sha256HexAdapter)) db.exec(sql);
  }
}

export function commitCutoverFullAtomicAdapter(store: EngineStoreHandle, input: FullCutoverCommitInput): void {
  inImmediateTxn(store, (db) => {
    const curr = db.query<{ active_bundle_sha: string | null }, []>("SELECT active_bundle_sha FROM runtime_meta WHERE id = 1").get();
    const base = curr?.active_bundle_sha ?? null;
    if (base !== input.expectedBaseSha) {
      throw createCapcliError("E_CAS_DRIFT", `cutover base ${base ?? "none"} != ${input.expectedBaseSha ?? "none"}`, "caller");
    }
    db.run(
      "INSERT OR IGNORE INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, ?, ?, ?)",
      [input.bundle.bundle_sha256, input.bundle.registry_json, input.bundle.contracts_dts, input.bundle.artifacts_zst, input.nowMs],
    );
    upcastCellsInTxn(db, input.cellUpgrades);
    upcastSignalsInTxn(
      db,
      input.signalUpgrades.map((s) => ({ signalId: s.signalId, toSchemaVer: s.toSchemaVer, nextPayloadRef: s.nextPayloadRef })),
    );
    reconcileIndexesInTxn(db, input.cellIndexes);
    expireStaleQueuedSignalsInTxn(db);
    if (input.approvePendingId !== undefined) {
      const res = db.run("UPDATE pending_applies SET status = 'approved' WHERE id = ? AND status = 'pending'", [input.approvePendingId]);
      if (res.changes !== 1) throw createCapcliError("E_CONTRACT_VIOLATION", `pending apply not pending ${input.approvePendingId}`, "caller");
    }
    db.run("UPDATE runtime_meta SET active_bundle_sha = ?, write_seq = write_seq + 1 WHERE id = 1", [input.bundle.bundle_sha256]);
  });
}

export function setCutoverLockedAdapter(store: EngineStoreHandle, locked: boolean, nowMs: number): void {
  inImmediateTxn(store, (db) => {
    db.run("UPDATE runtime_meta SET cutover_locked = ?, heartbeat_ts = ?, write_seq = write_seq + 1 WHERE id = 1", [locked ? 1 : 0, nowMs]);
  });
}

export function countPendingAppliesForRootAdapter(store: EngineStoreHandle, rootId: string): number {
  return withEngineDb(store, "ro", (db) =>
    countRows(db, "SELECT COUNT(*) AS cnt FROM pending_applies WHERE root_id = ? AND status = 'pending'", [rootId]),
  );
}

export function insertPendingApplyAdapter(store: EngineStoreHandle, row: PendingApplyRow, nowMs: number): PendingApplyRow {
  return inImmediateTxn(store, (db) => {
    db.run(
      "INSERT OR IGNORE INTO pending_applies (id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [row.id, row.root_id, row.bundle_sha256, row.base_bundle_sha, row.env, row.change_class, row.proposed_by, nowMs, row.status],
    );
    bumpWriteSeq(db);
    return { ...row, created_at: nowMs };
  });
}

export function listPendingAppliesAdapter(store: EngineStoreHandle, status?: PendingApplyStatus): readonly PendingApplyRow[] {
  return withEngineDb(store, "ro", (db) => {
    const rows =
      status === undefined
        ? db.query<PendingApplySqlRow, []>("SELECT * FROM pending_applies ORDER BY created_at DESC, id ASC").all()
        : db.query<PendingApplySqlRow, [string]>("SELECT * FROM pending_applies WHERE status = ? ORDER BY created_at DESC, id ASC").all(status);
    return rows.map(decodePendingApplyRow);
  });
}

export function updatePendingApplyStatusAdapter(store: EngineStoreHandle, pendingId: string, status: PendingApplyStatus, nowMs: number): PendingApplyRow {
  void nowMs;
  return inImmediateTxn(store, (db) => {
    const res = db.run("UPDATE pending_applies SET status = ? WHERE id = ?", [status, pendingId]);
    if (res.changes === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `pending apply not found ${pendingId}`, "caller");
    bumpWriteSeq(db);
    const row = db.query<PendingApplySqlRow, [string]>("SELECT * FROM pending_applies WHERE id = ?").get(pendingId);
    if (row === null) throw createCapcliError("E_SCHEMA_DRIFT", `pending apply vanished ${pendingId}`, "engine");
    return decodePendingApplyRow(row);
  });
}

export function countAffectedCellsAdapter(store: EngineStoreHandle, cellIds: readonly string[]): number {
  if (cellIds.length === 0) return 0;
  return withEngineDb(store, "ro", (db) => {
    const placeholders = cellIds.map(() => "?").join(", ");
    return countRows(db, `SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND cell_type IN (${placeholders})`, [...cellIds]);
  });
}

export function countLiveCellsByTypeAdapter(store: EngineStoreHandle, cellIds: readonly string[]): Readonly<Record<string, number>> {
  if (cellIds.length === 0) return {};
  return withEngineDb(store, "ro", (db) => {
    const placeholders = cellIds.map(() => "?").join(", ");
    const rows = db
      .query<{ cell_type: string; cnt: number }, string[]>(
        `SELECT cell_type, COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND cell_type IN (${placeholders}) GROUP BY cell_type`,
      )
      .all(...cellIds);
    const out: Record<string, number> = {};
    for (const r of rows) out[r.cell_type] = r.cnt;
    return out;
  });
}

export function recordDenialAndCountAdapter(store: EngineStoreHandle, permitId: string, target: string, errorCode: string, nowMs: number): number {
  return inImmediateTxn(store, (db) => {
    db.run("INSERT INTO denial_events (permit_id, target, error_code, created_at) VALUES (?, ?, ?, ?)", [permitId, target, errorCode, nowMs]);
    bumpWriteSeq(db);
    return countRows(db, "SELECT COUNT(*) AS cnt FROM denial_events WHERE permit_id = ? AND created_at > ?", [
      permitId,
      nowMs - 60_000,
    ]);
  });
}

export function penalizePermitAdapter(store: EngineStoreHandle, permitId: string, penaltyUnits: number, pausedUntil: number, nowMs: number): void {
  inImmediateTxn(store, (db) => {
    const res = db.run(
      "UPDATE permits SET turn_budget = MAX(0, turn_budget - ?), paused_until = MAX(COALESCE(paused_until, 0), ?) WHERE id = ?",
      [penaltyUnits, pausedUntil, permitId],
    );
    if (res.changes === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `permit not found ${permitId}`, "caller");
    bumpWriteSeq(db);
    void nowMs;
  });
}

export function readLeasedTurnCountAdapter(store: EngineStoreHandle): number {
  return withEngineDb(store, "ro", (db) =>
    countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status IN ('queued','leased')", []),
  );
}

export function expireStaleSignalsAdapter(store: EngineStoreHandle, nowMs: number): number {
  void nowMs;
  return inImmediateTxn(store, (db) => {
    const expired = expireStaleQueuedSignalsInTxn(db);
    if (expired > 0) bumpWriteSeq(db);
    return expired;
  });
}

export function repairQuarantinedCellAdapter(
  store: EngineStoreHandle,
  scopeKey: string,
  cellTarget: string,
  dropPoison: boolean,
  registryCellModeOf: (cellId: string) => "stateless" | "singleton" | "partitioned" | undefined,
): CellRepairResult {
  const parsed = parseCellRef(cellTarget);
  const partitionKey =
    parsed.partitionKey ?? (registryCellModeOf(parsed.cellId) === "singleton" ? "_singleton" : undefined);
  if (partitionKey === undefined) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `repair target missing partition key ${cellTarget}`);
  }
  return inImmediateTxn(store, (db) => {
    const res = db.run(
      "UPDATE cells SET status = 'active', paused_until = NULL WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND status = 'quarantined' AND deleted_at IS NULL",
      [parsed.cellId, scopeKey, partitionKey],
    );
    if (res.changes === 0)
      throw createCapcliError("E_CONTRACT_VIOLATION", `quarantined cell not found ${parsed.cellId}:${partitionKey}`, "caller");
    if (dropPoison) {
      const prefix = partitionKey === "_singleton" ? `${parsed.cellId}.` : `${parsed.cellId}:${partitionKey}.`;
      const upper = `${prefix}\u{10FFFF}`;
      db.run("UPDATE signals SET status = 'cancelled' WHERE scope_key = ? AND status = 'dlq' AND target >= ? AND target < ?", [
        scopeKey,
        prefix,
        upper,
      ]);
    }
    return { cell_type: parsed.cellId, scope_key: scopeKey, partition_key: partitionKey, status: "active", dropped_poison: dropPoison };
  });
}

export function readCellJsonStateAdapter(store: EngineStoreHandle, cellType: string, scopeKey: string, partitionKey: string): JcsObject | null {
  const row = withEngineDb(store, "ro", (db) =>
    db
      .query<Pick<CellSqlRow, "json_state">, [string, string, string]>(
        "SELECT json_state FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1",
      )
      .get(cellType, scopeKey, partitionKey),
  );
  if (row === null) return null;
  const parsed = parseJcs(row.json_state);
  return isJcsObject(parsed) ? parsed : null;
}

export function readCellSummaryByTypeAdapter(store: EngineStoreHandle, cellType: string, scopeKey: string): LiveCellSummary {
  return withEngineDb(store, "ro", (db) => {
    const statuses = db
      .query<{ status: string; cnt: number }, [string, string]>(
        "SELECT status, COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND cell_type = ? AND scope_key = ? GROUP BY status",
      )
      .all(cellType, scopeKey);
    const statusCounts: Record<string, number> = {};
    let rows = 0;
    let quarantined = 0;
    for (const s of statuses) {
      statusCounts[s.status] = s.cnt;
      rows += s.cnt;
      if (s.status === "quarantined") quarantined = s.cnt;
    }
    const dlqTargets = db
      .query<{ t: string }, [string]>(
        "SELECT target AS t FROM signals WHERE status = 'dlq' AND scope_key = ? GROUP BY target",
      )
      .all(scopeKey);
    let dlq = 0;
    for (const t of dlqTargets) {
      const target = t.t;
      const colon = target.indexOf(":");
      const dot = target.indexOf(".");
      const end = colon >= 0 ? colon : dot;
      if (end > 0 && target.slice(0, end) === cellType) dlq += 1;
    }
    return { cell_type: cellType, rows, status_counts: statusCounts, quarantined, dlq };
  });
}

export function insertPermitAdapter(store: EngineStoreHandle, row: PermitRow, result: PermitGrantResult): PermitGrantResult {
  inImmediateTxn(store, (db) => {
    db.run(
      "INSERT INTO permits (id, root_id, token_hash, principal, taint, scope_key, rights_json, webhook_resource, turn_budget, paused_until, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        row.id,
        row.root_id,
        row.token_hash,
        row.principal,
        row.taint,
        row.scope_key,
        row.rights_json,
        row.webhook_resource,
        row.turn_budget,
        row.paused_until,
        row.expires_at,
        row.revoked_at,
      ],
    );
    bumpWriteSeq(db);
  });
  return result;
}

export function grantPermitFromGrantorAdapter(
  store: EngineStoreHandle,
  grantorPermitId: string,
  insert: { readonly row: PermitRow; readonly result: PermitGrantResult },
): PermitGrantResult {
  return inImmediateTxn(store, (db) => {
    const grantor = db.query<PermitSqlRow, [string]>("SELECT * FROM permits WHERE id = ?").get(grantorPermitId);
    if (grantor === null) throw createCapcliError("E_PERMIT_INVALID", `grantor permit missing ${grantorPermitId}`, "caller");
    const grantorRow = decodePermitRow(grantor);
    if (grantorRow.revoked_at !== null) throw createCapcliError("E_PERMIT_REVOKED", "grantor permit revoked", "caller");
    const units = Math.max(0, insert.row.turn_budget);
    if (grantorRow.root_id !== grantorRow.id) {
      const res = db.run("UPDATE permits SET turn_budget = turn_budget - ? WHERE id = ? AND turn_budget >= ?", [
        units,
        grantorRow.id,
        units,
      ]);
      if (res.changes === 0) throw createCapcliError("E_BUDGET_EXHAUSTED", `grantor ${grantorRow.id} budget exhausted`, "caller");
    }
    db.run(
      "INSERT INTO permits (id, root_id, token_hash, principal, taint, scope_key, rights_json, webhook_resource, turn_budget, paused_until, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        insert.row.id,
        insert.row.root_id,
        insert.row.token_hash,
        insert.row.principal,
        insert.row.taint,
        insert.row.scope_key,
        insert.row.rights_json,
        insert.row.webhook_resource,
        insert.row.turn_budget,
        insert.row.paused_until,
        insert.row.expires_at,
        insert.row.revoked_at,
      ],
    );
    bumpWriteSeq(db);
    return insert.result;
  });
}

export function revokePermitAdapter(store: EngineStoreHandle, permitId: string, nowMs: number): boolean {
  return inImmediateTxn(store, (db) => {
    const res = db.run("UPDATE permits SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [nowMs, permitId]);
    if (res.changes === 0) return false;
    db.run("UPDATE signals SET status = 'cancelled_revoked' WHERE permit_id = ? AND status = 'queued'", [permitId]);
    bumpWriteSeq(db);
    return true;
  });
}

const toPermitSummary = (row: PermitRow): PermitSummary => {
  const parsed = parseJcs(row.rights_json);
  if (!Array.isArray(parsed) || !parsed.every((x): x is string => typeof x === "string")) {
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt permit rights", "engine");
  }
  return {
    id: row.id,
    root_id: row.root_id,
    principal: row.principal,
    taint: row.taint,
    scope_key: row.scope_key,
    rights: parsed,
    webhook_resource: row.webhook_resource,
    turn_budget: row.turn_budget,
    paused_until: row.paused_until,
    expires_at: row.expires_at,
    revoked_at: row.revoked_at,
  };
};

export function listPermitsAdapter(store: EngineStoreHandle, scopeKey?: string): readonly PermitSummary[] {
  return withEngineDb(store, "ro", (db) => {
    const rows =
      scopeKey !== undefined && scopeKey !== "*"
        ? db.query<PermitSqlRow, [string]>("SELECT * FROM permits WHERE scope_key = ? ORDER BY id ASC").all(scopeKey)
        : db.query<PermitSqlRow, []>("SELECT * FROM permits ORDER BY id ASC").all();
    return rows.map((row) => toPermitSummary(decodePermitRow(row)));
  });
}

export function inspectPermitAdapter(store: EngineStoreHandle, permitId: string): PermitSummary | null {
  const row = withEngineDb(store, "ro", (db) => db.query<PermitSqlRow, [string]>("SELECT * FROM permits WHERE id = ? LIMIT 1").get(permitId));
  return row === null ? null : toPermitSummary(decodePermitRow(row));
}

export function readPermitByHashAdapter(store: EngineStoreHandle, tokenHash: string): PermitRow | null {
  const row = withEngineDb(store, "ro", (db) =>
    db.query<PermitSqlRow, [string]>("SELECT * FROM permits WHERE token_hash = ? LIMIT 1").get(tokenHash),
  );
  return row === null ? null : decodePermitRow(row);
}

export function readWebhookPermitAdapter(store: EngineStoreHandle, resourceId: string): PermitRow | null {
  const row = withEngineDb(store, "ro", (db) =>
    db.query<PermitSqlRow, [string]>("SELECT * FROM permits WHERE webhook_resource = ? AND revoked_at IS NULL LIMIT 1").get(resourceId),
  );
  return row === null ? null : decodePermitRow(row);
}

export function readActiveCellsAdapter(store: EngineStoreHandle, scopeKey: string): readonly CellRow[] {
  return withEngineDb(store, "ro", (db) => {
    const rows =
      scopeKey !== "*"
        ? db.query<CellSqlRow, [string]>("SELECT * FROM cells WHERE deleted_at IS NULL AND status = 'active' AND scope_key = ?").all(scopeKey)
        : db.query<CellSqlRow, []>("SELECT * FROM cells WHERE deleted_at IS NULL AND status = 'active'").all();
    return rows.map(decodeCellRow);
  });
}

export function readCellIdRowsAdapter(store: EngineStoreHandle, scopeKey: string): readonly IdSqlRow[] {
  return withEngineDb(store, "ro", (db) =>
    db
      .query<IdSqlRow, [string]>("SELECT DISTINCT cell_type AS id FROM cells WHERE deleted_at IS NULL AND scope_key = ? ORDER BY cell_type ASC")
      .all(scopeKey),
  );
}

export function assertRuntimeMetaSeededAdapter(store: EngineStoreHandle): void {
  withEngineDb(store, "ro", (db) => countRows(db, "SELECT COUNT(*) AS cnt FROM runtime_meta WHERE id = 1", []));
}

export function execSqliteDdlAdapter(store: EngineStoreHandle, statements: readonly string[]): void {
  withEngineDb(store, "rw", (db) => {
    for (const sql of statements) db.exec(sql);
  });
}

export function applyCoreSchemaDdlAdapter(store: EngineStoreHandle): void {
  execSqliteDdlAdapter(store, [...buildCoreSchemaDdlCore(), ...buildJournalIndexDdlCore()]);
}
