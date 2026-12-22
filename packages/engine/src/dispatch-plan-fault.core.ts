import {
  type Culprit,
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  DIAGNOSTIC_CODE_SECRET_LEAK,
  type DiagnosticCode,
  type HashFn,
  canonicalizeJcs,
  deriveTurnUuidCore,
} from "@capcli/protocol";
import { safeParseTargetCellPartsCore } from "./dispatch-admission.core.js";
import type { TurnFaultPlan } from "./driver.types.js";
import { type SecretLeakConfidence, secretLeakConfidenceOfReasonCore } from "./privacy-leak.core.js";
import type { SignalRow } from "./store.types.js";

const NON_RETRYABLE_CODES: readonly DiagnosticCode[] = Object.freeze([
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  "E_PERMIT_REVOKED",
  "E_BUDGET_EXHAUSTED",
  "E_THRASH_COOLDOWN",
  "E_STALE_FENCE",
  "E_CAS_DRIFT",
  "E_CONTRACT_VIOLATION",
  "E_PERMISSION_DENIED",
  "E_TAINT_REJECTED",
  "E_SCOPE_DENIED",
  DIAGNOSTIC_CODE_SECRET_LEAK,
]);

const faultOutcomeOf = (
  errorCode: DiagnosticCode,
  culprit: Culprit,
  terminal: boolean,
): "engine_fault" | "cancelled_revoked" | "expired" | "dlq" | "cell_fault" => {
  if (culprit === "engine") return "engine_fault";
  if (errorCode === "E_PERMIT_REVOKED") return "cancelled_revoked";
  if (errorCode === "E_STALE_FENCE" || errorCode === "E_CAS_DRIFT") return "expired";
  return terminal ? "dlq" : "cell_fault";
};

const faultSignalStatusOf = (errorCode: DiagnosticCode, terminal: boolean): TurnFaultPlan["nextSignalStatus"] => {
  if (errorCode === "E_PERMIT_REVOKED") return "cancelled_revoked";
  if (errorCode === "E_STALE_FENCE" || errorCode === "E_CAS_DRIFT") return "expired";
  return terminal ? "dlq" : "queued";
};

const faultDispositionOf = (
  signal: SignalRow,
  errorCode: DiagnosticCode,
  culprit: Culprit,
  maxAttempts: number,
  budgetDebited: boolean,
  leakConfidence: SecretLeakConfidence | null,
): {
  readonly isLeak: boolean;
  readonly isHighConfidenceLeak: boolean;
  readonly isEngine: boolean;
  readonly isCell: boolean;
  readonly terminal: boolean;
  readonly refundIds: readonly string[];
} => {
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

export function planTurnFaultCore(
  signal: SignalRow,
  errorCode: DiagnosticCode,
  culprit: Culprit,
  reason: string,
  nowMs: number,
  durationMs: number,
  maxAttempts: number,
  budgetDebited: boolean,
  sha256: HashFn,
  redactedInputJson: string = signal.payload_ref,
  leakConfidence: SecretLeakConfidence | null = secretLeakConfidenceOfReasonCore(reason),
): TurnFaultPlan {
  const { isHighConfidenceLeak, isEngine, isCell, terminal, refundIds } = faultDispositionOf(
    signal,
    errorCode,
    culprit,
    maxAttempts,
    budgetDebited,
    leakConfidence,
  );
  const { cellType, partitionKey: pk } = safeParseTargetCellPartsCore(signal.target, signal.target_cell);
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
      turn_id: deriveTurnUuidCore(signal.permit_id, signal.id, signal.attempts, sha256),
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
