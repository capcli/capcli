import {
  DAY_MS,
  DEFAULT_SYSTEM_LIMITS,
  type EngineStoreHandle,
  type ObservedTransition,
  type SqlScalar,
  parseSignalTarget,
} from "@capcli/protocol";
import { withEngineDb } from "./sqlite-pool.adapter.js";
import { whereSqlOf, withScopeClauseCore } from "./sqlite-query.core.js";
import { decodeJournalRow } from "./sqlite-row.core.js";
import type { JournalSqlRow, TransitionGroupSqlRow } from "./store.types.js";
import type { JournalRow } from "./store.types.js";

const queryJournalRows = (
  store: EngineStoreHandle,
  clauses: readonly string[],
  tailSql: string,
  params: readonly SqlScalar[],
): readonly JournalRow[] =>
  withEngineDb(store, "ro", (db) =>
    db.all<JournalSqlRow>(`SELECT * FROM journal ${whereSqlOf(clauses)} ${tailSql}`, params).map(decodeJournalRow),
  );
export function readCommittedCellJournalRows(store: EngineStoreHandle, cellType: string, scopeKey: string): readonly JournalRow[] {
  const scoped = withScopeClauseCore(["cell_type = ?", "outcome = 'committed'"], [cellType], scopeKey);
  return queryJournalRows(store, scoped.clauses, "ORDER BY seq ASC", scoped.params);
}
export function readJournalTurnById(store: EngineStoreHandle, turnId: string, scopeKey: string): JournalRow | null {
  const scoped = withScopeClauseCore(["turn_id = ?"], [turnId], scopeKey);
  return queryJournalRows(store, scoped.clauses, "LIMIT 1", scoped.params)[0] ?? null;
}
export function readJournalByCorrScoped(
  store: EngineStoreHandle,
  corrId: string,
  scopeKey: string,
  sessionId?: string,
): readonly JournalRow[] {
  const scoped = withScopeClauseCore(["corr_id = ?"], [corrId], scopeKey);
  const clauses = sessionId !== undefined ? [...scoped.clauses, "json_extract(audit_meta_json, '$.session_id') = ?"] : scoped.clauses;
  const params = sessionId !== undefined ? [...scoped.params, sessionId] : scoped.params;
  return queryJournalRows(store, clauses, "ORDER BY seq ASC", params);
}
export function readSessionJournalRows(store: EngineStoreHandle, sessionId: string, scopeKey: string): readonly JournalRow[] {
  const scoped = withScopeClauseCore(["json_extract(audit_meta_json, '$.session_id') = ?"], [sessionId], scopeKey);
  return queryJournalRows(store, scoped.clauses, "ORDER BY seq ASC", scoped.params);
}
export function readLastJournalRow(store: EngineStoreHandle, scopeKey: string): JournalRow | null {
  const scoped = withScopeClauseCore([], [], scopeKey);
  return queryJournalRows(store, scoped.clauses, "ORDER BY seq DESC LIMIT 1", scoped.params)[0] ?? null;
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

export function readColdJournalRows(
  store: EngineStoreHandle,
  cutoffTs: number,
  maxJournalHotDays: number = DEFAULT_SYSTEM_LIMITS.max_journal_hot_days,
): readonly JournalRow[] {
  return withEngineDb(store, "ro", (db) =>
    db
      .all<JournalSqlRow>("SELECT * FROM journal WHERE ingest_ts < ? ORDER BY seq ASC LIMIT 1000", [cutoffTs - maxJournalHotDays * DAY_MS])
      .map(decodeJournalRow),
  );
}
export function deleteArchivedJournalRows(store: EngineStoreHandle, seqs: readonly number[]): number {
  if (seqs.length === 0) return 0;
  return withEngineDb(store, "immediate", (db) => {
    let total = 0;
    for (let i = 0; i < seqs.length; i += 500) {
      const chunk = seqs.slice(i, i + 500);
      total += db.run(`DELETE FROM journal WHERE seq IN (${chunk.map(() => "?").join(", ")})`, chunk).changes;
    }
    return total;
  });
}
