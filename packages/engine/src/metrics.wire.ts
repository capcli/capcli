import {
  DiagCode,
  type LiveCellSummary,
  type PrometheusSnapshot,
  type SafeRetireMetrics,
  failCore,
  fromEntries,
  parseSignalTarget,
  safeTargetCellParts,
} from "@capcli/protocol";
import { type SqlScalar, fileExists, readFileSize, readFreeDiskPct } from "@capcli/runtime";
import type { EngineScopedCounts, EngineStore } from "./engine.types.js";
import { openEngineStore } from "./instance.wire.js";
import { whereSqlOf, withScopeClauseCore } from "./store-schema.core.js";
import { countRows, withStoreDb } from "./store.wire.js";

export function readEngineMetricsSnapshot(store: EngineStore): PrometheusSnapshot {
  return {
    ...readEngineDbCounts(store),
    wal_bytes: readFileSize(`${store.db_path}-wal`),
    free_disk_pct: readFreeDiskPct(store.db_path),
  };
}

type EngineDbCounts = Pick<PrometheusSnapshot, "quarantined_cells" | "dlq_depth" | "ambiguous_io" | "secret_leaks">;

export const readEngineDbCounts = (store: EngineStore): EngineDbCounts =>
  withStoreDb(store, "ro", (db) => ({
    quarantined_cells: countRows(db, "SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL"),
    dlq_depth: countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'"),
    ambiguous_io: countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'"),
    secret_leaks: countRows(db, "SELECT COUNT(*) AS cnt FROM journal WHERE error_code = 'E_SECRET_LEAK'"),
  }));

export function readEngineScopedCounts(store: EngineStore, scope_key: string, cellStatusValue: string): EngineScopedCounts {
  const scoped = scope_key !== "*";
  const sc = scoped ? " AND scope_key = ?" : "";
  const p = scoped ? [scope_key] : [];
  return withStoreDb(store, "ro", (db) => ({
    quarantined_cells: countRows(db, `SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL${sc}`, p),
    dlq_depth: countRows(db, `SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'${sc}`, p),
    ambiguous_io: countRows(db, `SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'${sc}`, p),
    status_cells: countRows(
      db,
      `SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND status = 'active' AND json_extract(json_state, '$.status') = ?${sc}`,
      [cellStatusValue, ...p],
    ),
  }));
}

export function aggregateCellCounts(store: EngineStore, scope_key: string, cell_type?: string): readonly LiveCellSummary[] {
  return withStoreDb(store, "ro", (db) => {
    const cellClauses = ["deleted_at IS NULL"];
    const cellParams: SqlScalar[] = [];
    if (cell_type !== undefined) {
      cellClauses.push("cell_type = ?");
      cellParams.push(cell_type);
    }
    const cellScoped = withScopeClauseCore(cellClauses, cellParams, scope_key);
    const dlqScoped = withScopeClauseCore(["status = 'dlq'"], [], scope_key);
    const cellRows = db.all<{ cell_type: string; status: string; cnt: number }>(
      `SELECT cell_type, status, COUNT(*) AS cnt FROM cells ${whereSqlOf(cellScoped.clauses)} GROUP BY cell_type, status`,
      cellScoped.params,
    );
    const dlqRows = db.all<{ target: string; cnt: number }>(
      `SELECT target, COUNT(*) AS cnt FROM signals ${whereSqlOf(dlqScoped.clauses)} GROUP BY target`,
      dlqScoped.params,
    );
    const map = new Map<string, { rows: number; status_counts: Record<string, number>; quarantined: number; dlq: number }>();
    const getAcc = (ct: string) => {
      let acc = map.get(ct);
      if (acc === undefined) {
        acc = { rows: 0, status_counts: {}, quarantined: 0, dlq: 0 };
        map.set(ct, acc);
      }
      return acc;
    };
    for (const r of cellRows) {
      const acc = getAcc(r.cell_type);
      acc.rows += r.cnt;
      acc.status_counts[r.status] = (acc.status_counts[r.status] ?? 0) + r.cnt;
      if (r.status === "quarantined") acc.quarantined += r.cnt;
    }
    for (const d of dlqRows) {
      const { cell_type: cellId } = safeTargetCellParts(d.target);
      if (cellId.length > 0 && (cell_type === undefined || cellId === cell_type)) getAcc(cellId).dlq += d.cnt;
    }
    return [...map.entries()].map(([ct, v]) => ({
      cell_type: ct,
      rows: v.rows,
      status_counts: v.status_counts,
      quarantined: v.quarantined,
      dlq: v.dlq,
    }));
  });
}

export const readCellCountByType = (store: EngineStore, cell_type: string, scope_key: string): LiveCellSummary =>
  aggregateCellCounts(store, scope_key, cell_type)[0] ?? { cell_type, rows: 0, status_counts: {}, quarantined: 0, dlq: 0 };

export function readAmbiguousIoCountsByResource(
  store: EngineStore,
  resourceId: string | null,
  scope_key: string,
): Readonly<Record<string, number>> {
  const clauses = ["status = 'ambiguous'"];
  const params: SqlScalar[] = [];
  if (resourceId !== null) {
    clauses.push("resource_id = ?");
    params.push(resourceId);
  }
  const scoped = withScopeClauseCore(clauses, params, scope_key);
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
    if (parsed.kind === "cell") acc[parsed.cell_id] = (acc[parsed.cell_id] ?? 0) + row.cnt;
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

export function renderPrometheusMetrics(metrics: PrometheusSnapshot): string {
  return `${[
    `# TYPE capcli_quarantined_cells gauge\ncapcli_quarantined_cells ${metrics.quarantined_cells}`,
    `# TYPE capcli_dlq_depth gauge\ncapcli_dlq_depth ${metrics.dlq_depth}`,
    `# TYPE capcli_ambiguous_io gauge\ncapcli_ambiguous_io ${metrics.ambiguous_io}`,
    `# TYPE capcli_wal_bytes gauge\ncapcli_wal_bytes ${metrics.wal_bytes}`,
    `# TYPE capcli_free_disk_pct gauge\ncapcli_free_disk_pct ${metrics.free_disk_pct}`,
    `# TYPE capcli_secret_leaks counter\ncapcli_secret_leaks ${metrics.secret_leaks}`,
  ].join("\n")}\n`;
}

export function renderReadonlySvcMetrics(dbPath: string): string {
  if (!fileExists(dbPath))
    failCore(
      DiagCode.E_IO_UPSTREAM,
      `svc metrics snapshot unavailable: daemon store ${dbPath} does not exist; run capcli init and capcli up`,
      "engine",
      { retryable: true, next_command: "capcli up" },
    );
  const store = openEngineStore(dbPath, { kind: "readonly" });
  try {
    return renderPrometheusMetrics(readEngineMetricsSnapshot(store));
  } finally {
    store.close();
  }
}
