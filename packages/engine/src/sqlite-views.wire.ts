import { type EngineStoreHandle, type JcsObject, type LiveCellSummary, type SqlScalar, fromEntries, objectEntries } from "@capcli/protocol";
import { encodeBase64Pure } from "@capcli/protocol";
import { safeTargetCellParts } from "@capcli/protocol";
import type { ReadonlyViewRows } from "./driver.types.js";
import { rewriteSqlParams } from "./sql-scan.core.js";
import { withEngineDb } from "./sqlite-pool.adapter.js";
import { whereSqlOf, withScopeClauseCore } from "./sqlite-query.core.js";

function aggregateCellSummaries(store: EngineStoreHandle, scopeKey: string, cellType?: string): readonly LiveCellSummary[] {
  return withEngineDb(store, "ro", (db) => {
    const cellClauses = ["deleted_at IS NULL"];
    const cellParams: SqlScalar[] = [];
    if (cellType !== undefined) {
      cellClauses.push("cell_type = ?");
      cellParams.push(cellType);
    }
    const cellScoped = withScopeClauseCore(cellClauses, cellParams, scopeKey);
    const dlqScoped = withScopeClauseCore(["status = 'dlq'"], [], scopeKey);
    const cellRows = db.all<{ cell_type: string; status: string; cnt: number }>(
      `SELECT cell_type, status, COUNT(*) AS cnt FROM cells ${whereSqlOf(cellScoped.clauses)} GROUP BY cell_type, status`,
      cellScoped.params,
    );
    const dlqRows = db.all<{ target: string; cnt: number }>(
      `SELECT target, COUNT(*) AS cnt FROM signals ${whereSqlOf(dlqScoped.clauses)} GROUP BY target`,
      dlqScoped.params,
    );
    const map = new Map<string, { rows: number; statuses: Record<string, number>; quarantined: number; dlq: number }>();
    const getAcc = (ct: string) => {
      let acc = map.get(ct);
      if (acc === undefined) {
        acc = { rows: 0, statuses: {}, quarantined: 0, dlq: 0 };
        map.set(ct, acc);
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
      const { cellType: cellId } = safeTargetCellParts(d.target);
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

export const readCellSummaries = (store: EngineStoreHandle, scopeKey: string): readonly LiveCellSummary[] =>
  aggregateCellSummaries(store, scopeKey);

export const readCellSummaryByType = (store: EngineStoreHandle, cellType: string, scopeKey: string): LiveCellSummary =>
  aggregateCellSummaries(store, scopeKey, cellType)[0] ?? { cell_type: cellType, rows: 0, status_counts: {}, quarantined: 0, dlq: 0 };

export function readResourceAmbiguousCount(
  store: EngineStoreHandle,
  resourceId: string | null,
  scopeKey: string,
): Readonly<Record<string, number>> {
  const clauses = ["status = 'ambiguous'"];
  const params: SqlScalar[] = [];
  if (resourceId !== null) {
    clauses.push("resource_id = ?");
    params.push(resourceId);
  }
  const scoped = withScopeClauseCore(clauses, params, scopeKey);
  return withEngineDb(store, "ro", (db) => {
    const rows = db.all<{ resource_id: string; cnt: number }>(
      `SELECT resource_id, COUNT(*) AS cnt FROM io_outbox ${whereSqlOf(scoped.clauses)} GROUP BY resource_id`,
      scoped.params,
    );
    return fromEntries(rows.map((r) => [r.resource_id, r.cnt]));
  });
}

const sanitizeRow = (row: Readonly<Record<string, SqlScalar>>): JcsObject => {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of objectEntries(row)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
    else if (v instanceof Uint8Array) out[k] = encodeBase64Pure(v);
    else if (typeof v === "bigint")
      out[k] = v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
    else out[k] = null;
  }
  return out;
};

const bindSqlParamValue = (name: string, params: JcsObject, limit: number, afterKey?: string, cutKey?: string): SqlScalar => {
  if (name === "cursor") return afterKey ?? null;
  if (name === "limit") return limit + 1;
  if (name === "cut_key") return cutKey ?? null;
  const v = params[name];
  if (typeof v === "boolean") return v ? 1 : 0;
  return typeof v === "string" || typeof v === "number" ? v : null;
};

function positionalizeViewSql(
  sql: string,
  params: JcsObject,
  limit: number,
  afterKey?: string,
  cutKey?: string,
): { readonly sql: string; readonly binds: readonly SqlScalar[] } {
  const binds: SqlScalar[] = [];
  const out = rewriteSqlParams(sql, (name) => {
    binds.push(bindSqlParamValue(name, params, limit, afterKey, cutKey));
    return "?";
  });
  return { sql: out, binds };
}

export function executeReadonlyViewQuery(input: {
  readonly store: EngineStoreHandle;
  readonly sql: string;
  readonly params: JcsObject;
  readonly limit: number;
  readonly afterKey?: string | undefined;
  readonly cutKey?: string | undefined;
}): ReadonlyViewRows {
  const { store, sql, params, limit, afterKey, cutKey } = input;
  return withEngineDb(store, "ro", (db) => {
    const readEpoch = db.get<{ write_seq: number }>("SELECT write_seq FROM runtime_meta WHERE id = 1")?.write_seq ?? 0;
    const positional = positionalizeViewSql(sql, params, limit, afterKey, cutKey);
    const items = db.all<Record<string, SqlScalar>>(positional.sql, [...positional.binds]).map(sanitizeRow);
    return { items, readEpoch, staleSnapshot: false };
  });
}
