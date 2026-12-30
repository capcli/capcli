import {
  DAY_MS,
  DiagCode,
  type DiagnosticCode,
  type IoOutboxQuotaRecord,
  type IoReply,
  type IpcOutboxLease,
  type JcsObject,
  type JcsValue,
  type OutboxAuthorizeResponse,
  type OutboxCompleteRequest,
  createCapcliError,
  isJcsObject,
  optNum,
  optStr,
  parseJcs,
  reqEnum,
  reqInt,
  reqStr,
  toJcsValue,
} from "@capcli/protocol";
import type { SqliteSession } from "@capcli/runtime";
import type { MirrorBinding } from "./driver.types.js";
import { assertMirrorFreshForWrite, shipMirrorForWrite } from "./mirror.wire.js";
import { revokePermitRowInTxn } from "./permit-table.wire.js";
import { decodeIoOutboxRow } from "./row-decode.core.js";
import { enqueueReplyInTxn } from "./signal-store.wire.js";
import { assertMirrorNotFenced, assertMirrorSyncVerifiableSync, mirrorSyncEnabledForStore } from "./store-policy.core.js";
import { bumpMutationSeq, countRows, inImmediateTxn, withEngineDb } from "./store-txn.wire.js";
import type { EngineStore, IoOutboxInsert, IoOutboxRow, IoOutboxSqlRow } from "./store.types.js";
import { latchMirrorFenceOnError } from "./store.wire.js";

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

const claimOutboxRowInTxn = (db: SqliteSession, id: string, nowMs: number): boolean =>
  db.run("UPDATE io_outbox SET status = 'in_flight', attempts = attempts + 1, leased_until = ? WHERE id = ? AND status = 'pending'", [
    nowMs + IO_LEASE_MS,
    id,
  ]).changes === 1;

const finishClaimInTxn = <T>(db: SqliteSession, claimed: readonly T[]): readonly T[] => {
  if (claimed.length > 0) bumpMutationSeq(db, "meta");
  return claimed;
};

