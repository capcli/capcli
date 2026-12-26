import {
  DAY_MS,
  DiagCode,
  type IoOutboxQuotaRecord,
  type IoReply,
  type OutboxCompleteRequest,
  createCapcliError,
  parseJcs,
} from "@capcli/protocol";
import { revokePermitRowInTxn } from "./permit.repo.js";
import { decodeIoOutboxRow } from "./row-decode.core.js";
import { enqueueReplyInTxn } from "./signal-lifecycle.wire.js";
import { bumpWriteSeq, countRows, inImmediateTxn, withEngineDb } from "./store-txn.core.js";
import type { EngineStore, IoOutboxInsert, IoOutboxRow, IoOutboxSqlRow, OutboxLease, StoreSession } from "./store.types.js";

const IO_LEASE_MS = 60_000;
export const createOutboxError = (msg: string): Error =>
  createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: msg, culprit: "caller" });

interface OutboxReplyTarget {
  readonly signal_id: string;
  readonly scope_key: string;
  readonly reply_to: string;
}

export const readOutboxReplyTargetInTxn = (db: StoreSession, outboxId: string, onlyAmbiguous = false): OutboxReplyTarget | null =>
  db.get<OutboxReplyTarget>(
    `SELECT signal_id, scope_key, reply_to FROM io_outbox WHERE id = ?${onlyAmbiguous ? " AND status = 'ambiguous'" : ""} LIMIT 1`,
    [outboxId],
  );

