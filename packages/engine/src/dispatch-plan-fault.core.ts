import {
  type Culprit,
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  DIAGNOSTIC_CODE_SECRET_LEAK,
  DiagCode,
  type DiagnosticCode,
  type HashFn,
  canonicalizeJcs,
  deriveTurnUuid,
} from "@capcli/protocol";
import { safeTargetCellParts } from "@capcli/protocol";
import type { TurnFaultPlan } from "./driver.types.js";
import { type SecretLeakConfidence, secretLeakConfidenceOfReasonCore } from "./privacy-leak.core.js";
import type { SignalRow } from "./store.types.js";

const NON_RETRYABLE_CODES: readonly DiagnosticCode[] = Object.freeze([
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  DiagCode.E_PERMIT_REVOKED,
  DiagCode.E_BUDGET_EXHAUSTED,
  DiagCode.E_THRASH_COOLDOWN,
  DiagCode.E_STALE_FENCE,
  DiagCode.E_CAS_DRIFT,
  DiagCode.E_CONTRACT_VIOLATION,
  DiagCode.E_PERMISSION_DENIED,
  DiagCode.E_TAINT_REJECTED,
  DiagCode.E_SCOPE_DENIED,
  DIAGNOSTIC_CODE_SECRET_LEAK,
]);

const faultOutcomeOf = (
  errorCode: DiagnosticCode,
  culprit: Culprit,
  terminal: boolean,
): "engine_fault" | "cancelled_revoked" | "expired" | "dlq" | "cell_fault" => {
  if (culprit === "engine") return "engine_fault";
  if (errorCode === DiagCode.E_PERMIT_REVOKED) return "cancelled_revoked";
  if (errorCode === DiagCode.E_STALE_FENCE || errorCode === DiagCode.E_CAS_DRIFT) return "expired";
  return terminal ? "dlq" : "cell_fault";
};

const faultSignalStatusOf = (errorCode: DiagnosticCode, terminal: boolean): TurnFaultPlan["nextSignalStatus"] => {
  if (errorCode === DiagCode.E_PERMIT_REVOKED) return "cancelled_revoked";
  if (errorCode === DiagCode.E_STALE_FENCE || errorCode === DiagCode.E_CAS_DRIFT) return "expired";
  return terminal ? "dlq" : "queued";
};

const faultDispositionOf = (input: {
  readonly signal: SignalRow;
  readonly errorCode: DiagnosticCode;
  readonly culprit: Culprit;
  readonly maxAttempts: number;
  readonly budgetDebited: boolean;
  readonly leakConfidence: SecretLeakConfidence | null;
}): {
  readonly isLeak: boolean;
  readonly isHighConfidenceLeak: boolean;
  readonly isEngine: boolean;
  readonly isCell: boolean;
  readonly terminal: boolean;
  readonly refundIds: readonly string[];
} => {
  const { signal, errorCode, culprit, maxAttempts, budgetDebited, leakConfidence } = input;
  const isLeak = errorCode === DIAGNOSTIC_CODE_SECRET_LEAK;
  const isEngine = culprit === "engine";
  const terminal = isLeak || isEngine || NON_RETRYABLE_CODES.includes(errorCode) || signal.attempts >= maxAttempts;
  const continuation = signal.causation_id !== null && signal.root_id !== signal.permit_id;
  const refundIds = refundPermitIdsCore(signal, isEngine && budgetDebited, continuation);
  return { isLeak, isHighConfidenceLeak: isLeak && leakConfidence !== "low", isEngine, isCell: culprit === "cell", terminal, refundIds };
};

const refundPermitIdsCore = (signal: SignalRow, refundable: boolean, continuation: boolean): readonly string[] => {
  if (!refundable) return [];
  if (continuation) return [signal.root_id];
  return [...new Set([signal.permit_id, ...(signal.root_id !== signal.permit_id ? [signal.root_id] : [])])];
};

interface TurnFaultInput {
  readonly signal: SignalRow;
  readonly errorCode: DiagnosticCode;
  readonly culprit: Culprit;
  readonly reason: string;
  readonly nowMs: number;
  readonly durationMs: number;
  readonly maxAttempts: number;
  readonly budgetDebited: boolean;
  readonly sha256: HashFn;
  readonly redactedInputJson?: string | undefined;
  readonly leakConfidence?: SecretLeakConfidence | null | undefined;
}

const faultDefaultsOf = (
  input: TurnFaultInput,
): { readonly redactedInputJson: string; readonly leakConfidence: SecretLeakConfidence | null } => ({
  redactedInputJson: input.redactedInputJson ?? input.signal.payload_ref,
  leakConfidence: input.leakConfidence === undefined ? secretLeakConfidenceOfReasonCore(input.reason) : input.leakConfidence,
});

export function planTurnFaultCore(input: TurnFaultInput): TurnFaultPlan {
  const { signal, errorCode, culprit, reason, nowMs, durationMs, maxAttempts, budgetDebited, sha256 } = input;
  const { redactedInputJson, leakConfidence } = faultDefaultsOf(input);
  const { isHighConfidenceLeak, isEngine, isCell, terminal, refundIds } = faultDispositionOf({
    signal,
    errorCode,
    culprit,
    maxAttempts,
    budgetDebited,
    leakConfidence,
  });
  const { cellType, partitionKey: pk } = safeTargetCellParts(signal.target, signal.target_cell);
  return {
    signalId: signal.id,
    nextSignalStatus: faultSignalStatusOf(errorCode, terminal),
    nextDeliverAt: terminal ? nowMs : nowMs + Math.min(60_000, 500 * 2 ** Math.max(0, signal.attempts - 1)),
    quarantineCell:
      isCell && terminal && cellType.length > 0 && pk.length > 0 ? { cellType, scopeKey: signal.scope_key, partitionKey: pk } : null,
    revokePermitId: isHighConfidenceLeak ? signal.permit_id : null,
    refundBudgetPermitIds: refundIds,
    pauseEngineDispatch: isEngine || isHighConfidenceLeak,
    journalRow: {
      turn_id: deriveTurnUuid(signal.permit_id, signal.id, signal.attempts, sha256),
      signal_id: signal.id,
      corr_id: signal.corr_id,
      target: signal.target,
      cell_type: cellType,
      partition_key: pk,
      scope_key: signal.scope_key,
      permit_id: signal.permit_id,
      audit_meta_json: signal.audit_meta_json ?? null,
      input_json: redactedInputJson,
      pre_state_json: null,
      prefetched_json: null,
      ctx_ts: nowMs,
      outcome: faultOutcomeOf(errorCode, culprit, terminal),
      duration_ms: durationMs,
      attempts: signal.attempts,
      budget_spent: !isEngine && budgetDebited ? 1 : 0,
      error_code: errorCode,
      state_diff_json: null,
      effects_json: "[]",
      logs_json: canonicalizeJcs([reason]),
      ingest_ts: nowMs,
    },
  };
}
