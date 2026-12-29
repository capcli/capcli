import {
  DAY_MS,
  DiagCode,
  type IoOutboxQuotaRecord,
  type IoReply,
  type IpcOutboxLease,
  type OutboxAuthorizeResponse,
  type OutboxCompleteRequest,
  createCapcliError,
  parseJcs,
} from "@capcli/protocol";
import type { SqliteSession } from "@capcli/runtime";
import { revokePermitRowInTxn } from "./permit-table.wire.js";
import { decodeIoOutboxRow } from "./row-decode.core.js";
import { enqueueReplyInTxn } from "./signal-store.wire.js";
import { bumpMutationSeq, countRows, inImmediateTxn, withEngineDb } from "./store-txn.wire.js";
import type { EngineStore, IoOutboxInsert, IoOutboxRow, IoOutboxSqlRow } from "./store.types.js";
import { assertMirrorNotFenced, latchMirrorFenceOnError } from "./store.wire.js";

const IO_LEASE_MS = 60_000;
export const createOutboxError = (msg: string): Error =>
  createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: msg, culprit: "caller" });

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

export function insertIoOutboxRowInTxn(db: SqliteSession, item: IoOutboxInsert, permitId: string): void {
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
    if (claimed.length > 0) bumpMutationSeq(db, "meta");
    return claimed;
  });
}

export interface ClaimOutboxOptions {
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
  const candidates = withEngineDb(store, "ro", (db) =>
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
  return inImmediateTxn(store, (db) => {
    const leases: IpcOutboxLease[] = [];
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
    if (leases.length > 0) bumpMutationSeq(db, "meta");
    return leases;
  });
}

export type OutboxSettleFact = Omit<OutboxCompleteRequest, "error_code"> & {
  readonly error_code?: string | undefined;
};

const settleReplyOf = (settle: OutboxSettleFact): IoReply =>
  settle.reply_payload ??
  (settle.status === "done" ? { ok: true, data: null } : { ok: false, error_code: settle.error_code ?? DiagCode.E_IO_UPSTREAM });

export const cancelAwaitTimeoutsInTxn = (db: SqliteSession, signalId: string): void => {
  db.run("UPDATE signals SET status = 'cancelled' WHERE causation_id = ? AND cancel_key IS NOT NULL AND status = 'queued'", [signalId]);
};

const revokeOutboxPermitInTxn = (db: SqliteSession, ioId: string, nowMs: number): void => {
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
    bumpMutationSeq(db, "meta");
    return true;
  });
}

interface OutboxAuthorizeRow {
  readonly status: string;
  readonly resource_id: string;
  readonly leaf_id: string | null;
  readonly leaf_revoked_at: number | null;
  readonly leaf_paused_until: number | null;
  readonly root_revoked_at: number | null;
  readonly root_paused_until: number | null;
}

export function authorizeOutbox(
  store: EngineStore,
  ioId: string,
  nowMs: number,
): OutboxAuthorizeResponse & { readonly resource_id: string | null } {
  return withEngineDb(store, "ro", (db) => {
    const row = db.get<OutboxAuthorizeRow>(
      `SELECT o.status AS status, o.resource_id AS resource_id,
              leaf.id AS leaf_id, leaf.revoked_at AS leaf_revoked_at, leaf.paused_until AS leaf_paused_until,
              root.revoked_at AS root_revoked_at, root.paused_until AS root_paused_until
       FROM io_outbox o
       LEFT JOIN permits leaf ON leaf.id = o.permit_id
       LEFT JOIN permits root ON root.id = leaf.root_id
       WHERE o.id = ? LIMIT 1`,
      [ioId],
    );
    if (row === null) return { authorized: false, error_code: DiagCode.E_CONTRACT_VIOLATION, resource_id: null };
    if (row.status !== "in_flight") return { authorized: false, error_code: DiagCode.E_CONTRACT_VIOLATION, resource_id: row.resource_id };
    if (row.leaf_id === null || row.leaf_revoked_at !== null || row.root_revoked_at !== null)
      return { authorized: false, error_code: DiagCode.E_PERMIT_REVOKED, resource_id: row.resource_id };
    if (
      (row.leaf_paused_until !== null && row.leaf_paused_until > nowMs) ||
      (row.root_paused_until !== null && row.root_paused_until > nowMs)
    )
      return { authorized: false, error_code: DiagCode.E_THRASH_COOLDOWN, resource_id: row.resource_id };
    return { authorized: true, resource_id: row.resource_id };
  });
}
