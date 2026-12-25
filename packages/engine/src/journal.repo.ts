import { DAY_MS, type SqlScalar, messageOfTarget } from "@capcli/protocol";
import { whereSqlOf, withScopeClauseCore } from "./query-scope.core.js";
import { decodeJournalRow } from "./row-decode.core.js";
import { redactVaultLiteralsCore } from "./secret-leak.core.js";
import { withEngineDb } from "./store-txn.core.js";
import type {
  EngineStore,
  JournalInsert,
  JournalSqlRow,
  StoreSession,
  TransitionCountRecord,
  TransitionGroupSqlRow,
} from "./store.types.js";
import type { JournalRow } from "./store.types.js";

const queryJournalRows = (
  store: EngineStore,
  clauses: readonly string[],
  tailSql: string,
  params: readonly SqlScalar[],
): readonly JournalRow[] =>
  withEngineDb(store, "ro", (db) =>
    db.all<JournalSqlRow>(`SELECT * FROM journal ${whereSqlOf(clauses)} ${tailSql}`, params).map(decodeJournalRow),
  );
export function readCommittedCellJournalRows(store: EngineStore, cellType: string, scopeKey: string): readonly JournalRow[] {
  const scoped = withScopeClauseCore(["cell_type = ?", "outcome = 'committed'"], [cellType], scopeKey);
  return queryJournalRows(store, scoped.clauses, "ORDER BY seq ASC", scoped.params);
}
export function readJournalTurnById(store: EngineStore, turnId: string, scopeKey: string): JournalRow | null {
  const scoped = withScopeClauseCore(["turn_id = ?"], [turnId], scopeKey);
  return queryJournalRows(store, scoped.clauses, "LIMIT 1", scoped.params)[0] ?? null;
}
export function readJournalByCorrScoped(store: EngineStore, corrId: string, scopeKey: string, sessionId?: string): readonly JournalRow[] {
  const scoped = withScopeClauseCore(["corr_id = ?"], [corrId], scopeKey);
  const clauses = sessionId !== undefined ? [...scoped.clauses, "json_extract(audit_meta_json, '$.session_id') = ?"] : scoped.clauses;
  const params = sessionId !== undefined ? [...scoped.params, sessionId] : scoped.params;
  return queryJournalRows(store, clauses, "ORDER BY seq ASC", params);
}
export function readSessionJournalRows(store: EngineStore, sessionId: string, scopeKey: string): readonly JournalRow[] {
  const scoped = withScopeClauseCore(["json_extract(audit_meta_json, '$.session_id') = ?"], [sessionId], scopeKey);
  return queryJournalRows(store, scoped.clauses, "ORDER BY seq ASC", scoped.params);
}
export function readLastJournalRow(store: EngineStore, scopeKey: string): JournalRow | null {
  const scoped = withScopeClauseCore([], [], scopeKey);
  return queryJournalRows(store, scoped.clauses, "ORDER BY seq DESC LIMIT 1", scoped.params)[0] ?? null;
}
export function readCommittedTransitionCounts(store: EngineStore, cellType: string, scopeKey: string): readonly TransitionCountRecord[] {
  const scoped = scopeKey !== "*";
  const sql = `SELECT target, json_extract(state_diff_json, '$.before.status') AS from_status, json_extract(state_diff_json, '$.after.status') AS to_status, COUNT(*) AS cnt FROM journal WHERE cell_type = ? AND outcome = 'committed'${scoped ? " AND scope_key = ?" : ""} AND state_diff_json IS NOT NULL GROUP BY target, from_status, to_status`;
  return withEngineDb(store, "ro", (db) =>
    db
      .all<TransitionGroupSqlRow>(sql, scoped ? [cellType, scopeKey] : [cellType])
      .filter((r): r is TransitionGroupSqlRow & { readonly to_status: string } => r.to_status !== null)
      .map((r) => {
        let message: string;
        try {
          message = messageOfTarget(r.target);
        } catch {
          message = r.target;
        }
        return { message, fromStatus: r.from_status, toStatus: r.to_status, count: r.cnt };
      }),
  );
}

export function readColdJournalRows(store: EngineStore, cutoffTs: number, maxJournalHotDays: number): readonly JournalRow[] {
  return withEngineDb(store, "ro", (db) =>
    db
      .all<JournalSqlRow>("SELECT * FROM journal WHERE ingest_ts < ? ORDER BY seq ASC LIMIT 1000", [cutoffTs - maxJournalHotDays * DAY_MS])
      .map(decodeJournalRow),
  );
}
export function deleteArchivedJournalRows(store: EngineStore, seqs: readonly number[]): number {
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

/** Raw journal insert; vault literals are redacted from every text field except permit_id. */
export function insertJournalInTxn(db: StoreSession, row: JournalInsert, vaultLiterals: readonly string[]): void {
  const redact = (text: string | null): string | null =>
    text === null || vaultLiterals.length === 0 ? text : redactVaultLiteralsCore(text, vaultLiterals).text;
  db.run(
    "INSERT OR IGNORE INTO journal (turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json, prefetched_json, ctx_ts, outcome, duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      redact(row.turn_id),
      redact(row.signal_id),
      redact(row.corr_id),
      redact(row.target),
      redact(row.cell_type),
      redact(row.partition_key),
      redact(row.scope_key),
      row.permit_id,
      redact(row.audit_meta_json),
      redact(row.input_json),
      redact(row.pre_state_json),
      redact(row.prefetched_json),
      row.ctx_ts,
      row.outcome,
      row.duration_ms,
      row.attempts,
      row.budget_spent,
      row.error_code,
      redact(row.state_diff_json),
      redact(row.effects_json),
      redact(row.logs_json),
      row.ingest_ts,
    ],
  );
}
