import {
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  type EngineStoreHandle,
  type PendingApplyRow,
  type PendingApplyStatus,
  type PermitGrantResult,
  type PermitSummary,
  createCapcliError,
} from "@capcli/protocol";
import { parseRightsJsonCore } from "./permit.core.js";
import { bumpWriteSeq, countRows, inImmediateTxn, withEngineDbAdapter } from "./sqlite-pool.adapter.js";
import { decodePendingApplyRow, decodePermitRow } from "./sqlite-row.core.js";
import type { DbSession, PendingApplySqlRow, PermitSqlRow } from "./sqlite-row.types.js";
import type { PermitRow } from "./store.types.js";

export function countPendingAppliesForRoot(store: EngineStoreHandle, rootId: string): number {
  return withEngineDbAdapter(store, "ro", (db) =>
    countRows(db, "SELECT COUNT(*) AS cnt FROM pending_applies WHERE root_id = ? AND status = 'pending'", [rootId]),
  );
}

export function insertPendingApply(store: EngineStoreHandle, row: PendingApplyRow, nowMs: number): PendingApplyRow {
  return inImmediateTxn(store, (db) => {
    db.run(
      "INSERT OR IGNORE INTO pending_applies (id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [row.id, row.root_id, row.bundle_sha256, row.base_bundle_sha, row.env, row.change_class, row.proposed_by, nowMs, row.status],
    );
    bumpWriteSeq(db);
    return { ...row, created_at: nowMs };
  });
}

export function listPendingAppliesRows(store: EngineStoreHandle, status?: PendingApplyStatus): readonly PendingApplyRow[] {
  return withEngineDbAdapter(store, "ro", (db) => {
    const rows =
      status === undefined
        ? db.all<PendingApplySqlRow>("SELECT * FROM pending_applies ORDER BY created_at DESC, id ASC")
        : db.all<PendingApplySqlRow>("SELECT * FROM pending_applies WHERE status = ? ORDER BY created_at DESC, id ASC", [status]);
    return rows.map(decodePendingApplyRow);
  });
}

export function updatePendingApplyStatus(store: EngineStoreHandle, pendingId: string, status: PendingApplyStatus): PendingApplyRow {
  return inImmediateTxn(store, (db) => {
    const res = db.run("UPDATE pending_applies SET status = ? WHERE id = ?", [status, pendingId]);
    if (res.changes === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `pending apply not found ${pendingId}`, "caller");
    bumpWriteSeq(db);
    const row = db.get<PendingApplySqlRow>("SELECT * FROM pending_applies WHERE id = ?", [pendingId]);
    if (row === null) throw createCapcliError("E_SCHEMA_DRIFT", `pending apply vanished ${pendingId}`, "engine");
    return decodePendingApplyRow(row);
  });
}

export function countAffectedCells(store: EngineStoreHandle, cellIds: readonly string[]): number {
  if (cellIds.length === 0) return 0;
  return withEngineDbAdapter(store, "ro", (db) =>
    countRows(
      db,
      `SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND cell_type IN (${cellIds.map(() => "?").join(", ")})`,
      cellIds,
    ),
  );
}

export function countLiveCellsByType(store: EngineStoreHandle, cellIds: readonly string[]): Readonly<Record<string, number>> {
  if (cellIds.length === 0) return {};
  return withEngineDbAdapter(store, "ro", (db) => {
    const rows = db.all<{ cell_type: string; cnt: number }>(
      `SELECT cell_type, COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND cell_type IN (${cellIds.map(() => "?").join(", ")}) GROUP BY cell_type`,
      cellIds,
    );
    return Object.fromEntries(rows.map((r) => [r.cell_type, r.cnt]));
  });
}

export function recordDenialAndCount(store: EngineStoreHandle, permitId: string, target: string, errorCode: string, nowMs: number): number {
  return inImmediateTxn(store, (db) => {
    db.run("DELETE FROM denial_events WHERE created_at <= ?", [nowMs - 60_000]);
    db.run("INSERT INTO denial_events (permit_id, target, error_code, created_at) VALUES (?, ?, ?, ?)", [
      permitId,
      target,
      errorCode,
      nowMs,
    ]);
    bumpWriteSeq(db);
    return countRows(
      db,
      "SELECT COUNT(*) AS cnt FROM denial_events WHERE permit_id = ? AND target = ? AND error_code = ? AND created_at > ?",
      [permitId, target, errorCode, nowMs - 60_000],
    );
  });
}

