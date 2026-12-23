import {
  type AdmissionEmitResult,
  CapcliDomainError,
  DiagCode,
  type EngineStoreHandle,
  type SchemaNode,
  type WaitOutcome,
  canonicalizeJcs,
  createCapcliError,
  deriveTurnUuid,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import { safeTargetCellParts } from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import { sleepMs } from "@capcli/runtime";
import type { DbSession } from "./driver.types.js";
import { redactSecrets } from "./privacy-leak.core.js";
import { parseEngineRegistryCore } from "./registry.core.js";
import { activeRegistryJson, bumpWriteSeq, countRows, inImmediateTxn, withEngineDb } from "./sqlite-pool.adapter.js";
import { decodeSignalRow } from "./sqlite-row.core.js";
import { insertJournalInTxn } from "./sqlite-signals-write.wire.js";
import type { CorrIdSqlRow, SignalSqlRow } from "./store.types.js";
import { type WaitSignalRow, classifyWaitOutcomeCore } from "./wait-outcome.core.js";

const reclaimSchemaOf = (
  registry: ReturnType<typeof parseEngineRegistryCore> | null,
  sig: ReturnType<typeof decodeSignalRow>,
): SchemaNode | null => {
  const parsed = parseSignalTarget(sig.target);
  if (parsed.kind === "cell") return registry?.cells[parsed.cellId]?.messages[parsed.msgName]?.schema ?? null;
  if (parsed.kind === "topic" && sig.target_cell !== null) return registry?.cells[sig.target_cell]?.subscribes[sig.target]?.schema ?? null;
  return null;
};

const reclaimSignalsInTxn = (
  db: DbSession,
  nowMs: number,
  leaseReclaimCode: string,
  registry: ReturnType<typeof parseEngineRegistryCore> | null,
  deadEpoch = false,
): number => {
  let reclaimed = 0;
  const sql = deadEpoch
    ? "SELECT * FROM signals WHERE status = 'leased'"
    : "SELECT * FROM signals WHERE status = 'leased' AND leased_until IS NOT NULL AND leased_until <= ?";
  for (const raw of db.all<SignalSqlRow>(sql, deadEpoch ? [] : [nowMs])) {
    const sig = decodeSignalRow(raw);
    if (db.run("UPDATE signals SET status = 'queued', leased_until = NULL WHERE id = ? AND status = 'leased'", [sig.id]).changes !== 1)
      continue;
    reclaimed += 1;
    const { cellType, partitionKey } = safeTargetCellParts(sig.target, sig.target_cell);
    const schema = reclaimSchemaOf(registry, sig);
    const inputJson = schema !== null ? canonicalizeJcs(redactSecrets(parseJcs(sig.payload_ref), schema)) : sig.payload_ref;
    insertJournalInTxn(db, {
      turn_id: deriveTurnUuid(sig.permit_id, sig.id, sig.attempts, sha256Hex),
      signal_id: sig.id,
      corr_id: sig.corr_id,
      target: sig.target,
      cell_type: cellType,
      partition_key: partitionKey,
      scope_key: sig.scope_key,
      permit_id: sig.permit_id,
      audit_meta_json: sig.audit_meta_json,
      input_json: inputJson,
      pre_state_json: null,
      prefetched_json: null,
      ctx_ts: nowMs,
      outcome: "cell_fault",
      duration_ms: 0,
      attempts: sig.attempts,
      budget_spent: 1,
      error_code: leaseReclaimCode,
      state_diff_json: null,
      effects_json: "[]",
      logs_json: canonicalizeJcs([`lease expired and reclaimed for ${sig.target}`]),
      ingest_ts: nowMs,
    });
  }
  return reclaimed;
};

const reclaimStuckIoInTxn = (db: DbSession, nowMs: number, registry: ReturnType<typeof parseEngineRegistryCore> | null): number => {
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

export function reclaimDeadEpochLeasesDb(store: EngineStoreHandle, nowMs: number, prevHeartbeatTs: number): number {
  if (prevHeartbeatTs <= 0 || nowMs - prevHeartbeatTs < 3_000) return 0;
  return inImmediateTxn(store, (db) => {
    const regRaw = activeRegistryJson(db);
    const registry = regRaw !== null ? parseEngineRegistryCore(regRaw) : null;
    const reclaimed = reclaimSignalsInTxn(db, nowMs, DiagCode.E_LEASE_RECLAIMED, registry, true);
    if (reclaimed > 0) bumpWriteSeq(db);
    return reclaimed;
  });
}

export function reclaimExpiredLeasesDb(store: EngineStoreHandle, nowMs: number, leaseReclaimCode: string): number {
  return inImmediateTxn(store, (db) => {
    const regRaw = activeRegistryJson(db);
    const registry = regRaw !== null ? parseEngineRegistryCore(regRaw) : null;
    const reclaimed = reclaimSignalsInTxn(db, nowMs, leaseReclaimCode, registry) + reclaimStuckIoInTxn(db, nowMs, registry);
    if (reclaimed > 0) bumpWriteSeq(db);
    return reclaimed;
  });
}

export function replayDlqSignalDb(store: EngineStoreHandle, signalId: string, dryRun: boolean, nowMs: number): AdmissionEmitResult {
  return inImmediateTxn(store, (db) => {
    const row = db.get<CorrIdSqlRow>(
      "SELECT id, corr_id FROM signals WHERE status = 'dlq' AND (id = ? OR target = ?) ORDER BY deliver_at DESC LIMIT 1",
      [signalId, signalId],
    );
    if (row === null)
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `dlq signal not found ${signalId}`, culprit: "caller" });
    if (!dryRun) {
      db.run("UPDATE signals SET status = 'queued', attempts = 0, leased_until = NULL, deliver_at = ? WHERE id = ? AND status = 'dlq'", [
        nowMs,
        row.id,
      ]);
      bumpWriteSeq(db);
    }
    return { signal_id: row.id, corr_id: row.corr_id, state_modified: !dryRun, deduplicated: false };
  });
}

