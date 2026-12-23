import { AWAITING_APPROVAL_STATUS, type AttentionSnapshot, type EngineStoreHandle } from "@capcli/protocol";
import { readFileSize, readFreeDiskPct } from "@capcli/runtime";
import { formatMetricsPrometheusCore } from "./metrics.core.js";
import { countRows, withEngineDb } from "./sqlite-pool.adapter.js";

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
    ambiguousIo: countRows(db, `SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'${sc}`, p),
    awaitingApproval: countRows(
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
