import {
  DAY_MS,
  DiagCode,
  type EngineStoreHandle,
  type IoExecutionResult,
  type IoReply,
  type ReconcileIoInput,
  createCapcliError,
  deriveTurnUuid,
  parseSignalTarget,
} from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import type { IoOutboxQuotaRecord } from "./driver.types.js";
import type { IoSettleStatus } from "./driver.types.js";
import { bumpWriteSeq, countRows, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter.js";
import { decodeIoOutboxRow } from "./sqlite-row.core.js";
import { enqueueReplyInTxn, insertJournalInTxn } from "./sqlite-signals.wire.js";
import type { IoOutboxSqlRow } from "./store.types.js";
import type { IoOutboxRow, SignalRow } from "./store.types.js";

const IO_LEASE_MS = 60_000;
const createOutboxError = (msg: string): Error =>
  createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: msg, culprit: "caller" });

export function stageIoProbeOutbox(
  store: EngineStoreHandle,
  signal: SignalRow,
  nowMs: number,
): { readonly claimed: number; readonly committed: number; readonly failed: number } {
  return inImmediateTxn(store, (db) => {
    const parsed = parseSignalTarget(signal.target);
    if (parsed.kind !== "io") throw createOutboxError(`invalid io probe target ${signal.target}`);
    db.run("UPDATE signals SET status = 'committed', leased_until = NULL WHERE id = ?", [signal.id]);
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
        signal.idempotency_key,
        nowMs,
        nowMs,
      ],
    );
    insertJournalInTxn(db, {
      turn_id: deriveTurnUuid(signal.permit_id, signal.id, signal.attempts, sha256Hex),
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
    });
    bumpWriteSeq(db);
    return { claimed: 1, committed: 1, failed: 0 };
  });
}

export function claimPendingIoOutboxIds(store: EngineStoreHandle, nowMs: number, limit: number): readonly string[] {
  return inImmediateTxn(store, (db) => {
    const ids = db
      .all<{ id: string }>(
        "SELECT id FROM io_outbox WHERE status = 'pending' AND deliver_at <= ? ORDER BY deliver_at ASC, id ASC LIMIT ?",
        [nowMs, limit],
      )
      .map((r) => r.id);
    const claimed: string[] = [];
    for (const id of ids) {
      if (
        db.run("UPDATE io_outbox SET status = 'in_flight', attempts = attempts + 1, leased_until = ? WHERE id = ? AND status = 'pending'", [
          nowMs + IO_LEASE_MS,
          id,
        ]).changes === 1
      )
        claimed.push(id);
    }
    return claimed;
  });
}

export function readIoOutboxItem(store: EngineStoreHandle, outboxId: string, nowMs: number): IoOutboxQuotaRecord {
  return withEngineDb(store, "ro", (db) => {
    const raw = db.get<IoOutboxSqlRow>("SELECT * FROM io_outbox WHERE id = ? LIMIT 1", [outboxId]);
    if (raw === null) throw createOutboxError(`io_outbox ${outboxId} not found`);
    const row = decodeIoOutboxRow(raw);
    const permitId =
      row.permit_id.length > 0
        ? row.permit_id
        : (db.get<{ permit_id: string }>("SELECT permit_id FROM signals WHERE id = ? LIMIT 1", [row.signal_id])?.permit_id ?? "");
    return {
      row,
      permit_id: permitId,
      minCount: countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND id != ? AND created_at >= ?", [
        row.resource_id,
        outboxId,
        nowMs - 60_000,
      ]),
      monthCount: countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND id != ? AND created_at >= ?", [
        row.resource_id,
        outboxId,
        nowMs - 30 * DAY_MS,
      ]),
    };
  });
}

