import { Database } from "bun:sqlite";
import type { JournalRow } from "@capcli/engine";
import type { JournalOutcome } from "@capcli/protocol";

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

function decodeRows(rows: readonly unknown[]): readonly JournalRow[] {
  return rows.flatMap((row) => {
    const decoded = decodeJournalRow(row);
    return decoded !== null ? [decoded] : [];
  });
}

function withReadonlyDb<T>(dbPath: string, fn: (db: Database) => T): T {
  const db = new Database(dbPath, { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export function readCommittedCellJournalRowsAdapter(dbPath: string, cellType: string, scopeKey: string): readonly JournalRow[] {
  return withReadonlyDb(dbPath, (db) =>
    decodeRows(
      db
        .query("SELECT * FROM journal WHERE cell_type = ? AND outcome = 'committed' AND (? = '*' OR scope_key = ?)")
        .all(cellType, scopeKey, scopeKey),
    ),
  );
}

export function readJournalTurnsAdapter(
  dbPath: string,
  filter: {
    readonly cellType?: string | undefined;
    readonly permitId?: string | undefined;
    readonly scopeKey: string;
    readonly sinceTs?: number | undefined;
    readonly outcome?: JournalOutcome | undefined;
    readonly sessionId?: string | undefined;
    readonly limit: number;
  },
): readonly JournalRow[] {
  const clauses: string[] = ["(? = '*' OR scope_key = ?)"];
  const params: (string | number)[] = [filter.scopeKey, filter.scopeKey];
  if (filter.cellType !== undefined) {
    clauses.push("cell_type = ?");
    params.push(filter.cellType);
  }
  if (filter.permitId !== undefined) {
    clauses.push("permit_id = ?");
    params.push(filter.permitId);
  }
  if (filter.sinceTs !== undefined) {
    clauses.push("ingest_ts >= ?");
    params.push(filter.sinceTs);
  }
  if (filter.outcome !== undefined) {
    clauses.push("outcome = ?");
    params.push(filter.outcome);
  }
  if (filter.sessionId !== undefined) {
    clauses.push("json_extract(audit_meta_json, '$.session_id') = ?");
    params.push(filter.sessionId);
  }
  params.push(filter.limit);
  const sql = `SELECT * FROM journal WHERE ${clauses.join(" AND ")} ORDER BY ingest_ts DESC, seq DESC LIMIT ?`;
  return withReadonlyDb(dbPath, (db) => decodeRows(db.query(sql).all(...params)));
}

export function readJournalTurnByIdAdapter(dbPath: string, turnId: string, scopeKey: string): JournalRow | null {
  return withReadonlyDb(dbPath, (db) =>
    decodeJournalRow(
      db.query("SELECT * FROM journal WHERE turn_id = ? AND (? = '*' OR scope_key = ?) LIMIT 1").get(turnId, scopeKey, scopeKey),
    ),
  );
}

export function readJournalByCorrScopedAdapter(
  dbPath: string,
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
  return withReadonlyDb(dbPath, (db) =>
    decodeRows(db.query(`SELECT * FROM journal WHERE ${clauses.join(" AND ")} ORDER BY seq ASC`).all(...params)),
  );
}

export function readSessionJournalRowsAdapter(dbPath: string, sessionId: string, scopeKey: string): readonly JournalRow[] {
  return withReadonlyDb(dbPath, (db) =>
    decodeRows(
      db
        .query(
          "SELECT * FROM journal WHERE json_extract(audit_meta_json, '$.session_id') = ? AND (? = '*' OR scope_key = ?) ORDER BY seq ASC",
        )
        .all(sessionId, scopeKey, scopeKey),
    ),
  );
}

export function readLastJournalRowAdapter(dbPath: string, scopeKey: string): JournalRow | null {
  return withReadonlyDb(dbPath, (db) =>
    decodeJournalRow(db.query("SELECT * FROM journal WHERE (? = '*' OR scope_key = ?) ORDER BY seq DESC LIMIT 1").get(scopeKey, scopeKey)),
  );
}
