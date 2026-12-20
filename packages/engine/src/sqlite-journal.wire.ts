import {
  AWAITING_APPROVAL_STATUS,
  type AttentionSnapshot,
  type EngineStoreHandle,
  type JournalTurnsFilter,
  type ObservedTransition,
  parseSignalTarget,
} from "@capcli/protocol";
import { countRows, withEngineDb } from "./sqlite-pool.adapter";
import { decodeJournalRow } from "./sqlite-row.core";
import type { JournalSqlRow, SqlParams, TransitionGroupSqlRow } from "./sqlite-row.types";
import type { JournalRow } from "./store.types";

export const pushScopeClause = (clauses: string[], params: SqlParams[], scopeKey: string): void => {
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
  params: readonly SqlParams[],
): readonly JournalRow[] =>
  withEngineDb(store, "ro", (db) =>
    db.all<JournalSqlRow>(`SELECT * FROM journal ${whereSqlOf(clauses)} ${tailSql}`, params).map(decodeJournalRow),
  );

export function readCommittedCellJournalRows(store: EngineStoreHandle, cellType: string, scopeKey: string): readonly JournalRow[] {
  const clauses = ["cell_type = ?", "outcome = 'committed'"];
  const params: SqlParams[] = [cellType];
  pushScopeClause(clauses, params, scopeKey);
  return queryJournalRows(store, clauses, "ORDER BY seq ASC", params);
}

export function readJournalTurns(store: EngineStoreHandle, filter: JournalTurnsFilter): readonly JournalRow[] {
  const clauses: string[] = [];
  const params: SqlParams[] = [];
  pushScopeClause(clauses, params, filter.scopeKey);
  const optionalClauses: readonly [string, string | number | undefined][] = [
    ["cell_type = ?", filter.cellType],
    ["permit_id = ?", filter.permitId],
    ["ingest_ts >= ?", filter.sinceTs],
    ["outcome = ?", filter.outcome],
    ["json_extract(audit_meta_json, '$.session_id') = ?", filter.sessionId],
  ];
  for (const [clause, value] of optionalClauses) {
    if (value !== undefined) {
      clauses.push(clause);
      params.push(value);
    }
  }
  params.push(filter.limit);
  return queryJournalRows(store, clauses, "ORDER BY ingest_ts DESC, seq DESC LIMIT ?", params);
}

export function readJournalTurnById(store: EngineStoreHandle, turnId: string, scopeKey: string): JournalRow | null {
  const clauses = ["turn_id = ?"];
  const params: SqlParams[] = [turnId];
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
  const params: SqlParams[] = [corrId];
  pushScopeClause(clauses, params, scopeKey);
  if (sessionId !== undefined) {
    clauses.push("json_extract(audit_meta_json, '$.session_id') = ?");
    params.push(sessionId);
  }
  return queryJournalRows(store, clauses, "ORDER BY seq ASC", params);
}

export function readSessionJournalRows(store: EngineStoreHandle, sessionId: string, scopeKey: string): readonly JournalRow[] {
  const clauses = ["json_extract(audit_meta_json, '$.session_id') = ?"];
  const params: SqlParams[] = [sessionId];
  pushScopeClause(clauses, params, scopeKey);
  return queryJournalRows(store, clauses, "ORDER BY seq ASC", params);
}

export function readLastJournalRow(store: EngineStoreHandle, scopeKey: string): JournalRow | null {
  const clauses: string[] = [];
  const params: SqlParams[] = [];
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
  return withEngineDb(store, "ro", (db) =>
    db
      .all<TransitionGroupSqlRow>(sql, scoped ? [cellType, scopeKey] : [cellType])
      .filter((r): r is TransitionGroupSqlRow & { readonly to_status: string } => r.to_status !== null)
      .map((r) => ({ msg: msgNameOfTarget(r.target), from_status: r.from_status, to_status: r.to_status, count: r.cnt })),
  );
}

export const readPrometheusDbCounts = (
  store: EngineStoreHandle,
): { readonly quarantined_cells: number; readonly dlq_depth: number; readonly ambiguous_io: number; readonly secret_leaks: number } =>
  withEngineDb(store, "ro", (db) => ({
    quarantined_cells: countRows(db, "SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL"),
    dlq_depth: countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'"),
    ambiguous_io: countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'"),
    secret_leaks: countRows(db, "SELECT COUNT(*) AS cnt FROM journal WHERE error_code = 'E_SECRET_LEAK'"),
  }));

export function readAttentionSnapshot(store: EngineStoreHandle, scopeKey: string): AttentionSnapshot {
  const scoped = scopeKey !== "*";
  const sc = scoped ? " AND scope_key = ?" : "";
  const p = scoped ? [scopeKey] : [];
  return withEngineDb(store, "ro", (db) => ({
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
