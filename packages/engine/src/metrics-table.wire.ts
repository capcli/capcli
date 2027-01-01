import { type SafeRetireMetrics, type SqlScalar, fromEntries, parseSignalTarget, safeTargetCellParts } from "@capcli/protocol";
import { whereSqlOf, withScopeClauseCore } from "./query-scope.core.js";
import { withStoreDb } from "./store-txn.wire.js";
import type { CellCountRecord, EngineMetricsSnapshot, EngineScopedCounts, EngineStore } from "./store.types.js";

type EngineDbCounts = Pick<EngineMetricsSnapshot, "quarantinedCells" | "dlqDepth" | "ambiguousIo" | "secretLeaks">;

export const readEngineDbCounts = (store: EngineStore): EngineDbCounts =>
  withStoreDb(store, "ro", (db) => ({
    quarantinedCells: store.txn.countRows(db, "SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL"),
    dlqDepth: store.txn.countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'"),
    ambiguousIo: store.txn.countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'"),
    secretLeaks: store.txn.countRows(db, "SELECT COUNT(*) AS cnt FROM journal WHERE error_code = 'E_SECRET_LEAK'"),
  }));

export function readEngineScopedCounts(store: EngineStore, scopeKey: string, cellStatusValue: string): EngineScopedCounts {
  const scoped = scopeKey !== "*";
  const sc = scoped ? " AND scope_key = ?" : "";
  const p = scoped ? [scopeKey] : [];
  return withStoreDb(store, "ro", (db) => ({
    quarantinedCells: store.txn.countRows(
      db,
      `SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL${sc}`,
      p,
    ),
    dlqDepth: store.txn.countRows(db, `SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'${sc}`, p),
    ambiguousIo: store.txn.countRows(db, `SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'${sc}`, p),
    statusCells: store.txn.countRows(
      db,
      `SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND status = 'active' AND json_extract(json_state, '$.status') = ?${sc}`,
      [cellStatusValue, ...p],
    ),
  }));
}

function aggregateCellCounts(store: EngineStore, scopeKey: string, cellType?: string): readonly CellCountRecord[] {
  return withStoreDb(store, "ro", (db) => {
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
      const { cell_type: cellId } = safeTargetCellParts(d.target);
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
  return withStoreDb(store, "ro", (db) => {
    const rows = db.all<{ resource_id: string; cnt: number }>(
      `SELECT resource_id, COUNT(*) AS cnt FROM io_outbox ${whereSqlOf(scoped.clauses)} GROUP BY resource_id`,
      scoped.params,
    );
    return fromEntries(rows.map((r) => [r.resource_id, r.cnt]));
  });
}

interface TargetCountSqlRow {
  readonly target: string;
  readonly cnt: number;
}

const groupByCell = (rows: readonly TargetCountSqlRow[]): Readonly<Record<string, number>> => {
  const acc: Record<string, number> = {};
  for (const row of rows) {
    const parsed = parseSignalTarget(row.target);
    if (parsed.kind === "cell") acc[parsed.cellId] = (acc[parsed.cellId] ?? 0) + row.cnt;
  }
  return acc;
};

export const readSafeRetireMetrics = (store: EngineStore): SafeRetireMetrics =>
  withStoreDb(store, "ro", (db) => ({
    queued_signals_by_cell: groupByCell(
      db.all<TargetCountSqlRow>("SELECT target, COUNT(*) AS cnt FROM signals WHERE status IN ('queued', 'leased') GROUP BY target"),
    ),
    pending_io_by_cell: groupByCell(
      db.all<TargetCountSqlRow>(
        "SELECT s.target AS target, COUNT(*) AS cnt FROM io_outbox i JOIN signals s ON s.id = i.signal_id WHERE i.status IN ('pending', 'in_flight', 'ambiguous') GROUP BY s.target",
      ),
    ),
  }));
