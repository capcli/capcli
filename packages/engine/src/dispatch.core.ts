import {
  type CellMessageManifest,
  type Culprit,
  DiagCode,
  type DiagnosticCode,
  type Effect,
  type HmacFn,
  type JcsValue,
  type JournalOutcome,
  type ParsedSignalTarget,
  type RegistryJson,
  type ResolvedViewSpec,
  type SchemaNode,
  type SecretLeakConfidence,
  type SignalPrecondition,
  type Taint,
  type TurnOutputEnvelope,
  type VaultRef,
  canonicalizeJcs,
  cellTypeOf,
  contractFail,
  decodePrecondition,
  deriveIoIdempotencyKey,
  deriveTurnUuid,
  failCore,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
  safeTargetCellParts,
} from "@capcli/protocol";
import type { ClaimedTurnContext, TurnCellWritePlan, TurnCommitPlan, TurnFaultPlan } from "./engine.types.js";
import { redactSecrets, redactTurnEffectsCore } from "./registry.core.js";
import type { SignalInsert, SignalRow } from "./store-rows.types.js";

const makeChildSignal = (input: {
  readonly signal: SignalRow;
  readonly e: Extract<Effect, { readonly kind: "Send" }>;
  readonly id: string;
  readonly targetCell: string | null;
  readonly schema_ver: number;
  readonly next_taint: Taint;
  readonly nowMs: number;
}): SignalInsert => {
  const { signal, e, id, targetCell, schema_ver, next_taint, nowMs } = input;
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
    schema_ver: schema_ver,
    precondition_json: e.precondition !== undefined ? canonicalizeJcs(e.precondition) : null,
    taint: next_taint,
    status: "queued" as const,
    audit_meta_json: signal.audit_meta_json,
  };
};

