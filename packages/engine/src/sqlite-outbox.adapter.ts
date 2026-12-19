import { type EngineStoreHandle, type IoExecutionResult, type IoReply, type ReconcileIoInput, createCapcliError } from "@capcli/protocol";
import { deriveTurnUuid } from "@capcli/sdk";
import { assertStrictJcs, canonicalizeJcs, parseJcs } from "@capcli/sdk";
import type { IoOutboxQuotaRecord, IoSettleStatus } from "./driver.types";
import { bumpWriteSeq, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter";
import type { IoOutboxSqlRow, SqlParams } from "./sqlite-row.core";
import { decodeIoOutboxRow } from "./sqlite-row.core";
import { enqueueReplyInTxn, insertJournalInTxn, insertSignalInTxn } from "./sqlite-signals.adapter";
import type { IoOutboxRow, SignalRow } from "./store.types";

const IO_LEASE_MS = 60_000;
const DAY_MS = 86_400_000;

export function stageIoProbeOutboxAdapter(
  store: EngineStoreHandle,
  signal: SignalRow,
  nowMs: number,
): { readonly claimed: number; readonly committed: number; readonly failed: number } {
  return inImmediateTxn(store, (db) => {
    const parsed = parseIoTarget(signal.target);
    if (parsed === null) throw createOutboxError(`invalid io probe target ${signal.target}`);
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
      turn_id: deriveTurnUuid(signal.permit_id, signal.id, signal.attempts),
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

const parseIoTarget = (target: string): { readonly resourceId: string; readonly op: string } | null => {
  const rest = target.slice(3);
  const dot = rest.indexOf(".");
  if (dot <= 0) return null;
  return { resourceId: rest.slice(0, dot), op: rest.slice(dot + 1) };
};

const createOutboxError = (msg: string): Error => createCapcliError("E_CONTRACT_VIOLATION", msg, "caller");

export function claimPendingIoOutboxIdsAdapter(store: EngineStoreHandle, nowMs: number, limit: number): readonly string[] {
  return inImmediateTxn(store, (db) => {
    const ids = db
      .query<{ id: string }, [number, number]>(
        "SELECT id FROM io_outbox WHERE status = 'pending' AND deliver_at <= ? ORDER BY deliver_at ASC, id ASC LIMIT ?",
      )
      .all(nowMs, limit)
      .map((r) => r.id);
    const claimed: string[] = [];
    for (const id of ids) {
      const res = db.run(
        "UPDATE io_outbox SET status = 'in_flight', attempts = attempts + 1, leased_until = ? WHERE id = ? AND status = 'pending'",
        [nowMs + IO_LEASE_MS, id],
      );
      if (res.changes === 1) claimed.push(id);
    }
    return claimed;
  });
}

const reqPriorityOf = (v: string | undefined): "CONTROL" | "OPS" | "WORK" => {
  const p = v ?? "WORK";
  if (p !== "CONTROL" && p !== "OPS" && p !== "WORK") return "WORK";
  return p;
};

export function readIoOutboxItemAdapter(store: EngineStoreHandle, outboxId: string, nowMs: number): IoOutboxQuotaRecord {
  return withEngineDb(store, "ro", (db) => {
    const raw = db.query<IoOutboxSqlRow, [string]>("SELECT * FROM io_outbox WHERE id = ? LIMIT 1").get(outboxId);
    if (raw === null) throw createOutboxError(`io_outbox ${outboxId} not found`);
    const row = decodeIoOutboxRow(raw);
    const count = (sql: string, params: readonly SqlParams[]): number => {
      const r = db.query<{ cnt: number }, SqlParams[]>(sql).get(...params);
      return r === null ? 0 : r.cnt;
    };
    let permitId = row.permit_id;
    if (permitId.length === 0) {
      const sig = db.query<{ permit_id: string }, [string]>("SELECT permit_id FROM signals WHERE id = ? LIMIT 1").get(row.signal_id);
      permitId = sig?.permit_id ?? "";
    }
    return {
      row,
      permitId,
      minCount: count("SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND id != ? AND created_at >= ?", [
        row.resource_id,
        outboxId,
        nowMs - 60_000,
      ]),
      monthCount: count("SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND id != ? AND created_at >= ?", [
        row.resource_id,
        outboxId,
        nowMs - 30 * DAY_MS,
      ]),
    };
  });
}
export function markIoOutboxResultAdapter(store: EngineStoreHandle, outboxId: string, result: IoExecutionResult, nowMs: number): void {
  inImmediateTxn(store, (db) => {
    const raw = db
      .query<{ signal_id: string; scope_key: string; reply_to: string }, [string]>(
        "SELECT signal_id, scope_key, reply_to FROM io_outbox WHERE id = ? LIMIT 1",
      )
      .get(outboxId);
    if (raw === null) return;
    const nextStatus = result.status === "retry" ? "pending" : result.status;
    db.run(
      "UPDATE io_outbox SET status = ?, deliver_at = COALESCE(?, deliver_at), leased_until = NULL, http_status = ?, error_code = ? WHERE id = ?",
      [nextStatus, result.next_deliver_at ?? null, result.http_status ?? null, result.error_code ?? null, outboxId],
    );
    if (result.status !== "retry" && raw.reply_to.length > 0) {
      enqueueReplyInTxn(
        db,
        outboxId,
        raw.scope_key,
        raw.reply_to,
        raw.signal_id,
        result.reply_payload ?? { ok: result.status === "done" },
        "ioreply",
        nowMs,
      );
    }
    bumpWriteSeq(db);
  });
}

export function reconcileAmbiguousIoAdapter(
  store: EngineStoreHandle,
  input: ReconcileIoInput,
  normalizedReply: IoReply,
  nowMs: number,
): boolean {
  return inImmediateTxn(store, (db) => {
    const raw = db
      .query<{ signal_id: string; scope_key: string; reply_to: string }, [string]>(
        "SELECT signal_id, scope_key, reply_to FROM io_outbox WHERE id = ? AND status = 'ambiguous' LIMIT 1",
      )
      .get(input.ioId);
    if (raw === null) return false;
    db.run("UPDATE io_outbox SET status = ?, leased_until = NULL WHERE id = ? AND status = 'ambiguous'", [
      input.resolution === "ok" ? "done" : "failed",
      input.ioId,
    ]);
    if (raw.reply_to.length > 0) {
      enqueueReplyInTxn(db, input.ioId, raw.scope_key, raw.reply_to, raw.signal_id, normalizedReply, "reconcile", nowMs);
    }
    bumpWriteSeq(db);
    return true;
  });
}

export function claimPendingScenarioOutboxAdapter(
  store: EngineStoreHandle,
  holdKeys: ReadonlySet<string>,
  nowMs: number,
): readonly IoOutboxRow[] {
  return inImmediateTxn(store, (db) => {
    const claimed: IoOutboxRow[] = [];
    for (const id of [...holdKeys].sort()) {
      const res = db.run(
        "UPDATE io_outbox SET status = 'in_flight', attempts = attempts + 1, leased_until = ? WHERE id = ? AND status = 'pending'",
        [nowMs + IO_LEASE_MS, id],
      );
      if (res.changes !== 1) continue;
      const raw = db.query<IoOutboxSqlRow, [string]>("SELECT * FROM io_outbox WHERE id = ? LIMIT 1").get(id);
      if (raw !== null) claimed.push(decodeIoOutboxRow(raw));
    }
    if (claimed.length > 0) bumpWriteSeq(db);
    return claimed;
  });
}

export function settleScenarioOutboxItemAdapter(
  store: EngineStoreHandle,
  outboxId: string,
  status: IoSettleStatus,
  reply: IoReply | null,
  nowMs: number,
): void {
  inImmediateTxn(store, (db) => {
    const raw = db
      .query<{ signal_id: string; scope_key: string; reply_to: string }, [string]>(
        "SELECT signal_id, scope_key, reply_to FROM io_outbox WHERE id = ? LIMIT 1",
      )
      .get(outboxId);
    if (raw === null) throw createOutboxError(`io_outbox ${outboxId} not found`);
    db.run("UPDATE io_outbox SET status = ?, leased_until = NULL, http_status = NULL, error_code = NULL WHERE id = ?", [status, outboxId]);
    if (reply !== null && raw.reply_to.length > 0) {
      const src = db
        .query<{ priority: string; schema_ver: number }, [string]>("SELECT priority, schema_ver FROM signals WHERE id = ? LIMIT 1")
        .get(raw.signal_id);
      insertSignalInTxn(db, {
        id: `settle_${outboxId}`,
        target: raw.reply_to,
        target_cell: null,
        payload_ref: canonicalizeJcs(assertStrictJcs(reply)),
        permit_id: "",
        root_id: "",
        scope_key: raw.scope_key,
        corr_id: raw.signal_id,
        causation_id: raw.signal_id,
        cancel_key: null,
        deliver_at: nowMs,
        idempotency_key: `settle:${outboxId}`,
        priority: reqPriorityOf(src?.priority),
        schema_ver: src?.schema_ver ?? 1,
        precondition_json: null,
        taint: "untrusted",
        status: "queued",
        audit_meta_json: null,
      });
    }
    bumpWriteSeq(db);
  });
}

export function readOutboxSignalPayloadAdapter(payloadRef: string): string {
  const parsed = parseJcs(payloadRef);
  return typeof parsed === "string" ? parsed : canonicalizeJcs(parsed);
}
