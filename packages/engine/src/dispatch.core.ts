import {
  type CellConcurrency,
  type CellMode,
  type Culprit,
  DIAGNOSTIC_CODE_SECRET_LEAK,
  type DiagnosticCode,
  type Effect,
  type JcsValue,
  type ParsedSignalTarget,
  type PrefetchBindingSpec,
  type RuntimeEnv,
  SHA256_HEX_RE,
  type SchemaNode,
  type SignalPrecondition,
  type SimulateTurnInput,
  type Taint,
  type TransitionPair,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type TurnViewData,
  type VaultRef,
  type ViewDefinition,
  type ViewFenceSpec,
  type ViewFenceWindow,
  createCapcliError,
  extractPartitionKeyFromPayload,
  parseSignalTarget,
  parseTargetPrefix,
} from "@capcli/protocol";
import { assertStrictJcs, canonicalizeJcs, deriveTurnUuid, isJcsObject, parseJcs } from "@capcli/sdk";
import type {
  AdmissionContext,
  ClaimedPrefetchRequest,
  ClaimedTurnContext,
  EngineRegistry,
  RawAdmissionRows,
  RawTurnRows,
  TurnCommitPlan,
  TurnFaultPlan,
} from "./driver.types";
import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
import { redactSecrets } from "./privacy.core";
import { parseEngineRegistryCore } from "./registry.core";
import type { CellRow, JournalRow, SignalInsert, SignalRow } from "./store.types";

const NON_RETRYABLE_CODES: ReadonlySet<DiagnosticCode> = new Set([
  "E_CONTRACT_VIOLATION",
  "E_PERMISSION_DENIED",
  "E_TAINT_REJECTED",
  "E_SCOPE_DENIED",
  DIAGNOSTIC_CODE_SECRET_LEAK,
]);

const parseRights = (rightsJson: string): readonly string[] => {
  const parsed = parseJcs(rightsJson);
  if (!Array.isArray(parsed) || !parsed.every((r): r is string => typeof r === "string")) {
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt permit rights_json", "engine");
  }
  return parsed;
};
const cellModeOf = (concurrency: CellConcurrency | undefined): CellMode =>
  concurrency === undefined || concurrency.mode === "partitioned" ? "partitioned" : concurrency.mode;
const statusOfJson = (raw: string | null): string | null => {
  if (raw === null) return null;
  const parsed = parseJcs(raw);
  return isJcsObject(parsed) && typeof parsed["status"] === "string" ? parsed["status"] : null;
};
const messageOfTarget = (target: string): string => {
  const parsed = parseSignalTarget(target);
  return parsed.kind === "cell" ? parsed.msgName : parsed.kind === "topic" ? target : parsed.op;
};
const cellTypeOf = (parsed: ParsedSignalTarget): string => (parsed.kind === "cell" ? parsed.cellId : "");
const resourceVaultRefsOf = (registry: EngineRegistry | null, target: string): readonly VaultRef[] => {
  const parsed = parseSignalTarget(target);
  if (parsed.kind !== "io") return [];
  return registry?.resources[parsed.resourceId]?.vaultRefs ?? [];
};
const resolveRegistry = (registry: EngineRegistry | null, rawJson: string | null): EngineRegistry | null =>
  registry ?? (rawJson !== null ? parseEngineRegistryCore(rawJson) : null);
const decodeFence = (v: JcsValue): ViewFenceSpec | undefined => {
  if (!isJcsObject(v)) return undefined;
  const viewId = v["view_id"];
  const params = v["params"];
  const sha = v["expected_result_sha256"];
  const win = v["window"];
  if (typeof viewId !== "string" || viewId.length === 0 || !isJcsObject(params) || typeof sha !== "string" || !SHA256_HEX_RE.test(sha)) {
    return undefined;
  }
  let window: ViewFenceWindow | undefined;
  if (isJcsObject(win)) {
    const fields = win["fields"];
    const validFields = Array.isArray(fields) ? fields.filter((f): f is string => typeof f === "string") : [];
    window = {
      ...(typeof win["key_cell"] === "string" ? { key_cell: win["key_cell"] } : {}),
      ...(typeof win["after_key"] === "string" ? { after_key: win["after_key"] } : {}),
      ...(typeof win["cut_key"] === "string" ? { cut_key: win["cut_key"] } : {}),
      ...(validFields.length > 0 ? { fields: validFields } : {}),
    };
  }
  return { view_id: viewId, params, expected_result_sha256: sha, ...(window !== undefined ? { window } : {}) };
};
const parsePrecondition = (raw: string | null): SignalPrecondition | null => {
  if (raw === null) return null;
  const p = parseJcs(raw);
  if (!isJcsObject(p)) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt precondition_json", "engine");
  const epoch = p["expected_epoch"];
  const fence = p["view_fence"];
  const out: SignalPrecondition = {
    ...(typeof epoch === "number" && Number.isInteger(epoch) && epoch >= 0 ? { expected_epoch: epoch } : {}),
  };
  const decodedFence = fence !== undefined && fence !== null ? decodeFence(fence) : undefined;
  return decodedFence !== undefined ? { ...out, view_fence: decodedFence } : out;
};

