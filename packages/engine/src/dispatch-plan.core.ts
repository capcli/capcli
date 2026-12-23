import {
  DiagCode,
  type Effect,
  type HashFn,
  type Taint,
  type TurnOutputEnvelope,
  canonicalizeJcs,
  deriveTurnUuid,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import { cellTypeOf } from "@capcli/protocol";
import { redactTurnEffectsCore } from "./dispatch-turn.core.js";
import type { ClaimedTurnContext, TurnCellWritePlan, TurnCommitPlan } from "./driver.types.js";
import { redactSecrets } from "./privacy-leak.core.js";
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
    audit_meta_json: signal.audit_meta_json ?? null,
  };
};

const buildChildSignals = (input: {
  readonly effects: readonly Effect[];
  readonly signal: SignalRow;
  readonly ctx: ClaimedTurnContext;
  readonly nextTaint: Taint;
  readonly nowMs: number;
  readonly sha256: HashFn;
}): readonly SignalInsert[] => {
  const { effects, signal, ctx, nextTaint, nowMs, sha256 } = input;
  return effects.flatMap((e, idx): readonly SignalInsert[] => {
    if (e.kind !== "Send") return [];
    if (e.target.startsWith("topic.")) {
      return (ctx.topicSubscribers[e.target] ?? []).map((cid, sIdx) =>
        makeChildSignal({
          signal,
          e,
          id: deriveTurnUuid(signal.permit_id, `${signal.id}:${idx}:${sIdx}`, 0, sha256),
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
        id: deriveTurnUuid(signal.permit_id, `${signal.id}:${idx}:0`, 0, sha256),
        targetCell: null,
        schemaVer,
        nextTaint,
        nowMs,
      }),
    ];
  });
};

const buildIoOutboxItems = (effects: readonly Effect[], signal: SignalRow, nowMs: number, sha256: HashFn) =>
  effects.flatMap((e, idx) => {
    if (e.kind !== "Io") return [];
    const id = deriveTurnUuid(signal.permit_id, `${signal.id}:io:${idx}`, 0, sha256);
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
  readonly sha256: HashFn;
}

export function planTurnCommitCore(input: TurnCommitInput): TurnCommitPlan {
  const { signal, ctx, output, redactedInputJson, redactedPrefetchedJson, redactedPreStateJson, nowMs, durationMs, sha256 } = input;
  const activeCellType = signal.target_cell ?? cellTypeOf(parseSignalTarget(signal.target));
  const baseJournal = {
    turn_id: deriveTurnUuid(signal.permit_id, signal.id, signal.attempts, sha256),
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
      journalRow: { ...baseJournal, outcome: "dlq", error_code: DiagCode.E_CONTRACT_VIOLATION, state_diff_json: null },
    };
  }
  const nextTaint: Taint = ctx.signalTaint === "untrusted" || ctx.cellTaint === "untrusted" ? "untrusted" : "clean";
  const { cellWrite, redactedMutateState } = buildCellWritePlan({ effects: output.effects, activeCellType, signal, ctx, nextTaint, nowMs });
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
    childSignals: buildChildSignals({ effects: output.effects, signal, ctx, nextTaint, nowMs, sha256 }),
    ioOutboxItems: buildIoOutboxItems(output.effects, signal, nowMs, sha256),
    journalRow: { ...baseJournal, outcome: "committed", error_code: null, state_diff_json },
  };
}
