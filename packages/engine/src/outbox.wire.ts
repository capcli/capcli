import {
  DAY_MS,
  DiagCode,
  type DispatchCycleResult,
  type IoExecutionResult,
  type IoOutboxQuotaRecord,
  type IoReply,
  type IpcOutboxLease,
  type OutboxCompleteRequest,
  type OutboxCompleteResponse,
  type OutboxGeneration,
  type ReconcileIoInput,
  type RegistryJson,
  contractError,
  deriveIoIdempotencyKey,
  deriveTurnUuid,
  failCore,
  outboxCompleteRequestCore,
  parseJcs,
  parseSignalTarget,
  utf8Bytes,
} from "@capcli/protocol";
import { type SqliteSession, hmacSha256Hex, zstdCompressBytes } from "@capcli/runtime";
import { detachSignalBlobs } from "./blob.wire.js";
import type { EngineStore, IoSettleStatus, MirrorBinding, TurnCellWritePlan, TurnCommitPlan, TurnFaultPlan } from "./engine.types.js";
import { insertJournalInTxn } from "./journal.wire.js";
import { withMirrorWriteLease } from "./mirror.wire.js";
import { revokePermitAndCancelQueuedInTxn } from "./permit.wire.js";
import { cancelAwaitTimeoutsInTxn, enqueueReplyInTxn, insertSignalInTxn } from "./signal-queue.wire.js";
import type { IoOutboxInsert, IoOutboxRow, IoOutboxSqlRow, SignalRow } from "./store-rows.types.js";
import { decodeIoOutboxRow } from "./store-schema.core.js";
import {
  assertMirrorNotFenced,
  bumpMutationSeq,
  bumpedMutation,
  countRows,
  inImmediateTxn,
  latchMirrorFenceOnError,
  markMirrorFenced,
  mirrorSyncEnabledForStore,
  withStoreDb,
} from "./store.wire.js";

const IO_LEASE_MS = 60_000;
interface OutboxReplyTarget {
  readonly signal_id: string;
  readonly scope_key: string;
  readonly reply_to: string;
}

export const readOutboxReplyTargetInTxn = (db: SqliteSession, outboxId: string, onlyAmbiguous = false): OutboxReplyTarget | null =>
  db.get<OutboxReplyTarget>(
    `SELECT signal_id, scope_key, reply_to FROM io_outbox WHERE id = ?${onlyAmbiguous ? " AND status = 'ambiguous'" : ""} LIMIT 1`,
    [outboxId],
  );

export function insertIoOutboxRowInTxn(db: SqliteSession, item: IoOutboxInsert, permit_id: string): void {
  db.run(
    "INSERT OR IGNORE INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?)",
    [
      item.id,
      item.signal_id,
      permit_id,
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

const claimOutboxRowInTxn = (db: SqliteSession, id: string, nowMs: number): boolean =>
  db.run("UPDATE io_outbox SET status = 'in_flight', attempts = attempts + 1, leased_until = ? WHERE id = ? AND status = 'pending'", [
    nowMs + IO_LEASE_MS,
    id,
  ]).changes === 1;

const claimPendingOutboxRows = (
  store: EngineStore,
  nowMs: number,
  limit: number | null,
  holdKeys: ReadonlySet<string> | null,
): readonly IoOutboxRow[] => {
  return bumpedMutation(store, (db) => {
    const candidates = db
      .all<IoOutboxSqlRow>(
        `SELECT * FROM io_outbox WHERE status = 'pending' AND deliver_at <= ? ORDER BY deliver_at ASC, id ASC${limit !== null ? " LIMIT ?" : ""}`,
        limit !== null ? [nowMs, limit] : [nowMs],
      )
      .map(decodeIoOutboxRow);
    const claimed: IoOutboxRow[] = [];
    for (const row of candidates) {
      if (holdKeys?.has(`${row.resource_id}.${row.op}`)) continue;
      if (!claimOutboxRowInTxn(db, row.id, nowMs)) continue;
      claimed.push({ ...row, status: "in_flight", attempts: row.attempts + 1, leased_until: nowMs + IO_LEASE_MS });
    }
    return { changes: claimed.length, value: claimed };
  });
};

export function claimPendingIoOutboxIds(store: EngineStore, nowMs: number, limit: number): readonly string[] {
  return claimPendingOutboxRows(store, nowMs, limit, null).map((row) => row.id);
}

export function readIoOutboxItem(store: EngineStore, outboxId: string, nowMs: number): IoOutboxQuotaRecord {
  return withStoreDb(store, "ro", (db) => {
    const raw = db.get<IoOutboxSqlRow>("SELECT * FROM io_outbox WHERE id = ? LIMIT 1", [outboxId]);
    if (raw === null) throw contractError(`io_outbox ${outboxId} not found`);
    const row = decodeIoOutboxRow(raw);
    const permit_id =
      row.permit_id.length > 0
        ? row.permit_id
        : (db.get<{ permit_id: string }>("SELECT permit_id FROM signals WHERE id = ? LIMIT 1", [row.signal_id])?.permit_id ?? "");
    return {
      row,
      permit_id: permit_id,
      min_count: countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND id != ? AND created_at >= ?", [
        row.resource_id,
        outboxId,
        nowMs - 60_000,
      ]),
      month_count: countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND id != ? AND created_at >= ?", [
        row.resource_id,
        outboxId,
        nowMs - 30 * DAY_MS,
      ]),
    };
  });
}

