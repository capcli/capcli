import { type SqlScalar, fromEntries, safeTargetCellParts } from "@capcli/protocol";
import { whereSqlOf, withScopeClauseCore } from "./query-scope.core.js";
import { countRows, withEngineDb } from "./store-txn.core.js";
import type { CellCountRecord, EngineMetricsSnapshot, EngineScopedCounts, EngineStore } from "./store.types.js";

/** Numeric counts only; Prometheus/attention presentation lives in surface. */
export type EngineDbCounts = Pick<EngineMetricsSnapshot, "quarantinedCells" | "dlqDepth" | "ambiguousIo" | "secretLeaks">;

export const readEngineDbCounts = (store: EngineStore): EngineDbCounts =>
  withEngineDb(store, "ro", (db) => ({
    quarantinedCells: countRows(db, "SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL"),
    dlqDepth: countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'"),
    ambiguousIo: countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'"),
    secretLeaks: countRows(db, "SELECT COUNT(*) AS cnt FROM journal WHERE error_code = 'E_SECRET_LEAK'"),
  }));

/** cellStatusValue is caller-supplied (surface owns AWAITING_APPROVAL_STATUS); bound as a parameter. */
export function readEngineScopedCounts(store: EngineStore, scopeKey: string, cellStatusValue: string): EngineScopedCounts {
  const scoped = scopeKey !== "*";
  const sc = scoped ? " AND scope_key = ?" : "";
  const p = scoped ? [scopeKey] : [];
  return withEngineDb(store, "ro", (db) => ({
    quarantinedCells: countRows(db, `SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL${sc}`, p),
    dlqDepth: countRows(db, `SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'${sc}`, p),
    ambiguousIo: countRows(db, `SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'${sc}`, p),
    statusCells: countRows(
      db,
      `SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND status = 'active' AND json_extract(json_state, '$.status') = ?${sc}`,
      [cellStatusValue, ...p],
    ),
  }));
}

function aggregateCellCounts(store: EngineStore, scopeKey: string, cellType?: string): readonly CellCountRecord[] {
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
    const map = new Map<string, { rows: number; statusCounts: Record<string, number>; quarantined: number; dlq: number }>();
    const getAcc = (ct: string) => {
      let acc = map.get(ct);
      if (acc === undefined) {
        acc = { rows: 0, statusCounts: {}, quarantined: 0, dlq: 0 };
        map.set(ct, acc);
      }
      return acc;
    };
    for (const r of cellRows) {
      const acc = getAcc(r.cell_type);
      acc.rows += r.cnt;
      acc.statusCounts[r.status] = (acc.statusCounts[r.status] ?? 0) + r.cnt;
      if (r.status === "quarantined") acc.quarantined += r.cnt;
    }
    for (const d of dlqRows) {
      const { cellType: cellId } = safeTargetCellParts(d.target);
      if (cellId.length > 0 && (cellType === undefined || cellId === cellType)) getAcc(cellId).dlq += d.cnt;
    }
    return [...map.entries()].map(([ct, v]) => ({
      cellType: ct,
      rows: v.rows,
      statusCounts: v.statusCounts,
      quarantined: v.quarantined,
      dlq: v.dlq,
    }));
  });
}

export const readCellCounts = (store: EngineStore, scopeKey: string): readonly CellCountRecord[] => aggregateCellCounts(store, scopeKey);

export const readCellCountByType = (store: EngineStore, cellType: string, scopeKey: string): CellCountRecord =>
  aggregateCellCounts(store, scopeKey, cellType)[0] ?? { cellType, rows: 0, statusCounts: {}, quarantined: 0, dlq: 0 };

export function readAmbiguousIoCountsByResource(
  store: EngineStore,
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
