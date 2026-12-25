import type { AdmissionEmitResult, SignalRecord, SqlScalar } from "@capcli/protocol";
import { DiagCode, createCapcliError } from "@capcli/protocol";
import { bumpWriteSeq, countRows, inImmediateTxn, withEngineDb } from "./store-txn.core.js";
import type { CorrIdSqlRow, CorrSignalRecord, EngineStore, SignalInsert, StoreSession } from "./store.types.js";

/** Raw signal-row SQL only; partition derivation and cross-table orchestration live in signal-lifecycle.wire. */
export function insertSignalRowInTxn(db: StoreSession, s: SignalInsert, targetCell: string | null, partitionKey: string | null): void {
  db.run(
    "INSERT OR IGNORE INTO signals (id, target, target_cell, payload_ref, permit_id, root_id, scope_key, corr_id, causation_id, cancel_key, deliver_at, idempotency_key, priority, schema_ver, precondition_json, taint, attempts, leased_until, status, audit_meta_json, partition_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      s.id,
      s.target,
      targetCell,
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
      s.audit_meta_json,
      partitionKey,
    ],
  );
}

export const detachSignalBlobs = (db: StoreSession, scopeKey: string, signalId: string): void => {
  db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = 'signal' AND ref_id = ?", [scopeKey, signalId]);
};

interface DedupSignalRow {
  readonly id: string;
  readonly corr_id: string;
  readonly payload_ref: string;
}

export const findDedupSignalInTxn = (
  db: StoreSession,
  input: { readonly scopeKey: string; readonly target: string; readonly idempotencyKey: string; readonly dedupGlobal: boolean },
): DedupSignalRow | null =>
  input.dedupGlobal
    ? db.get<DedupSignalRow>("SELECT id, corr_id, payload_ref FROM signals WHERE idempotency_key = ? LIMIT 1", [input.idempotencyKey])
    : db.get<DedupSignalRow>(
        "SELECT id, corr_id, payload_ref FROM signals WHERE scope_key = ? AND target = ? AND idempotency_key = ? LIMIT 1",
        [input.scopeKey, input.target, input.idempotencyKey],
      );

/** Raw reply-source columns; priority/taint stay unvalidated strings until the caller narrows them. */
type ReplySourceRow = Omit<
  Pick<SignalRecord, "permit_id" | "root_id" | "corr_id" | "priority" | "schema_ver" | "taint">,
  "priority" | "taint"
> & { readonly priority: string; readonly taint: string };

export const readReplySourceInTxn = (db: StoreSession, signalId: string): ReplySourceRow | null =>
  db.get<ReplySourceRow>("SELECT permit_id, root_id, corr_id, priority, schema_ver, taint FROM signals WHERE id = ? LIMIT 1", [signalId]);

export function replayDlqSignal(store: EngineStore, signalId: string, dryRun: boolean, atMs: number): AdmissionEmitResult {
  return inImmediateTxn(store, (db) => {
    const row = db.get<CorrIdSqlRow>(
      "SELECT id, corr_id FROM signals WHERE status = 'dlq' AND (id = ? OR target = ?) ORDER BY deliver_at DESC LIMIT 1",
      [signalId, signalId],
    );
    if (row === null)
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `dlq signal not found ${signalId}`, culprit: "caller" });
    if (!dryRun) {
      db.run("UPDATE signals SET status = 'queued', attempts = 0, leased_until = NULL, deliver_at = ? WHERE id = ? AND status = 'dlq'", [
        atMs,
        row.id,
      ]);
      bumpWriteSeq(db);
    }
    return { signal_id: row.id, corr_id: row.corr_id, state_modified: !dryRun, deduplicated: false };
  });
}

export const cancelSignal = (store: EngineStore, cancelKey: string, scopeKey: string): number =>
  inImmediateTxn(
    store,
    (db) =>
      db.run("UPDATE signals SET status = 'cancelled' WHERE cancel_key = ? AND (? = '*' OR scope_key = ?) AND status = 'queued'", [
        cancelKey,
        scopeKey,
        scopeKey,
      ]).changes,
  );

export const readLeasedTurnCount = (store: EngineStore): number =>
  withEngineDb(store, "ro", (db) => countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'leased'"));

export function readSignalsByCorrScoped(store: EngineStore, corrId: string, scopeKey: string): readonly CorrSignalRecord[] {
  const scoped = scopeKey !== "*";
  const sql = `SELECT id, target, status, attempts, deliver_at, leased_until FROM signals WHERE corr_id = ?${scoped ? " AND scope_key = ?" : ""} ORDER BY deliver_at ASC, id ASC`;
  const params: SqlScalar[] = scoped ? [corrId, scopeKey] : [corrId];
  return withEngineDb(store, "ro", (db) =>
    db
      .all<{ id: string; target: string; status: string; attempts: number; deliver_at: number; leased_until: number | null }>(sql, params)
      .map((r) => ({
        signalId: r.id,
        target: r.target,
        status: r.status,
        attempts: r.attempts,
        deliverAt: r.deliver_at,
        leasedUntil: r.leased_until,
      })),
  );
}
