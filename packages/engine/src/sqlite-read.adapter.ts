import { Database } from "bun:sqlite";
import {
  type EngineStoreHandle,
  JOURNAL_OUTCOMES,
  type JournalTurnsFilter,
  type LiveCellSummary,
  createCapcliError,
  parseTargetPrefix,
} from "@capcli/protocol";
import { asSqlRecord, optSqlStr, reqSqlNum, reqSqlStr } from "./sqlite-row.core";
import type { JournalRow } from "./store.types";

function pushScopeClause(clauses: string[], params: (string | number)[], scopeKey: string): void {
  if (scopeKey !== "*") {
    clauses.push("scope_key = ?");
    params.push(scopeKey);
  }
}

const whereSqlOf = (clauses: readonly string[]): string => (clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "");

function decodeJournalRow(value: unknown): JournalRow {
  const r = asSqlRecord(value);
  const outcome = JOURNAL_OUTCOMES.find((o) => o === r["outcome"]);
  if (outcome === undefined) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt journal outcome", "engine");
  return {
    seq: reqSqlNum(r, "seq"),
    turn_id: reqSqlStr(r, "turn_id"),
    signal_id: reqSqlStr(r, "signal_id"),
    corr_id: reqSqlStr(r, "corr_id"),
    target: reqSqlStr(r, "target"),
    cell_type: reqSqlStr(r, "cell_type"),
    partition_key: reqSqlStr(r, "partition_key"),
    scope_key: reqSqlStr(r, "scope_key"),
    permit_id: reqSqlStr(r, "permit_id"),
    audit_meta_json: optSqlStr(r, "audit_meta_json"),
    input_json: reqSqlStr(r, "input_json"),
    pre_state_json: optSqlStr(r, "pre_state_json"),
    prefetched_json: optSqlStr(r, "prefetched_json"),
    ctx_ts: reqSqlNum(r, "ctx_ts"),
    outcome,
    duration_ms: reqSqlNum(r, "duration_ms"),
    attempts: reqSqlNum(r, "attempts"),
    budget_spent: reqSqlNum(r, "budget_spent"),
    error_code: optSqlStr(r, "error_code"),
    state_diff_json: optSqlStr(r, "state_diff_json"),
    effects_json: reqSqlStr(r, "effects_json"),
    logs_json: reqSqlStr(r, "logs_json"),
    ingest_ts: reqSqlNum(r, "ingest_ts"),
  };
}

function withReadonlyCapcliDb<T>(dbPath: string, fn: (db: Database) => T): T {
  const db = new Database(dbPath, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    return fn(db);
  } finally {
    db.close();
  }
}

function queryJournalRows(
  dbPath: string,
  clauses: readonly string[],
  tailSql: string,
  params: readonly (string | number)[],
): readonly JournalRow[] {
  return withReadonlyCapcliDb(dbPath, (db) =>
    db
      .query(`SELECT * FROM journal ${whereSqlOf(clauses)} ${tailSql}`)
      .all(...params)
      .map(decodeJournalRow),
  );
}

export function readCommittedCellJournalRowsAdapter(store: EngineStoreHandle, cellType: string, scopeKey: string): readonly JournalRow[] {
  const clauses = ["cell_type = ?", "outcome = 'committed'"];
  const params: (string | number)[] = [cellType];
  pushScopeClause(clauses, params, scopeKey);
  return queryJournalRows(store.dbPath, clauses, "ORDER BY seq ASC", params);
}

export function readJournalTurnsAdapter(store: EngineStoreHandle, filter: JournalTurnsFilter): readonly JournalRow[] {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  pushScopeClause(clauses, params, filter.scopeKey);
  const optionalClauses: readonly [string, string | number | undefined][] = [
    ["cell_type = ?", filter.cellType],
    ["permit_id = ?", filter.permitId],
    ["ingest_ts >= ?", filter.sinceTs],
    ["outcome = ?", filter.outcome],
    ["json_extract(audit_meta_json, '$.session_id') = ?", filter.sessionId],
  ];
  for (const [clause, value] of optionalClauses)
    if (value !== undefined) {
      clauses.push(clause);
      params.push(value);
    }
  params.push(filter.limit);
  return queryJournalRows(store.dbPath, clauses, "ORDER BY ingest_ts DESC, seq DESC LIMIT ?", params);
}

export function readJournalTurnByIdAdapter(store: EngineStoreHandle, turnId: string, scopeKey: string): JournalRow | null {
  const clauses = ["turn_id = ?"];
  const params: (string | number)[] = [turnId];
  pushScopeClause(clauses, params, scopeKey);
  return queryJournalRows(store.dbPath, clauses, "LIMIT 1", params)[0] ?? null;
}