export function claimPendingScenarioOutbox(store: EngineStore, holdKeys: ReadonlySet<string>, nowMs: number): readonly IoOutboxRow[] {
  return claimPendingOutboxRows(store, nowMs, null, holdKeys);
}

export type OutboxSettleFact = Omit<OutboxCompleteRequest, "error_code"> & {
  readonly error_code?: string | undefined;
};

const readOutboxPermitIdInTxn = (db: SqliteSession, ioId: string): string | undefined =>
  db.get<{ permit_id: string }>("SELECT permit_id FROM io_outbox WHERE id = ? LIMIT 1", [ioId])?.permit_id;

function settleOutboxRowInTxn(db: SqliteSession, settle: OutboxSettleFact): OutboxReplyTarget | null {
  const raw = db.get<OutboxReplyTarget & { readonly status: string; readonly attempts: number; readonly leased_until: number | null }>(
    "SELECT signal_id, scope_key, reply_to, status, attempts, leased_until FROM io_outbox WHERE id = ? LIMIT 1",
    [settle.io_id],
  );
  if (raw === null || raw.status !== "in_flight") return null;
  if (settle.attempts !== raw.attempts) return null;
  if (settle.leased_until !== raw.leased_until) return null;
  const updated = db.run(
    "UPDATE io_outbox SET status = ?, deliver_at = COALESCE(?, deliver_at), leased_until = NULL, http_status = ?, error_code = ? WHERE id = ? AND status = 'in_flight' AND attempts = ?",
    [
      settle.status === "retry" ? "pending" : settle.status,
      settle.next_deliver_at ?? null,
      settle.http_status ?? null,
      settle.error_code ?? null,
      settle.io_id,
      raw.attempts,
    ],
  );
  if (updated.changes !== 1) return null;
  return raw;
}

export const reclaimStuckIoInTxn = (db: SqliteSession, nowMs: number, registry: RegistryJson | null): number => {
  let reclaimed = 0;
  for (const row of db.all<{ id: string; resource_id: string; op: string }>(
    "SELECT id, resource_id, op FROM io_outbox WHERE status = 'in_flight' AND leased_until IS NOT NULL AND leased_until <= ?",
    [nowMs],
  )) {
    const delivery = registry?.resources[row.resource_id]?.operations[row.op]?.delivery;
    reclaimed +=
      delivery === "at_most_once"
        ? db.run("UPDATE io_outbox SET status = 'ambiguous', error_code = 'E_IO_AMBIGUOUS', leased_until = NULL WHERE id = ?", [row.id])
            .changes
        : db.run("UPDATE io_outbox SET status = 'pending', leased_until = NULL WHERE id = ?", [row.id]).changes;
  }
  return reclaimed;
};

