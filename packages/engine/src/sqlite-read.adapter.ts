import { Database } from "bun:sqlite";
import {
  type EngineStoreHandle,
  type JournalOutcome,
  type JournalTurnsFilter,
  type LiveCellSummary,
  parseTargetPrefix,
} from "@capcli/protocol";
import type { JournalRow } from "./store.types";

const JOURNAL_OUTCOMES: readonly JournalOutcome[] = [
  "committed",
  "denied",
  "cell_fault",
  "engine_fault",
  "cancelled",
  "cancelled_revoked",
  "dlq",
  "expired",
  "ambiguous",
];

const JOURNAL_COLS = [
  "seq",
  "turn_id",
  "signal_id",
  "corr_id",
  "target",
  "cell_type",
  "partition_key",
  "scope_key",
  "permit_id",
  "audit_meta_json",
  "input_json",
  "pre_state_json",
  "prefetched_json",
  "ctx_ts",
  "outcome",
  "duration_ms",
  "attempts",
  "budget_spent",
  "error_code",
  "state_diff_json",
  "effects_json",
  "logs_json",
  "ingest_ts",
] as const;

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const optStr = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number => (typeof v === "number" ? v : 0);

function hasProps<const K extends string>(value: unknown, keys: readonly K[]): value is Record<K, unknown> {
  return typeof value === "object" && value !== null && keys.every((k) => k in value);
}

function decodeJournalRow(value: unknown): JournalRow | null {
  if (typeof value !== "object" || value === null) return null;
  const entries = new Map(Object.entries(value));
  if (!JOURNAL_COLS.every((k) => entries.has(k))) return null;
  const outcome = JOURNAL_OUTCOMES.find((o) => o === entries.get("outcome"));
  if (outcome === undefined) return null;
  return {
    seq: num(entries.get("seq")),
    turn_id: str(entries.get("turn_id")),
    signal_id: str(entries.get("signal_id")),
    corr_id: str(entries.get("corr_id")),
    target: str(entries.get("target")),
    cell_type: str(entries.get("cell_type")),
    partition_key: str(entries.get("partition_key")),
    scope_key: str(entries.get("scope_key")),
    permit_id: str(entries.get("permit_id")),
    audit_meta_json: optStr(entries.get("audit_meta_json")),
    input_json: str(entries.get("input_json")),
    pre_state_json: optStr(entries.get("pre_state_json")),
    prefetched_json: optStr(entries.get("prefetched_json")),
    ctx_ts: num(entries.get("ctx_ts")),
    outcome,
    duration_ms: num(entries.get("duration_ms")),
    attempts: num(entries.get("attempts")),
    budget_spent: num(entries.get("budget_spent")),
    error_code: optStr(entries.get("error_code")),
    state_diff_json: optStr(entries.get("state_diff_json")),
    effects_json: str(entries.get("effects_json")),
    logs_json: str(entries.get("logs_json")),
    ingest_ts: num(entries.get("ingest_ts")),
  };
}

function withReadonlyCapcliDb<T>(dbPath: string, fn: (db: Database) => T): T {
  const db = new Database(dbPath, { readonly: true });
  try {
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
      .flatMap((row) => {
        const decoded = decodeJournalRow(row);
        return decoded !== null ? [decoded] : [];
      }),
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
  const optionalClauses: readonly [boolean, string, string | number | undefined][] = [
    [filter.cellType !== undefined, "cell_type = ?", filter.cellType],
    [filter.permitId !== undefined, "permit_id = ?", filter.permitId],
    [filter.sinceTs !== undefined, "ingest_ts >= ?", filter.sinceTs],
    [filter.outcome !== undefined, "outcome = ?", filter.outcome],
    [filter.sessionId !== undefined, "json_extract(audit_meta_json, '$.session_id') = ?", filter.sessionId],
  ];
  for (const [present, clause, value] of optionalClauses) {
    if (present && value !== undefined) {
      clauses.push(clause);
      params.push(value);
    }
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
      if (!hasProps(r, ["cell_type", "status", "cnt"])) continue;
      const acc = getAcc(str(r.cell_type));
      acc.rows += num(r.cnt);
      acc.statuses[str(r.status)] = (acc.statuses[str(r.status)] ?? 0) + num(r.cnt);
      if (r.status === "quarantined") acc.quarantined += num(r.cnt);
    }
    for (const d of dlqRows) {
      if (!hasProps(d, ["target", "cnt"])) continue;
      const cellType = parseTargetPrefix(str(d.target)).cellId;
      if (cellType.length > 0) getAcc(cellType).dlq += num(d.cnt);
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
        .flatMap((r) => (hasProps(r, ["resource_id", "cnt"]) ? ([[str(r.resource_id), num(r.cnt)]] as const) : [])),
    ),
  );
}
