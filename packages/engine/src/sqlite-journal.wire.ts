import {
  AWAITING_APPROVAL_STATUS,
  type AttentionSnapshot,
  type EngineStoreHandle,
  type ObservedTransition,
  type SqlScalar,
  parseSignalTarget,
} from "@capcli/protocol";
import { countRows, withEngineDbAdapter } from "./sqlite-pool.adapter.js";
import { decodeJournalRow } from "./sqlite-row.core.js";
import type { JournalSqlRow, TransitionGroupSqlRow } from "./sqlite-row.types.js";
import type { JournalRow } from "./store.types.js";

export const pushScopeClause = (clauses: string[], params: SqlScalar[], scopeKey: string): void => {
  if (scopeKey !== "*") {
    clauses.push("scope_key = ?");
    params.push(scopeKey);
  }
};

export const whereSqlOf = (clauses: readonly string[]): string => (clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "");

const queryJournalRows = (
  store: EngineStoreHandle,
  clauses: readonly string[],
  tailSql: string,
  params: readonly SqlScalar[],
): readonly JournalRow[] =>
  withEngineDbAdapter(store, "ro", (db) =>
    db.all<JournalSqlRow>(`SELECT * FROM journal ${whereSqlOf(clauses)} ${tailSql}`, params).map(decodeJournalRow),
  );

export function readCommittedCellJournalRows(store: EngineStoreHandle, cellType: string, scopeKey: string): readonly JournalRow[] {
  const clauses = ["cell_type = ?", "outcome = 'committed'"];
  const params: SqlScalar[] = [cellType];
  pushScopeClause(clauses, params, scopeKey);
  return queryJournalRows(store, clauses, "ORDER BY seq ASC", params);
}

export function readJournalTurnById(store: EngineStoreHandle, turnId: string, scopeKey: string): JournalRow | null {
  const clauses = ["turn_id = ?"];
  const params: SqlScalar[] = [turnId];
  pushScopeClause(clauses, params, scopeKey);
  return queryJournalRows(store, clauses, "LIMIT 1", params)[0] ?? null;
}

export function readJournalByCorrScoped(
  store: EngineStoreHandle,
  corrId: string,
  scopeKey: string,
  sessionId?: string,
): readonly JournalRow[] {
  const clauses = ["corr_id = ?"];
  const params: SqlScalar[] = [corrId];
  pushScopeClause(clauses, params, scopeKey);
  if (sessionId !== undefined) {
    clauses.push("json_extract(audit_meta_json, '$.session_id') = ?");
    params.push(sessionId);
  }
  return queryJournalRows(store, clauses, "ORDER BY seq ASC", params);
}

export interface CorrSignalRow {
  readonly signal_id: string;
  readonly target: string;
  readonly status: string;
  readonly attempts: number;
  readonly deliver_at: number;
  readonly leased_until: number | null;
  readonly created_at: number;
}

export function readSignalsByCorrScoped(store: EngineStoreHandle, corrId: string, scopeKey: string): readonly CorrSignalRow[] {
  const scoped = scopeKey !== "*";
  const sql = `SELECT id AS signal_id, target, status, attempts, deliver_at, leased_until, deliver_at AS created_at FROM signals WHERE corr_id = ?${scoped ? " AND scope_key = ?" : ""} ORDER BY deliver_at ASC, id ASC`;
  const params: SqlScalar[] = scoped ? [corrId, scopeKey] : [corrId];
  return withEngineDbAdapter(store, "ro", (db) => db.all<CorrSignalRow>(sql, params));
}

export function readSessionJournalRows(store: EngineStoreHandle, sessionId: string, scopeKey: string): readonly JournalRow[] {
  const clauses = ["json_extract(audit_meta_json, '$.session_id') = ?"];
  const params: SqlScalar[] = [sessionId];
  pushScopeClause(clauses, params, scopeKey);
  return queryJournalRows(store, clauses, "ORDER BY seq ASC", params);
}

export function readLastJournalRow(store: EngineStoreHandle, scopeKey: string): JournalRow | null {
  const clauses: string[] = [];
  const params: SqlScalar[] = [];
  pushScopeClause(clauses, params, scopeKey);
  return queryJournalRows(store, clauses, "ORDER BY seq DESC LIMIT 1", params)[0] ?? null;
}

const msgNameOfTarget = (target: string): string => {
  try {
    const parsed = parseSignalTarget(target);
    return parsed.kind === "cell" ? parsed.msgName : target;
  } catch {
    return target;
  }
};

export function readCommittedTransitionCounts(store: EngineStoreHandle, cellType: string, scopeKey: string): readonly ObservedTransition[] {
  const scoped = scopeKey !== "*";
  const sql = `SELECT target, json_extract(state_diff_json, '$.before.status') AS from_status, json_extract(state_diff_json, '$.after.status') AS to_status, COUNT(*) AS cnt FROM journal WHERE cell_type = ? AND outcome = 'committed'${scoped ? " AND scope_key = ?" : ""} AND state_diff_json IS NOT NULL GROUP BY target, from_status, to_status`;
  return withEngineDbAdapter(store, "ro", (db) =>
    db
      .all<TransitionGroupSqlRow>(sql, scoped ? [cellType, scopeKey] : [cellType])
      .filter((r): r is TransitionGroupSqlRow & { readonly to_status: string } => r.to_status !== null)
      .map((r) => ({ msg: msgNameOfTarget(r.target), from_status: r.from_status, to_status: r.to_status, count: r.cnt })),
  );
}

export const readPrometheusDbCounts = (
  store: EngineStoreHandle,
): { readonly quarantined_cells: number; readonly dlq_depth: number; readonly ambiguous_io: number; readonly secret_leaks: number } =>
  withEngineDbAdapter(store, "ro", (db) => ({
    quarantined_cells: countRows(db, "SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL"),
    dlq_depth: countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'"),
    ambiguous_io: countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'"),
    secret_leaks: countRows(db, "SELECT COUNT(*) AS cnt FROM journal WHERE error_code = 'E_SECRET_LEAK'"),
  }));

export function readAttentionSnapshot(store: EngineStoreHandle, scopeKey: string): AttentionSnapshot {
  const scoped = scopeKey !== "*";
  const sc = scoped ? " AND scope_key = ?" : "";
  const p = scoped ? [scopeKey] : [];
  return withEngineDbAdapter(store, "ro", (db) => ({
    quarantined: countRows(db, `SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL${sc}`, p),
    dlq: countRows(db, `SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'${sc}`, p),
    ambiguousIo: countRows(db, `SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'${sc}`, p),
    awaitingApproval: countRows(
      db,
      `SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND status = 'active' AND json_extract(json_state, '$.status') = '${AWAITING_APPROVAL_STATUS}'${sc}`,
      p,
    ),
  }));
}
