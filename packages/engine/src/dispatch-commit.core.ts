import {
  type Culprit,
  DiagCode,
  type DiagnosticCode,
  type Effect,
  type HmacFn,
  type JournalOutcome,
  type Taint,
  type TurnOutputEnvelope,
  canonicalizeJcs,
  createCapcliError,
  deriveIoIdempotencyKey,
  deriveTurnUuid,
  parseJcs,
  parseSignalTarget,
  safeTargetCellParts,
  validateSchemaNode,
} from "@capcli/protocol";
import { cellTypeOf } from "@capcli/protocol";
import {
  assertSignalEffectsAllowedCore,
  extractEffectOutputChecksCore,
  extractMutatedStatusCore,
  redactTurnEffectsCore,
  validateDeclaredTransitionsCore,
} from "./dispatch-exec.core.js";
import { ioResResolverOf } from "./dispatch-shared.core.js";
import type { ClaimedTurnContext, EngineRegistry, TurnCellWritePlan, TurnCommitPlan, TurnFaultPlan } from "./driver.types.js";
import { type SecretLeakConfidence, redactSecrets, secretLeakConfidenceOfReasonCore } from "./secret-leak.core.js";
import type { SignalInsert, SignalRow } from "./store.types.js";

const makeChildSignal = (input: {
  readonly signal: SignalRow;
  readonly e: Extract<Effect, { readonly kind: "Send" }>;
  readonly id: string;
  readonly targetCell: string | null;
  readonly schemaVer: number;
  readonly nextTaint: Taint;
  readonly nowMs: number;
}): SignalInsert => {
  const { signal, e, id, targetCell, schemaVer, nextTaint, nowMs } = input;
  return {
    id,
    target: e.target,
    partition_key: null,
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
    audit_meta_json: signal.audit_meta_json,
  };
};

const buildChildSignals = (input: {
  readonly effects: readonly Effect[];
  readonly signal: SignalRow;
  readonly ctx: ClaimedTurnContext;
  readonly nextTaint: Taint;
  readonly nowMs: number;
  readonly hmac: HmacFn;
}): readonly SignalInsert[] => {
  const { effects, signal, ctx, nextTaint, nowMs, hmac } = input;
  return effects.flatMap((e, idx): readonly SignalInsert[] => {
    if (e.kind !== "Send") return [];
    if (e.target.startsWith("topic.")) {
      return (ctx.topicSubscribers[e.target] ?? []).map((cid, sIdx) =>
        makeChildSignal({
          signal,
          e,
          id: deriveTurnUuid(signal.permit_id, `${signal.id}:${idx}:${sIdx}`, 0, hmac),
          targetCell: cid,
          schemaVer: ctx.cellSchemaVers[cid] ?? 1,
          nextTaint,
          nowMs,
        }),
      );
    }
    const p = parseSignalTarget(e.target);
    const schemaVer = p.kind === "cell" ? (ctx.cellSchemaVers[p.cellId] ?? signal.schema_ver) : signal.schema_ver;
    return [
      makeChildSignal({
        signal,
        e,
        id: deriveTurnUuid(signal.permit_id, `${signal.id}:${idx}:0`, 0, hmac),
        targetCell: null,
        schemaVer,
        nextTaint,
        nowMs,
      }),
    ];
  });
};

const buildIoOutboxItems = (effects: readonly Effect[], signal: SignalRow, nowMs: number, hmac: HmacFn) =>
  effects.flatMap((e, idx) => {
    if (e.kind !== "Io") return [];
    const id = deriveTurnUuid(signal.permit_id, `${signal.id}:io:${idx}`, 0, hmac);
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
        idempotency_key: deriveIoIdempotencyKey(signal.permit_id, id, hmac),
        deliver_at: nowMs,
        attempts: 0,
        status: "pending" as const,
        created_at: nowMs,
      },
    ];
  });

