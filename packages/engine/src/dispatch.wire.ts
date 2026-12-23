import {
  DEFAULT_SYSTEM_LIMITS,
  type DispatchCycleResult,
  type EngineStoreHandle,
  type MirrorConfig,
  type MirrorLease,
  type SystemLimits,
} from "@capcli/protocol";
import { type SchemaNode, parseSignalTarget } from "@capcli/protocol";
import { nowMs as readNowMs } from "@capcli/runtime";
import { claimDispatchBatch } from "./dispatch-claim.wire.js";
import { finalizeTurnExecution, recordTurnFailure } from "./dispatch-commit.wire.js";
import { assertAllSettledCore, extractFaultInfoCore } from "./dispatch-exec.core.js";
import { prepareTurnExecution } from "./dispatch-exec.wire.js";
import { readInstanceConfig } from "./instance-sync.wire.js";
import { refreshMirrorHeartbeat, shipWalChunks } from "./mirror.wire.js";
import type { SignalRow } from "./store.types.js";
import { readActiveRegistryJson } from "./store.wire.js";
import { cellWorkerPath, runColdCellWorker } from "./worker.wire.js";

export async function runDispatchTick(
  store: EngineStoreHandle,
  bundleDir: string,
  nowMs?: number,
  limits?: SystemLimits,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
): Promise<DispatchCycleResult & { readonly mirror?: MirrorLease | undefined }> {
  const tickNow = nowMs ?? readNowMs();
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
  let input_schema: SchemaNode | null = null;
  let vaultLiterals: readonly string[] = [];
  const realStart = readNowMs();
  try {
    const prep = prepareTurnExecution({
      store,
      bundleDir,
      sig,
      turnStart,
      limits,
      markDebited: () => {
        budgetDebited = true;
      },
    });
    if (prep.kind === "staged") return prep.result;
    input_schema = prep.turnCtx.input_schema;
    vaultLiterals = prep.vaultLiterals;
    const output = await runColdCellWorker({
      workerFile: cellWorkerPath(bundleDir, targetCellIdOf(sig)),
      input: prep.turnInput,
      timeoutMs: limits.timeout_ms,
      maxEgressBytes: prep.turnCtx.wireBytesCeiling,
      vaultLiterals: prep.vaultLiterals,
      opts: prep.workerOpts,
    });
    return finalizeTurnExecution({
      store,
      sig,
      turnCtx: prep.turnCtx,
      turnInput: prep.turnInput,
      prefetched: prep.prefetched,
      registry: prep.registry,
      output,
      vaultLiterals: prep.vaultLiterals,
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
      input_schema,
      vaultLiterals,
      durationMs: readNowMs() - realStart,
    });
  }
}
