import {
  DAY_MS,
  DiagCode,
  type DiagnosticCode,
  type IoReply,
  type IpcOutboxLease,
  type JcsObject,
  type JcsValue,
  type OutboxAuthorizeResponse,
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
import {
  IO_LEASE_MS,
  type OutboxReplyTarget,
  type OutboxSettleFact,
  claimOutboxRowInTxn,
  readOutboxPermitIdInTxn,
  settleOutboxRowInTxn,
} from "./outbox.wire.js";
import { revokePermitRowInTxn } from "./permit-table.wire.js";
import { permitLivenessDenialsCore } from "./permit.core.js";
import { decodeIoOutboxRow } from "./row-decode.core.js";
import { cancelAwaitTimeoutsInTxn, cancelQueuedSignalsForPermitInTxn, enqueueReplyInTxn } from "./signal-store.wire.js";
import { assertMirrorNotFenced, assertMirrorSyncVerifiableSync, mirrorSyncEnabledForStore } from "./store-policy.core.js";
import type { EngineStore, IoOutboxSqlRow } from "./store.types.js";
import { latchMirrorFenceOnError } from "./store.wire.js";

interface ClaimOutboxOptions {
  readonly flushMirror?: (() => Promise<void>) | undefined;
  readonly deliveryOf?: ((resourceId: string, op: string) => "idempotent" | "at_most_once" | undefined) | undefined;
  readonly rateLimitOf?:
    | ((resourceId: string) => { readonly calls_per_min: number; readonly calls_per_month: number } | undefined)
    | undefined;
}

const quotaAllowsClaim = (store: EngineStore, db: SqliteSession, resourceId: string, nowMs: number, opts: ClaimOutboxOptions): boolean => {
  const limit = opts.rateLimitOf?.(resourceId);
  if (limit === undefined) return true;
  const minCount = store.txn.countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND created_at >= ?", [
    resourceId,
    nowMs - 60_000,
  ]);
  if (minCount >= limit.calls_per_min) return false;
  const monthCount = store.txn.countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND created_at >= ?", [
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
  const candidates = store.txn.withDb("ro", (db) =>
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
  const leases = store.txn.bumpedMutation((db) => {
    const claimed: IpcOutboxLease[] = [];
    for (const row of candidates) {
      if (!quotaAllowsClaim(store, db, row.resource_id, nowMs, opts)) continue;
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
  const permitId = readOutboxPermitIdInTxn(db, ioId);
  if (permitId !== undefined && permitId.length > 0 && revokePermitRowInTxn(db, permitId, nowMs))
    cancelQueuedSignalsForPermitInTxn(db, permitId);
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
  return store.txn.inImmediate((db) => {
    const raw = settleOutboxRowInTxn(db, settle);
    if (raw === null) return false;
    if (settle.status === "ambiguous") cancelAwaitTimeoutsInTxn(db, raw.signal_id);
    if (settle.error_code === DiagCode.E_SECRET_LEAK) revokeOutboxPermitInTxn(db, settle.io_id, nowMs);
    enqueueSettleReply(store, db, settle, raw, nowMs);
    store.txn.bumpSeq(db, "meta");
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
  const leaf = permitLivenessDenialsCore({
    revoked: row.leaf_id === null || row.leaf_revoked_at !== null,
    expiresAt: row.leaf_expires_at,
    pausedUntil: row.leaf_paused_until,
    budget: null,
    nowMs,
  });
  const root = permitLivenessDenialsCore({
    revoked: row.root_id === null || row.root_revoked_at !== null,
    expiresAt: row.root_expires_at,
    pausedUntil: row.root_paused_until,
    budget: null,
    nowMs,
  });
  const codes = new Set([...leaf, ...root].map((d) => d.code));
  for (const code of [DiagCode.E_PERMIT_REVOKED, DiagCode.E_PERMIT_INVALID, DiagCode.E_THRASH_COOLDOWN]) {
    if (codes.has(code)) return code;
  }
  return null;
};

export function authorizeOutbox(
  store: EngineStore,
  ioId: string,
  nowMs: number,
): OutboxAuthorizeResponse & { readonly resource_id: string | null } {
  assertMirrorNotFenced(store);
  return store.txn.withDb("ro", (db) => {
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
