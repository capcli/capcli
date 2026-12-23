import type { DispatchCycleResult, EngineStoreHandle, SystemLimits, TurnInputEnvelope, TurnViewData } from "@capcli/protocol";
import { assertPreTurnPolicyCore } from "./admission-policy.core.js";
import { assertAdmissionTurnCeilingCore, assertCellTurnBudgetCore } from "./dispatch-admission.core.js";
import { executeTurnPrefetches, resolveFenceViewSha, resolveViewDefFromBundle } from "./dispatch-prefetch.wire.js";
import { buildClaimedTurnContextCore } from "./dispatch-turn-context.core.js";
import { assertPreTurnPermitCore, buildTurnInputCore, preTurnPolicyInputCore } from "./dispatch-turn.core.js";
import type { ClaimedTurnContext } from "./driver.types.js";
import type { EngineRegistry } from "./driver.types.js";
import { loadExecutionContext } from "./execution-context.wire.js";
import { stageIoProbeOutbox } from "./sqlite-outbox.wire.js";
import { preDebitPermitBudget, readTurnRows } from "./sqlite-signals-claim.wire.js";
import type { SignalRow } from "./store.types.js";

type PreparedTurn =
  | { readonly kind: "staged"; readonly result: DispatchCycleResult }
  | {
      readonly kind: "worker";
      readonly turnCtx: ClaimedTurnContext;
      readonly turnInput: TurnInputEnvelope;
      readonly prefetched: Readonly<Record<string, TurnViewData>>;
      readonly registry: EngineRegistry | null;
      readonly vaultLiterals: readonly string[];
      readonly workerOpts: { readonly sandbox?: "required" | "cooperative" | undefined; readonly env: "dev" | "sim" | "prod" };
    };

export function prepareTurnExecution(input: {
  readonly store: EngineStoreHandle;
  readonly bundleDir: string;
  readonly sig: SignalRow;
  readonly turnStart: number;
  readonly limits: SystemLimits;
  readonly markDebited: () => void;
}): PreparedTurn {
  const { store, bundleDir, sig, turnStart, limits, markDebited } = input;
  const exec = loadExecutionContext(store);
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
    const fenceSha = turnCtx.fence !== null ? resolveFenceViewSha(store, bundleDir, turnCtx.fence, sig.scope_key, registry) : "";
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
  const prefetched = executeTurnPrefetches(store, sig.scope_key, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
  const vaultLiterals = exec.allVaultLiterals();
  return {
    kind: "worker",
    turnCtx,
    turnInput: buildTurnInputCore(sig, turnStart, turnCtx, prefetched),
    prefetched,
    registry,
    vaultLiterals,
    workerOpts: exec.workerOpts(),
  };
}
