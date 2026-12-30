import { DAY_MS, type IoOutboxQuotaRecord, type OutboxCompleteRequest, type RegistryJson, contractError } from "@capcli/protocol";
import type { SqliteSession } from "@capcli/runtime";
import { decodeIoOutboxRow } from "./row-decode.core.js";
import { assertMirrorSyncVerifiableSync } from "./store-policy.core.js";
import type { EngineStore, IoOutboxInsert, IoOutboxRow, IoOutboxSqlRow } from "./store.types.js";

export const IO_LEASE_MS = 60_000;
export interface OutboxReplyTarget {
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

export const claimOutboxRowInTxn = (db: SqliteSession, id: string, nowMs: number): boolean =>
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
  assertMirrorSyncVerifiableSync(store);
  return store.txn.bumpedMutation((db) => {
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
  return store.txn.withDb("ro", (db) => {
    const raw = db.get<IoOutboxSqlRow>("SELECT * FROM io_outbox WHERE id = ? LIMIT 1", [outboxId]);
    if (raw === null) throw contractError(`io_outbox ${outboxId} not found`);
    const row = decodeIoOutboxRow(raw);
    const permitId =
      row.permit_id.length > 0
        ? row.permit_id
        : (db.get<{ permit_id: string }>("SELECT permit_id FROM signals WHERE id = ? LIMIT 1", [row.signal_id])?.permit_id ?? "");
    return {
      row,
      permitId,
      minCount: store.txn.countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND id != ? AND created_at >= ?", [
        row.resource_id,
        outboxId,
        nowMs - 60_000,
      ]),
      monthCount: store.txn.countRows(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND id != ? AND created_at >= ?", [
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

export const readOutboxPermitIdInTxn = (db: SqliteSession, ioId: string): string | undefined =>
  db.get<{ permit_id: string }>("SELECT permit_id FROM io_outbox WHERE id = ? LIMIT 1", [ioId])?.permit_id;

export function settleOutboxRowInTxn(db: SqliteSession, settle: OutboxSettleFact): OutboxReplyTarget | null {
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