export const cancelSignalDb = (store: EngineStoreHandle, cancelKey: string, scopeKey: string): number =>
  inImmediateTxn(
    store,
    (db) =>
      db.run("UPDATE signals SET status = 'cancelled' WHERE cancel_key = ? AND (? = '*' OR scope_key = ?) AND status = 'queued'", [
        cancelKey,
        scopeKey,
        scopeKey,
      ]).changes,
  );

export async function readWaitOutcome(
  store: EngineStoreHandle,
  corrId: string,
  scopeKey: string,
  timeoutMs: number,
  clockFn: () => number,
): Promise<WaitOutcome> {
  const deadline = clockFn() + timeoutMs;
  for (;;) {
    const now = clockFn();
    let snapshot: { readonly rows: readonly WaitSignalRow[]; readonly ioStatuses: readonly string[] };
    try {
      snapshot = withEngineDb(store, "ro", (db) => ({
        rows: db.all<WaitSignalRow>(
          "SELECT s.id, s.target, s.status, s.attempts, s.deliver_at, s.leased_until, j.error_code, j.effects_json, j.logs_json FROM signals s LEFT JOIN journal j ON s.status IN ('dlq', 'expired', 'cancelled_revoked') AND j.seq = (SELECT MAX(j2.seq) FROM journal j2 WHERE j2.signal_id = s.id) WHERE s.corr_id = ? AND (? = '*' OR s.scope_key = ?)",
          [corrId, scopeKey, scopeKey],
        ),
        ioStatuses: db
          .all<{ status: string }>(
            "SELECT status FROM io_outbox WHERE signal_id IN (SELECT id FROM signals WHERE corr_id = ? AND (? = '*' OR scope_key = ?))",
            [corrId, scopeKey, scopeKey],
          )
          .map((r) => r.status),
      }));
    } catch (err) {
      if (!(err instanceof CapcliDomainError) || err.diagnostic.code !== DiagCode.E_TXN_TIMEOUT) throw err;
      if (clockFn() >= deadline) return { status: "timeout", failures: [], reason: "database_locked", retry_after_ms: 1_000 };
      await sleepMs(25);
      continue;
    }
    const outcome = classifyWaitOutcomeCore(snapshot.rows, snapshot.ioStatuses, now, deadline);
    if (outcome !== null) return outcome;
    await sleepMs(25);
  }
}

export const readLeasedTurnCount = (store: EngineStoreHandle): number =>
  withEngineDb(store, "ro", (db) => countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'leased'"));
