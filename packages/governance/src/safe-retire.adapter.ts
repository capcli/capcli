import { withEngineDb } from "@capcli/engine";
import { type EngineStoreHandle, type SafeRetireMetrics, parseSignalTarget } from "@capcli/protocol";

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

export const readSafeRetireMetricsAdapter = (store: EngineStoreHandle): SafeRetireMetrics =>
  withEngineDb(store, "ro", (db) => ({
    queuedSignalsByCell: groupByCell(
      db
        .query<TargetCountSqlRow, []>("SELECT target, COUNT(*) AS cnt FROM signals WHERE status IN ('queued', 'leased') GROUP BY target")
        .all(),
    ),
    pendingIoByCell: groupByCell(
      db
        .query<TargetCountSqlRow, []>(
          "SELECT s.target AS target, COUNT(*) AS cnt FROM io_outbox i JOIN signals s ON s.id = i.signal_id WHERE i.status IN ('pending', 'in_flight', 'ambiguous') GROUP BY s.target",
        )
        .all(),
    ),
  }));
