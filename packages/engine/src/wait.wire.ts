import { CapcliDomainError, type ClockFn, DiagCode, type WaitOutcome } from "@capcli/protocol";
import { afterMs, nowMs } from "@capcli/runtime";
import { readInFlightTurnCount, subscribeStoreCommit, withEngineDb } from "./store-txn.core.js";
import type { EngineStore } from "./store.types.js";
import { type WaitSignalRow, classifyWaitOutcomeCore } from "./wait-outcome.core.js";

/**
 * Wait for a corr to settle. Wakeup is commit-listener driven: every
 * immediate txn on this store notifies, and dispatch turn end notifies.
 * The 1s safety slice exists only because commits from another process
 * cannot notify this process's listeners; it is not the fast path.
 */
export async function waitCorrSettled(
  store: EngineStore,
  corrId: string,
  scopeKey: string,
  timeoutMs: number,
  clockFn: ClockFn = nowMs,
): Promise<WaitOutcome> {
  const deadline = clockFn() + timeoutMs;
  for (;;) {
    const now = clockFn();
    let snapshot: { readonly rows: readonly WaitSignalRow[]; readonly ioStatuses: readonly string[] } | null = null;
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
    }
    if (snapshot !== null) {
      const outcome = classifyWaitOutcomeCore(snapshot.rows, snapshot.ioStatuses, now, deadline);
      if (outcome !== null) return outcome;
    }
    const remaining = deadline - clockFn();
    if (remaining <= 0) {
      // classify once more at the deadline so timeout shape comes from the core
      const rows = snapshot?.rows ?? [];
      return (
        classifyWaitOutcomeCore(rows, snapshot?.ioStatuses ?? [], clockFn(), deadline) ?? {
          status: "timeout",
          failures: [],
          reason: "database_locked",
          retry_after_ms: 1_000,
        }
      );
    }
    await waitForStoreCommit(store, Math.min(remaining, 1_000));
  }
}

function waitForStoreCommit(store: EngineStore, sliceMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      unsubscribe();
      timer.cancel();
      resolve();
    };
    const unsubscribe = subscribeStoreCommit(store, finish);
    const timer = afterMs(sliceMs, finish);
  });
}

/**
 * Resolves true once no turn is executing in this process, false on timeout.
 * Governance drainLeasedTurns combines this with readLeasedTurnCount: DB
 * leases may belong to other processes, in-flight turns are this process.
 */
export async function waitForInFlightTurnsDrained(store: EngineStore, timeoutMs: number, clockFn: ClockFn = nowMs): Promise<boolean> {
  const deadline = clockFn() + timeoutMs;
  while (readInFlightTurnCount(store) > 0) {
    const remaining = deadline - clockFn();
    if (remaining <= 0) return false;
    await waitForStoreCommit(store, Math.min(remaining, 250));
  }
  return true;
}
