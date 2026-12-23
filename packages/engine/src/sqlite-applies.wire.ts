import {
  CHANGE_CLASSES,
  DiagCode,
  type EngineStoreHandle,
  PENDING_APPLY_STATUSES,
  type QueuedApplyRow,
  type QueuedApplyStatus,
  RUNTIME_ENVS,
  createCapcliError,
} from "@capcli/protocol";
import { bumpWriteSeq, countRows, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter.js";
import { reqEnumCore } from "./sqlite-row.core.js";
import type { SqlRowOf } from "./store.types.js";

type PendingApplySqlRow = SqlRowOf<QueuedApplyRow>;

function decodePendingApplyRow(row: PendingApplySqlRow): QueuedApplyRow {
  return {
    id: row.id,
    root_id: row.root_id,
    bundle_sha256: row.bundle_sha256,
    base_bundle_sha: row.base_bundle_sha,
    env: reqEnumCore(RUNTIME_ENVS, row.env, "env"),
    change_class: reqEnumCore(CHANGE_CLASSES, row.change_class, "change_class"),
    proposed_by: row.proposed_by,
    created_at: row.created_at,
    status: reqEnumCore(PENDING_APPLY_STATUSES, row.status, "pending_applies status"),
  };
}

export function countPendingAppliesForRoot(store: EngineStoreHandle, rootId: string): number {
  return withEngineDb(store, "ro", (db) =>
    countRows(db, "SELECT COUNT(*) AS cnt FROM pending_applies WHERE root_id = ? AND status = 'pending'", [rootId]),
  );
}
export function insertPendingApply(store: EngineStoreHandle, row: QueuedApplyRow, nowMs: number): QueuedApplyRow {
  return inImmediateTxn(store, (db) => {
    db.run(
      "INSERT OR IGNORE INTO pending_applies (id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [row.id, row.root_id, row.bundle_sha256, row.base_bundle_sha, row.env, row.change_class, row.proposed_by, nowMs, row.status],
    );
    bumpWriteSeq(db);
    return { ...row, created_at: nowMs };
  });
}
export function listPendingAppliesRows(store: EngineStoreHandle, status?: QueuedApplyStatus): readonly QueuedApplyRow[] {
  return withEngineDb(store, "ro", (db) => {
    const rows =
      status === undefined
        ? db.all<PendingApplySqlRow>("SELECT * FROM pending_applies ORDER BY created_at DESC, id ASC")
        : db.all<PendingApplySqlRow>("SELECT * FROM pending_applies WHERE status = ? ORDER BY created_at DESC, id ASC", [status]);
    return rows.map(decodePendingApplyRow);
  });
}
export function updatePendingApplyStatus(store: EngineStoreHandle, pendingId: string, status: QueuedApplyStatus): QueuedApplyRow {
  return inImmediateTxn(store, (db) => {
    const res = db.run("UPDATE pending_applies SET status = ? WHERE id = ?", [status, pendingId]);
    if (res.changes === 0)
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `pending apply not found ${pendingId}`, culprit: "caller" });
    bumpWriteSeq(db);
    const row = db.get<PendingApplySqlRow>("SELECT * FROM pending_applies WHERE id = ?", [pendingId]);
    if (row === null)
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `pending apply vanished ${pendingId}`, culprit: "engine" });
    return decodePendingApplyRow(row);
  });
}
