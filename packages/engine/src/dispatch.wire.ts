import {
  type AdmissionEmitResult,
  DEFAULT_SYSTEM_LIMITS,
  type DispatchCycleResult,
  type EngineStoreHandle,
  type MirrorConfig,
  type MirrorLease,
  type SystemLimits,
  type WaitStatus,
  parseSignalTarget,
} from "@capcli/protocol";
import { assertAllSettledCore, extractFaultInfoCore } from "./dispatch-admission.core";
import { claimDispatchBatch, finalizeTurnExecution, prepareTurnExecution, recordTurnFailure } from "./dispatch-exec.wire";
import { refreshMirrorHeartbeat, shipWalChunks } from "./mirror.wire";
import { nowMsAdapter } from "./runtime.adapter";
import { readJournalByCorrRows } from "./sqlite-signals-claim.wire";
import { cancelSignalDb, readWaitSignalStatus, reclaimExpiredLeasesDb, replayDlqSignalDb } from "./sqlite-signals-lease.wire";
import type { JournalRow, SignalRow } from "./store.types";
import { readInstanceConfig } from "./store.wire";
import { cellWorkerPath, runColdCellWorker, runColdCellWorkerSync } from "./worker.wire";

const targetCellIdOf = (sig: SignalRow): string => {
  if (sig.target_cell !== null && sig.target_cell.length > 0) return sig.target_cell;
  const parsed = parseSignalTarget(sig.target);
  return parsed.kind === "cell" ? parsed.cellId : "";
};

async function executeSingleTurn(
  store: EngineStoreHandle,
  bundleDir: string,
  sig: SignalRow,
  turnStart: number,
  limits: SystemLimits,
): Promise<DispatchCycleResult> {
  let budgetDebited = false;
  try {
    const prep = prepareTurnExecution(store, bundleDir, sig, turnStart, limits, () => {
      budgetDebited = true;
    });
    if (prep.kind === "staged") return prep.result;
    const output = await runColdCellWorker(
      cellWorkerPath(bundleDir, targetCellIdOf(sig)),
      prep.turnInput,
      limits.timeout_ms,
      prep.turnCtx.wireBytesCeiling,
      prep.vaultLiterals,
    );
    return finalizeTurnExecution(
      store,
      sig,
      prep.turnCtx,
      prep.turnInput,
      prep.prefetched,
      prep.registry,
      output,
      prep.vaultLiterals,
      turnStart,
    );
  } catch (err) {
    return recordTurnFailure(store, sig, extractFaultInfoCore(err instanceof Error ? err : null), turnStart, limits, budgetDebited);
  }
}

export async function runDispatchTick(
  store: EngineStoreHandle,
  bundleDir: string,
  nowMs?: number,
  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
): Promise<DispatchCycleResult & { readonly mirror?: MirrorLease | undefined }> {
  const tickNow = nowMs ?? nowMsAdapter();
  const claimed = claimDispatchBatch(store, tickNow, limits);
  const settled = await Promise.allSettled(claimed.map((sig) => executeSingleTurn(store, bundleDir, sig, tickNow, limits)));
  const summary = settled.reduce(
    (acc, r) =>
      r.status === "fulfilled"
        ? { claimed: acc.claimed, committed: acc.committed + r.value.committed, failed: acc.failed + r.value.failed }
        : acc,
    { claimed: claimed.length, committed: 0, failed: 0 },
  );
  if (mirror !== undefined && (summary.committed > 0 || summary.failed > 0) && readInstanceConfig(store).mirror_sync) {
    const shipped = await shipWalChunks(mirror.config, store.dbPath, mirror.lease, tickNow);
    const refreshed = await refreshMirrorHeartbeat(mirror.config, shipped, tickNow);
    assertAllSettledCore(settled, "dispatch turn");
    return { ...summary, mirror: refreshed };
  }
  assertAllSettledCore(settled, "dispatch turn");
  return summary;
}

export function runDispatchBatchSync(
  store: EngineStoreHandle,
  bundleDir: string,
  nowMs?: number,
  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
): DispatchCycleResult {
  const tickNow = nowMs ?? nowMsAdapter();
  const claimed = claimDispatchBatch(store, tickNow, limits, 1);
  let committed = 0;
  let failed = 0;
  for (const sig of claimed) {
    let budgetDebited = false;
    try {
      const prep = prepareTurnExecution(store, bundleDir, sig, tickNow, limits, () => {
        budgetDebited = true;
      });
      const cycle =
        prep.kind === "staged"
          ? prep.result
          : finalizeTurnExecution(
              store,
              sig,
              prep.turnCtx,
              prep.turnInput,
              prep.prefetched,
              prep.registry,
              runColdCellWorkerSync(
                cellWorkerPath(bundleDir, targetCellIdOf(sig)),
                prep.turnInput,
                limits.timeout_ms,
                prep.turnCtx.wireBytesCeiling,
                prep.vaultLiterals,
              ),
              prep.vaultLiterals,
              tickNow,
            );
      committed += cycle.committed;
      failed += cycle.failed;
    } catch (err) {
      const fault = recordTurnFailure(store, sig, extractFaultInfoCore(err instanceof Error ? err : null), tickNow, limits, budgetDebited);
      committed += fault.committed;
      failed += fault.failed;
    }
  }
  return { claimed: claimed.length, committed, failed };
}

export const reclaimExpiredLeases = (store: EngineStoreHandle, nowMs?: number): number =>
  reclaimExpiredLeasesDb(store, nowMs ?? nowMsAdapter(), "E_LEASE_RECLAIMED");
export const waitCorrSettled = (store: EngineStoreHandle, corrId: string, timeoutMs: number): Promise<WaitStatus> =>
  readWaitSignalStatus(store, corrId, timeoutMs, nowMsAdapter);
export const replayDlqSignal = (store: EngineStoreHandle, signalId: string, dryRun: boolean): AdmissionEmitResult =>
  replayDlqSignalDb(store, signalId, dryRun, nowMsAdapter());
export const cancelSignal = (store: EngineStoreHandle, cancelKey: string, scopeKey: string): number =>
  cancelSignalDb(store, cancelKey, scopeKey);
export const readJournalByCorr = (store: EngineStoreHandle, corrId: string): readonly JournalRow[] => readJournalByCorrRows(store, corrId);