export function computeLeaseExpiryCore(nowMs: number, leaseTtlMs: number): number {
  if (!Number.isFinite(nowMs) || !Number.isFinite(leaseTtlMs) || leaseTtlMs <= 0) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "invalid lease expiry inputs", "engine");
  }
  return nowMs + leaseTtlMs;
}

export function assertCellTurnBudgetCore(attempts: number, maxAttempts: number): void {
  if (attempts > maxAttempts)
    throw createCapcliError("E_BUDGET_EXHAUSTED", `attempts ${attempts} > ${maxAttempts}`, "cell", attempts, maxAttempts);
}

export function deriveRequiredRightCore(target: string): string {
  const p = parseSignalTarget(target);
  if (p.kind === "io") return `io:${p.resourceId}.${p.op}`;
  return p.kind === "topic" ? `emit:${target}` : `emit:${p.cellId}.${p.msgName}`;
}

export function assertAdmissionQueueSpaceCore(queueFull: boolean): void {
  if (queueFull) throw createCapcliError("E_QUEUE_FULL", "signal queue full", "engine");
}

export function assertAdmissionTurnCeilingCore(corrTurnCount: number, turnBudgetCeiling: number | null): void {
  if (turnBudgetCeiling !== null && corrTurnCount >= turnBudgetCeiling) {
    throw createCapcliError(
      "E_BUDGET_EXHAUSTED",
      `corr turn ceiling ${turnBudgetCeiling} reached`,
      "cell",
      corrTurnCount,
      turnBudgetCeiling,
    );
  }
}

export function buildAdmissionContextCore(
  instanceEnv: RuntimeEnv,
  target: string,
  payload: JcsValue,
  registry: EngineRegistry | null,
  raw: RawAdmissionRows,
): AdmissionContext {
  if (raw.permit === null) throw createCapcliError("E_PERMIT_INVALID", "missing permit", "caller");
  if (raw.permit.revoked_at !== null) throw createCapcliError("E_PERMIT_REVOKED", "permit revoked", "caller");
  if (raw.permit.turn_budget <= 0) throw createCapcliError("E_BUDGET_EXHAUSTED", "permit budget exhausted", "caller");
  const reg = resolveRegistry(registry, raw.registryJson);
  const parsed = parseSignalTarget(target);
  const cell = parsed.kind === "cell" ? reg?.cells[parsed.cellId] : undefined;
  const partCol = cell !== undefined && cell.concurrency.mode === "partitioned" ? cell.concurrency.partition_by : null;
  const partitionKey =
    parsed.kind === "cell"
      ? (parsed.partitionKey ??
        (cell?.concurrency.mode === "singleton"
          ? "_singleton"
          : ((cell !== undefined && isJcsObject(payload) ? extractPartitionKeyFromPayload(cell.concurrency, payload) : undefined) ?? "")))
      : "";
  if (parsed.kind === "cell" && partCol !== null && partitionKey.length === 0) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `missing partition key ${partCol} for ${parsed.cellId}`, "caller");
  }
  const resolvedTarget =
    parsed.kind === "cell" && parsed.partitionKey === undefined && partitionKey.length > 0 && partitionKey !== "_singleton"
      ? `${parsed.cellId}:${partitionKey}.${parsed.msgName}`
      : target;
  return {
    instanceEnv,
    resolvedTarget,
    cellType: parsed.kind === "cell" ? parsed.cellId : "",
    partitionKey,
    liveEpoch: raw.liveEpoch,
    fenceCols:
      parsed.kind === "cell"
        ? [
            ...new Set(
              Object.values(reg?.views ?? {})
                .filter((v) => v.keyCell === parsed.cellId)
                .flatMap((v) => v.fenceCols),
            ),
          ]
        : [],
    targetKey: partitionKey.length > 0 ? partitionKey : resolvedTarget,
    permitScopeKey: raw.permit.scope_key,
    permitRights: parseRights(raw.permit.rights_json),
    rootId: raw.permit.root_id,
    corrTurnCount: raw.corrTurnCount,
    turnBudgetCeiling: cell?.turnBudgetCeiling ?? null,
    queueFull: raw.queueFull,
    vaultRefs: resourceVaultRefsOf(reg, target),
  };
}