export function claimPendingIoOutboxIds(store: EngineStore, nowMs: number, limit: number): readonly string[] {
  assertMirrorSyncVerifiableSync(store);
  return inImmediateTxn(store, (db) => {
    const ids = db
      .all<{ id: string }>(
        "SELECT id FROM io_outbox WHERE status = 'pending' AND deliver_at <= ? ORDER BY deliver_at ASC, id ASC LIMIT ?",
        [nowMs, limit],
      )
      .map((r) => r.id);
    const claimed: string[] = [];
    for (const id of ids) {
      if (claimOutboxRowInTxn(db, id, nowMs)) claimed.push(id);
    }
    return finishClaimInTxn(db, claimed);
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
  assertMirrorSyncVerifiableSync(store);
  return inImmediateTxn(store, (db) => {
    const candidates = db
      .all<IoOutboxSqlRow>("SELECT * FROM io_outbox WHERE status = 'pending' AND deliver_at <= ? ORDER BY deliver_at ASC, id ASC", [nowMs])
      .map(decodeIoOutboxRow);
    const claimed: IoOutboxRow[] = [];
    for (const row of candidates) {
      if (holdKeys.has(`${row.resource_id}.${row.op}`)) continue;
      if (!claimOutboxRowInTxn(db, row.id, nowMs)) continue;
      claimed.push({ ...row, status: "in_flight", attempts: row.attempts + 1, leased_until: nowMs + IO_LEASE_MS });
    }
    return finishClaimInTxn(db, claimed);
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
  if (mirrorSyncEnabledForStore(store) && opts.flushMirror === undefined) {
    store.caches.markMirrorFenced();
    throw createCapcliError({
      code: DiagCode.E_MIRROR_FENCED,
      remedy: "mirror_sync is on but no flushMirror was supplied; outbox claim cannot ship before ack, refusing to claim",
      culprit: "engine",
    });
  }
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
  const leases = inImmediateTxn(store, (db) => {
    const claimed: IpcOutboxLease[] = [];
    for (const row of candidates) {
      if (!quotaAllowsClaim(db, row.resource_id, nowMs, opts)) continue;
      const leasedUntil = nowMs + IO_LEASE_MS;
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
        leased_until: leasedUntil,
      });
    }
    return finishClaimInTxn(db, claimed);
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
  assertMirrorSyncVerifiableSync(store);
  return settleOutboxInTxn(store, settle, nowMs);
}

function settleOutboxMirrorVerified(store: EngineStore, settle: OutboxSettleFact, nowMs: number): boolean {
  assertMirrorNotFenced(store);
  return settleOutboxInTxn(store, settle, nowMs);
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
    scopeKey: raw.scope_key,
    replyTo: raw.reply_to,
    signalId: raw.signal_id,
    reply: settleReplyOf(settle),
    dedupPrefix: "ioreply",
    nowMs,
  });
};

function settleOutboxInTxn(store: EngineStore, settle: OutboxSettleFact, nowMs: number): boolean {
  return inImmediateTxn(store, (db) => {
    const raw = db.get<OutboxReplyTarget & { readonly status: string; readonly attempts: number; readonly leased_until: number | null }>(
      "SELECT signal_id, scope_key, reply_to, status, attempts, leased_until FROM io_outbox WHERE id = ? LIMIT 1",
      [settle.io_id],
    );
    if (raw === null || raw.status !== "in_flight") return false;
    if (settle.attempts !== raw.attempts) return false;
    if (settle.leased_until !== raw.leased_until) return false;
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
    if (updated.changes !== 1) return false;
    if (settle.status === "ambiguous") cancelAwaitTimeoutsInTxn(db, raw.signal_id);
    if (settle.error_code === DiagCode.E_SECRET_LEAK) revokeOutboxPermitInTxn(db, settle.io_id, nowMs);
    enqueueSettleReply(store, db, settle, raw, nowMs);
    bumpMutationSeq(db, "meta");
    return true;
  });
}

interface OutboxAuthorizeRow {
  readonly status: string;
  readonly resource_id: string;
  readonly leased_until: number | null;
  readonly leaf_id: string | null;
  readonly leaf_revoked_at: number | null;
  readonly leaf_paused_until: number | null;
  readonly leaf_expires_at: number | null;
  readonly root_id: string | null;
  readonly root_revoked_at: number | null;
  readonly root_paused_until: number | null;
  readonly root_expires_at: number | null;
}

const outboxAuthorizeDenial = (row: OutboxAuthorizeRow, nowMs: number): DiagnosticCode | null => {
  if (row.status !== "in_flight") return DiagCode.E_CONTRACT_VIOLATION;
  if (row.leased_until === null || row.leased_until <= nowMs) return DiagCode.E_LEASE_RECLAIMED;
  const revoked =
    [row.leaf_id, row.root_id].some((id) => id === null) || [row.leaf_revoked_at, row.root_revoked_at].some((at) => at !== null);
  if (revoked) return DiagCode.E_PERMIT_REVOKED;
  if ([row.leaf_expires_at, row.root_expires_at].some((at) => at !== null && at <= nowMs)) return DiagCode.E_PERMIT_INVALID;
  if ([row.leaf_paused_until, row.root_paused_until].some((at) => at !== null && at > nowMs)) return DiagCode.E_THRASH_COOLDOWN;
  return null;
};

export function authorizeOutbox(
  store: EngineStore,
  ioId: string,
  nowMs: number,
): OutboxAuthorizeResponse & { readonly resource_id: string | null } {
  assertMirrorNotFenced(store);
  return withEngineDb(store, "ro", (db) => {
    const row = db.get<OutboxAuthorizeRow>(
      `SELECT o.status AS status, o.resource_id AS resource_id, o.leased_until AS leased_until,
              leaf.id AS leaf_id, leaf.revoked_at AS leaf_revoked_at, leaf.paused_until AS leaf_paused_until,
              leaf.expires_at AS leaf_expires_at,
              root.id AS root_id, root.revoked_at AS root_revoked_at, root.paused_until AS root_paused_until,
              root.expires_at AS root_expires_at
       FROM io_outbox o
       LEFT JOIN permits leaf ON leaf.id = o.permit_id
       LEFT JOIN permits root ON root.id = leaf.root_id
       WHERE o.id = ? LIMIT 1`,
      [ioId],
    );
    if (row === null) return { authorized: false, error_code: DiagCode.E_CONTRACT_VIOLATION, resource_id: null };
    const denied = outboxAuthorizeDenial(row, nowMs);
    if (denied !== null) return { authorized: false, error_code: denied, resource_id: row.resource_id };
    return { authorized: true, resource_id: row.resource_id };
  });
}

const replyPayloadOf = (params: JcsObject): IoReply | undefined => {
  const replyRaw = params["reply_payload"];
  if (!isJcsObject(replyRaw)) return undefined;
  const httpStatus = optNum(replyRaw, "http_status");
  if (replyRaw["ok"] === true)
    return {
      ok: true as const,
      data: replyRaw["data"] ?? null,
      ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
    };
  return {
    ok: false as const,
    error_code: typeof replyRaw["error_code"] === "string" ? replyRaw["error_code"] : DiagCode.E_IO_UPSTREAM,
    ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
  };
};

interface OutboxCompleteDeps {
  readonly mirror: MirrorBinding | undefined;
  readonly nowMs: number;
  readonly flushMirror?: (() => Promise<void>) | undefined;
}

const settleFactOfParams = (params: JcsObject): OutboxSettleFact => {
  const status = reqEnum(params, "status", ["ambiguous", "done", "failed", "retry"] as const, { label: "outbox.complete status" });
  const httpStatus = optNum(params, "http_status");
  const errorCode = optStr(params, "error_code");
  const nextDeliverAt = optNum(params, "next_deliver_at");
  const replyPayload = replyPayloadOf(params);
  return {
    io_id: reqStr(params, "io_id"),
    status,
    ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
    ...(errorCode !== undefined ? { error_code: errorCode } : {}),
    ...(nextDeliverAt !== undefined ? { next_deliver_at: nextDeliverAt } : {}),
    attempts: reqInt(params, "attempts", { label: "outbox.complete attempts", min: 1 }),
    leased_until: reqInt(params, "leased_until", { label: "outbox.complete leased_until", min: 1 }),
    ...(replyPayload !== undefined ? { reply_payload: replyPayload } : {}),
  };
};

export async function completeOutboxRequest(store: EngineStore, params: JcsObject, deps: OutboxCompleteDeps): Promise<JcsValue> {
  const settle = settleFactOfParams(params);
  if (mirrorSyncEnabledForStore(store)) {
    const lease = await assertMirrorFreshForWrite(store, deps.mirror, deps.nowMs);
    const settled = settleOutboxMirrorVerified(store, settle, deps.nowMs);
    if (settled) await shipMirrorForWrite(store, deps.mirror, deps.nowMs, lease);
    return toJcsValue({ settled });
  }
  const settled = settleOutboxFromServer(store, settle, deps.nowMs);
  if (settled && deps.flushMirror !== undefined) await deps.flushMirror();
  return toJcsValue({ settled });
}
