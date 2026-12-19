import {
  AWAITING_APPROVAL_STATUS,
  type AttentionSnapshot,
  type EngineStoreHandle,
  type JcsObject,
  type JournalTurnsFilter,
  type LiveCellSummary,
  encodeBase64PureCore,
  parseSignalTarget,
} from "@capcli/protocol";
import { safeParseTargetCellPartsCore } from "./dispatch.core";
import type { ObservedTransition, ReadonlyViewRows } from "./driver.types";
import { countRows, withEngineDb } from "./sqlite-pool.adapter";
import type { JournalSqlRow } from "./sqlite-row.core";
import { type SqlScalar, decodeJournalRow } from "./sqlite-row.core";
import type { JournalRow } from "./store.types";

function pushScopeClause(clauses: string[], params: (string | number)[], scopeKey: string): void {
  if (scopeKey !== "*") {
    clauses.push("scope_key = ?");
    params.push(scopeKey);
  }
}

const whereSqlOf = (clauses: readonly string[]): string => (clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "");

function queryJournalRows(
  store: EngineStoreHandle,
  clauses: readonly string[],
  tailSql: string,
  params: readonly (string | number)[],
): readonly JournalRow[] {
  return withEngineDb(store, "ro", (db) =>
    db
      .query<JournalSqlRow, (string | number)[]>(`SELECT * FROM journal ${whereSqlOf(clauses)} ${tailSql}`)
      .all(...params)
      .map(decodeJournalRow),
  );
}

export function readCommittedCellJournalRowsAdapter(store: EngineStoreHandle, cellType: string, scopeKey: string): readonly JournalRow[] {
  const clauses = ["cell_type = ?", "outcome = 'committed'"];
  const params: (string | number)[] = [cellType];
  pushScopeClause(clauses, params, scopeKey);
  return queryJournalRows(store, clauses, "ORDER BY seq ASC", params);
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
  return queryJournalRows(store, clauses, "ORDER BY ingest_ts DESC, seq DESC LIMIT ?", params);
}

export function readJournalTurnByIdAdapter(store: EngineStoreHandle, turnId: string, scopeKey: string): JournalRow | null {
  const clauses = ["turn_id = ?"];
  const params: (string | number)[] = [turnId];
  pushScopeClause(clauses, params, scopeKey);
  return queryJournalRows(store, clauses, "LIMIT 1", params)[0] ?? null;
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
  return queryJournalRows(store, clauses, "ORDER BY seq ASC", params);
}

export function readSessionJournalRowsAdapter(store: EngineStoreHandle, sessionId: string, scopeKey: string): readonly JournalRow[] {
  const clauses = ["json_extract(audit_meta_json, '$.session_id') = ?"];
  const params: (string | number)[] = [sessionId];
  pushScopeClause(clauses, params, scopeKey);
  return queryJournalRows(store, clauses, "ORDER BY seq ASC", params);
}

export function readLastJournalRowAdapter(store: EngineStoreHandle, scopeKey: string): JournalRow | null {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  pushScopeClause(clauses, params, scopeKey);
  return queryJournalRows(store, clauses, "ORDER BY seq DESC LIMIT 1", params)[0] ?? null;
}

export function readCommittedTransitionCountsAdapter(
  store: EngineStoreHandle,
  cellType: string,
  scopeKey: string,
): readonly ObservedTransition[] {
  const scoped = scopeKey !== "*";
  return withEngineDb(store, "ro", (db) => {
    const rows = scoped
      ? db
          .query<TransitionGroupSqlRow, [string, string]>(
            "SELECT target, json_extract(state_diff_json, '$.before.status') AS from_status, json_extract(state_diff_json, '$.after.status') AS to_status, COUNT(*) AS cnt FROM journal WHERE cell_type = ? AND outcome = 'committed' AND scope_key = ? AND state_diff_json IS NOT NULL GROUP BY target, from_status, to_status",
          )
          .all(cellType, scopeKey)
      : db
          .query<TransitionGroupSqlRow, [string]>(
            "SELECT target, json_extract(state_diff_json, '$.before.status') AS from_status, json_extract(state_diff_json, '$.after.status') AS to_status, COUNT(*) AS cnt FROM journal WHERE cell_type = ? AND outcome = 'committed' AND state_diff_json IS NOT NULL GROUP BY target, from_status, to_status",
          )
          .all(cellType);
    const out: ObservedTransition[] = [];
    for (const r of rows) {
      if (r.to_status === null) continue;
      out.push({ msg: msgNameOfTarget(r.target), from_status: r.from_status, to_status: r.to_status, count: r.cnt });
    }
    return out;
  });
}
interface TransitionGroupSqlRow {
  readonly target: string;
  readonly from_status: string | null;
  readonly to_status: string | null;
  readonly cnt: number;
}
const msgNameOfTarget = (target: string): string => {
  try {
    const parsed = parseSignalTarget(target);
    return parsed.kind === "cell" ? parsed.msgName : target;
  } catch {
    return target;
  }
};

