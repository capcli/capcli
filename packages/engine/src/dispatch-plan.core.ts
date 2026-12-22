import {
  type Effect,
  type HashFn,
  type Taint,
  type TurnOutputEnvelope,
  canonicalizeJcs,
  deriveTurnUuidCore,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import { cellTypeOf } from "./dispatch-admission.core.js";
import { redactTurnEffectsCore } from "./dispatch-turn.core.js";
import type { ClaimedTurnContext, TurnCellWritePlan, TurnCommitPlan } from "./driver.types.js";
import { redactSecrets } from "./privacy.core.js";
import type { SignalInsert, SignalRow } from "./store.types.js";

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