export function buildClaimedTurnContextCore(
  signal: SignalRow,
  registry: EngineRegistry | null,
  raw: RawTurnRows,
  limits: { readonly max_attempts: number; readonly max_call_egress_bytes: number },
  resolveViewDef: (viewId: string) => ViewDefinition | null = () => null,
): ClaimedTurnContext {
  const reg = resolveRegistry(registry, raw.registryJson);
  const parsed = parseSignalTarget(signal.target);
  const cell = parsed.kind === "cell" ? reg?.cells[parsed.cellId] : undefined;
  const subCell = parsed.kind === "topic" && signal.target_cell !== null ? reg?.cells[signal.target_cell] : undefined;
  const activeCell = parsed.kind === "topic" ? subCell : cell;
  const msgSpec = parsed.kind === "cell" ? cell?.messages[parsed.msgName] : undefined;
  const subSpec = parsed.kind === "topic" ? subCell?.subscribes[signal.target] : undefined;
  const mode = cellModeOf(cell?.concurrency);
  const preStateJson = raw.cell !== null && raw.cell.deleted_at === null ? raw.cell.json_state : null;
  const pre = parsePrecondition(signal.precondition_json);
  const outboundSchemas: Record<string, SchemaNode> = {};
  for (const [cid, entry] of Object.entries(reg?.cells ?? {})) {
    for (const [m, spec] of Object.entries(entry.messages)) outboundSchemas[`${cid}.${m}`] = spec.schema;
  }
  const ioRequestSchemas: Record<string, SchemaNode> = {};
  for (const [rid, res] of Object.entries(reg?.resources ?? {})) {
    for (const [op, spec] of Object.entries(res.operations)) ioRequestSchemas[`${rid}.${op}`] = spec.req;
  }
  const topicSubscribers: Record<string, string[]> = {};
  const partitionedByCell: Record<string, string> = {};
  const cellSchemaVers: Record<string, number> = {};
  for (const [cid, entry] of Object.entries(reg?.cells ?? {})) {
    cellSchemaVers[cid] = entry.schemaVer;
    if (entry.concurrency.mode === "partitioned") partitionedByCell[cid] = entry.concurrency.partition_by;
    for (const topic of Object.keys(entry.subscribes)) {
      const subs = topicSubscribers[topic] ?? [];
      subs.push(cid);
      topicSubscribers[topic] = subs;
    }
  }
  const prefetchDefs: ClaimedPrefetchRequest[] = [];
  const bindings: readonly (readonly [string, PrefetchBindingSpec])[] = [
    ...Object.entries(activeCell?.prefetch ?? {}),
    ...(msgSpec !== undefined ? Object.entries(msgSpec.prefetch) : []),
  ];
  for (const [slot, spec] of bindings) {
    const def = resolveViewDef(spec.view_id);
    if (def !== null) prefetchDefs.push({ slot, def, params: {} });
  }
  return {
    cellMode: mode,
    partitionKey:
      parsed.kind === "cell"
        ? (parsed.partitionKey ?? (mode === "singleton" ? "_singleton" : ""))
        : mode === "singleton"
          ? "_singleton"
          : "",
    requiredRights: activeCell?.requiredRights ?? [],
    requireClean: msgSpec?.requireClean ?? subSpec?.requireClean ?? false,
    inboundRequireRight: msgSpec?.requireRight,
    cellTaint: raw.cell?.taint ?? "clean",
    cellLastTs: raw.cell?.last_ts ?? 0,
    preStateJson,
    stateSchema: activeCell?.stateSchema ?? null,
    inputSchema: msgSpec?.schema ?? subSpec?.schema ?? null,
    outboundSchemas,
    ioRequestSchemas,
    signalTaint: signal.taint,
    signalScopeKey: signal.scope_key,
    permitScopeKey: raw.permit?.scope_key ?? "",
    permitRevoked: raw.permit === null || raw.permit.revoked_at !== null,
    permitPausedUntil: raw.permit?.paused_until ?? null,
    permitBudget: raw.permit?.turn_budget ?? 0,
    permitExpiresAt: raw.permit?.expires_at ?? null,
    rootRevoked: raw.rootPermit !== null && raw.rootPermit.revoked_at !== null,
    rootBudget: raw.rootPermit !== null ? raw.rootPermit.turn_budget : (raw.permit?.turn_budget ?? 0),
    corrTurnCount: raw.corrTurnCount,
    turnBudgetCeiling: activeCell?.turnBudgetCeiling ?? null,
    maxAttempts: limits.max_attempts,
    wireBytesCeiling: limits.max_call_egress_bytes,
    fence: pre?.view_fence ?? null,
    liveEpoch: raw.cell?.state_epoch ?? 0,
    expectedEpoch: pre?.expected_epoch,
    preStateStatus: statusOfJson(preStateJson),
    allowedTransitions:
      (parsed.kind === "cell" ? cell?.transitions[parsed.msgName] : undefined) ?? msgSpec?.transitions ?? subSpec?.transitions ?? [],
    prefetchDefs,
    topicSubscribers,
    partitionedByCell,
    cellSchemaVers,
    vaultRefs: resourceVaultRefsOf(reg, signal.target),
  };
}