interface ClaimOutboxOptions {
  readonly flushMirror?: (() => Promise<void>) | undefined;
  readonly deliveryOf?: ((resourceId: string, op: string) => "idempotent" | "at_most_once" | undefined) | undefined;
  readonly rateLimitOf?:
    | ((resourceId: string) => { readonly calls_per_min: number; readonly calls_per_month: number } | undefined)
    | undefined;
}

const quotaAllowsClaim = (db: SqliteSession, resourceId: string, nowMs: number, opts: ClaimOutboxOptions): boolean => {
  const limit = opts.rateLimitOf?.(resourceId);
  if (limit === undefined) return true;
  const minCount = countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND created_at >= ?", [
    resourceId,
    nowMs - 60_000,
  ]);
  if (minCount >= limit.calls_per_min) return false;
  const monthCount = countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND created_at >= ?", [
    resourceId,
    nowMs - 30 * DAY_MS,
  ]);
  return monthCount < limit.calls_per_month;
};

export async function claimOutboxLeases(
  store: EngineStore,
  resourceIds: readonly string[],
  limit: number,
  nowMs: number,
  opts: ClaimOutboxOptions = {},
): Promise<readonly IpcOutboxLease[]> {
  if (resourceIds.length === 0 || limit <= 0) return [];
  if (mirrorSyncEnabledForStore(store) && opts.flushMirror === undefined) {
    markMirrorFenced(store);
    failCore(
      DiagCode.E_MIRROR_FENCED,
      "mirror_sync is on but no flushMirror was supplied; outbox claim cannot ship before ack, refusing to claim",
      "engine",
    );
  }
  const candidates = withStoreDb(store, "ro", (db) =>
    db
      .all<IoOutboxSqlRow>(
        `SELECT * FROM io_outbox WHERE status = 'pending' AND deliver_at <= ? AND resource_id IN (${resourceIds.map(() => "?").join(", ")}) ORDER BY deliver_at ASC, id ASC LIMIT ?`,
        [nowMs, ...resourceIds, limit],
      )
      .map(decodeIoOutboxRow),
  );
  assertMirrorNotFenced(store);
  if (candidates.some((row) => opts.deliveryOf?.(row.resource_id, row.op) === "at_most_once")) {
    try {
      await opts.flushMirror?.();
    } catch (err) {
      latchMirrorFenceOnError(store, err);
      throw err;
    }
  }
  const leases = bumpedMutation(store, (db) => {
    const claimed: IpcOutboxLease[] = [];
    for (const row of candidates) {
      if (!quotaAllowsClaim(db, row.resource_id, nowMs, opts)) continue;
      const leased_until = nowMs + IO_LEASE_MS;
      if (!claimOutboxRowInTxn(db, row.id, nowMs)) continue;
      claimed.push({
        io_id: row.id,
        signal_id: row.signal_id,
        resource_id: row.resource_id,
        op: row.op,
        scope_key: row.scope_key,
        request: parseJcs(row.req_json),
        reply_to: row.reply_to,
        idempotency_key: row.idempotency_key,
        attempts: row.attempts + 1,
        leased_until: leased_until,
      });
    }
    return { changes: claimed.length, value: claimed };
  });
  if (leases.length > 0 && opts.flushMirror !== undefined) {
    try {
      await opts.flushMirror();
    } catch (err) {
      latchMirrorFenceOnError(store, err);
      throw err;
    }
  }
  return leases;
}

const settleReplyOf = (settle: OutboxSettleFact): IoReply =>
  settle.reply_payload ??
  (settle.status === "done" ? { ok: true, data: null } : { ok: false, error_code: settle.error_code ?? DiagCode.E_IO_UPSTREAM });

const revokeOutboxPermitInTxn = (db: SqliteSession, ioId: string, nowMs: number): void => {
  revokePermitAndCancelQueuedInTxn(db, readOutboxPermitIdInTxn(db, ioId), nowMs);
};

