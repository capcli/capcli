import {
  type DispatchCycleResult,
  type IoExecutionResult,
  type IoReply,
  type OutboxGeneration,
  type ReconcileIoInput,
  contractError,
  deriveIoIdempotencyKey,
  deriveTurnUuid,
  outboxCompleteRequestCore,
  parseSignalTarget,
  utf8Bytes,
} from "@capcli/protocol";
import { type SqliteSession, hmacSha256Hex, zstdCompressBytes } from "@capcli/runtime";
import { detachSignalBlobs } from "./blob.wire.js";
import type { IoSettleStatus, TurnCellWritePlan, TurnCommitPlan, TurnFaultPlan } from "./driver.types.js";
import { insertJournalInTxn } from "./journal.wire.js";
import { settleOutboxFromServer } from "./outbox-ops.wire.js";
import { insertIoOutboxRowInTxn, readOutboxReplyTargetInTxn } from "./outbox.wire.js";
import { cancelAwaitTimeoutsInTxn, enqueueReplyInTxn, insertSignalInTxn } from "./signal-store.wire.js";
import { assertMirrorNotFenced, assertMirrorSyncVerifiableSync } from "./store-policy.core.js";
import { bumpMutationSeq, inImmediateTxn } from "./store-txn.wire.js";
import type { EngineStore, SignalRow } from "./store.types.js";

const applyCellWrite = (db: SqliteSession, cw: TurnCellWritePlan): void => {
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
};

const postStateZstOf = (plan: TurnCommitPlan): Uint8Array | null =>
  plan.cellWrite !== null && plan.cellWrite.mode === "set" && plan.postStateJson !== null
    ? zstdCompressBytes(utf8Bytes(plan.postStateJson))
    : null;

export function commitTurnPlan(store: EngineStore, plan: TurnCommitPlan): DispatchCycleResult {
  assertMirrorNotFenced(store);
  return inImmediateTxn(store, (db) => {
    const claimed = db.run("UPDATE signals SET status = ?, leased_until = NULL WHERE id = ? AND status = 'leased'", [
      plan.terminalStatus,
      plan.signalId,
    ]);
    if (claimed.changes === 0) return { claimed: 0, committed: 0, failed: 0 };
    if (plan.cellWrite !== null) applyCellWrite(db, plan.cellWrite);
    for (const c of plan.cancelMatches) {
      db.run(
        `UPDATE signals SET status = 'cancelled' WHERE scope_key = ? AND ${c.matchKind === "cancel_key" ? "cancel_key" : "corr_id"} = ? AND status = 'queued' AND target >= ? AND target < ?`,
        [plan.journalRow.scope_key, c.matchValue, plan.cancelTargetPrefix, `${plan.cancelTargetPrefix}\u{10FFFF}`],
      );
    }
    for (const child of plan.childSignals) insertSignalInTxn(store, db, child);
    for (const item of plan.ioOutboxItems) insertIoOutboxRowInTxn(db, item, plan.journalRow.permit_id);
    detachSignalBlobs(db, plan.journalRow.scope_key, plan.signalId);
    const commitSeq = plan.cellWrite !== null ? bumpMutationSeq(db, "state") : null;
    insertJournalInTxn(db, {
      ...plan.journalRow,
      commit_seq: commitSeq,
      post_state_zst: postStateZstOf(plan),
    });
    if (plan.cellWrite === null) bumpMutationSeq(db, "meta");
    return { claimed: 1, committed: plan.terminalStatus === "committed" ? 1 : 0, failed: plan.terminalStatus === "dlq" ? 1 : 0 };
  });
}

export function commitTurnFaultPlan(store: EngineStore, plan: TurnFaultPlan): DispatchCycleResult {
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
    insertJournalInTxn(db, plan.journalRow);
    bumpMutationSeq(db, "meta");
    return { claimed: 1, committed: 0, failed: 1 };
  });
}

