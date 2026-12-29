import type { DispatchCycleResult, SystemLimits } from "@capcli/protocol";
import { assertAdmissionTurnCeilingCore, assertCellTurnBudgetCore, assertPreTurnPolicyCore } from "./dispatch-admit.core.js";
import { executeTurnPrefetches, resolveFenceViewSha, resolveViewDefFromBundle } from "./dispatch-claim.wire.js";
import { assertPreTurnPermitCore, buildClaimedTurnContextCore, buildTurnInputCore, preTurnPolicyInputCore } from "./dispatch-exec.core.js";
import type { EngineHandleOptions, PreparedTurnContext, WorkerRunOptions } from "./driver.types.js";
import { loadExecutionContext } from "./execution-context.wire.js";
import { preDebitPermitBudget, readTurnRows } from "./signal-claim.wire.js";
import type { EngineStore, SignalRow } from "./store.types.js";
import { stageIoProbeOutbox } from "./turn-commit.wire.js";

type PreparedTurn =
  | { readonly kind: "staged"; readonly result: DispatchCycleResult }
  | (PreparedTurnContext & { readonly kind: "worker"; readonly workerOpts: WorkerRunOptions });

export async function prepareTurnExecution(input: {
  readonly store: EngineStore;
  readonly bundleDir: string;
  readonly sig: SignalRow;
  readonly turnStart: number;
  readonly limits: SystemLimits;
  readonly markDebited: () => void;
  readonly options?: EngineHandleOptions | undefined;
}): Promise<PreparedTurn> {
  const { store, bundleDir, sig, turnStart, limits, markDebited } = input;
  const options = input.options ?? {};
  const exec = loadExecutionContext(store, options);
  const registry = exec.registry();
  const turnCtx = buildClaimedTurnContextCore(
    sig,
    registry,
    readTurnRows(store, sig),
    limits,
    resolveViewDefFromBundle(bundleDir, registry),
  );
  assertPreTurnPermitCore(turnCtx, sig, turnStart);
  assertCellTurnBudgetCore(sig.attempts, turnCtx.maxAttempts);
  assertAdmissionTurnCeilingCore(turnCtx.corrTurnCount, turnCtx.turnBudgetCeiling);
  if (!sig.target.startsWith("io.")) {
    const fenceSha = turnCtx.fence !== null ? await resolveFenceViewSha(options, bundleDir, turnCtx.fence, sig.scope_key, registry) : "";
    assertPreTurnPolicyCore(
      {
        ...preTurnPolicyInputCore(turnCtx, sig, turnStart),
        fenceMatch: turnCtx.fence === null || turnCtx.fence.expected_result_sha256 === fenceSha,
      },
      "fence",
    );
  }
  preDebitPermitBudget(store, sig.permit_id, sig.root_id, 1, sig.causation_id === null || sig.permit_id === sig.root_id);
  markDebited();
  if (sig.target.startsWith("io.")) return { kind: "staged", result: stageIoProbeOutbox(store, sig, turnStart) };
  const prefetched = await executeTurnPrefetches(options, sig.scope_key, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
  return {
    kind: "worker",
    turnCtx,
    turnInput: buildTurnInputCore(sig, turnStart, turnCtx, prefetched),
    prefetched,
    registry,
    workerOpts: exec.workerOpts(),
  };
}
