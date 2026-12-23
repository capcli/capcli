import type { EngineStoreHandle } from "@capcli/protocol";
import type { TurnCommitPlan, TurnFaultPlan } from "./driver.types.js";
import { bumpWriteSeq, inImmediateTxn } from "./sqlite-pool.adapter.js";
import { detachSignalBlobs, insertJournalInTxn, insertSignalInTxn } from "./sqlite-signals-write.wire.js";

export function commitTurnPlan(
  store: EngineStoreHandle,
  plan: TurnCommitPlan,
  vaultLiterals: readonly string[] = [],
): { readonly claimed: number; readonly committed: number; readonly failed: number } {
  return inImmediateTxn(store, (db) => {
    const claimed = db.run("UPDATE signals SET status = ?, leased_until = NULL WHERE id = ? AND status = 'leased'", [
      plan.terminalStatus,
      plan.signalId,
    ]);
    if (claimed.changes === 0) return { claimed: 0, committed: 0, failed: 0 };
    if (plan.cellWrite !== null) {
      const cw = plan.cellWrite;
      if (cw.mode === "delete") {
        db.run(
          "UPDATE cells SET deleted_at = ?, status = 'deleted', state_epoch = ?, last_ts = ? WHERE cell_type = ? AND scope_key = ? AND partition_key = ?",
          [cw.lastTs, cw.nextEpoch, cw.lastTs, cw.cellType, cw.scopeKey, cw.partitionKey],
        );
        db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = 'cell' AND ref_id = ?", [
          cw.scopeKey,
          `${cw.cellType}:${cw.partitionKey}`,
        ]);
      } else {
        db.run(
          "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, paused_until, retired_at, deleted_at, last_ts) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL, NULL, ?) ON CONFLICT(cell_type, scope_key, partition_key) DO UPDATE SET schema_ver=excluded.schema_ver, state_epoch=excluded.state_epoch, taint=excluded.taint, json_state=excluded.json_state, status='active', deleted_at=NULL, last_ts=excluded.last_ts",
          [cw.cellType, cw.scopeKey, cw.partitionKey, cw.schemaVer, cw.nextEpoch, cw.nextTaint, cw.nextJsonState ?? "null", cw.lastTs],
        );
      }
    }
    for (const c of plan.cancelMatches) {
      db.run(
        `UPDATE signals SET status = 'cancelled' WHERE scope_key = ? AND ${c.matchKind === "cancel_key" ? "cancel_key" : "corr_id"} = ? AND status = 'queued' AND target >= ? AND target < ?`,
        [plan.journalRow.scope_key, c.matchValue, plan.cancelTargetPrefix, `${plan.cancelTargetPrefix}\u{10FFFF}`],
      );
    }
    for (const child of plan.childSignals) insertSignalInTxn(store, db, child);
    for (const item of plan.ioOutboxItems) {
      db.run(
        "INSERT OR IGNORE INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?)",
        [
          item.id,
          item.signal_id,
          plan.journalRow.permit_id,
          item.resource_id,
          item.op,
          item.scope_key,
          item.req_json,
          item.reply_to,
          item.idempotency_key,
          item.deliver_at,
          item.created_at,
        ],
      );
    }
    detachSignalBlobs(db, plan.journalRow.scope_key, plan.signalId);
    insertJournalInTxn(db, plan.journalRow, vaultLiterals);
    bumpWriteSeq(db);
    return { claimed: 1, committed: plan.terminalStatus === "committed" ? 1 : 0, failed: plan.terminalStatus === "dlq" ? 1 : 0 };
  });
}

export function commitTurnFaultPlan(
  store: EngineStoreHandle,
  plan: TurnFaultPlan,
  vaultLiterals: readonly string[] = [],
): { readonly claimed: number; readonly committed: number; readonly failed: number } {
  return inImmediateTxn(store, (db) => {
    const updated = db.run("UPDATE signals SET status = ?, deliver_at = ?, leased_until = NULL WHERE id = ? AND status = 'leased'", [
      plan.nextSignalStatus,
      plan.nextDeliverAt,
      plan.signalId,
    ]);
    if (updated.changes !== 1) return { claimed: 0, committed: 0, failed: 0 };
    if (plan.quarantineCell !== null) {
      db.run("UPDATE cells SET status = 'quarantined', paused_until = ? WHERE cell_type = ? AND scope_key = ? AND partition_key = ?", [
        plan.journalRow.ingest_ts,
        plan.quarantineCell.cellType,
        plan.quarantineCell.scopeKey,
        plan.quarantineCell.partitionKey,
      ]);
    }
    if (plan.revokePermitId !== null) {
      db.run("UPDATE permits SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [plan.journalRow.ingest_ts, plan.revokePermitId]);
      db.run("UPDATE signals SET status = 'cancelled_revoked' WHERE (permit_id = ? OR root_id = ?) AND status = 'queued'", [
        plan.revokePermitId,
        plan.revokePermitId,
      ]);
    }
    for (const refundId of plan.refundBudgetPermitIds) db.run("UPDATE permits SET turn_budget = turn_budget + 1 WHERE id = ?", [refundId]);
    if (plan.nextSignalStatus === "dlq") detachSignalBlobs(db, plan.journalRow.scope_key, plan.signalId);
    insertJournalInTxn(db, plan.journalRow, vaultLiterals);
    bumpWriteSeq(db);
    return { claimed: 1, committed: 0, failed: 1 };
  });
}