export const computeWorkerBatchSizeCore = (maxWorkers: number): number => Math.max(1, Math.min(64, Math.trunc(maxWorkers)));

const parsePayloadRef = (ref: string): JcsValue => {
  try {
    return parseJcs(ref);
  } catch {
    return ref;
  }
};

export function buildTurnInputCore(
  signal: SignalRow,
  nowMs: number,
  ctx: ClaimedTurnContext,
  prefetchedViews: Readonly<Record<string, TurnViewData>>,
): TurnInputEnvelope {
  return {
    state: ctx.preStateJson !== null ? parseJcs(ctx.preStateJson) : null,
    message: messageOfTarget(signal.target),
    payload: parsePayloadRef(signal.payload_ref),
    prefetched_views: prefetchedViews,
    ctx: {
      ts: nowMs,
      scope_key: signal.scope_key,
      taint: ctx.signalTaint,
      corr_id: signal.corr_id,
      epoch: ctx.liveEpoch,
      partition_key: ctx.partitionKey,
      permit_id: signal.permit_id,
      signal_id: signal.id,
    },
  };
}

export function validateDeclaredTransitionsCore(
  preStatus: string | null,
  nextStatus: string | null,
  allowed: readonly TransitionPair[],
): void {
  if (nextStatus === null || allowed.length === 0 || preStatus === nextStatus) return;
  const ok = allowed.some(
    ([from, to]) =>
      to === nextStatus &&
      (from === "*" || from === preStatus || (preStatus === null && (from === "init" || from === "none" || from === ""))),
  );
  if (!ok) throw createCapcliError("E_CONTRACT_VIOLATION", `illegal transition ${preStatus ?? "none"} -> ${nextStatus}`, "cell");
}

export function extractMutatedStatusCore(effects: readonly Effect[]): string | null {
  for (let i = effects.length - 1; i >= 0; i -= 1) {
    const e = effects[i];
    if (e?.kind === "Mutate" && e.mode === "set" && isJcsObject(e.next_state) && typeof e.next_state["status"] === "string") {
      return e.next_state["status"];
    }
  }
  return null;
}

export function assertSignalEffectsAllowedCore(effects: readonly Effect[], cellMode: CellMode, requiredRights: readonly string[]): void {
  let mutates = 0;
  for (const e of effects) {
    if (e.kind === "Mutate") {
      if (cellMode === "stateless") throw createCapcliError("E_CONTRACT_VIOLATION", "stateless cell cannot mutate state", "cell");
      mutates += 1;
      if (mutates > 1) throw createCapcliError("E_CONTRACT_VIOLATION", "at most one Mutate effect per turn", "cell");
    } else if (e.kind === "Send") {
      const req = deriveRequiredRightCore(e.target);
      if (!matchPermitRightCore(requiredRights, req)) {
        throw createCapcliError("E_PERMISSION_DENIED", `cell missing right ${req}`, "cell");
      }
    } else if (e.kind === "Io") {
      const req = `io:${e.resource_id}.${e.op}`;
      if (!matchPermitRightCore(requiredRights, req)) {
        throw createCapcliError("E_PERMISSION_DENIED", `cell missing right ${req}`, "cell");
      }
    }
  }
}

