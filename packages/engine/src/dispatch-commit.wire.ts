import {
  type CapcliDomainError,
  type Culprit,
  type DiagnosticCode,
  type DispatchCycleResult,
  FROZEN_LIMITS,
  type SchemaNode,
  type SystemLimits,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type TurnViewData,
  canonicalizeJcs,
  createCapcliError,
  parseJcs,
} from "@capcli/protocol";
import { hmacSha256Hex, nowMs, stderrLog } from "@capcli/runtime";
import { redactPrefetchedViews } from "./dispatch-claim.wire.js";
import { planTurnCommitCore, planTurnFaultCore, validateTurnOutputEffects } from "./dispatch-commit.core.js";
import type { ClaimedTurnContext, EngineHandleOptions, EngineRegistry } from "./driver.types.js";
import { loadExecutionContext, redactVaultText } from "./execution-context.wire.js";
import { type SecretLeakConfidence, redactSecrets } from "./schema-redact.core.js";
import type { EngineStore, SignalRow } from "./store.types.js";
import { commitTurnFaultPlan, commitTurnPlan } from "./turn-commit.wire.js";

interface FinalizeTurnInput {
  readonly store: EngineStore;
  readonly sig: SignalRow;
  readonly turnCtx: ClaimedTurnContext;
  readonly turnInput: TurnInputEnvelope;
  readonly prefetched: Readonly<Record<string, TurnViewData>>;
  readonly registry: EngineRegistry | null;
  readonly output: TurnOutputEnvelope;
  readonly turnStart: number;
  readonly durationMs: number;
}

export function finalizeTurnExecution(input: FinalizeTurnInput): DispatchCycleResult {
  const { store, sig, turnCtx, turnInput, prefetched, registry, output, turnStart, durationMs } = input;
  validateTurnOutputEffects(turnCtx, output, registry);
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
    hmac: hmacSha256Hex,
  });
  const txnStart = nowMs();
  const committed = commitTurnPlan(store, plan);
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
  readonly store: EngineStore;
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
  readonly options?: EngineHandleOptions | undefined;
}

export async function recordTurnFailure(input: RecordTurnFailureInput): Promise<DispatchCycleResult> {
  const { store, sig, fault, turnStart, limits, budgetDebited } = input;
  const inputSchema = input.inputSchema ?? null;
  const durationMs = input.durationMs ?? 0;
  const redactedInputJson = inputSchema !== null ? canonicalizeJcs(redactSecrets(parseJcs(sig.payload_ref), inputSchema)) : sig.payload_ref;
  const exec = loadExecutionContext(store, input.options ?? {});
  let reason = fault.reason;
  try {
    reason = await redactVaultText(exec, fault.reason);
  } catch {
    reason = "[REDACTED]";
  }
  const plan = planTurnFaultCore({
    signal: sig,
    errorCode: fault.code,
    culprit: fault.culprit,
    reason,
    nowMs: turnStart,
    durationMs,
    maxAttempts: limits.max_attempts,
    budgetDebited,
    hmac: hmacSha256Hex,
    redactedInputJson,
    leakConfidence: fault.leakConfidence ?? undefined,
  });
  const res = commitTurnFaultPlan(store, plan);
  if (plan.pauseEngineDispatch)
    throw fault.domainError ?? createCapcliError({ code: fault.code, remedy: fault.reason, culprit: fault.culprit });
  return res;
}