function settleOutboxMirrorVerified(store: EngineStore, settle: OutboxSettleFact, nowMs: number): boolean {
  assertMirrorNotFenced(store);
  return settleOutbox(store, settle, nowMs);
}

const enqueueSettleReply = (
  store: EngineStore,
  db: SqliteSession,
  settle: OutboxSettleFact,
  raw: OutboxReplyTarget,
  nowMs: number,
): void => {
  if (settle.status === "retry" || settle.status === "ambiguous" || raw.reply_to.length === 0) return;
  enqueueReplyInTxn({
    store,
    db,
    outboxId: settle.io_id,
    scope_key: raw.scope_key,
    replyTo: raw.reply_to,
    signal_id: raw.signal_id,
    reply: settleReplyOf(settle),
    dedupPrefix: "ioreply",
    nowMs,
  });
};

export function settleOutbox(store: EngineStore, settle: OutboxSettleFact, nowMs: number): boolean {
  return inImmediateTxn(store, (db) => {
    const raw = settleOutboxRowInTxn(db, settle);
    if (raw === null) return false;
    if (settle.status === "ambiguous") cancelAwaitTimeoutsInTxn(db, raw.signal_id);
    if (settle.error_code === DiagCode.E_SECRET_LEAK) revokeOutboxPermitInTxn(db, settle.io_id, nowMs);
    enqueueSettleReply(store, db, settle, raw, nowMs);
    bumpMutationSeq(db, "meta");
    return true;
  });
}

interface OutboxCompleteDeps {
  readonly mirror: MirrorBinding | undefined;
  readonly nowMs: number;
  readonly flushMirror?: (() => Promise<void>) | undefined;
}

export async function completeOutboxRequest(
  store: EngineStore,
  settle: OutboxCompleteRequest,
  deps: OutboxCompleteDeps,
): Promise<OutboxCompleteResponse> {
  if (mirrorSyncEnabledForStore(store)) {
    const settled = await withMirrorWriteLease(
      store,
      deps.mirror,
      deps.nowMs,
      () => settleOutboxMirrorVerified(store, settle, deps.nowMs),
      (done) => done,
    );
    return { settled };
  }
  const settled = settleOutbox(store, settle, deps.nowMs);
  if (settled && deps.flushMirror !== undefined) await deps.flushMirror();
  return { settled };
}

const applyCellWrite = (db: SqliteSession, cw: TurnCellWritePlan): void => {
  if (cw.mode === "delete") {
    db.run(
      "UPDATE cells SET deleted_at = ?, status = 'deleted', state_epoch = ?, last_ts = ? WHERE cell_type = ? AND scope_key = ? AND partition_key = ?",
      [cw.last_ts, cw.next_epoch, cw.last_ts, cw.cell_type, cw.scope_key, cw.partition_key],
    );
    db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = 'cell' AND ref_id = ?", [
      cw.scope_key,
      `${cw.cell_type}:${cw.partition_key}`,
    ]);
  } else {
    db.run(
      "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, paused_until, retired_at, deleted_at, last_ts) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL, NULL, ?) ON CONFLICT(cell_type, scope_key, partition_key) DO UPDATE SET schema_ver=excluded.schema_ver, state_epoch=excluded.state_epoch, taint=excluded.taint, json_state=excluded.json_state, status='active', deleted_at=NULL, last_ts=excluded.last_ts",
      [cw.cell_type, cw.scope_key, cw.partition_key, cw.schema_ver, cw.next_epoch, cw.next_taint, cw.next_json_state ?? "null", cw.last_ts],
    );
  }
};

const postStateZstOf = (plan: TurnCommitPlan): Uint8Array | null =>
  plan.cell_write !== null && plan.cell_write.mode === "set" && plan.post_state_json !== null
    ? zstdCompressBytes(utf8Bytes(plan.post_state_json))
    : null;

