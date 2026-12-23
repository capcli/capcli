import {
  type CapcliDomainError,
  type Culprit,
  DiagCode,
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
import { nowMs, sha256Hex, stderrLog } from "@capcli/runtime";
import { planTurnFaultCore } from "./dispatch-plan-fault.core.js";
import { planTurnCommitCore } from "./dispatch-plan.core.js";
import { redactPrefetchedViews } from "./dispatch-prefetch.wire.js";
import {
  assertSignalEffectsAllowedCore,
  extractEffectOutputChecksCore,
  extractMutatedStatusCore,
  validateDeclaredTransitionsCore,
} from "./dispatch-turn.core.js";
import type { ClaimedTurnContext, EngineRegistry } from "./driver.types.js";
import { type SecretLeakConfidence, assertNoVaultLeak, redactSecrets } from "./privacy-leak.core.js";
import { commitTurnFaultPlan, commitTurnPlan } from "./sqlite-turn-commit.wire.js";
import type { SignalRow } from "./store.types.js";

export function validateTurnOutputEffects(
  turnCtx: ClaimedTurnContext,
  output: TurnOutputEnvelope,
  vaultLiterals: readonly string[],
  registry: EngineRegistry | null,
): string | null {
  assertNoVaultLeak(canonicalizeJcs(output), vaultLiterals);
  assertSignalEffectsAllowedCore(output.effects, turnCtx.cellMode, turnCtx.requiredRights, turnCtx.cellType, turnCtx.partitionKey);
  const resolveIoRes = (rid: string, op: string) => registry?.resources[rid]?.operations[op]?.res;
  for (const check of extractEffectOutputChecksCore(
    output.effects,
    turnCtx.stateSchema,
    turnCtx.outboundSchemas,
    turnCtx.ioRequestSchemas,
  )) {
    const errors = validateSchemaNode(check.schema, check.value, resolveIoRes);
    if (errors.length > 0)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `${check.label}: ${errors[0] ?? "schema mismatch"}`,
        culprit: "cell",
      });
  }
  const nextStatus = extractMutatedStatusCore(output.effects);
  validateDeclaredTransitionsCore(turnCtx.preStateStatus, nextStatus, turnCtx.allowedTransitions);
  return nextStatus;
}

interface FinalizeTurnInput {
  readonly store: EngineStoreHandle;
  readonly sig: SignalRow;
  readonly turnCtx: ClaimedTurnContext;
  readonly turnInput: TurnInputEnvelope;
  readonly prefetched: Readonly<Record<string, TurnViewData>>;
  readonly registry: EngineRegistry | null;
  readonly output: TurnOutputEnvelope;
  readonly vaultLiterals: readonly string[];
  readonly turnStart: number;
  readonly durationMs: number;
}

export function finalizeTurnExecution(input: FinalizeTurnInput): DispatchCycleResult {
  const { store, sig, turnCtx, turnInput, prefetched, registry, output, vaultLiterals, turnStart, durationMs } = input;
  validateTurnOutputEffects(turnCtx, output, vaultLiterals, registry);
  const rawPreState = turnCtx.preStateJson !== null ? parseJcs(turnCtx.preStateJson) : null;
  const redactedState = rawPreState !== null && turnCtx.stateSchema !== null ? redactSecrets(rawPreState, turnCtx.stateSchema) : null;
  const redactedInput = canonicalizeJcs({
    ...turnInput,
    state: redactedState,
    payload: turnCtx.inputSchema !== null ? redactSecrets(turnInput.payload, turnCtx.inputSchema) : turnInput.payload,
  });
  const plan = planTurnCommitCore({
    signal: sig,
    ctx: turnCtx,
    output,
    redactedInputJson: redactedInput,
    redactedPrefetchedJson: redactPrefetchedViews(prefetched, registry),
    redactedPreStateJson: redactedState !== null ? canonicalizeJcs(redactedState) : null,
    nowMs: turnStart,
    durationMs,
    sha256: sha256Hex,
  });
  const txnStart = nowMs();
  const committed = commitTurnPlan(store, plan, vaultLiterals);
  const elapsed = nowMs() - txnStart;
  if (elapsed > FROZEN_LIMITS.TXN_CEILING_MS) {
    stderrLog("txn_budget_exceeded", {
      op: "turn_commit",
      signal_id: sig.id,
      elapsed_ms: elapsed,
      ceiling_ms: FROZEN_LIMITS.TXN_CEILING_MS,
    });
  }
  return committed;
}

interface RecordTurnFailureInput {
  readonly store: EngineStoreHandle;
  readonly sig: SignalRow;
  readonly fault: {
    readonly code: DiagnosticCode;
    readonly culprit: Culprit;
    readonly reason: string;
    readonly domainError: CapcliDomainError | null;
    readonly leakConfidence?: SecretLeakConfidence | null | undefined;
  };
  readonly turnStart: number;
  readonly limits: SystemLimits;
  readonly budgetDebited: boolean;
  readonly inputSchema?: SchemaNode | null | undefined;
  readonly durationMs?: number | undefined;
  readonly vaultLiterals?: readonly string[] | undefined;
}

export function recordTurnFailure(input: RecordTurnFailureInput): DispatchCycleResult {
  const { store, sig, fault, turnStart, limits, budgetDebited } = input;
  const inputSchema = input.inputSchema ?? null;
  const durationMs = input.durationMs ?? 0;
  const redactedInputJson = inputSchema !== null ? canonicalizeJcs(redactSecrets(parseJcs(sig.payload_ref), inputSchema)) : sig.payload_ref;
  const plan = planTurnFaultCore({
    signal: sig,
    errorCode: fault.code,
    culprit: fault.culprit,
    reason: fault.reason,
    nowMs: turnStart,
    durationMs,
    maxAttempts: limits.max_attempts,
    budgetDebited,
    sha256: sha256Hex,
    redactedInputJson,
    leakConfidence: fault.leakConfidence ?? undefined,
  });
  const res = commitTurnFaultPlan(store, plan, input.vaultLiterals ?? []);
  if (plan.pauseEngineDispatch)
    throw fault.domainError ?? createCapcliError({ code: fault.code, remedy: fault.reason, culprit: fault.culprit });
  return res;
}
