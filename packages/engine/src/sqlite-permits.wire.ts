import {
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  DiagCode,
  type EngineStoreHandle,
  type PermitGrantResult,
  type PermitSummary,
  createCapcliError,
} from "@capcli/protocol";
import type { DbSession } from "./driver.types.js";
import { parseRightsJsonCore } from "./permit.core.js";
import { bumpWriteSeq, countRows, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter.js";
import { decodePermitRow } from "./sqlite-row.core.js";
import type { PermitSqlRow } from "./store.types.js";
import type { PermitRow } from "./store.types.js";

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
    if (res.changes === 0)
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `permit not found ${permitId}`, culprit: "caller" });
    bumpWriteSeq(db);
  });
}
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
    if (grantor === null)
      throw createCapcliError({
        code: DIAGNOSTIC_CODE_PERMIT_INVALID,
        remedy: `grantor permit missing ${grantorPermitId}`,
        culprit: "caller",
      });
    const grantorRow = decodePermitRow(grantor);
    if (grantorRow.revoked_at !== null)
      throw createCapcliError({ code: DiagCode.E_PERMIT_REVOKED, remedy: "grantor permit revoked", culprit: "caller" });
    const units = Math.max(0, insert.row.turn_budget);
    if (grantorRow.root_id !== grantorRow.id) {
      const res = db.run("UPDATE permits SET turn_budget = turn_budget - ? WHERE id = ? AND turn_budget >= ?", [
        units,
        grantorRow.id,
        units,
      ]);
      if (res.changes === 0)
        throw createCapcliError({
          code: DiagCode.E_BUDGET_EXHAUSTED,
          remedy: `grantor ${grantorRow.id} budget exhausted`,
          culprit: "caller",
        });
    }
    insertPermitRowInTxn(db, insert.row);
    bumpWriteSeq(db);
    return insert.result;
  });
}
export function revokePermitRowInTxn(db: DbSession, permitId: string, nowMs: number): boolean {
  const res = db.run("UPDATE permits SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [nowMs, permitId]);
  if (res.changes === 0) return false;
  db.run("UPDATE signals SET status = 'cancelled_revoked' WHERE (permit_id = ? OR root_id = ?) AND status = 'queued'", [
    permitId,
    permitId,
  ]);
  return true;
}

export function revokePermitRow(store: EngineStoreHandle, permitId: string, nowMs: number): boolean {
  return inImmediateTxn(store, (db) => {
    const revoked = revokePermitRowInTxn(db, permitId, nowMs);
    if (revoked) bumpWriteSeq(db);
    return revoked;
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
  return withEngineDb(store, "ro", (db) => {
    const rows =
      scopeKey !== undefined && scopeKey !== "*"
        ? db.all<PermitSqlRow>("SELECT * FROM permits WHERE scope_key = ? ORDER BY id ASC", [scopeKey])
        : db.all<PermitSqlRow>("SELECT * FROM permits ORDER BY id ASC");
    return rows.map((row) => toPermitSummary(decodePermitRow(row)));
  });
}
export function inspectPermitRow(store: EngineStoreHandle, permitId: string): PermitSummary | null {
  const row = withEngineDb(store, "ro", (db) => db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [permitId]));
  return row === null ? null : toPermitSummary(decodePermitRow(row));
}
export function readPermitByHash(store: EngineStoreHandle, tokenHash: string): PermitRow | null {
  const row = withEngineDb(store, "ro", (db) => db.get<PermitSqlRow>("SELECT * FROM permits WHERE token_hash = ? LIMIT 1", [tokenHash]));
  return row === null ? null : decodePermitRow(row);
}
export function readWebhookPermit(store: EngineStoreHandle, resourceId: string): PermitRow | null {
  const row = withEngineDb(store, "ro", (db) =>
    db.get<PermitSqlRow>("SELECT * FROM permits WHERE webhook_resource = ? AND revoked_at IS NULL LIMIT 1", [resourceId]),
  );
  return row === null ? null : decodePermitRow(row);
}