export function assertPreTurnPermitCore(ctx: ClaimedTurnContext, signal: SignalRow, nowMs: number): void {
  if (ctx.permitRevoked || ctx.rootRevoked) throw createCapcliError("E_PERMIT_REVOKED", "permit revoked", "caller");
  if (ctx.permitExpiresAt !== null && ctx.permitExpiresAt <= nowMs) throw createCapcliError("E_PERMIT_INVALID", "permit expired", "caller");
  if (ctx.permitPausedUntil !== null && ctx.permitPausedUntil > nowMs)
    throw createCapcliError("E_THRASH_COOLDOWN", "permit paused", "caller");
  if (ctx.permitBudget <= 0 || ctx.rootBudget <= 0) throw createCapcliError("E_BUDGET_EXHAUSTED", "permit budget exhausted", "caller");
  narrowScopeKeyCore(ctx.permitScopeKey, signal.scope_key);
  if (!canSatisfyTaintCore(ctx.signalTaint, ctx.requireClean)) {
    throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${signal.target}`, "caller");
  }
}

export function extractEffectOutputChecksCore(
  effects: readonly Effect[],
  stateSchema: SchemaNode | null,
  outboundSchemas: Readonly<Record<string, SchemaNode>>,
): readonly { readonly schema: SchemaNode; readonly value: JcsValue; readonly label: string }[] {
  return effects.flatMap((e) => {
    if (e.kind === "Mutate" && e.mode === "set" && stateSchema !== null)
      return [{ schema: stateSchema, value: e.next_state, label: "mutate.state" }];
    if (e.kind === "Send") {
      const p = parseSignalTarget(e.target);
      const schema = outboundSchemas[e.target] ?? (p.kind === "cell" ? outboundSchemas[`${p.cellId}.${p.msgName}`] : undefined);
      if (schema !== undefined) return [{ schema, value: e.payload, label: `send.${e.target}` }];
    }
    return [];
  });
}

export function redactTurnEffectsCore(effects: readonly Effect[], ctx: ClaimedTurnContext): readonly Effect[] {
  return effects.map((e) => {
    if (e.kind === "Mutate" && e.mode === "set" && ctx.stateSchema !== null) {
      return { kind: "Mutate", mode: "set", next_state: redactSecrets(e.next_state, ctx.stateSchema) };
    }
    if (e.kind === "Send") {
      const p = parseSignalTarget(e.target);
      const schema = ctx.outboundSchemas[e.target] ?? (p.kind === "cell" ? ctx.outboundSchemas[`${p.cellId}.${p.msgName}`] : undefined);
      return schema !== undefined ? { ...e, payload: redactSecrets(e.payload, schema) } : e;
    }
    if (e.kind === "Io") {
      const schema = ctx.ioRequestSchemas[`${e.resource_id}.${e.op}`];
      return schema !== undefined ? { ...e, request: redactSecrets(e.request, schema) } : e;
    }
    return e;
  });
}

export function planTurnCommitCore(
  signal: SignalRow,
  ctx: ClaimedTurnContext,
  output: TurnOutputEnvelope,
  redactedInputJson: string,
  redactedPrefetchedJson: string | null,
  redactedPreStateJson: string | null,
  nowMs: number,
  durationMs: number,
): TurnCommitPlan {
  const parsed = parseSignalTarget(signal.target);
  const activeCellType = signal.target_cell ?? cellTypeOf(parsed);
  const turn_id = deriveTurnUuid(signal.permit_id, signal.id, signal.attempts);
  const failEffect = output.effects.find((e) => e.kind === "Fail");
  const baseJournal = {
    turn_id,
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
    effects_json: canonicalizeJcs(assertStrictJcs(redactTurnEffectsCore(output.effects, ctx))),
    logs_json: JSON.stringify(output.logs),
    ingest_ts: nowMs,
  };
  if (failEffect !== undefined) {
    return {
      signalId: signal.id,
      terminalStatus: "dlq",
      cellWrite: null,
      cancelMatches: [],
      childSignals: [],
      ioOutboxItems: [],
      journalRow: { ...baseJournal, outcome: "dlq", error_code: "E_CONTRACT_VIOLATION", state_diff_json: null },
    };
  }
  const nextTaint: Taint = ctx.signalTaint === "untrusted" || ctx.cellTaint === "untrusted" ? "untrusted" : "clean";
  const mutate = output.effects.find((e) => e.kind === "Mutate");
  const rawMutateState = mutate !== undefined && mutate.mode === "set" ? mutate.next_state : null;
  const redactedMutateState =
    rawMutateState !== null && ctx.stateSchema !== null ? redactSecrets(rawMutateState, ctx.stateSchema) : rawMutateState;
  const cellWrite =
    mutate !== undefined && activeCellType.length > 0
      ? {
          cellType: activeCellType,
          scopeKey: signal.scope_key,
          partitionKey: ctx.partitionKey,
          mode: mutate.mode,
          nextJsonState: mutate.mode === "set" ? canonicalizeJcs(mutate.next_state) : null,
          nextTaint,
          nextEpoch: ctx.liveEpoch + 1,
          schemaVer: signal.schema_ver,
          lastTs: nowMs,
        }
      : null;
  const cancelMatches = output.effects.flatMap((e) =>
    e.kind === "Cancel" ? [{ matchKind: e.match_kind, matchValue: e.match_value }] : [],
  );
  const childSignals: SignalInsert[] = output.effects.flatMap((e, idx): SignalInsert[] => {
    if (e.kind !== "Send") return [];
    if (e.target.startsWith("topic.")) {
      const subscribers = ctx.topicSubscribers[e.target] ?? [];
      return subscribers.map((cid, sIdx) => ({
        id: deriveTurnUuid(signal.permit_id, `${signal.id}:${idx}:${sIdx}`, 0),
        target: e.target,
        target_cell: cid,
        payload_ref: canonicalizeJcs(e.payload),
        permit_id: signal.permit_id,
        root_id: signal.root_id,
        scope_key: signal.scope_key,
        corr_id: signal.corr_id,
        causation_id: signal.id,
        cancel_key: e.cancel_key ?? null,
        deliver_at: e.deliver_at ?? nowMs,
        idempotency_key: e.dedup_key ?? deriveTurnUuid(signal.permit_id, `${signal.id}:${idx}:${sIdx}`, 0),
        priority: signal.priority,
        schema_ver: ctx.cellSchemaVers[cid] ?? 1,
        precondition_json: e.precondition !== undefined ? canonicalizeJcs(assertStrictJcs(e.precondition)) : null,
        taint: nextTaint,
        status: "queued" as const,
        audit_meta_json: signal.audit_meta_json ?? null,
      }));
    }
    const p = parseSignalTarget(e.target);
    return [
      {
        id: deriveTurnUuid(signal.permit_id, `${signal.id}:${idx}:0`, 0),
        target: e.target,
        target_cell: null,
        payload_ref: canonicalizeJcs(e.payload),
        permit_id: signal.permit_id,
        root_id: signal.root_id,
        scope_key: signal.scope_key,
        corr_id: signal.corr_id,
        causation_id: signal.id,
        cancel_key: e.cancel_key ?? null,
        deliver_at: e.deliver_at ?? nowMs,
        idempotency_key: e.dedup_key ?? deriveTurnUuid(signal.permit_id, `${signal.id}:${idx}:0`, 0),
        priority: signal.priority,
        schema_ver: p.kind === "cell" ? (ctx.cellSchemaVers[p.cellId] ?? signal.schema_ver) : signal.schema_ver,
        precondition_json: e.precondition !== undefined ? canonicalizeJcs(assertStrictJcs(e.precondition)) : null,
        taint: nextTaint,
        status: "queued" as const,
        audit_meta_json: signal.audit_meta_json ?? null,
      },
    ];
  });
  const ioOutboxItems = output.effects.flatMap((e, idx) => {
    if (e.kind !== "Io") return [];
    return [
      {
        id: deriveTurnUuid(signal.permit_id, `${signal.id}:io:${idx}`, 0),
        signal_id: signal.id,
        permit_id: signal.permit_id,
        resource_id: e.resource_id,
        op: e.op,
        scope_key: signal.scope_key,
        req_json: canonicalizeJcs(e.request),
        reply_to: e.reply_to,
        idempotency_key: deriveTurnUuid(signal.permit_id, `${signal.id}:io:${idx}`, 0),
        deliver_at: nowMs,
        attempts: 0,
        status: "pending" as const,
        created_at: nowMs,
      },
    ];
  });
  const state_diff_json =
    cellWrite !== null
      ? canonicalizeJcs({
          before: redactedPreStateJson !== null ? parseJcs(redactedPreStateJson) : null,
          after: redactedMutateState,
        })
      : null;
  return {
    signalId: signal.id,
    terminalStatus: "committed",
    cellWrite,
    cancelMatches,
    childSignals,
    ioOutboxItems,
    journalRow: { ...baseJournal, outcome: "committed", error_code: null, state_diff_json },
  };
}

export function planTurnFaultCore(
  signal: SignalRow,
  errorCode: DiagnosticCode,
  culprit: Culprit,
  reason: string,
  nowMs: number,
  durationMs: number,
  maxAttempts: number,
  budgetDebited: boolean,
): TurnFaultPlan {
  const isLeak = errorCode === DIAGNOSTIC_CODE_SECRET_LEAK;
  const isEngine = culprit === "engine";
  const terminal = isLeak || isEngine || NON_RETRYABLE_CODES.has(errorCode) || signal.attempts >= maxAttempts;
  let cellType = "";
  let pk = "";
  try {
    const parsed = parseTargetPrefix(signal.target);
    cellType = parsed.kind === "cell" ? parsed.cellId : "";
    pk = parsed.kind === "cell" ? (parsed.partitionKey ?? "") : "";
  } catch {
    cellType = "";
    pk = "";
  }
  const refundBudgetPermitIds =
    isEngine && budgetDebited ? [...new Set([signal.permit_id, ...(signal.root_id !== signal.permit_id ? [signal.root_id] : [])])] : [];
  return {
    signalId: signal.id,
    nextSignalStatus: terminal ? "dlq" : "queued",
    nextDeliverAt: terminal ? nowMs : nowMs + Math.min(60_000, 500 * 2 ** Math.max(0, signal.attempts - 1)),
    quarantineCell:
      !isEngine && terminal && cellType.length > 0 && pk.length > 0 ? { cellType, scopeKey: signal.scope_key, partitionKey: pk } : null,
    revokePermitId: isLeak ? signal.permit_id : null,
    refundBudgetPermitIds,
    pauseEngineDispatch: isEngine || isLeak,
    journalRow: {
      turn_id: deriveTurnUuid(signal.permit_id, signal.id, signal.attempts),
      signal_id: signal.id,
      corr_id: signal.corr_id,
      target: signal.target,
      cell_type: cellType,
      partition_key: pk,
      scope_key: signal.scope_key,
      permit_id: signal.permit_id,
      audit_meta_json: signal.audit_meta_json ?? null,
      input_json: signal.payload_ref,
      pre_state_json: null,
      prefetched_json: null,
      ctx_ts: nowMs,
      outcome: isEngine ? "engine_fault" : terminal ? "dlq" : "cell_fault",
      duration_ms: durationMs,
      attempts: signal.attempts,
      budget_spent: isEngine ? 0 : 1,
      error_code: errorCode,
      state_diff_json: null,
      effects_json: "[]",
      logs_json: JSON.stringify([reason]),
      ingest_ts: nowMs,
    },
  };
}

export function buildDeniedJournalCore(
  target: string,
  scopeKey: string,
  permitId: string,
  corrId: string,
  signalId: string,
  errorCode: DiagnosticCode,
  inputJson: string,
  auditMetaJson: string | null,
  nowMs: number,
): Omit<JournalRow, "seq"> {
  let cellType = "";
  let partitionKey = "";
  try {
    const parsed = parseTargetPrefix(target);
    cellType = parsed.kind === "cell" ? parsed.cellId : "";
    partitionKey = parsed.kind === "cell" ? (parsed.partitionKey ?? "") : "";
  } catch {
    cellType = "";
    partitionKey = "";
  }
  return {
    turn_id: deriveTurnUuid(permitId, signalId, 0),
    signal_id: signalId,
    corr_id: corrId,
    target,
    cell_type: cellType,
    partition_key: partitionKey,
    scope_key: scopeKey,
    permit_id: permitId,
    audit_meta_json: auditMetaJson,
    input_json: inputJson,
    pre_state_json: null,
    prefetched_json: null,
    ctx_ts: nowMs,
    outcome: "denied",
    duration_ms: 0,
    attempts: 0,
    budget_spent: 0,
    error_code: errorCode,
    state_diff_json: null,
    effects_json: "[]",
    logs_json: "[]",
    ingest_ts: nowMs,
  };
}

export function buildFenceViewDefCore(viewId: string, sql: string, registry: EngineRegistry | null): ViewDefinition {
  const entry = registry?.views[viewId];
  if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown fence view ${viewId}`, "caller");
  return {
    id: viewId,
    sql,
    keyCol: entry.keyCol,
    keyCell: entry.keyCell,
    priorityCol: entry.priorityCol,
    optionalParams: entry.optionalParams,
    fenceCols: entry.fenceCols,
    volatileCols: entry.volatileCols,
  };
}

