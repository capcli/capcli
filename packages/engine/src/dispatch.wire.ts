import {
  type AdmissionEmitResult,
  DEFAULT_SYSTEM_LIMITS,
  type DispatchCycleResult,
  type EngineStoreHandle,
  type MirrorConfig,
  type MirrorLease,
  type SchemaNode,
  type SystemLimits,
  type WaitOutcome,
  parseSignalTarget,
} from "@capcli/protocol";
import { assertAllSettledCore, extractFaultInfoCore } from "./dispatch-admission.core.js";
import { claimDispatchBatch, finalizeTurnExecution, prepareTurnExecution, recordTurnFailure } from "./dispatch-exec.wire.js";
import { readInstanceConfig } from "./instance-sync.wire.js";
import { refreshMirrorHeartbeat, shipWalChunks } from "./mirror.wire.js";
import { nowMsAdapter } from "./runtime.adapter.js";
import {
  cancelSignalDb,
  readWaitOutcome,
  reclaimDeadEpochLeasesDb,
  reclaimExpiredLeasesDb,
  replayDlqSignalDb,
} from "./sqlite-signals-lease.wire.js";
import type { SignalRow } from "./store.types.js";
import { readActiveRegistryJson } from "./store.wire.js";
import { cellWorkerPath, runColdCellWorker } from "./worker.wire.js";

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
  let inputSchema: SchemaNode | null = null;
  const realStart = nowMsAdapter();
  try {
    const prep = prepareTurnExecution(store, bundleDir, sig, turnStart, limits, () => {
      budgetDebited = true;
    });
    if (prep.kind === "staged") return prep.result;
    inputSchema = prep.turnCtx.inputSchema;
    const output = await runColdCellWorker(
      cellWorkerPath(bundleDir, targetCellIdOf(sig)),
      prep.turnInput,
      limits.timeout_ms,
      prep.turnCtx.wireBytesCeiling,
      prep.vaultLiterals,
      prep.workerOpts,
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
      nowMsAdapter() - realStart,
    );
  } catch (err) {
    return recordTurnFailure(
      store,
      sig,
      extractFaultInfoCore(err instanceof Error ? err : null),
      turnStart,
      limits,
      budgetDebited,
      inputSchema,
      nowMsAdapter() - realStart,
    );
  }
}

export async function runDispatchTick(
  store: EngineStoreHandle,
  bundleDir: string,
  nowMs?: number,
  limits?: SystemLimits,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
): Promise<DispatchCycleResult & { readonly mirror?: MirrorLease | undefined }> {
  const tickNow = nowMs ?? nowMsAdapter();
  const effectiveLimits = limits ?? readActiveRegistryJson(store)?.limits ?? DEFAULT_SYSTEM_LIMITS;
  const claimed = claimDispatchBatch(store, tickNow, effectiveLimits);
  const settled = await Promise.allSettled(claimed.map((sig) => executeSingleTurn(store, bundleDir, sig, tickNow, effectiveLimits)));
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

export const reclaimExpiredLeases = (store: EngineStoreHandle, nowMs?: number): number =>
  reclaimExpiredLeasesDb(store, nowMs ?? nowMsAdapter(), "E_LEASE_RECLAIMED");

export const reclaimDeadEpochLeases = (store: EngineStoreHandle, prevHeartbeatTs: number, nowMs?: number): number =>
  reclaimDeadEpochLeasesDb(store, nowMs ?? nowMsAdapter(), prevHeartbeatTs);
export const waitCorrSettled = (store: EngineStoreHandle, corrId: string, scopeKey: string, timeoutMs: number): Promise<WaitOutcome> =>
  readWaitOutcome(store, corrId, scopeKey, timeoutMs, nowMsAdapter);
export const replayDlqSignal = (store: EngineStoreHandle, signalId: string, dryRun: boolean): AdmissionEmitResult =>
  replayDlqSignalDb(store, signalId, dryRun, nowMsAdapter());
export const cancelSignal = (store: EngineStoreHandle, cancelKey: string, scopeKey: string): number =>
  cancelSignalDb(store, cancelKey, scopeKey);