export function penalizePermit(store: EngineStoreHandle, permitId: string, penaltyUnits: number, pausedUntil: number): void {
  inImmediateTxn(store, (db) => {
    const res = db.run(
      "UPDATE permits SET turn_budget = MAX(0, turn_budget - ?), paused_until = MAX(COALESCE(paused_until, 0), ?) WHERE id = ?",
      [penaltyUnits, pausedUntil, permitId],
    );
    if (res.changes === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `permit not found ${permitId}`, "caller");
    bumpWriteSeq(db);
  });
}

export const readLeasedTurnCount = (store: EngineStoreHandle): number =>
  withEngineDbAdapter(store, "ro", (db) => countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'leased'"));

const insertPermitRowInTxn = (db: DbSession, row: PermitRow): void => {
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
};

export function insertPermit(store: EngineStoreHandle, row: PermitRow, result: PermitGrantResult): PermitGrantResult {
  inImmediateTxn(store, (db) => {
    insertPermitRowInTxn(db, row);
    bumpWriteSeq(db);
  });
  return result;
}

export function grantPermitFromGrantorRow(
  store: EngineStoreHandle,
  grantorPermitId: string,
  insert: { readonly row: PermitRow; readonly result: PermitGrantResult },
): PermitGrantResult {
  return inImmediateTxn(store, (db) => {
    const grantor = db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ?", [grantorPermitId]);
    if (grantor === null) throw createCapcliError(DIAGNOSTIC_CODE_PERMIT_INVALID, `grantor permit missing ${grantorPermitId}`, "caller");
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
    insertPermitRowInTxn(db, insert.row);
    bumpWriteSeq(db);
    return insert.result;
  });
}

export function revokePermitRow(store: EngineStoreHandle, permitId: string, nowMs: number): boolean {
  return inImmediateTxn(store, (db) => {
    const res = db.run("UPDATE permits SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [nowMs, permitId]);
    if (res.changes === 0) return false;
    db.run("UPDATE signals SET status = 'cancelled_revoked' WHERE (permit_id = ? OR root_id = ?) AND status = 'queued'", [
      permitId,
      permitId,
    ]);
    bumpWriteSeq(db);
    return true;
  });
}

const toPermitSummary = (row: PermitRow): PermitSummary => ({
  id: row.id,
  root_id: row.root_id,
  principal: row.principal,
  taint: row.taint,
  scope_key: row.scope_key,
  rights: parseRightsJsonCore(row.rights_json),
  webhook_resource: row.webhook_resource,
  turn_budget: row.turn_budget,
  paused_until: row.paused_until,
  expires_at: row.expires_at,
  revoked_at: row.revoked_at,
});

export function listPermitsRows(store: EngineStoreHandle, scopeKey?: string): readonly PermitSummary[] {
  return withEngineDbAdapter(store, "ro", (db) => {
    const rows =
      scopeKey !== undefined && scopeKey !== "*"
        ? db.all<PermitSqlRow>("SELECT * FROM permits WHERE scope_key = ? ORDER BY id ASC", [scopeKey])
        : db.all<PermitSqlRow>("SELECT * FROM permits ORDER BY id ASC");
    return rows.map((row) => toPermitSummary(decodePermitRow(row)));
  });
}

export function inspectPermitRow(store: EngineStoreHandle, permitId: string): PermitSummary | null {
  const row = withEngineDbAdapter(store, "ro", (db) => db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [permitId]));
  return row === null ? null : toPermitSummary(decodePermitRow(row));
}

export function readPermitByHash(store: EngineStoreHandle, tokenHash: string): PermitRow | null {
  const row = withEngineDbAdapter(store, "ro", (db) =>
    db.get<PermitSqlRow>("SELECT * FROM permits WHERE token_hash = ? LIMIT 1", [tokenHash]),
  );
  return row === null ? null : decodePermitRow(row);
}

export function readWebhookPermit(store: EngineStoreHandle, resourceId: string): PermitRow | null {
  const row = withEngineDbAdapter(store, "ro", (db) =>
    db.get<PermitSqlRow>("SELECT * FROM permits WHERE webhook_resource = ? AND revoked_at IS NULL LIMIT 1", [resourceId]),
  );
  return row === null ? null : decodePermitRow(row);
}