export function readJournalByCorrScopedAdapter(
  store: EngineStoreHandle,
  corrId: string,
  scopeKey: string,
  sessionId?: string,
): readonly JournalRow[] {
  const clauses = ["corr_id = ?"];
  const params: (string | number)[] = [corrId];
  pushScopeClause(clauses, params, scopeKey);
  if (sessionId !== undefined) {
    clauses.push("json_extract(audit_meta_json, '$.session_id') = ?");
    params.push(sessionId);
  }
  return queryJournalRows(store.dbPath, clauses, "ORDER BY seq ASC", params);
}

export function readSessionJournalRowsAdapter(store: EngineStoreHandle, sessionId: string, scopeKey: string): readonly JournalRow[] {
  const clauses = ["json_extract(audit_meta_json, '$.session_id') = ?"];
  const params: (string | number)[] = [sessionId];
  pushScopeClause(clauses, params, scopeKey);
  return queryJournalRows(store.dbPath, clauses, "ORDER BY seq ASC", params);
}

export function readLastJournalRowAdapter(store: EngineStoreHandle, scopeKey: string): JournalRow | null {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  pushScopeClause(clauses, params, scopeKey);
  return queryJournalRows(store.dbPath, clauses, "ORDER BY seq DESC LIMIT 1", params)[0] ?? null;
}

export function readCellSummariesAdapter(store: EngineStoreHandle, scopeKey: string): readonly LiveCellSummary[] {
  return withReadonlyCapcliDb(store.dbPath, (db) => {
    const cellClauses = ["deleted_at IS NULL"];
    const cellParams: (string | number)[] = [];
    pushScopeClause(cellClauses, cellParams, scopeKey);
    const dlqClauses = ["status = 'dlq'"];
    const dlqParams: (string | number)[] = [];
    pushScopeClause(dlqClauses, dlqParams, scopeKey);
    const cellRows = db
      .query(`SELECT cell_type, status, COUNT(*) AS cnt FROM cells ${whereSqlOf(cellClauses)} GROUP BY cell_type, status`)
      .all(...cellParams);
    const dlqRows = db.query(`SELECT target, COUNT(*) AS cnt FROM signals ${whereSqlOf(dlqClauses)} GROUP BY target`).all(...dlqParams);
    const map = new Map<string, { rows: number; statuses: Record<string, number>; quarantined: number; dlq: number }>();
    const getAcc = (cellType: string) => {
      let acc = map.get(cellType);
      if (acc === undefined) {
        acc = { rows: 0, statuses: {}, quarantined: 0, dlq: 0 };
        map.set(cellType, acc);
      }
      return acc;
    };
    for (const r of cellRows) {
      const rec = asSqlRecord(r);
      const acc = getAcc(reqSqlStr(rec, "cell_type"));
      const status = reqSqlStr(rec, "status");
      const cnt = reqSqlNum(rec, "cnt");
      acc.rows += cnt;
      acc.statuses[status] = (acc.statuses[status] ?? 0) + cnt;
      if (status === "quarantined") acc.quarantined += cnt;
    }
    for (const d of dlqRows) {
      const rec = asSqlRecord(d);
      const cellType = parseTargetPrefix(reqSqlStr(rec, "target")).cellId;
      if (cellType.length > 0) getAcc(cellType).dlq += reqSqlNum(rec, "cnt");
    }
    return [...map.entries()].map(([cell_type, v]) => ({
      cell_type,
      rows: v.rows,
      status_counts: v.statuses,
      quarantined: v.quarantined,
      dlq: v.dlq,
    }));
  });
}

export function readResourceAmbiguousCountAdapter(
  store: EngineStoreHandle,
  resourceId: string | null,
  scopeKey: string,
): Readonly<Record<string, number>> {
  const clauses = ["status = 'ambiguous'"];
  const params: (string | number)[] = [];
  if (resourceId !== null) {
    clauses.push("resource_id = ?");
    params.push(resourceId);
  }
  pushScopeClause(clauses, params, scopeKey);
  return withReadonlyCapcliDb(store.dbPath, (db) =>
    Object.fromEntries(
      db
        .query(`SELECT resource_id, COUNT(*) AS cnt FROM io_outbox ${whereSqlOf(clauses)} GROUP BY resource_id`)
        .all(...params)
        .map((r) => {
          const rec = asSqlRecord(r);
          return [reqSqlStr(rec, "resource_id"), reqSqlNum(rec, "cnt")] as const;
        }),
    ),
  );
}
