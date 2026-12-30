import { DAY_MS, type SqlScalar, type Taint, messageOfTarget } from "@capcli/protocol";
import type { SqliteSession } from "@capcli/runtime";
import { inFilterClauseCore, mergeClauseSetsCore, whereSqlOf, withScopeClauseCore } from "./query-scope.core.js";
import { decodeJournalRow } from "./row-decode.core.js";
import { assertMirrorSyncVerifiableSync } from "./store-policy.core.js";
import type { EngineStore, JournalInsert, JournalSqlRow, TransitionCountRecord, TransitionGroupSqlRow } from "./store.types.js";
import type { JournalRow } from "./store.types.js";

const queryJournalRows = (
  store: EngineStore,
  clauses: readonly string[],
  tailSql: string,
  params: readonly SqlScalar[],
): readonly JournalRow[] =>
  store.txn.withDb("ro", (db) =>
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
  return store.txn.withDb("ro", (db) =>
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
  return store.txn.withDb("ro", (db) =>
    db
      .all<JournalSqlRow>("SELECT * FROM journal WHERE ingest_ts < ? ORDER BY seq ASC LIMIT 1000", [cutoffTs - maxJournalHotDays * DAY_MS])
      .map(decodeJournalRow),
  );
}
export function deleteArchivedJournalRows(store: EngineStore, seqs: readonly number[], mirrorVerified = false): number {
  if (seqs.length === 0) return 0;
  if (!mirrorVerified) assertMirrorSyncVerifiableSync(store);
  return store.txn.withDb("immediate", (db) => {
    let total = 0;
    for (let i = 0; i < seqs.length; i += 500) {
      const chunk = seqs.slice(i, i + 500);
      total += db.run(`DELETE FROM journal WHERE seq IN (${chunk.map(() => "?").join(", ")})`, chunk).changes;
    }
    if (total > 0) store.txn.bumpSeq(db, "meta");
    return total;
  });
}

interface SystemJournalInput {
  readonly turn_id: string;
  readonly target: string;
  readonly cell_type: string;
  readonly partition_key: string;
  readonly scope_key: string;
  readonly nowMs: number;
  readonly state_diff_json: string;
  readonly commit_seq: number;
  readonly state_epoch: number;
  readonly schema_ver: number;
  readonly taint: Taint;
  readonly post_state_zst: Uint8Array | null;
}

export function systemJournalInsert(input: SystemJournalInput): JournalInsert {
  return {
    turn_id: input.turn_id,
    signal_id: "",
    corr_id: "",
    target: input.target,
    cell_type: input.cell_type,
    partition_key: input.partition_key,
    scope_key: input.scope_key,
    permit_id: "",
    audit_meta_json: null,
    input_json: "{}",
    pre_state_json: null,
    prefetched_json: null,
    ctx_ts: input.nowMs,
    outcome: "committed",
    duration_ms: 0,
    attempts: 0,
    budget_spent: 0,
    error_code: null,
    state_diff_json: input.state_diff_json,
    effects_json: "[]",
    logs_json: "[]",
    ingest_ts: input.nowMs,
    commit_seq: input.commit_seq,
    state_epoch: input.state_epoch,
    schema_ver: input.schema_ver,
    taint: input.taint,
    deleted_at: null,
    post_state_zst: input.post_state_zst,
  };
}

export function insertJournalInTxn(db: SqliteSession, row: JournalInsert): void {
  db.run(
    "INSERT OR IGNORE INTO journal (turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json, prefetched_json, ctx_ts, outcome, duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts, commit_seq, state_epoch, schema_ver, taint, deleted_at, post_state_zst) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      row.turn_id,
      row.signal_id,
      row.corr_id,
      row.target,
      row.cell_type,
      row.partition_key,
      row.scope_key,
      row.permit_id,
      row.audit_meta_json,
      row.input_json,
      row.pre_state_json,
      row.prefetched_json,
      row.ctx_ts,
      row.outcome,
      row.duration_ms,
      row.attempts,
      row.budget_spent,
      row.error_code,
      row.state_diff_json,
      row.effects_json,
      row.logs_json,
      row.ingest_ts,
      row.commit_seq ?? null,
      row.state_epoch ?? 0,
      row.schema_ver ?? 1,
      row.taint ?? "clean",
      row.deleted_at ?? null,
      row.post_state_zst ?? null,
    ],
  );
}

export interface JournalTailFilter {
  readonly afterSeq: number;
  readonly limit: number;
  readonly cellTypes?: readonly string[] | undefined;
  readonly scopeKeys?: readonly string[] | undefined;
  readonly outcomes?: readonly string[] | undefined;
}

export function readJournalTailRows(store: EngineStore, filter: JournalTailFilter): readonly JournalRow[] {
  const { clauses, params } = mergeClauseSetsCore(
    { clauses: ["commit_seq IS NOT NULL", "commit_seq > ?"], params: [filter.afterSeq] },
    inFilterClauseCore("cell_type", filter.cellTypes, true),
    inFilterClauseCore("scope_key", filter.scopeKeys, true),
    inFilterClauseCore("outcome", filter.outcomes),
  );
  return store.txn.withDb("ro", (db) =>
    db
      .all<JournalSqlRow>(`SELECT * FROM journal WHERE ${clauses.join(" AND ")} ORDER BY commit_seq ASC LIMIT ?`, [...params, filter.limit])
      .map(decodeJournalRow),
  );
}

export function readMinRetainedCommitSeq(store: EngineStore): number | null {
  return store.txn.withDb(
    "ro",
    (db) =>
      db.get<{ min_seq: number | null }>("SELECT MIN(commit_seq) AS min_seq FROM journal WHERE commit_seq IS NOT NULL")?.min_seq ?? null,
  );
}