const buildCellWritePlan = (input: {
  readonly effects: readonly Effect[];
  readonly activeCellType: string;
  readonly signal: SignalRow;
  readonly ctx: ClaimedTurnContext;
  readonly nextTaint: Taint;
  readonly nowMs: number;
}): { readonly cellWrite: TurnCellWritePlan | null; readonly redactedMutateState: ReturnType<typeof parseJcs> | null } => {
  const { effects, activeCellType, signal, ctx, nextTaint, nowMs } = input;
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

interface TurnCommitInput {
  readonly signal: SignalRow;
  readonly ctx: ClaimedTurnContext;
  readonly output: TurnOutputEnvelope;
  readonly redactedInputJson: string;
  readonly redactedPrefetchedJson: string | null;
  readonly redactedPreStateJson: string | null;
  readonly nowMs: number;
  readonly durationMs: number;
  readonly hmac: HmacFn;
}

const stateDiffJsonOf = (
  cellWrite: TurnCellWritePlan | null,
  redactedPreStateJson: string | null,
  redactedMutateState: ReturnType<typeof buildCellWritePlan>["redactedMutateState"],
): string | null =>
  cellWrite !== null
    ? canonicalizeJcs({ before: redactedPreStateJson !== null ? parseJcs(redactedPreStateJson) : null, after: redactedMutateState })
    : null;

const postStateJsonOf = (
  cellWrite: TurnCellWritePlan | null,
  redactedMutateState: ReturnType<typeof buildCellWritePlan>["redactedMutateState"],
): string | null =>
  cellWrite !== null && cellWrite.mode === "set" && redactedMutateState !== null ? canonicalizeJcs(redactedMutateState) : null;

const nextTaintOf = (ctx: ClaimedTurnContext): Taint =>
  ctx.signalTaint === "untrusted" || ctx.cellTaint === "untrusted" ? "untrusted" : "clean";

export function planTurnCommitCore(input: TurnCommitInput): TurnCommitPlan {
  const { signal, ctx, output, redactedInputJson, redactedPrefetchedJson, redactedPreStateJson, nowMs, durationMs, hmac } = input;
  const activeCellType = signal.target_cell ?? cellTypeOf(parseSignalTarget(signal.target));
  const baseJournal = {
    turn_id: deriveTurnUuid(signal.permit_id, signal.id, signal.attempts, hmac),
    signal_id: signal.id,
    corr_id: signal.corr_id,
    target: signal.target,
    cell_type: activeCellType,
    partition_key: ctx.partitionKey,
    scope_key: signal.scope_key,
    permit_id: signal.permit_id,
    audit_meta_json: signal.audit_meta_json,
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
    state_epoch: ctx.liveEpoch,
    schema_ver: signal.schema_ver,
    taint: nextTaintOf(ctx),
    deleted_at: null,
  };
  if (output.effects.some((e) => e.kind === "Fail")) {
    return {
      postStateJson: null,
      signalId: signal.id,
      terminalStatus: "dlq",
      cancelTargetPrefix: "",
      cellWrite: null,
      cancelMatches: [],
      childSignals: [],
      ioOutboxItems: [],
      journalRow: { ...baseJournal, outcome: "dlq", error_code: DiagCode.E_CONTRACT_VIOLATION, state_diff_json: null },
    };
  }
  const nextTaint: Taint = nextTaintOf(ctx);
  const { cellWrite, redactedMutateState } = buildCellWritePlan({ effects: output.effects, activeCellType, signal, ctx, nextTaint, nowMs });
  const cancelMatches = output.effects.flatMap((e) =>
    e.kind === "Cancel" ? [{ matchKind: e.match_kind, matchValue: e.match_value }] : [],
  );
  const cancelTargetPrefix =
    ctx.cellMode === "partitioned" && ctx.partitionKey.length > 0 ? `${activeCellType}:${ctx.partitionKey}.` : `${activeCellType}.`;
  const state_diff_json = stateDiffJsonOf(cellWrite, redactedPreStateJson, redactedMutateState);
  return {
    postStateJson: postStateJsonOf(cellWrite, redactedMutateState),
    signalId: signal.id,
    terminalStatus: "committed",
    cancelTargetPrefix,
    cellWrite,
    cancelMatches,
    childSignals: buildChildSignals({ effects: output.effects, signal, ctx, nextTaint, nowMs, hmac }),
    ioOutboxItems: buildIoOutboxItems(output.effects, signal, nowMs, hmac),
    journalRow: { ...baseJournal, outcome: "committed", error_code: null, state_diff_json },
  };
}

const NON_RETRYABLE_CODES: readonly DiagnosticCode[] = Object.freeze([]);

const faultOutcomeOf = (errorCode: DiagnosticCode, culprit: Culprit, terminal: boolean): JournalOutcome => {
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
  const isLeak = errorCode === DiagCode.E_SECRET_LEAK;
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
  readonly hmac: HmacFn;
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
  const { signal, errorCode, culprit, reason, nowMs, durationMs, maxAttempts, budgetDebited, hmac } = input;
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
      turn_id: deriveTurnUuid(signal.permit_id, signal.id, signal.attempts, hmac),
      signal_id: signal.id,
      corr_id: signal.corr_id,
      target: signal.target,
      cell_type: cellType,
      partition_key: pk,
      scope_key: signal.scope_key,
      permit_id: signal.permit_id,
      audit_meta_json: signal.audit_meta_json,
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
      state_epoch: 0,
      schema_ver: signal.schema_ver,
      taint: signal.taint,
      deleted_at: null,
    },
  };
}

export function validateTurnOutputEffects(
  turnCtx: ClaimedTurnContext,
  output: TurnOutputEnvelope,
  registry: EngineRegistry | null,
): string | null {
  // Literal vault-leak scanning of worker output happens in worker.wire via
  // the injected io-server vault.scan callback before this validation.
  assertSignalEffectsAllowedCore(output.effects, turnCtx.cellMode, turnCtx.requiredRights, turnCtx.cellType, turnCtx.partitionKey);
  for (const check of extractEffectOutputChecksCore(
    output.effects,
    turnCtx.stateSchema,
    turnCtx.outboundSchemas,
    turnCtx.ioRequestSchemas,
  )) {
    const errors = validateSchemaNode(check.schema, check.value, ioResResolverOf(registry));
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