export function commitTurnPlan(store: EngineStore, plan: TurnCommitPlan): DispatchCycleResult {
  assertMirrorNotFenced(store);
  return inImmediateTxn(store, (db) => {
    const claimed = db.run("UPDATE signals SET status = ?, leased_until = NULL WHERE id = ? AND status = 'leased'", [
      plan.terminal_status,
      plan.signal_id,
    ]);
    if (claimed.changes === 0) return { claimed: 0, committed: 0, failed: 0 };
    if (plan.cell_write !== null) applyCellWrite(db, plan.cell_write);
    for (const c of plan.cancel_matches) {
      db.run(
        `UPDATE signals SET status = 'cancelled' WHERE scope_key = ? AND ${c.match_kind === "cancel_key" ? "cancel_key" : "corr_id"} = ? AND status = 'queued' AND target >= ? AND target < ?`,
        [plan.journal_row.scope_key, c.match_value, plan.cancel_target_prefix, `${plan.cancel_target_prefix}\u{10FFFF}`],
      );
    }
    for (const child of plan.child_signals) insertSignalInTxn(store, db, child);
    for (const item of plan.io_outbox_items) insertIoOutboxRowInTxn(db, item, plan.journal_row.permit_id);
    detachSignalBlobs(db, plan.journal_row.scope_key, plan.signal_id);
    const commitSeq = plan.cell_write !== null ? bumpMutationSeq(db, "state") : null;
    insertJournalInTxn(db, {
      ...plan.journal_row,
      commit_seq: commitSeq,
      post_state_zst: postStateZstOf(plan),
    });
    if (plan.cell_write === null) bumpMutationSeq(db, "meta");
    return { claimed: 1, committed: plan.terminal_status === "committed" ? 1 : 0, failed: plan.terminal_status === "dlq" ? 1 : 0 };
  });
}

export function commitTurnFaultPlan(store: EngineStore, plan: TurnFaultPlan): DispatchCycleResult {
  return inImmediateTxn(store, (db) => {
    const updated = db.run("UPDATE signals SET status = ?, deliver_at = ?, leased_until = NULL WHERE id = ? AND status = 'leased'", [
      plan.next_signal_status,
      plan.next_deliver_at,
      plan.signal_id,
    ]);
    if (updated.changes !== 1) return { claimed: 0, committed: 0, failed: 0 };
    if (plan.quarantine_cell !== null) {
      db.run("UPDATE cells SET status = 'quarantined', paused_until = ? WHERE cell_type = ? AND scope_key = ? AND partition_key = ?", [
        plan.journal_row.ingest_ts,
        plan.quarantine_cell.cell_type,
        plan.quarantine_cell.scope_key,
        plan.quarantine_cell.partition_key,
      ]);
    }
    if (plan.revoke_permit_id !== null) {
      db.run("UPDATE permits SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [plan.journal_row.ingest_ts, plan.revoke_permit_id]);
      db.run("UPDATE signals SET status = 'cancelled_revoked' WHERE (permit_id = ? OR root_id = ?) AND status = 'queued'", [
        plan.revoke_permit_id,
        plan.revoke_permit_id,
      ]);
    }
    for (const refundId of plan.refund_budget_permit_ids)
      db.run("UPDATE permits SET turn_budget = turn_budget + 1 WHERE id = ?", [refundId]);
    if (plan.next_signal_status === "dlq") detachSignalBlobs(db, plan.journal_row.scope_key, plan.signal_id);
    insertJournalInTxn(db, plan.journal_row);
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
        parsed.resource_id,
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
  return settleOutbox(store, outboxCompleteRequestCore(outboxId, result, generation), nowMs);
}

export function reconcileAmbiguousIoRow(store: EngineStore, input: ReconcileIoInput, normalizedReply: IoReply, nowMs: number): boolean {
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
        scope_key: raw.scope_key,
        replyTo: raw.reply_to,
        signal_id: raw.signal_id,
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
        scope_key: raw.scope_key,
        replyTo: raw.reply_to,
        signal_id: raw.signal_id,
        reply,
        dedupPrefix: "settle",
        nowMs,
      });
    bumpMutationSeq(db, "meta");
  });
}