function aggregateCellSummaries(store: EngineStoreHandle, scopeKey: string, cellType?: string): readonly LiveCellSummary[] {
  return withEngineDb(store, "ro", (db) => {
    const cellClauses = ["deleted_at IS NULL"];
    const cellParams: (string | number)[] = [];
    if (cellType !== undefined) {
      cellClauses.push("cell_type = ?");
      cellParams.push(cellType);
    }
    pushScopeClause(cellClauses, cellParams, scopeKey);
    const dlqClauses = ["status = 'dlq'"];
    const dlqParams: (string | number)[] = [];
    pushScopeClause(dlqClauses, dlqParams, scopeKey);
    const cellRows = db
      .query<{ cell_type: string; status: string; cnt: number }, (string | number)[]>(
        `SELECT cell_type, status, COUNT(*) AS cnt FROM cells ${whereSqlOf(cellClauses)} GROUP BY cell_type, status`,
      )
      .all(...cellParams);
    const dlqRows = db
      .query<{ target: string; cnt: number }, (string | number)[]>(
        `SELECT target, COUNT(*) AS cnt FROM signals ${whereSqlOf(dlqClauses)} GROUP BY target`,
      )
      .all(...dlqParams);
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
      const acc = getAcc(r.cell_type);
      acc.rows += r.cnt;
      acc.statuses[r.status] = (acc.statuses[r.status] ?? 0) + r.cnt;
      if (r.status === "quarantined") acc.quarantined += r.cnt;
    }
    for (const d of dlqRows) {
      const { cellType: cellId } = safeParseTargetCellPartsCore(d.target);
      if (cellId.length > 0 && (cellType === undefined || cellId === cellType)) getAcc(cellId).dlq += d.cnt;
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

export function readCellSummariesAdapter(store: EngineStoreHandle, scopeKey: string): readonly LiveCellSummary[] {
  return aggregateCellSummaries(store, scopeKey);
}

export function readCellSummaryByTypeAdapter(store: EngineStoreHandle, cellType: string, scopeKey: string): LiveCellSummary {
  return (
    aggregateCellSummaries(store, scopeKey, cellType)[0] ?? { cell_type: cellType, rows: 0, status_counts: {}, quarantined: 0, dlq: 0 }
  );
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
  return withEngineDb(store, "ro", (db) => {
    const out: Record<string, number> = {};
    for (const r of db
      .query<{ resource_id: string; cnt: number }, (string | number)[]>(
        `SELECT resource_id, COUNT(*) AS cnt FROM io_outbox ${whereSqlOf(clauses)} GROUP BY resource_id`,
      )
      .all(...params)) {
      out[r.resource_id] = r.cnt;
    }
    return out;
  });
}

export function executeReadonlyViewQueryAdapter(
  store: EngineStoreHandle,
  sql: string,
  params: JcsObject,
  limit: number,
  afterKey?: string,
  cutKey?: string,
): ReadonlyViewRows {
  return withEngineDb(store, "ro", (db) => {
    const seqRow = db.query<{ write_seq: number }, []>("SELECT write_seq FROM runtime_meta WHERE id = 1").get();
    const readEpoch = seqRow?.write_seq ?? 0;
    const binds: Record<string, string | number | boolean | null> = {};
    for (const m of sql.matchAll(/:([a-zA-Z_][a-zA-Z0-9_]*)/g)) {
      const name = m[1];
      if (name === undefined || Object.hasOwn(binds, `:${name}`)) continue;
      if (name === "cursor") binds[`:${name}`] = afterKey ?? null;
      else if (name === "limit") binds[`:${name}`] = limit + 1;
      else if (name === "cut_key") binds[`:${name}`] = cutKey ?? null;
      else {
        const v = params[name];
        binds[`:${name}`] = v === undefined || typeof v === "object" ? null : v;
      }
    }
    const items = db
      .query<Record<string, SqlScalar>, [Record<string, string | number | boolean | null>]>(sql)
      .all(binds)
      .map((row) => sanitizeRow(row));
    return { items, readEpoch, staleSnapshot: false };
  });
}
const sanitizeRow = (row: Record<string, SqlScalar>): JcsObject => {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
    else if (v instanceof Uint8Array) out[k] = encodeBase64PureCore(v);
    else if (typeof v === "bigint") out[k] = v.toString();
    else out[k] = null;
  }
  return out;
};

export function readPrometheusDbCountsAdapter(store: EngineStoreHandle): {
  readonly quarantined_cells: number;
  readonly dlq_depth: number;
  readonly ambiguous_io: number;
  readonly secret_leaks: number;
} {
  return withEngineDb(store, "ro", (db) => ({
    quarantined_cells: countRows(db, "SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL", []),
    dlq_depth: countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'", []),
    ambiguous_io: countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'", []),
    secret_leaks: countRows(db, "SELECT COUNT(*) AS cnt FROM journal WHERE error_code = 'E_SECRET_LEAK'", []),
  }));
}

export function readAttentionSnapshotAdapter(store: EngineStoreHandle, scopeKey: string): AttentionSnapshot {
  const scoped = scopeKey !== "*";
  const sc = scoped ? " AND scope_key = ?" : "";
  return withEngineDb(store, "ro", (db) => {
    const p = scoped ? [scopeKey] : [];
    return {
      quarantined: countRows(db, `SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL${sc}`, p),
      dlq: countRows(db, `SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'${sc}`, p),
      ambiguousIo: countRows(db, `SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'${sc}`, p),
      awaitingApproval: countRows(
        db,
        `SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND status = 'active' AND json_extract(json_state, '$.status') = '${AWAITING_APPROVAL_STATUS}'${sc}`,
        p,
      ),
    };
  });
}
