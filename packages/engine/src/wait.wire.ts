import { CapcliDomainError, DiagCode, type EngineStoreHandle, type WaitOutcome } from "@capcli/protocol";
import { nowMs, sleepMs } from "@capcli/runtime";
import { withEngineDb } from "./sqlite-pool.adapter.js";
import { type WaitSignalRow, classifyWaitOutcomeCore } from "./wait-outcome.core.js";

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

export const waitCorrSettled = (store: EngineStoreHandle, corrId: string, scopeKey: string, timeoutMs: number): Promise<WaitOutcome> =>
  readWaitOutcome(store, corrId, scopeKey, timeoutMs, nowMs);
