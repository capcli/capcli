import { type AdmissionEmitResult, type EngineStoreHandle, type IoReply, canonicalizeJcs } from "@capcli/protocol";
import type { TurnCommitPlan, TurnFaultPlan } from "./driver.types";
import { bumpWriteSeq, inImmediateTxn } from "./sqlite-pool.adapter";
import { reqSignalPriority } from "./sqlite-row.core";
import type { CorrIdSqlRow, DbSession } from "./sqlite-row.types";
import type { JournalInsert, SignalInsert } from "./store.types";

const BLOB_REF_RE = /"blob:\/\/([0-9a-f]{64})"/g;
const extractBlobShas = (jsonText: string): readonly string[] => {
  const shas: string[] = [];
  for (const m of jsonText.matchAll(BLOB_REF_RE)) if (m[1] !== undefined) shas.push(m[1]);
  return [...new Set(shas)];
};

export const detachSignalBlobs = (db: DbSession, scopeKey: string, signalId: string): void => {
  db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = 'signal' AND ref_id = ?", [scopeKey, signalId]);
};

export function insertSignalInTxn(db: DbSession, s: SignalInsert): void {
  db.run(
    "INSERT OR IGNORE INTO signals (id, target, target_cell, payload_ref, permit_id, root_id, scope_key, corr_id, causation_id, cancel_key, deliver_at, idempotency_key, priority, schema_ver, precondition_json, taint, attempts, leased_until, status, audit_meta_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      s.id,
      s.target,
      s.target_cell,
      s.payload_ref,
      s.permit_id,
      s.root_id,
      s.scope_key,
      s.corr_id,
      s.causation_id,
      s.cancel_key,
      s.deliver_at,
      s.idempotency_key,
      s.priority,
      s.schema_ver,
      s.precondition_json,
      s.taint,
      s.attempts ?? 0,
      s.leased_until ?? null,
      s.status,
      s.audit_meta_json ?? null,
    ],
  );
}

export function insertJournalInTxn(db: DbSession, row: JournalInsert): void {
  db.run(
    "INSERT OR IGNORE INTO journal (turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json, prefetched_json, ctx_ts, outcome, duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      row.turn_id,
      row.signal_id,
      row.corr_id,
      row.target,
      row.cell_type,
      row.partition_key,
      row.scope_key,
      row.permit_id,
      row.audit_meta_json,
      row.input_json,
      row.pre_state_json,
      row.prefetched_json,
      row.ctx_ts,
      row.outcome,
      row.duration_ms,
      row.attempts,
      row.budget_spent,
      row.error_code,
      row.state_diff_json,
      row.effects_json,
      row.logs_json,
      row.ingest_ts,
    ],
  );
}

export function enqueueReplyInTxn(
  db: DbSession,
  outboxId: string,
  scopeKey: string,
  replyTo: string,
  signalId: string,
  reply: IoReply,
  dedupPrefix: string,
  nowMs: number,
  priorityOverride?: SignalInsert["priority"],
): void {
  const src = db.get<{ permit_id: string; root_id: string; corr_id: string; priority: string; schema_ver: number; taint: string }>(
    "SELECT permit_id, root_id, corr_id, priority, schema_ver, taint FROM signals WHERE id = ? LIMIT 1",
    [signalId],
  );
  insertSignalInTxn(db, {
    id: `${dedupPrefix}_${outboxId}`,
    target: replyTo,
    target_cell: null,
    payload_ref: canonicalizeJcs(reply),
    permit_id: src?.permit_id ?? "",
    root_id: src?.root_id ?? "",
    scope_key: scopeKey,
    corr_id: src?.corr_id ?? outboxId,
    causation_id: signalId,
    cancel_key: null,
    deliver_at: nowMs,
    idempotency_key: `${dedupPrefix}:${outboxId}`,
    priority: priorityOverride ?? (src !== null ? reqSignalPriority(src.priority) : "WORK"),
    schema_ver: src?.schema_ver ?? 1,
    precondition_json: null,
    taint: src?.taint === "clean" ? "clean" : "untrusted",
    status: "queued",
    audit_meta_json: null,
  });
}

export function insertAdmittedSignalInTxn(
  db: DbSession,
  input: {
    readonly signalId: string;
    readonly permitId: string;
    readonly rootId: string;
    readonly scopeKey: string;
    readonly corrId: string;
    readonly resolvedTarget: string;
    readonly auditPayloadJson: string;
    readonly idempotencyKey: string;
    readonly priority: SignalInsert["priority"];
    readonly schemaVer: number;
    readonly preconditionJson: string | null;
    readonly taint: "clean" | "untrusted";
    readonly auditMetaJson: string | null;
  },
  nowMs: number,
): AdmissionEmitResult {
  const dup = db.get<CorrIdSqlRow>("SELECT id, corr_id FROM signals WHERE scope_key = ? AND target = ? AND idempotency_key = ? LIMIT 1", [
    input.scopeKey,
    input.resolvedTarget,
    input.idempotencyKey,
  ]);
  if (dup !== null) return { signal_id: dup.id, corr_id: dup.corr_id, state_modified: false, deduplicated: true };
  insertSignalInTxn(db, {
    id: input.signalId,
    target: input.resolvedTarget,
    target_cell: null,
    payload_ref: input.auditPayloadJson,
    permit_id: input.permitId,
    root_id: input.rootId,
    scope_key: input.scopeKey,
    corr_id: input.corrId,
    causation_id: null,
    cancel_key: null,
    deliver_at: nowMs,
    idempotency_key: input.idempotencyKey,
    priority: input.priority,
    schema_ver: input.schemaVer,
    precondition_json: input.preconditionJson,
    taint: input.taint,
    status: "queued",
    audit_meta_json: input.auditMetaJson,
  });
  for (const sha of extractBlobShas(input.auditPayloadJson)) {
    db.run("INSERT OR IGNORE INTO blob_refs (sha256, scope_key, ref_kind, ref_id) VALUES (?, ?, 'signal', ?)", [
      sha,
      input.scopeKey,
      input.signalId,
    ]);
  }
  bumpWriteSeq(db);
  return { signal_id: input.signalId, corr_id: input.corrId, state_modified: true, deduplicated: false };
}

export function commitTurnPlan(
  store: EngineStoreHandle,
  plan: TurnCommitPlan,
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
    for (const child of plan.childSignals) insertSignalInTxn(db, child);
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
    insertJournalInTxn(db, plan.journalRow);
    bumpWriteSeq(db);
    return { claimed: 1, committed: plan.terminalStatus === "committed" ? 1 : 0, failed: plan.terminalStatus === "dlq" ? 1 : 0 };
  });
}

export function commitTurnFaultPlan(
  store: EngineStoreHandle,
  plan: TurnFaultPlan,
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
    insertJournalInTxn(db, plan.journalRow);
    bumpWriteSeq(db);
    return { claimed: 1, committed: 0, failed: 1 };
  });
}

export function insertDeniedJournal(store: EngineStoreHandle, row: JournalInsert): void {
  inImmediateTxn(store, (db) => {
    insertJournalInTxn(db, row);
    bumpWriteSeq(db);
  });
}
