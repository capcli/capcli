import { Database } from "bun:sqlite";
import {
  type EngineStoreHandle,
  JOURNAL_OUTCOMES,
  type JournalTurnsFilter,
  type LiveCellSummary,
  createCapcliError,
  parseTargetPrefix,
} from "@capcli/protocol";
import type { JournalRow } from "./store.types";

const reqStr = (rec: Record<string, unknown>, k: string): string => {
  const v = rec[k];
  if (typeof v !== "string") throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite column ${k}`, "engine");
  return v;
};

const optStr = (rec: Record<string, unknown>, k: string): string | null => {
  const v = rec[k];
  if (v !== null && typeof v !== "string") throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite column ${k}`, "engine");
  return v;
};

const reqNum = (rec: Record<string, unknown>, k: string): number => {
  const v = rec[k];
  if (typeof v !== "number" || !Number.isFinite(v)) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite column ${k}`, "engine");
  return v;
};

const asRecord = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt sqlite row object", "engine");
  }
  return Object.fromEntries(Object.entries(value));
};

function decodeJournalRow(value: unknown): JournalRow {
  const r = asRecord(value);
  const outcome = JOURNAL_OUTCOMES.find((o) => o === r["outcome"]);
  if (outcome === undefined) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt journal outcome", "engine");
  return {
    seq: reqNum(r, "seq"),
    turn_id: reqStr(r, "turn_id"),
    signal_id: reqStr(r, "signal_id"),
    corr_id: reqStr(r, "corr_id"),
    target: reqStr(r, "target"),
    cell_type: reqStr(r, "cell_type"),
    partition_key: reqStr(r, "partition_key"),
    scope_key: reqStr(r, "scope_key"),
    permit_id: reqStr(r, "permit_id"),
    audit_meta_json: optStr(r, "audit_meta_json"),
    input_json: reqStr(r, "input_json"),
    pre_state_json: optStr(r, "pre_state_json"),
    prefetched_json: optStr(r, "prefetched_json"),
    ctx_ts: reqNum(r, "ctx_ts"),
    outcome,
    duration_ms: reqNum(r, "duration_ms"),
    attempts: reqNum(r, "attempts"),
    budget_spent: reqNum(r, "budget_spent"),
    error_code: optStr(r, "error_code"),
    state_diff_json: optStr(r, "state_diff_json"),
    effects_json: reqStr(r, "effects_json"),
    logs_json: reqStr(r, "logs_json"),
    ingest_ts: reqNum(r, "ingest_ts"),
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

function queryJournalRows(dbPath: string, whereSql: string, tailSql: string, params: readonly (string | number)[]): readonly JournalRow[] {
  return withReadonlyCapcliDb(dbPath, (db) =>
    db
      .query(`SELECT * FROM journal WHERE ${whereSql} ${tailSql}`)
      .all(...params)
      .map(decodeJournalRow),
  );
}

export function readCommittedCellJournalRowsAdapter(store: EngineStoreHandle, cellType: string, scopeKey: string): readonly JournalRow[] {
  return queryJournalRows(store.dbPath, "cell_type = ? AND outcome = 'committed' AND (? = '*' OR scope_key = ?)", "ORDER BY seq ASC", [
    cellType,
    scopeKey,
    scopeKey,
  ]);
}

export function readJournalTurnsAdapter(store: EngineStoreHandle, filter: JournalTurnsFilter): readonly JournalRow[] {
  const clauses: string[] = ["(? = '*' OR scope_key = ?)"];
  const params: (string | number)[] = [filter.scopeKey, filter.scopeKey];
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
  return queryJournalRows(store.dbPath, clauses.join(" AND "), "ORDER BY ingest_ts DESC, seq DESC LIMIT ?", params);
}

export function readJournalTurnByIdAdapter(store: EngineStoreHandle, turnId: string, scopeKey: string): JournalRow | null {
  return queryJournalRows(store.dbPath, "turn_id = ? AND (? = '*' OR scope_key = ?)", "LIMIT 1", [turnId, scopeKey, scopeKey])[0] ?? null;
}

export function readJournalByCorrScopedAdapter(
  store: EngineStoreHandle,
  corrId: string,
  scopeKey: string,
  sessionId?: string,
): readonly JournalRow[] {
  const clauses = ["corr_id = ?", "(? = '*' OR scope_key = ?)"];
  const params: string[] = [corrId, scopeKey, scopeKey];
  if (sessionId !== undefined) {
    clauses.push("json_extract(audit_meta_json, '$.session_id') = ?");
    params.push(sessionId);
  }
  return queryJournalRows(store.dbPath, clauses.join(" AND "), "ORDER BY seq ASC", params);
}

export function readSessionJournalRowsAdapter(store: EngineStoreHandle, sessionId: string, scopeKey: string): readonly JournalRow[] {
  return queryJournalRows(
    store.dbPath,
    "json_extract(audit_meta_json, '$.session_id') = ? AND (? = '*' OR scope_key = ?)",
    "ORDER BY seq ASC",
    [sessionId, scopeKey, scopeKey],
  );
}

export function readLastJournalRowAdapter(store: EngineStoreHandle, scopeKey: string): JournalRow | null {
  return queryJournalRows(store.dbPath, "(? = '*' OR scope_key = ?)", "ORDER BY seq DESC LIMIT 1", [scopeKey, scopeKey])[0] ?? null;
}

export function readCellSummariesAdapter(store: EngineStoreHandle, scopeKey: string): readonly LiveCellSummary[] {
  return withReadonlyCapcliDb(store.dbPath, (db) => {
    const cellRows = db
      .query(
        "SELECT cell_type, status, COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND (? = '*' OR scope_key = ?) GROUP BY cell_type, status",
      )
      .all(scopeKey, scopeKey);
    const dlqRows = db
      .query("SELECT target, COUNT(*) AS cnt FROM signals WHERE status = 'dlq' AND (? = '*' OR scope_key = ?) GROUP BY target")
      .all(scopeKey, scopeKey);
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
      const rec = asRecord(r);
      const acc = getAcc(reqStr(rec, "cell_type"));
      const status = reqStr(rec, "status");
      const cnt = reqNum(rec, "cnt");
      acc.rows += cnt;
      acc.statuses[status] = (acc.statuses[status] ?? 0) + cnt;
      if (status === "quarantined") acc.quarantined += cnt;
    }
    for (const d of dlqRows) {
      const rec = asRecord(d);
      const cellType = parseTargetPrefix(reqStr(rec, "target")).cellId;
      if (cellType.length > 0) getAcc(cellType).dlq += reqNum(rec, "cnt");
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
  return withReadonlyCapcliDb(store.dbPath, (db) =>
    Object.fromEntries(
      db
        .query(
          "SELECT resource_id, COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous' AND (? IS NULL OR resource_id = ?) AND (? = '*' OR scope_key = ?) GROUP BY resource_id",
        )
        .all(resourceId, resourceId, scopeKey, scopeKey)
        .map((r) => {
          const rec = asRecord(r);
          return [reqStr(rec, "resource_id"), reqNum(rec, "cnt")] as const;
        }),
    ),
  );
}