const buildChildSignals = (input: {
  readonly effects: readonly Effect[];
  readonly signal: SignalRow;
  readonly ctx: ClaimedTurnContext;
  readonly next_taint: Taint;
  readonly nowMs: number;
  readonly hmac: HmacFn;
}): readonly SignalInsert[] => {
  const { effects, signal, ctx, next_taint, nowMs, hmac } = input;
  return effects.flatMap((e, idx): readonly SignalInsert[] => {
    if (e.kind !== "Send") return [];
    const childSignal = (suffix: number, targetCell: string | null, schema_ver: number): SignalInsert =>
      makeChildSignal({
        signal,
        e,
        id: deriveTurnUuid(signal.permit_id, `${signal.id}:${idx}:${suffix}`, 0, hmac),
        targetCell,
        schema_ver,
        next_taint,
        nowMs,
      });
    if (e.target.startsWith("topic."))
      return (ctx.topic_subscribers[e.target] ?? []).map((cid, sIdx) => childSignal(sIdx, cid, ctx.cell_schema_vers[cid] ?? 1));
    const p = parseSignalTarget(e.target);
    const schema_ver = p.kind === "cell" ? (ctx.cell_schema_vers[p.cell_id] ?? signal.schema_ver) : signal.schema_ver;
    return [childSignal(0, null, schema_ver)];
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

interface CellWritePlanResult {
  readonly cell_write: TurnCellWritePlan | null;
  readonly redactedMutateState: JcsValue | null;
}

const buildCellWritePlan = (input: {
  readonly effects: readonly Effect[];
  readonly activeCellType: string;
  readonly signal: SignalRow;
  readonly ctx: ClaimedTurnContext;
  readonly next_taint: Taint;
  readonly nowMs: number;
}): CellWritePlanResult => {
  const { effects, activeCellType, signal, ctx, next_taint, nowMs } = input;
  const mutate = effects.find((e) => e.kind === "Mutate");
  if (mutate === undefined || activeCellType.length === 0) return { cell_write: null, redactedMutateState: null };
  const rawState = mutate.mode === "set" ? mutate.next_state : null;
  const redactedMutateState = rawState !== null && ctx.state_schema !== null ? redactSecrets(rawState, ctx.state_schema) : rawState;
  return {
    cell_write: {
      cell_type: activeCellType,
      scope_key: signal.scope_key,
      partition_key: ctx.partition_key,
      mode: mutate.mode,
      next_json_state: mutate.mode === "set" ? canonicalizeJcs(mutate.next_state) : null,
      next_taint,
      next_epoch: ctx.live_epoch + 1,
      schema_ver: signal.schema_ver,
      last_ts: nowMs,
    },
    redactedMutateState,
  };
};

interface TurnCommitInput {
  readonly signal: SignalRow;
  readonly ctx: ClaimedTurnContext;
  readonly output: TurnOutputEnvelope;
  readonly redacted_input_json: string;
  readonly redactedPrefetchedJson: string | null;
  readonly redactedPreStateJson: string | null;
  readonly redactedLogs: readonly string[];
  readonly nowMs: number;
  readonly durationMs: number;
  readonly hmac: HmacFn;
}

const stateDiffJsonOf = (
  cell_write: TurnCellWritePlan | null,
  redactedPreStateJson: string | null,
  redactedMutateState: JcsValue | null,
): string | null =>
  cell_write !== null
    ? canonicalizeJcs({ before: redactedPreStateJson !== null ? parseJcs(redactedPreStateJson) : null, after: redactedMutateState })
    : null;

const postStateJsonOf = (cell_write: TurnCellWritePlan | null, redactedMutateState: JcsValue | null): string | null =>
  cell_write !== null && cell_write.mode === "set" && redactedMutateState !== null ? canonicalizeJcs(redactedMutateState) : null;

const nextTaintOf = (ctx: ClaimedTurnContext): Taint =>
  ctx.signal_taint === "untrusted" || ctx.cell_taint === "untrusted" ? "untrusted" : "clean";

interface JournalBaseInput {
  readonly signal: SignalRow;
  readonly cell_type: string;
  readonly partition_key: string;
  readonly redacted_input_json: string;
  readonly pre_state_json: string | null;
  readonly prefetchedJson: string | null;
  readonly nowMs: number;
  readonly durationMs: number;
  readonly budgetSpent: number;
  readonly effectsJson: string;
  readonly logsJson: string;
  readonly state_epoch: number;
  readonly taint: Taint;
  readonly hmac: HmacFn;
}

const journalBaseCore = (input: JournalBaseInput) => {
  const { signal, nowMs, hmac } = input;
  return {
    turn_id: deriveTurnUuid(signal.permit_id, signal.id, signal.attempts, hmac),
    signal_id: signal.id,
    corr_id: signal.corr_id,
    target: signal.target,
    cell_type: input.cell_type,
    partition_key: input.partition_key,
    scope_key: signal.scope_key,
    permit_id: signal.permit_id,
    audit_meta_json: signal.audit_meta_json,
    input_json: input.redacted_input_json,
    pre_state_json: input.pre_state_json,
    prefetched_json: input.prefetchedJson,
    ctx_ts: nowMs,
    duration_ms: input.durationMs,
    attempts: signal.attempts,
    budget_spent: input.budgetSpent,
    effects_json: input.effectsJson,
    logs_json: input.logsJson,
    ingest_ts: nowMs,
    state_epoch: input.state_epoch,
    schema_ver: signal.schema_ver,
    taint: input.taint,
    deleted_at: null,
  };
};

export function planTurnCommitCore(input: TurnCommitInput): TurnCommitPlan {
  const { signal, ctx, output, redacted_input_json, redactedPrefetchedJson, redactedPreStateJson, nowMs, durationMs, hmac } = input;
  const activeCellType = signal.target_cell ?? cellTypeOf(parseSignalTarget(signal.target));
  const baseJournal = journalBaseCore({
    signal,
    cell_type: activeCellType,
    partition_key: ctx.partition_key,
    redacted_input_json,
    pre_state_json: redactedPreStateJson,
    prefetchedJson: redactedPrefetchedJson,
    nowMs,
    durationMs,
    budgetSpent: 1,
    effectsJson: canonicalizeJcs(redactTurnEffectsCore(output.effects, ctx)),
    logsJson: canonicalizeJcs(input.redactedLogs),
    state_epoch: ctx.live_epoch,
    taint: nextTaintOf(ctx),
    hmac,
  });
  if (output.effects.some((e) => e.kind === "Fail")) {
    return {
      post_state_json: null,
      signal_id: signal.id,
      terminal_status: "dlq",
      cancel_target_prefix: "",
      cell_write: null,
      cancel_matches: [],
      child_signals: [],
      io_outbox_items: [],
      journal_row: { ...baseJournal, outcome: "dlq", error_code: DiagCode.E_CONTRACT_VIOLATION, state_diff_json: null },
    };
  }
  const next_taint: Taint = nextTaintOf(ctx);
  const { cell_write, redactedMutateState } = buildCellWritePlan({
    effects: output.effects,
    activeCellType,
    signal,
    ctx,
    next_taint,
    nowMs,
  });
  const cancel_matches = output.effects.flatMap((e) =>
    e.kind === "Cancel" ? [{ match_kind: e.match_kind, match_value: e.match_value }] : [],
  );
  const cancel_target_prefix =
    ctx.cell_mode === "partitioned" && ctx.partition_key.length > 0 ? `${activeCellType}:${ctx.partition_key}.` : `${activeCellType}.`;
  const state_diff_json = stateDiffJsonOf(cell_write, redactedPreStateJson, redactedMutateState);
  return {
    post_state_json: postStateJsonOf(cell_write, redactedMutateState),
    signal_id: signal.id,
    terminal_status: "committed",
    cancel_target_prefix,
    cell_write,
    cancel_matches,
    child_signals: buildChildSignals({ effects: output.effects, signal, ctx, next_taint, nowMs, hmac }),
    io_outbox_items: buildIoOutboxItems(output.effects, signal, nowMs, hmac),
    journal_row: {
      ...baseJournal,
      state_epoch: cell_write?.next_epoch ?? ctx.live_epoch,
      outcome: "committed",
      error_code: null,
      state_diff_json,
      deleted_at: cell_write !== null && cell_write.mode === "delete" ? nowMs : null,
    },
  };
}

const NON_RETRYABLE_CODES: readonly DiagnosticCode[] = Object.freeze([]);

const faultOutcomeOf = (error_code: DiagnosticCode, culprit: Culprit, terminal: boolean): JournalOutcome => {
  if (culprit === "engine") return "engine_fault";
  if (error_code === DiagCode.E_PERMIT_REVOKED) return "cancelled_revoked";
  if (error_code === DiagCode.E_STALE_FENCE || error_code === DiagCode.E_CAS_DRIFT) return "expired";
  return terminal ? "dlq" : "cell_fault";
};

const faultSignalStatusOf = (error_code: DiagnosticCode, terminal: boolean): TurnFaultPlan["next_signal_status"] => {
  if (error_code === DiagCode.E_PERMIT_REVOKED) return "cancelled_revoked";
  if (error_code === DiagCode.E_STALE_FENCE || error_code === DiagCode.E_CAS_DRIFT) return "expired";
  return terminal ? "dlq" : "queued";
};

const faultDispositionOf = (input: {
  readonly signal: SignalRow;
  readonly error_code: DiagnosticCode;
  readonly culprit: Culprit;
  readonly max_attempts: number;
  readonly budget_debited: boolean;
  readonly leakConfidence: SecretLeakConfidence | null;
}): {
  readonly isLeak: boolean;
  readonly isHighConfidenceLeak: boolean;
  readonly isEngine: boolean;
  readonly isCell: boolean;
  readonly terminal: boolean;
  readonly refundIds: readonly string[];
} => {
  const { signal, error_code, culprit, max_attempts, budget_debited, leakConfidence } = input;
  const isLeak = error_code === DiagCode.E_SECRET_LEAK;
  const isEngine = culprit === "engine";
  const terminal = isLeak || isEngine || NON_RETRYABLE_CODES.includes(error_code) || signal.attempts >= max_attempts;
  const continuation = signal.causation_id !== null && signal.root_id !== signal.permit_id;
  const refundIds = refundPermitIdsCore(signal, isEngine && budget_debited, continuation);
  return { isLeak, isHighConfidenceLeak: isLeak && leakConfidence !== "low", isEngine, isCell: culprit === "cell", terminal, refundIds };
};

const refundPermitIdsCore = (signal: SignalRow, refundable: boolean, continuation: boolean): readonly string[] => {
  if (!refundable) return [];
  if (continuation) return [signal.root_id];
  return [...new Set([signal.permit_id, ...(signal.root_id !== signal.permit_id ? [signal.root_id] : [])])];
};

interface TurnFaultInput {
  readonly signal: SignalRow;
  readonly error_code: DiagnosticCode;
  readonly culprit: Culprit;
  readonly reason: string;
  readonly nowMs: number;
  readonly durationMs: number;
  readonly max_attempts: number;
  readonly budget_debited: boolean;
  readonly hmac: HmacFn;
  readonly redacted_input_json?: string | undefined;
  readonly leak_confidence: SecretLeakConfidence | null;
}

const faultDefaultsOf = (
  input: TurnFaultInput,
): { readonly redacted_input_json: string; readonly leakConfidence: SecretLeakConfidence | null } => ({
  redacted_input_json: input.redacted_input_json ?? input.signal.payload_ref,
  leakConfidence: input.leak_confidence,
});

export function planTurnFaultCore(input: TurnFaultInput): TurnFaultPlan {
  const { signal, error_code, culprit, reason, nowMs, durationMs, max_attempts, budget_debited, hmac } = input;
  const { redacted_input_json, leakConfidence } = faultDefaultsOf(input);
  const { isHighConfidenceLeak, isEngine, isCell, terminal, refundIds } = faultDispositionOf({
    signal,
    error_code,
    culprit,
    max_attempts,
    budget_debited,
    leakConfidence,
  });
  const { cell_type, partition_key: pk } = safeTargetCellParts(signal.target, signal.target_cell);
  return {
    signal_id: signal.id,
    next_signal_status: faultSignalStatusOf(error_code, terminal),
    next_deliver_at: terminal ? nowMs : nowMs + Math.min(60_000, 500 * 2 ** Math.max(0, signal.attempts - 1)),
    quarantine_cell:
      isCell && terminal && cell_type.length > 0 && pk.length > 0 ? { cell_type, scope_key: signal.scope_key, partition_key: pk } : null,
    revoke_permit_id: isHighConfidenceLeak ? signal.permit_id : null,
    refund_budget_permit_ids: refundIds,
    pause_engine_dispatch: isEngine || isHighConfidenceLeak,
    journal_row: {
      ...journalBaseCore({
        signal,
        cell_type,
        partition_key: pk,
        redacted_input_json,
        pre_state_json: null,
        prefetchedJson: null,
        nowMs,
        durationMs,
        budgetSpent: !isEngine && budget_debited ? 1 : 0,
        effectsJson: "[]",
        logsJson: canonicalizeJcs([reason]),
        state_epoch: 0,
        taint: signal.taint,
        hmac,
      }),
      outcome: faultOutcomeOf(error_code, culprit, terminal),
      error_code: error_code,
      state_diff_json: null,
    },
  };
}

type IoResSchemaResolver = (resourceId: string, op: string) => SchemaNode | undefined;

export const ioResResolverOf =
  (registry: RegistryJson | null | undefined): IoResSchemaResolver =>
  (resourceId, op) =>
    registry?.resources[resourceId]?.operations[op]?.res;

export const STATE_STATUS_FIELD = "status";

export const stateStatusOf = (state: JcsValue | null): string | null =>
  isJcsObject(state) && typeof state[STATE_STATUS_FIELD] === "string" ? state[STATE_STATUS_FIELD] : null;

export const statusOfJson = (raw: string | null): string | null => (raw === null ? null : stateStatusOf(parseJcs(raw)));

export const resourceVaultRefsOf = (registry: RegistryJson | null, target: string): readonly VaultRef[] => {
  const parsed = parseSignalTarget(target);
  return parsed.kind !== "io" ? [] : (registry?.resources[parsed.resource_id]?.vault_refs ?? []);
};

export const parsePrecondition = (raw: string | null): SignalPrecondition | null =>
  raw === null ? null : decodePrecondition(parseJcs(raw), "precondition_json", { code: DiagCode.E_SCHEMA_DRIFT, culprit: "engine" });

export function buildFenceViewDefCore(viewId: string, sql: string, registry: RegistryJson | null): ResolvedViewSpec {
  const entry = registry?.views[viewId];
  if (entry === undefined) failCore(DiagCode.E_CONTRACT_VIOLATION, `unknown fence view ${viewId}`, "caller");
  if (viewId.length === 0 || sql.length === 0 || entry.key_col.length === 0)
    failCore(DiagCode.E_CONTRACT_VIOLATION, `invalid view definition ${viewId}`, "engine");
  return { id: viewId, sql, ...entry };
}

export function computeLeaseExpiryCore(nowMs: number, leaseTtlMs: number): number {
  if (!Number.isFinite(nowMs) || !Number.isFinite(leaseTtlMs) || leaseTtlMs <= 0) {
    failCore(DiagCode.E_CONTRACT_VIOLATION, "invalid lease expiry inputs", "engine");
  }
  return nowMs + leaseTtlMs;
}

export const computeWorkerBatchSizeCore = (maxWorkers: number): number => Math.max(1, Math.min(64, Math.trunc(maxWorkers)));

export const requireResolvedSqlCore = (sql: string | null, remedy: string): string =>
  sql === null || sql.length === 0 ? contractFail(remedy) : sql;

const registryMessageSpecCore = (registry: RegistryJson | null | undefined, parsed: ParsedSignalTarget): CellMessageManifest | undefined =>
  parsed.kind === "cell" ? registry?.cells[parsed.cell_id]?.messages[parsed.msg_name] : undefined;

export const requireRegistryMessageSpecCore = (
  registry: RegistryJson | null | undefined,
  parsed: ParsedSignalTarget,
  remedy: string,
): CellMessageManifest => registryMessageSpecCore(registry, parsed) ?? contractFail(remedy);
