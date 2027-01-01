import {
  type CapcliDomainError,
  type Culprit,
  type DiagnosticCode,
  type DispatchCycleResult,
  FROZEN_LIMITS,
  type SchemaNode,
  type SystemLimits,
  type TurnOutputEnvelope,
  canonicalizeJcs,
  createCapcliError,
  parseJcs,
} from "@capcli/protocol";
import type { SecretLeakConfidence } from "@capcli/protocol";
import { hmacSha256Hex, nowMs, writeStderrJsonLog } from "@capcli/runtime";
import { redactPrefetchedViews } from "./dispatch-claim.wire.js";
import { planTurnCommitCore, planTurnFaultCore } from "./dispatch-commit.core.js";
import { collectTurnSecretLeafStringsCore, validateTurnOutputEffects } from "./dispatch-exec.core.js";
import type { EngineExecDeps, PreparedTurnContext } from "./driver.types.js";
import { loadExecutionContext, redactVaultText } from "./execution-context.wire.js";
import { redactSecrets, scrubSecretLeafStrings } from "./schema-redact.core.js";
import type { EngineStore, SignalRow } from "./store.types.js";
import { commitTurnFaultPlan, commitTurnPlan } from "./turn-commit.wire.js";

interface FinalizeTurnInput extends PreparedTurnContext {
  readonly store: EngineStore;
  readonly deps: EngineExecDeps;
  readonly sig: SignalRow;
  readonly output: TurnOutputEnvelope;
  readonly turnStart: number;
  readonly durationMs: number;
}

export async function finalizeTurnExecution(input: FinalizeTurnInput): Promise<DispatchCycleResult> {
  const { store, deps, sig, turnCtx, turnInput, prefetched, registry, output, turnStart, durationMs } = input;
  validateTurnOutputEffects(turnCtx, output, registry);
  const rawPreState = turnCtx.cell.preStateJson !== null ? parseJcs(turnCtx.cell.preStateJson) : null;
  const redactedState = rawPreState !== null && turnCtx.schemas.state !== null ? redactSecrets(rawPreState, turnCtx.schemas.state) : null;
  const redactedInput = canonicalizeJcs({
    ...turnInput,
    state: redactedState,
    payload: turnCtx.schemas.input !== null ? redactSecrets(turnInput.payload, turnCtx.schemas.input) : turnInput.payload,
  });
  const secretLeaves = collectTurnSecretLeafStringsCore(turnCtx, turnInput.payload, turnInput.state, output.effects);
  const exec = loadExecutionContext(store, deps);
  const redactedLogs: string[] = [];
  for (const log of output.logs) {
    let vaultRedacted: string;
    try {
      vaultRedacted = await redactVaultText(exec, log);
    } catch {
      vaultRedacted = "[REDACTED]";
    }
    redactedLogs.push(scrubSecretLeafStrings(vaultRedacted, secretLeaves));
  }
  const plan = planTurnCommitCore({
    signal: sig,
    ctx: turnCtx,
    output,
    redactedInputJson: redactedInput,
    redactedPrefetchedJson: redactPrefetchedViews(prefetched, registry),
    redactedPreStateJson: redactedState !== null ? canonicalizeJcs(redactedState) : null,
    redactedLogs,
    nowMs: turnStart,
    durationMs,
    hmac: hmacSha256Hex,
  });
  const txnStart = nowMs();
  const committed = commitTurnPlan(store, plan);
  const elapsed = nowMs() - txnStart;
  if (elapsed > FROZEN_LIMITS.TXN_CEILING_MS) {
    writeStderrJsonLog("txn_budget_exceeded", {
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
  readonly deps: EngineExecDeps;
}

export async function recordTurnFailure(input: RecordTurnFailureInput): Promise<DispatchCycleResult> {
  const { store, sig, fault, turnStart, limits, budgetDebited } = input;
  const inputSchema = input.inputSchema ?? null;
  const durationMs = input.durationMs ?? 0;
  const redactedInputJson = inputSchema !== null ? canonicalizeJcs(redactSecrets(parseJcs(sig.payload_ref), inputSchema)) : sig.payload_ref;
  const exec = loadExecutionContext(store, input.deps);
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
