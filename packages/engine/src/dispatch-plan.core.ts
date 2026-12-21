import {
  type Culprit,
  DIAGNOSTIC_CODE_SECRET_LEAK,
  type DiagnosticCode,
  type Effect,
  type HashFn,
  type Taint,
  type TurnOutputEnvelope,
  canonicalizeJcs,
  deriveTurnUuidCore,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import { cellTypeOf, safeParseTargetCellPartsCore } from "./dispatch-admission.core";
import { redactTurnEffectsCore } from "./dispatch-turn.core";
import type { ClaimedTurnContext, TurnCellWritePlan, TurnCommitPlan, TurnFaultPlan } from "./driver.types";
import { redactSecrets } from "./privacy.core";
import type { SignalInsert, SignalRow } from "./store.types";

const NON_RETRYABLE_CODES: readonly DiagnosticCode[] = Object.freeze([
  "E_PERMIT_INVALID",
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

const makeChildSignal = (
  signal: SignalRow,
  e: Extract<Effect, { readonly kind: "Send" }>,
  id: string,
  targetCell: string | null,
  schemaVer: number,
  nextTaint: Taint,
  nowMs: number,
): SignalInsert => ({
  id,
  target: e.target,
  target_cell: targetCell,
  payload_ref: canonicalizeJcs(e.payload),
  permit_id: signal.permit_id,
  root_id: signal.root_id,
  scope_key: signal.scope_key,
  corr_id: signal.corr_id,
  causation_id: signal.id,
  cancel_key: e.cancel_key ?? null,
  deliver_at: e.deliver_at ?? nowMs,
  idempotency_key: e.dedup_key ?? id,
  priority: signal.priority,
  schema_ver: schemaVer,
  precondition_json: e.precondition !== undefined ? canonicalizeJcs(e.precondition) : null,
  taint: nextTaint,
  status: "queued" as const,
  audit_meta_json: signal.audit_meta_json ?? null,
});

const buildChildSignals = (
  effects: readonly Effect[],
  signal: SignalRow,
  ctx: ClaimedTurnContext,
  nextTaint: Taint,
  nowMs: number,
  sha256: HashFn,
): readonly SignalInsert[] =>
  effects.flatMap((e, idx): readonly SignalInsert[] => {
    if (e.kind !== "Send") return [];
    if (e.target.startsWith("topic.")) {
      return (ctx.topicSubscribers[e.target] ?? []).map((cid, sIdx) =>
        makeChildSignal(
          signal,
          e,
          deriveTurnUuidCore(signal.permit_id, `${signal.id}:${idx}:${sIdx}`, 0, sha256),
          cid,
          ctx.cellSchemaVers[cid] ?? 1,
          nextTaint,
          nowMs,
        ),
      );
    }
    const p = parseSignalTarget(e.target);
    const schemaVer = p.kind === "cell" ? (ctx.cellSchemaVers[p.cellId] ?? signal.schema_ver) : signal.schema_ver;
    return [
      makeChildSignal(
        signal,
        e,
        deriveTurnUuidCore(signal.permit_id, `${signal.id}:${idx}:0`, 0, sha256),
        null,
        schemaVer,
        nextTaint,
        nowMs,
      ),
    ];
  });

const buildIoOutboxItems = (effects: readonly Effect[], signal: SignalRow, nowMs: number, sha256: HashFn) =>
  effects.flatMap((e, idx) => {
    if (e.kind !== "Io") return [];
    const id = deriveTurnUuidCore(signal.permit_id, `${signal.id}:io:${idx}`, 0, sha256);
    return [
      {
        id,
        signal_id: signal.id,
        permit_id: signal.permit_id,
        resource_id: e.resource_id,
        op: e.op,
        scope_key: signal.scope_key,
        req_json: canonicalizeJcs(e.request),
        reply_to: e.reply_to,
        idempotency_key: id,
        deliver_at: nowMs,
        attempts: 0,
        status: "pending" as const,
        created_at: nowMs,
      },
    ];
  });

const buildCellWritePlan = (
  effects: readonly Effect[],
  activeCellType: string,
  signal: SignalRow,
  ctx: ClaimedTurnContext,
  nextTaint: Taint,
  nowMs: number,
): { readonly cellWrite: TurnCellWritePlan | null; readonly redactedMutateState: ReturnType<typeof parseJcs> | null } => {
  const mutate = effects.find((e) => e.kind === "Mutate");
  if (mutate === undefined || activeCellType.length === 0) return { cellWrite: null, redactedMutateState: null };
  const rawState = mutate.mode === "set" ? mutate.next_state : null;
  const redactedMutateState = rawState !== null && ctx.stateSchema !== null ? redactSecrets(rawState, ctx.stateSchema) : rawState;
  return {
    cellWrite: {
      cellType: activeCellType,
      scopeKey: signal.scope_key,
      partitionKey: ctx.partitionKey,
      mode: mutate.mode,
      nextJsonState: mutate.mode === "set" ? canonicalizeJcs(mutate.next_state) : null,
      nextTaint,
      nextEpoch: ctx.liveEpoch + 1,
      schemaVer: signal.schema_ver,
      lastTs: nowMs,
    },
    redactedMutateState,
  };
};

export function planTurnCommitCore(
  signal: SignalRow,
  ctx: ClaimedTurnContext,
  output: TurnOutputEnvelope,
  redactedInputJson: string,
  redactedPrefetchedJson: string | null,
  redactedPreStateJson: string | null,
  nowMs: number,
  durationMs: number,
  sha256: HashFn,
): TurnCommitPlan {
  const activeCellType = signal.target_cell ?? cellTypeOf(parseSignalTarget(signal.target));
  const baseJournal = {
    turn_id: deriveTurnUuidCore(signal.permit_id, signal.id, signal.attempts, sha256),
    signal_id: signal.id,
    corr_id: signal.corr_id,
    target: signal.target,
    cell_type: activeCellType,
    partition_key: ctx.partitionKey,
    scope_key: signal.scope_key,
    permit_id: signal.permit_id,
    audit_meta_json: signal.audit_meta_json ?? null,
    input_json: redactedInputJson,
    pre_state_json: redactedPreStateJson,
    prefetched_json: redactedPrefetchedJson,
    ctx_ts: nowMs,
    duration_ms: durationMs,
    attempts: signal.attempts,
    budget_spent: 1,
    effects_json: canonicalizeJcs(redactTurnEffectsCore(output.effects, ctx)),
    logs_json: canonicalizeJcs(output.logs),
    ingest_ts: nowMs,
  };
  if (output.effects.some((e) => e.kind === "Fail")) {
    return {
      signalId: signal.id,
      terminalStatus: "dlq",
      cancelTargetPrefix: "",
      cellWrite: null,
      cancelMatches: [],
      childSignals: [],
      ioOutboxItems: [],
      journalRow: { ...baseJournal, outcome: "dlq", error_code: "E_CONTRACT_VIOLATION", state_diff_json: null },
    };
  }
  const nextTaint: Taint = ctx.signalTaint === "untrusted" || ctx.cellTaint === "untrusted" ? "untrusted" : "clean";
  const { cellWrite, redactedMutateState } = buildCellWritePlan(output.effects, activeCellType, signal, ctx, nextTaint, nowMs);
  const cancelMatches = output.effects.flatMap((e) =>
    e.kind === "Cancel" ? [{ matchKind: e.match_kind, matchValue: e.match_value }] : [],
  );
  const cancelTargetPrefix =
    ctx.cellMode === "partitioned" && ctx.partitionKey.length > 0 ? `${activeCellType}:${ctx.partitionKey}.` : `${activeCellType}.`;
  const state_diff_json =
    cellWrite !== null
      ? canonicalizeJcs({ before: redactedPreStateJson !== null ? parseJcs(redactedPreStateJson) : null, after: redactedMutateState })
      : null;
  return {
    signalId: signal.id,
    terminalStatus: "committed",
    cancelTargetPrefix,
    cellWrite,
    cancelMatches,
    childSignals: buildChildSignals(output.effects, signal, ctx, nextTaint, nowMs, sha256),
    ioOutboxItems: buildIoOutboxItems(output.effects, signal, nowMs, sha256),
    journalRow: { ...baseJournal, outcome: "committed", error_code: null, state_diff_json },
  };
}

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
): TurnFaultPlan {
  const isLeak = errorCode === DIAGNOSTIC_CODE_SECRET_LEAK;
  const isEngine = culprit === "engine";
  const isCell = culprit === "cell";
  const terminal = isLeak || isEngine || NON_RETRYABLE_CODES.includes(errorCode) || signal.attempts >= maxAttempts;
  const { cellType, partitionKey: pk } = safeParseTargetCellPartsCore(signal.target, signal.target_cell);
  const refundIds =
    isEngine && budgetDebited ? [...new Set([signal.permit_id, ...(signal.root_id !== signal.permit_id ? [signal.root_id] : [])])] : [];
  return {
    signalId: signal.id,
    nextSignalStatus: faultSignalStatusOf(errorCode, terminal),
    nextDeliverAt: terminal ? nowMs : nowMs + Math.min(60_000, 500 * 2 ** Math.max(0, signal.attempts - 1)),
    quarantineCell:
      isCell && terminal && cellType.length > 0 && pk.length > 0 ? { cellType, scopeKey: signal.scope_key, partitionKey: pk } : null,
    revokePermitId: isLeak ? signal.permit_id : null,
    refundBudgetPermitIds: refundIds,
    pauseEngineDispatch: isEngine || isLeak,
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
