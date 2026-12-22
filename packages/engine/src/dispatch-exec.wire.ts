import {
  type CapcliDomainError,
  type Culprit,
  type DiagnosticCode,
  type DispatchCycleResult,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type SchemaNode,
  type SystemLimits,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type TurnViewData,
  canonicalizeJcs,
  createCapcliError,
  parseJcs,
  validateSchemaNode,
} from "@capcli/protocol";
import { sha256HexAdapter } from "./crypto.adapter.js";
import {
  assertAdmissionTurnCeilingCore,
  assertCellTurnBudgetCore,
  computeLeaseExpiryCore,
  computeWorkerBatchSizeCore,
} from "./dispatch-admission.core.js";
import { planTurnFaultCore } from "./dispatch-plan-fault.core.js";
import { planTurnCommitCore } from "./dispatch-plan.core.js";
import { executeTurnPrefetches, redactPrefetchedViews, resolveFenceViewSha, resolveViewDefFromBundle } from "./dispatch-prefetch.wire.js";
import { buildClaimedTurnContextCore } from "./dispatch-turn-context.core.js";
import {
  assertPreTurnPermitCore,
  assertSignalEffectsAllowedCore,
  buildTurnInputCore,
  extractEffectOutputChecksCore,
  extractMutatedStatusCore,
  validateDeclaredTransitionsCore,
} from "./dispatch-turn.core.js";
import type { ClaimedTurnContext } from "./driver.types.js";
import type { EngineRegistry } from "./engine-registry.types.js";
import { evaluatePreTurnFenceCore } from "./fence.core.js";
import { readFreeDiskPctAdapter } from "./fs-safe.adapter.js";
import { readInstanceConfig } from "./instance-sync.wire.js";
import { type SecretLeakConfidence, assertNoVaultLeakCore } from "./privacy-leak.core.js";
import { redactSecrets } from "./privacy.core.js";
import { nowMsAdapter, stderrLogAdapter } from "./runtime.adapter.js";
import { stageIoProbeOutbox } from "./sqlite-outbox.wire.js";
import { claimNextSignals, preDebitPermitBudget, readTurnRows } from "./sqlite-signals-claim.wire.js";
import { reclaimExpiredLeasesDb } from "./sqlite-signals-lease.wire.js";
import { commitTurnFaultPlan, commitTurnPlan } from "./sqlite-turn-commit.wire.js";
import { assertDiskMarginCore, deriveStateDirFromDbPathCore } from "./store.core.js";
import type { SignalRow } from "./store.types.js";
import { readActiveRegistry } from "./store.wire.js";
import { resolveVaultSecrets } from "./vault.wire.js";

export type PreparedTurn =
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

export function prepareTurnExecution(
  store: EngineStoreHandle,
  bundleDir: string,
  sig: SignalRow,
  turnStart: number,
  limits: SystemLimits,
  markDebited: () => void,
): PreparedTurn {
  const registry = readActiveRegistry(store);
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
    evaluatePreTurnFenceCore(turnCtx.fence, fenceSha, turnCtx.liveEpoch, turnCtx.expectedEpoch);
  }
  preDebitPermitBudget(store, sig.permit_id, sig.root_id, 1, sig.causation_id === null || sig.permit_id === sig.root_id);
  markDebited();
  if (sig.target.startsWith("io.")) return { kind: "staged", result: stageIoProbeOutbox(store, sig, turnStart) };
  const prefetched = executeTurnPrefetches(store, sig.scope_key, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
  const config = readInstanceConfig(store);
  const vaultLiterals = Object.values(
    resolveVaultSecrets(turnCtx.vaultRefs, deriveStateDirFromDbPathCore(store.dbPath), turnStart, { backend: config.vault.backend }),
  );
  return {
    kind: "worker",
    turnCtx,
    turnInput: buildTurnInputCore(sig, turnStart, turnCtx, prefetched),
    prefetched,
    registry,
    vaultLiterals,
    workerOpts: { sandbox: config.worker?.sandbox, env: config.env },
  };
}

