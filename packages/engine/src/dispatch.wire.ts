import {
  DEFAULT_SYSTEM_LIMITS,
  type DispatchCycleResult,
  type MirrorLease,
  type SchemaNode,
  type SystemLimits,
  parseSignalTarget,
} from "@capcli/protocol";
import { nowMs as readNowMs } from "@capcli/runtime";
import { claimDispatchBatch } from "./dispatch-claim.wire.js";
import { finalizeTurnExecution, recordTurnFailure } from "./dispatch-commit.wire.js";
import { extractFaultInfoCore } from "./dispatch-exec.core.js";
import { prepareTurnExecution } from "./dispatch-exec.wire.js";
import type { EngineHandleOptions, MirrorBinding } from "./driver.types.js";
import { assertVaultScanAvailable, loadExecutionContext } from "./execution-context.wire.js";
import { assertMirrorFreshForWrite, shipMirrorForWrite } from "./mirror.wire.js";
import { mirrorSyncEnabledForStore } from "./store-policy.core.js";
import { beginInFlightTurn, endInFlightTurn, readWriteSeq } from "./store-txn.wire.js";
import type { EngineStore, SignalRow } from "./store.types.js";
import { readActiveRegistry } from "./store.wire.js";
import { cellWorkerPath, coldWorkerArgs, runColdCellWorker } from "./worker.wire.js";

async function executeSingleTurn(
  store: EngineStore,
  bundleDir: string,
  sig: SignalRow,
  turnStart: number,
  limits: SystemLimits,
  options: EngineHandleOptions = {},
): Promise<DispatchCycleResult> {
  let budgetDebited = false;
  let inputSchema: SchemaNode | null = null;
  const realStart = readNowMs();
  beginInFlightTurn(store);
  try {
    const prep = await prepareTurnExecution({
      mode: "live",
      store,
      bundleDir,
      sig,
      turnStart,
      limits,
      options,
      markDebited: () => {
        budgetDebited = true;
      },
    });
    if (prep.kind === "staged") return prep.result;
    inputSchema = prep.turnCtx.inputSchema;
    const exec = loadExecutionContext(store, options);
    assertVaultScanAvailable(exec);
    const parsedTarget = parseSignalTarget(sig.target);
    let workerCellId = "";
    if (sig.target_cell !== null && sig.target_cell.length > 0) workerCellId = sig.target_cell;
    else if (parsedTarget.kind === "cell") workerCellId = parsedTarget.cellId;
    const output = await runColdCellWorker(
      coldWorkerArgs(prep, cellWorkerPath(bundleDir, workerCellId), prep.turnInput, limits.timeout_ms, options.vaultScan),
    );
    return finalizeTurnExecution({
      store,
      sig,
      turnCtx: prep.turnCtx,
      turnInput: prep.turnInput,
      prefetched: prep.prefetched,
      registry: prep.registry,
      output,
      turnStart,
      durationMs: readNowMs() - realStart,
    });
  } catch (err) {
    return recordTurnFailure({
      store,
      sig,
      fault: extractFaultInfoCore(err instanceof Error ? err : null),
      turnStart,
      limits,
      budgetDebited,
      inputSchema,
      options,
      durationMs: readNowMs() - realStart,
    });
  } finally {
    endInFlightTurn(store);
  }
}

const assertAllSettledCore = <T>(settled: readonly PromiseSettledResult<T>[], label: string): void => {
  const reasons: readonly unknown[] = settled
    .filter((r): r is PromiseRejectedResult => r.status === "rejected")
    .map((r): unknown => r.reason);
  if (reasons.length === 1) throw reasons[0];
  if (reasons.length > 1) throw new AggregateError(reasons, `${reasons.length} ${label} failures`);
};

export async function runDispatchTick(
  store: EngineStore,
  bundleDir: string,
  tickNow: number,
  limits?: SystemLimits,
  mirror?: MirrorBinding,
  options: EngineHandleOptions = {},
): Promise<DispatchCycleResult & { readonly mirror?: MirrorLease | undefined }> {
  const lease = await assertMirrorFreshForWrite(store, mirror, tickNow);
  const writeSeqBefore = readWriteSeq(store);
  const effectiveLimits = limits ?? readActiveRegistry(store)?.limits ?? DEFAULT_SYSTEM_LIMITS;
  const claimed = claimDispatchBatch(store, tickNow, effectiveLimits);
  const settled = await Promise.allSettled(
    claimed.map((sig) => executeSingleTurn(store, bundleDir, sig, tickNow, effectiveLimits, options)),
  );
  const summary = settled.reduce(
    (acc, r) =>
      r.status === "fulfilled"
        ? { claimed: acc.claimed, committed: acc.committed + r.value.committed, failed: acc.failed + r.value.failed }
        : acc,
    { claimed: claimed.length, committed: 0, failed: 0 },
  );
  if (mirrorSyncEnabledForStore(store) && readWriteSeq(store) !== writeSeqBefore) {
    const refreshed = await shipMirrorForWrite(store, mirror, tickNow, lease);
    assertAllSettledCore(settled, "dispatch turn");
    return { ...summary, ...(refreshed !== undefined ? { mirror: refreshed } : {}) };
  }
  assertAllSettledCore(settled, "dispatch turn");
  return summary;
}
