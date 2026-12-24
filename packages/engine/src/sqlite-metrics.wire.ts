import {
  AWAITING_APPROVAL_STATUS,
  type AttentionSnapshot,
  type EngineStoreHandle,
  type LiveCellSummary,
  type SqlScalar,
  fromEntries,
  safeTargetCellParts,
} from "@capcli/protocol";
import { readFileSize, readFreeDiskPct } from "@capcli/runtime";
import { formatMetricsPrometheusCore } from "./metrics.core.js";
import { countRows, withEngineDb } from "./sqlite-pool.adapter.js";
import { whereSqlOf, withScopeClauseCore } from "./sqlite-query.core.js";

export const readPrometheusDbCounts = (
  store: EngineStoreHandle,
): { readonly quarantined_cells: number; readonly dlq_depth: number; readonly ambiguous_io: number; readonly secret_leaks: number } =>
  withEngineDb(store, "ro", (db) => ({
    quarantined_cells: countRows(db, "SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL"),
    dlq_depth: countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'"),
    ambiguous_io: countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'"),
    secret_leaks: countRows(db, "SELECT COUNT(*) AS cnt FROM journal WHERE error_code = 'E_SECRET_LEAK'"),
  }));
export function readAttentionSnapshot(store: EngineStoreHandle, scopeKey: string): AttentionSnapshot {
  const scoped = scopeKey !== "*";
  const sc = scoped ? " AND scope_key = ?" : "";
  const p = scoped ? [scopeKey] : [];
  return withEngineDb(store, "ro", (db) => ({
    quarantined: countRows(db, `SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL${sc}`, p),
    dlq: countRows(db, `SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'${sc}`, p),
    ambiguous_io: countRows(db, `SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'${sc}`, p),
    awaiting_approval: countRows(
      db,
      `SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND status = 'active' AND json_extract(json_state, '$.status') = '${AWAITING_APPROVAL_STATUS}'${sc}`,
      p,
    ),
  }));
}
export function renderPrometheusMetrics(store: EngineStoreHandle): string {
  const counts = readPrometheusDbCounts(store);
  return formatMetricsPrometheusCore({
    ...counts,
    wal_bytes: readFileSize(`${store.dbPath}-wal`),
    free_disk_pct: readFreeDiskPct(store.dbPath),
  });
}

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