export function validateTurnOutputEffects(
  turnCtx: ClaimedTurnContext,
  output: TurnOutputEnvelope,
  vaultLiterals: readonly string[],
  registry: EngineRegistry | null,
): string | null {
  assertNoVaultLeakCore(canonicalizeJcs(output), vaultLiterals);
  assertSignalEffectsAllowedCore(output.effects, turnCtx.cellMode, turnCtx.requiredRights, turnCtx.cellType, turnCtx.partitionKey);
  const resolveIoRes = (rid: string, op: string) => registry?.resources[rid]?.operations[op]?.res;
  for (const check of extractEffectOutputChecksCore(
    output.effects,
    turnCtx.stateSchema,
    turnCtx.outboundSchemas,
    turnCtx.ioRequestSchemas,
  )) {
    const errors = validateSchemaNode(check.schema, check.value, resolveIoRes);
    if (errors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", `${check.label}: ${errors[0] ?? "schema mismatch"}`, "cell");
  }
  const nextStatus = extractMutatedStatusCore(output.effects);
  validateDeclaredTransitionsCore(turnCtx.preStateStatus, nextStatus, turnCtx.allowedTransitions);
  return nextStatus;
}

export function finalizeTurnExecution(
  store: EngineStoreHandle,
  sig: SignalRow,
  turnCtx: ClaimedTurnContext,
  turnInput: TurnInputEnvelope,
  prefetched: Readonly<Record<string, TurnViewData>>,
  registry: EngineRegistry | null,
  output: TurnOutputEnvelope,
  vaultLiterals: readonly string[],
  turnStart: number,
  durationMs: number,
): DispatchCycleResult {
  validateTurnOutputEffects(turnCtx, output, vaultLiterals, registry);
  const rawPreState = turnCtx.preStateJson !== null ? parseJcs(turnCtx.preStateJson) : null;
  const redactedState = rawPreState !== null && turnCtx.stateSchema !== null ? redactSecrets(rawPreState, turnCtx.stateSchema) : null;
  const redactedInput = canonicalizeJcs({
    ...turnInput,
    state: redactedState,
    payload: turnCtx.inputSchema !== null ? redactSecrets(turnInput.payload, turnCtx.inputSchema) : turnInput.payload,
  });
  const plan = planTurnCommitCore(
    sig,
    turnCtx,
    output,
    redactedInput,
    redactPrefetchedViews(prefetched, registry),
    redactedState !== null ? canonicalizeJcs(redactedState) : null,
    turnStart,
    durationMs,
    sha256HexAdapter,
  );
  const txnStart = nowMsAdapter();
  const committed = commitTurnPlan(store, plan);
  const elapsed = nowMsAdapter() - txnStart;
  if (elapsed > FROZEN_LIMITS.TXN_CEILING_MS) {
    stderrLogAdapter("txn_budget_exceeded", {
      op: "turn_commit",
      signal_id: sig.id,
      elapsed_ms: elapsed,
      ceiling_ms: FROZEN_LIMITS.TXN_CEILING_MS,
    });
  }
  return committed;
}

export function recordTurnFailure(
  store: EngineStoreHandle,
  sig: SignalRow,
  fault: {
    readonly code: DiagnosticCode;
    readonly culprit: Culprit;
    readonly reason: string;
    readonly domainError: CapcliDomainError | null;
    readonly leakConfidence?: SecretLeakConfidence | null | undefined;
  },
  turnStart: number,
  limits: SystemLimits,
  budgetDebited: boolean,
  inputSchema: SchemaNode | null = null,
  durationMs = 0,
): DispatchCycleResult {
  const redactedInputJson = inputSchema !== null ? canonicalizeJcs(redactSecrets(parseJcs(sig.payload_ref), inputSchema)) : sig.payload_ref;
  const plan = planTurnFaultCore(
    sig,
    fault.code,
    fault.culprit,
    fault.reason,
    turnStart,
    durationMs,
    limits.max_attempts,
    budgetDebited,
    sha256HexAdapter,
    redactedInputJson,
    fault.leakConfidence ?? undefined,
  );
  const res = commitTurnFaultPlan(store, plan);
  if (plan.pauseEngineDispatch) throw fault.domainError ?? createCapcliError(fault.code, fault.reason, fault.culprit);
  return res;
}

export function claimDispatchBatch(
  store: EngineStoreHandle,
  tickNow: number,
  limits: SystemLimits,
  maxBatch?: number,
): readonly SignalRow[] {
  reclaimExpiredLeasesDb(store, tickNow, "E_LEASE_RECLAIMED");
  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const batchSize = maxBatch ?? computeWorkerBatchSizeCore(readInstanceConfig(store).max_workers);
  return claimNextSignals(store, computeLeaseExpiryCore(tickNow, limits.lease_ttl_ms), batchSize, tickNow);
}