export function resolveDryRunMessageMetaCore(
  registry: EngineRegistry | null,
  target: string,
): { readonly schema: SchemaNode; readonly cellSchemaVer: number; readonly msgName: string } {
  const p = parseSignalTarget(target);
  if (p.kind !== "cell") throw createCapcliError("E_NEEDS_INPUT", `unknown dry-run target ${target}`, "caller");
  const cell = registry?.cells[p.cellId];
  const msg = cell?.messages[p.msgName];
  if (cell === undefined || msg === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown dry-run target ${target}`, "caller");
  return { schema: msg.schema, cellSchemaVer: cell.schemaVer, msgName: p.msgName };
}

export function buildSyntheticDryRunSignalCore(input: SimulateTurnInput, cellSchemaVer: number, nowMs: number): SignalRow {
  const pre =
    input.expectedEpoch !== undefined || input.viewFence !== undefined
      ? canonicalizeJcs(
          assertStrictJcs({
            ...(input.expectedEpoch !== undefined ? { expected_epoch: input.expectedEpoch } : {}),
            ...(input.viewFence !== undefined ? { view_fence: input.viewFence } : {}),
          }),
        )
      : null;
  return {
    id: "dry_run",
    target: input.target,
    target_cell: null,
    payload_ref: canonicalizeJcs(input.payload),
    permit_id: input.permitId,
    root_id: input.permitId,
    scope_key: input.scopeKey,
    corr_id: "dry_run",
    causation_id: null,
    cancel_key: null,
    deliver_at: nowMs,
    idempotency_key: "dry_run",
    priority: "WORK",
    schema_ver: cellSchemaVer,
    precondition_json: pre,
    taint: input.taint,
    attempts: 1,
    leased_until: null,
    status: "leased",
    audit_meta_json: null,
  };
}

export function buildDryRunTurnContextCore(
  signal: SignalRow,
  registry: EngineRegistry | null,
  raw: RawTurnRows,
  preStateOverride: JcsValue | null | undefined,
  limits: { readonly max_attempts: number; readonly max_call_egress_bytes: number },
  resolveViewDef: (viewId: string) => ViewDefinition | null = () => null,
): ClaimedTurnContext {
  const base = buildClaimedTurnContextCore(signal, registry, raw, limits, resolveViewDef);
  if (preStateOverride === undefined) return base;
  const preStateJson = preStateOverride === null ? null : canonicalizeJcs(preStateOverride);
  return { ...base, preStateJson, preStateStatus: statusOfJson(preStateJson) };
}

export function evaluateDryRunWouldDenyCore(
  input: SimulateTurnInput,
  adm: AdmissionContext,
  turnCtx: ClaimedTurnContext,
  rawCell: CellRow | null,
  fenceMatch: boolean,
  nowMs: number,
): readonly DiagnosticCode[] {
  const out: DiagnosticCode[] = [];
  if (turnCtx.permitRevoked || turnCtx.rootRevoked) out.push("E_PERMIT_REVOKED");
  if (turnCtx.permitExpiresAt !== null && turnCtx.permitExpiresAt <= nowMs) out.push("E_PERMIT_INVALID");
  if (turnCtx.permitPausedUntil !== null && turnCtx.permitPausedUntil > nowMs) out.push("E_THRASH_COOLDOWN");
  if (turnCtx.permitBudget <= 0 || turnCtx.rootBudget <= 0) out.push("E_BUDGET_EXHAUSTED");
  if (adm.permitScopeKey !== "*" && adm.permitScopeKey !== input.scopeKey) out.push("E_SCOPE_DENIED");
  if (!canSatisfyTaintCore(input.taint, turnCtx.requireClean)) out.push("E_TAINT_REJECTED");
  if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) out.push("E_PERMISSION_DENIED");
  if (rawCell?.status === "quarantined") out.push("E_CONTRACT_VIOLATION");
  if (input.expectedEpoch !== undefined && input.expectedEpoch !== turnCtx.liveEpoch) out.push("E_STALE_FENCE");
  if (!fenceMatch) out.push("E_CAS_DRIFT");
  return [...new Set(out)];
}

export function assertAllSettledCore<T>(settled: readonly PromiseSettledResult<T>[], label: string): void {
  const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  const reasons = rejected.map((r) => r.reason);
  if (reasons.length === 1) throw reasons[0];
  if (reasons.length > 1) throw new AggregateError(reasons, `${reasons.length} ${label} failures`);
}
