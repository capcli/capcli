import { DAY_MS, type SqlScalar, messageOfTarget } from "@capcli/protocol";
import { BUNDLE_CHANGED_TARGET } from "./log.core.js";
import { whereSqlOf, withScopeClauseCore } from "./query-scope.core.js";
import { decodeJournalRow } from "./row-decode.core.js";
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

/**
 * Raw journal insert. Rows arrive pre-redacted by construction: schema
 * redaction in dispatch plus the injected vault.scan gate on admit/worker
 * output; the kernel holds no vault literals to redact with.
 */
export function insertJournalInTxn(db: StoreSession, row: JournalInsert): void {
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

export interface JournalSnapshotFilter {
  readonly cellTypes?: readonly string[] | undefined;
  readonly scopeKeys?: readonly string[] | undefined;
}

/**
 * Latest changefeed row per cell (state snapshot): the mutating journal row
 * with the greatest commit_seq for each (cell_type, scope_key, partition_key).
 */
export function readJournalSnapshotRows(store: EngineStore, filter: JournalSnapshotFilter): readonly JournalRow[] {
  const clauses: string[] = ["j.commit_seq IS NOT NULL", "j.cell_type != ''"];
  const params: SqlScalar[] = [];
  if (filter.cellTypes !== undefined && filter.cellTypes.length > 0) {
    clauses.push(`j.cell_type IN (${filter.cellTypes.map(() => "?").join(", ")})`);
    params.push(...filter.cellTypes);
  }
  if (filter.scopeKeys !== undefined && filter.scopeKeys.length > 0) {
    clauses.push(`j.scope_key IN (${filter.scopeKeys.map(() => "?").join(", ")})`);
    params.push(...filter.scopeKeys);
  }
  const sql = `SELECT j.* FROM journal j JOIN (SELECT cell_type, scope_key, partition_key, MAX(commit_seq) AS max_seq FROM journal WHERE commit_seq IS NOT NULL AND cell_type != '' GROUP BY cell_type, scope_key, partition_key) latest ON j.cell_type = latest.cell_type AND j.scope_key = latest.scope_key AND j.partition_key = latest.partition_key AND j.commit_seq = latest.max_seq WHERE ${clauses.join(" AND ")} ORDER BY j.commit_seq ASC`;
  return withEngineDb(store, "ro", (db) => db.all<JournalSqlRow>(sql, params).map(decodeJournalRow));
}

export interface JournalTailFilter {
  readonly afterSeq: number;
  readonly limit: number;
  readonly cellTypes?: readonly string[] | undefined;
  readonly scopeKeys?: readonly string[] | undefined;
  readonly outcomes?: readonly string[] | undefined;
}

/** Changefeed rows (mutate/delete + bundle_changed) after a commit_seq cursor, ascending. */
export function readJournalTailRows(store: EngineStore, filter: JournalTailFilter): readonly JournalRow[] {
  const clauses: string[] = ["commit_seq IS NOT NULL", "commit_seq > ?"];
  const params: SqlScalar[] = [filter.afterSeq];
  if (filter.cellTypes !== undefined && filter.cellTypes.length > 0) {
    clauses.push(`(cell_type IN (${filter.cellTypes.map(() => "?").join(", ")}) OR cell_type = '')`);
    params.push(...filter.cellTypes);
  }
  if (filter.scopeKeys !== undefined && filter.scopeKeys.length > 0) {
    clauses.push(`(scope_key IN (${filter.scopeKeys.map(() => "?").join(", ")}) OR scope_key = '')`);
    params.push(...filter.scopeKeys);
  }
  if (filter.outcomes !== undefined && filter.outcomes.length > 0) {
    clauses.push(`outcome IN (${filter.outcomes.map(() => "?").join(", ")})`);
    params.push(...filter.outcomes);
  }
  params.push(filter.limit);
  return withEngineDb(store, "ro", (db) =>
    db
      .all<JournalSqlRow>(`SELECT * FROM journal WHERE ${clauses.join(" AND ")} ORDER BY commit_seq ASC LIMIT ?`, params)
      .map(decodeJournalRow),
  );
}

/** Smallest retained changefeed commit_seq, or null when the feed is empty. */
export function readMinRetainedCommitSeq(store: EngineStore): number | null {
  return withEngineDb(
    store,
    "ro",
    (db) =>
      db.get<{ min_seq: number | null }>("SELECT MIN(commit_seq) AS min_seq FROM journal WHERE commit_seq IS NOT NULL")?.min_seq ?? null,
  );
}

export interface BundleChangedFact {
  readonly fromSha: string | null;
  readonly toSha: string;
  readonly direction: "forward" | "rollback";
  readonly schemaHash: string;
}

/**
 * Insert the bundle_changed changefeed row inside the cutover transaction.
 * The fact rides in state_diff_json; log.core decodes it back to the
 * ChangefeedEntry union. Caller bumps commit_seq in the same txn.
 */
export function insertBundleChangedInTxn(db: StoreSession, commitSeq: number, fact: BundleChangedFact, nowMs: number): void {
  insertJournalInTxn(db, {
    turn_id: `bundle_changed_${commitSeq}`,
    signal_id: "",
    corr_id: "",
    target: BUNDLE_CHANGED_TARGET,
    cell_type: "",
    partition_key: "",
    scope_key: "",
    permit_id: "",
    audit_meta_json: null,
    input_json: "{}",
    pre_state_json: null,
    prefetched_json: null,
    ctx_ts: nowMs,
    outcome: "committed",
    duration_ms: 0,
    attempts: 0,
    budget_spent: 0,
    error_code: null,
    state_diff_json: JSON.stringify({
      from_sha: fact.fromSha,
      to_sha: fact.toSha,
      direction: fact.direction,
      schema_hash: fact.schemaHash,
    }),
    effects_json: "[]",
    logs_json: "[]",
    ingest_ts: nowMs,
    commit_seq: commitSeq,
    state_epoch: 0,
    schema_ver: 1,
    taint: "clean",
    deleted_at: null,
    post_state_zst: null,
  });
}
