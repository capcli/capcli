import type { EngineStoreHandle, InspectCorrSignal, SqlScalar } from "@capcli/protocol";
import { withEngineDb } from "./sqlite-pool.adapter.js";

export type CorrSignalRow = InspectCorrSignal;
export function readSignalsByCorrScoped(store: EngineStoreHandle, corrId: string, scopeKey: string): readonly CorrSignalRow[] {
  const scoped = scopeKey !== "*";
  const sql = `SELECT id AS signal_id, target, status, attempts, deliver_at, leased_until, deliver_at AS created_at FROM signals WHERE corr_id = ?${scoped ? " AND scope_key = ?" : ""} ORDER BY deliver_at ASC, id ASC`;
  const params: SqlScalar[] = scoped ? [corrId, scopeKey] : [corrId];
  return withEngineDb(store, "ro", (db) => db.all<CorrSignalRow>(sql, params));
}
