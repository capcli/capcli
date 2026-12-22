import { type EngineStoreHandle, type JcsObject, type LiveCellSummary, type SqlScalar, encodeBase64PureCore } from "@capcli/protocol";
import { safeParseTargetCellPartsCore } from "./dispatch-admission.core.js";
import type { ReadonlyViewRows } from "./driver.types.js";
import { pushScopeClause, whereSqlOf } from "./sqlite-journal.wire.js";
import { withEngineDbAdapter } from "./sqlite-pool.adapter.js";

function aggregateCellSummaries(store: EngineStoreHandle, scopeKey: string, cellType?: string): readonly LiveCellSummary[] {
  return withEngineDbAdapter(store, "ro", (db) => {
    const cellClauses = ["deleted_at IS NULL"];
    const cellParams: SqlScalar[] = [];
    if (cellType !== undefined) {
      cellClauses.push("cell_type = ?");
      cellParams.push(cellType);
    }
    pushScopeClause(cellClauses, cellParams, scopeKey);
    const dlqClauses = ["status = 'dlq'"];
    const dlqParams: SqlScalar[] = [];
    pushScopeClause(dlqClauses, dlqParams, scopeKey);
    const cellRows = db.all<{ cell_type: string; status: string; cnt: number }>(
      `SELECT cell_type, status, COUNT(*) AS cnt FROM cells ${whereSqlOf(cellClauses)} GROUP BY cell_type, status`,
      cellParams,
    );
    const dlqRows = db.all<{ target: string; cnt: number }>(
      `SELECT target, COUNT(*) AS cnt FROM signals ${whereSqlOf(dlqClauses)} GROUP BY target`,
      dlqParams,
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
  pushScopeClause(clauses, params, scopeKey);
  return withEngineDbAdapter(store, "ro", (db) => {
    const rows = db.all<{ resource_id: string; cnt: number }>(
      `SELECT resource_id, COUNT(*) AS cnt FROM io_outbox ${whereSqlOf(clauses)} GROUP BY resource_id`,
      params,
    );
    return Object.fromEntries(rows.map((r) => [r.resource_id, r.cnt]));
  });
}

const sanitizeRow = (row: Readonly<Record<string, SqlScalar>>): JcsObject => {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
    else if (v instanceof Uint8Array) out[k] = encodeBase64PureCore(v);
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

const PARAM_AT_RE = /^:([a-zA-Z_][a-zA-Z0-9_]*)/;

const skipQuotedLiteral = (sql: string, start: number): number => {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === "'" && sql[i + 1] === "'") i += 2;
    else if (sql[i] === "'") return i + 1;
    if (sql[i] !== "'") i += 1;
  }
  return sql.length;
};

const skipSqlComment = (sql: string, start: number): number | null => {
  if (sql[start] === "-" && sql[start + 1] === "-") {
    const eol = sql.indexOf("\n", start);
    return eol === -1 ? sql.length : eol;
  }
  if (sql[start] === "/" && sql[start + 1] === "*") {
    const end = sql.indexOf("*/", start + 2);
    return end === -1 ? sql.length : end + 2;
  }
  return null;
};

export function positionalizeViewSql(
  sql: string,
  params: JcsObject,
  limit: number,
  afterKey?: string,
  cutKey?: string,
): { readonly sql: string; readonly binds: readonly SqlScalar[] } {
  const binds: SqlScalar[] = [];
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i] ?? "";
    const commentEnd = skipSqlComment(sql, i);
    if (ch === "'") {
      const end = skipQuotedLiteral(sql, i);
      out += sql.slice(i, end);
      i = end;
    } else if (commentEnd !== null) {
      out += sql.slice(i, commentEnd);
      i = commentEnd;
    } else if (ch === ":") {
      const match = PARAM_AT_RE.exec(sql.slice(i));
      if (match === null || match[1] === undefined) {
        out += ch;
        i += 1;
        continue;
      }
      binds.push(bindSqlParamValue(match[1].toLowerCase(), params, limit, afterKey, cutKey));
      out += "?";
      i += match[0].length;
    } else {
      out += ch;
      i += 1;
    }
  }
  return { sql: out, binds };
}

export function executeReadonlyViewQuery(
  store: EngineStoreHandle,
  sql: string,
  params: JcsObject,
  limit: number,
  afterKey?: string,
  cutKey?: string,
): ReadonlyViewRows {
  return withEngineDbAdapter(store, "ro", (db) => {
    const readEpoch = db.get<{ write_seq: number }>("SELECT write_seq FROM runtime_meta WHERE id = 1")?.write_seq ?? 0;
    const positional = positionalizeViewSql(sql, params, limit, afterKey, cutKey);
    const items = db.all<Record<string, SqlScalar>>(positional.sql, [...positional.binds]).map(sanitizeRow);
    return { items, readEpoch, staleSnapshot: false };
  });
}