export function insertIoOutboxRowInTxn(db: StoreSession, item: IoOutboxInsert, permitId: string): void {
  db.run(
    "INSERT OR IGNORE INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?)",
    [
      item.id,
      item.signal_id,
      permitId,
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

export function claimPendingIoOutboxIds(store: EngineStore, nowMs: number, limit: number): readonly string[] {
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

export function readIoOutboxItem(store: EngineStore, outboxId: string, nowMs: number): IoOutboxQuotaRecord {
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
      permitId,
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

export function claimPendingScenarioOutbox(store: EngineStore, holdKeys: ReadonlySet<string>, nowMs: number): readonly IoOutboxRow[] {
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

export interface ClaimOutboxOptions {
  /** WAL mirror flush; awaited before claiming any at_most_once row. */
  readonly flushMirror?: (() => Promise<void>) | undefined;
  /** Delivery mode lookup by resource/op (registry); absent = idempotent. */
  readonly deliveryOf?: ((resourceId: string, op: string) => "idempotent" | "at_most_once" | undefined) | undefined;
  /** Rate quota lookup; rows for resources at quota are skipped this claim. */
  readonly rateLimitOf?: ((resourceId: string) => { readonly callsPerMin: number; readonly callsPerMonth: number } | undefined) | undefined;
}

const quotaAllowsClaim = (db: StoreSession, resourceId: string, nowMs: number, opts: ClaimOutboxOptions): boolean => {
  const limit = opts.rateLimitOf?.(resourceId);
  if (limit === undefined) return true;
  const minCount = countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND created_at >= ?", [
    resourceId,
    nowMs - 60_000,
  ]);
  if (minCount >= limit.callsPerMin) return false;
  const monthCount = countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND created_at >= ?", [
    resourceId,
    nowMs - 30 * DAY_MS,
  ]);
  return monthCount < limit.callsPerMonth;
};

/**
 * Claim due outbox rows for io-server (outbox.claim). When any candidate is
 * at_most_once the WAL mirror flush is awaited BEFORE the claim commits, so
 * a crash after send can never resurrect the row as pending on restore.
 * Permit ids never leave the kernel: leases carry no permit_id.
 */
export async function claimOutboxLeases(
  store: EngineStore,
  resourceIds: readonly string[],
  limit: number,
  nowMs: number,
  opts: ClaimOutboxOptions = {},
): Promise<readonly OutboxLease[]> {
  if (resourceIds.length === 0 || limit <= 0) return [];
  const candidates = withEngineDb(store, "ro", (db) =>
    db
      .all<IoOutboxSqlRow>(
        `SELECT * FROM io_outbox WHERE status = 'pending' AND deliver_at <= ? AND resource_id IN (${resourceIds.map(() => "?").join(", ")}) ORDER BY deliver_at ASC, id ASC LIMIT ?`,
        [nowMs, ...resourceIds, limit],
      )
      .map(decodeIoOutboxRow),
  );
  if (candidates.some((row) => opts.deliveryOf?.(row.resource_id, row.op) === "at_most_once")) {
    await opts.flushMirror?.();
  }
  return inImmediateTxn(store, (db) => {
    const leases: OutboxLease[] = [];
    for (const row of candidates) {
      if (!quotaAllowsClaim(db, row.resource_id, nowMs, opts)) continue;
      const leasedUntil = nowMs + IO_LEASE_MS;
      if (
        db.run("UPDATE io_outbox SET status = 'in_flight', attempts = attempts + 1, leased_until = ? WHERE id = ? AND status = 'pending'", [
          leasedUntil,
          row.id,
        ]).changes !== 1
      )
        continue;
      leases.push({
        io_id: row.id,
        signal_id: row.signal_id,
        resource_id: row.resource_id,
        op: row.op,
        scope_key: row.scope_key,
        request: parseJcs(row.req_json),
        reply_to: row.reply_to,
        idempotency_key: row.idempotency_key,
        attempts: row.attempts + 1,
        leased_until: leasedUntil,
      });
    }
    if (leases.length > 0) bumpWriteSeq(db);
    return leases;
  });
}

/** Settle fact; error_code stays a plain string so unknown peer codes settle as recorded. */
export type OutboxSettleFact = Omit<OutboxCompleteRequest, "error_code"> & {
  readonly error_code?: string | undefined;
};

/**
 * Settle one outbox row from io-server (outbox.complete): reply enqueue
 * commits with the outbox update. An E_SECRET_LEAK settle revokes the
 * owning permit kernel-side (io-server never learns the permit id).
 * Returns false when the row is unknown.
 */
const settleReplyOf = (settle: OutboxSettleFact): IoReply =>
  settle.reply_payload ??
  (settle.status === "done" ? { ok: true, data: null } : { ok: false, error_code: settle.error_code ?? DiagCode.E_IO_UPSTREAM });

/**
 * Ambiguous io parks the saga for operator reconcile: cancel the await
 * timeout signals the io-issuing turn scheduled (causation = that turn),
 * else the timeout fails the cell while the upstream outcome is unknown.
 */
export const cancelAwaitTimeoutsInTxn = (db: StoreSession, signalId: string): void => {
  db.run("UPDATE signals SET status = 'cancelled' WHERE causation_id = ? AND cancel_key IS NOT NULL AND status = 'queued'", [signalId]);
};

const revokeOutboxPermitInTxn = (db: StoreSession, ioId: string, nowMs: number): void => {
  const permitId = db.get<{ permit_id: string }>("SELECT permit_id FROM io_outbox WHERE id = ? LIMIT 1", [ioId])?.permit_id;
  if (permitId !== undefined && permitId.length > 0) revokePermitRowInTxn(db, permitId, nowMs);
};

export function settleOutboxFromServer(store: EngineStore, settle: OutboxSettleFact, nowMs: number): boolean {
  return inImmediateTxn(store, (db) => {
    const raw = readOutboxReplyTargetInTxn(db, settle.io_id);
    if (raw === null) return false;
    db.run(
      "UPDATE io_outbox SET status = ?, deliver_at = COALESCE(?, deliver_at), leased_until = NULL, http_status = ?, error_code = ? WHERE id = ?",
      [
        settle.status === "retry" ? "pending" : settle.status,
        settle.next_deliver_at ?? null,
        settle.http_status ?? null,
        settle.error_code ?? null,
        settle.io_id,
      ],
    );
    if (settle.status === "ambiguous") cancelAwaitTimeoutsInTxn(db, raw.signal_id);
    if (settle.error_code === DiagCode.E_SECRET_LEAK) revokeOutboxPermitInTxn(db, settle.io_id, nowMs);
    if (settle.status !== "retry" && settle.status !== "ambiguous" && raw.reply_to.length > 0) {
      enqueueReplyInTxn({
        store,
        db,
        outboxId: settle.io_id,
        scopeKey: raw.scope_key,
        replyTo: raw.reply_to,
        signalId: raw.signal_id,
        reply: settleReplyOf(settle),
        dedupPrefix: "ioreply",
        nowMs,
      });
    }
    bumpWriteSeq(db);
    return true;
  });
}