export function stageIoProbeOutbox(store: EngineStore, signal: SignalRow, nowMs: number): DispatchCycleResult {
  return inImmediateTxn(store, (db) => {
    const parsed = parseSignalTarget(signal.target);
    if (parsed.kind !== "io") throw contractError(`invalid io probe target ${signal.target}`);
    const staged = db.run("UPDATE signals SET status = 'committed', leased_until = NULL WHERE id = ? AND status = 'leased'", [signal.id]);
    if (staged.changes !== 1) return { claimed: 0, committed: 0, failed: 0 };
    db.run(
      "INSERT OR IGNORE INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?)",
      [
        `io_${signal.id}`,
        signal.id,
        signal.permit_id,
        parsed.resourceId,
        parsed.op,
        signal.scope_key,
        signal.payload_ref,
        "",
        deriveIoIdempotencyKey(signal.permit_id, `io_${signal.id}`, hmacSha256Hex),
        nowMs,
        nowMs,
      ],
    );
    insertJournalInTxn(db, {
      turn_id: deriveTurnUuid(signal.permit_id, signal.id, signal.attempts, hmacSha256Hex),
      signal_id: signal.id,
      corr_id: signal.corr_id,
      target: signal.target,
      cell_type: "",
      partition_key: "",
      scope_key: signal.scope_key,
      permit_id: signal.permit_id,
      audit_meta_json: signal.audit_meta_json,
      input_json: signal.payload_ref,
      pre_state_json: null,
      prefetched_json: null,
      ctx_ts: nowMs,
      outcome: "committed",
      duration_ms: 0,
      attempts: signal.attempts,
      budget_spent: 1,
      error_code: null,
      state_diff_json: null,
      effects_json: "[]",
      logs_json: "[]",
      ingest_ts: nowMs,
      taint: signal.taint,
      schema_ver: signal.schema_ver,
    });
    bumpMutationSeq(db, "meta");
    return { claimed: 1, committed: 1, failed: 0 };
  });
}

export function markIoOutboxResult(
  store: EngineStore,
  outboxId: string,
  result: IoExecutionResult,
  nowMs: number,
  generation: OutboxGeneration,
): boolean {
  return settleOutboxFromServer(store, outboxCompleteRequestCore(outboxId, result, generation), nowMs);
}

export function reconcileAmbiguousIoRow(store: EngineStore, input: ReconcileIoInput, normalizedReply: IoReply, nowMs: number): boolean {
  assertMirrorSyncVerifiableSync(store);
  return inImmediateTxn(store, (db) => {
    const raw = readOutboxReplyTargetInTxn(db, input.io_id, true);
    if (raw === null) return false;
    const updated = db.run("UPDATE io_outbox SET status = ?, leased_until = NULL WHERE id = ? AND status = 'ambiguous'", [
      input.resolution === "ok" ? "done" : "failed",
      input.io_id,
    ]);
    if (updated.changes !== 1) return false;
    if (raw.reply_to.length > 0)
      enqueueReplyInTxn({
        store,
        db,
        outboxId: input.io_id,
        scopeKey: raw.scope_key,
        replyTo: raw.reply_to,
        signalId: raw.signal_id,
        reply: normalizedReply,
        dedupPrefix: "reconcile",
        nowMs,
        priorityOverride: "OPS",
      });
    bumpMutationSeq(db, "meta");
    return true;
  });
}

export function settleScenarioOutboxItem(
  store: EngineStore,
  outboxId: string,
  status: IoSettleStatus,
  reply: IoReply | null,
  nowMs: number,
): void {
  assertMirrorSyncVerifiableSync(store);
  inImmediateTxn(store, (db) => {
    const raw = readOutboxReplyTargetInTxn(db, outboxId);
    if (raw === null) throw contractError(`io_outbox ${outboxId} not found`);
    const updated = db.run(
      "UPDATE io_outbox SET status = ?, leased_until = NULL, http_status = NULL, error_code = NULL WHERE id = ? AND status = 'in_flight'",
      [status, outboxId],
    );
    if (updated.changes !== 1) throw contractError(`io_outbox ${outboxId} is not in_flight; refusing to settle a terminal or pending row`);
    if (status === "ambiguous") cancelAwaitTimeoutsInTxn(db, raw.signal_id);
    if (reply !== null && raw.reply_to.length > 0)
      enqueueReplyInTxn({
        store,
        db,
        outboxId,
        scopeKey: raw.scope_key,
        replyTo: raw.reply_to,
        signalId: raw.signal_id,
        reply,
        dedupPrefix: "settle",
        nowMs,
      });
    bumpMutationSeq(db, "meta");
  });
}