export function markIoOutboxResult(store: EngineStoreHandle, outboxId: string, result: IoExecutionResult, nowMs: number): void {
  inImmediateTxn(store, (db) => {
    const raw = db.get<{ signal_id: string; scope_key: string; reply_to: string }>(
      "SELECT signal_id, scope_key, reply_to FROM io_outbox WHERE id = ? LIMIT 1",
      [outboxId],
    );
    if (raw === null) return;
    db.run(
      "UPDATE io_outbox SET status = ?, deliver_at = COALESCE(?, deliver_at), leased_until = NULL, http_status = ?, error_code = ? WHERE id = ?",
      [
        result.status === "retry" ? "pending" : result.status,
        result.next_deliver_at ?? null,
        result.http_status ?? null,
        result.error_code ?? null,
        outboxId,
      ],
    );
    if (result.status !== "retry" && result.status !== "ambiguous" && raw.reply_to.length > 0) {
      enqueueReplyInTxn({
        store,
        db,
        outboxId,
        scopeKey: raw.scope_key,
        replyTo: raw.reply_to,
        signalId: raw.signal_id,
        reply:
          result.reply_payload ??
          (result.status === "done" ? { ok: true, data: null } : { ok: false, error_code: result.error_code ?? DiagCode.E_IO_UPSTREAM }),
        dedupPrefix: "ioreply",
        nowMs,
      });
    }
    bumpWriteSeq(db);
  });
}

export function reconcileAmbiguousIoRow(
  store: EngineStoreHandle,
  input: ReconcileIoInput,
  normalizedReply: IoReply,
  nowMs: number,
): boolean {
  return inImmediateTxn(store, (db) => {
    const raw = db.get<{ signal_id: string; scope_key: string; reply_to: string }>(
      "SELECT signal_id, scope_key, reply_to FROM io_outbox WHERE id = ? AND status = 'ambiguous' LIMIT 1",
      [input.io_id],
    );
    if (raw === null) return false;
    db.run("UPDATE io_outbox SET status = ?, leased_until = NULL WHERE id = ? AND status = 'ambiguous'", [
      input.resolution === "ok" ? "done" : "failed",
      input.io_id,
    ]);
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
    bumpWriteSeq(db);
    return true;
  });
}

export function claimPendingScenarioOutbox(store: EngineStoreHandle, holdKeys: ReadonlySet<string>, nowMs: number): readonly IoOutboxRow[] {
  return inImmediateTxn(store, (db) => {
    const candidates = db
      .all<IoOutboxSqlRow>("SELECT * FROM io_outbox WHERE status = 'pending' AND deliver_at <= ? ORDER BY deliver_at ASC, id ASC", [nowMs])
      .map(decodeIoOutboxRow);
    const claimed: IoOutboxRow[] = [];
    for (const row of candidates) {
      if (holdKeys.has(`${row.resource_id}.${row.op}`)) continue;
      if (
        db.run("UPDATE io_outbox SET status = 'in_flight', attempts = attempts + 1, leased_until = ? WHERE id = ? AND status = 'pending'", [
          nowMs + IO_LEASE_MS,
          row.id,
        ]).changes !== 1
      )
        continue;
      claimed.push({ ...row, status: "in_flight", attempts: row.attempts + 1, leased_until: nowMs + IO_LEASE_MS });
    }
    if (claimed.length > 0) bumpWriteSeq(db);
    return claimed;
  });
}

export function settleScenarioOutboxItem(
  store: EngineStoreHandle,
  outboxId: string,
  status: IoSettleStatus,
  reply: IoReply | null,
  nowMs: number,
): void {
  inImmediateTxn(store, (db) => {
    const raw = db.get<{ signal_id: string; scope_key: string; reply_to: string }>(
      "SELECT signal_id, scope_key, reply_to FROM io_outbox WHERE id = ? LIMIT 1",
      [outboxId],
    );
    if (raw === null) throw createOutboxError(`io_outbox ${outboxId} not found`);
    db.run("UPDATE io_outbox SET status = ?, leased_until = NULL, http_status = NULL, error_code = NULL WHERE id = ?", [status, outboxId]);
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
    bumpWriteSeq(db);
  });
}
