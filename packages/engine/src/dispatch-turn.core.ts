import {
  type CellConcurrency,
  type CellMode,
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  type Effect,
  type JcsValue,
  type ParsedSignalTarget,
  type PrefetchBindingSpec,
  type SchemaNode,
  type TransitionPair,
  type TurnInputEnvelope,
  type TurnViewData,
  type ViewDefinition,
  createCapcliError,
  extractPartitionKeyFromPayload,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import {
  cellModeOf,
  cellTypeOf,
  deriveRequiredRightCore,
  messageOfTarget,
  parsePrecondition,
  resolveRegistry,
  resourceVaultRefsOf,
  statusOfJson,
} from "./dispatch-admission.core";
import type { ClaimedPrefetchRequest, ClaimedTurnContext, RawTurnRows } from "./driver.types";
import type { EngineRegistry } from "./engine-registry.types";
import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore, parseRightsJsonCore } from "./permit.core";
import { redactSecrets } from "./privacy.core";
import type { SignalRow } from "./store.types";

const parsePayloadRef = (ref: string): JcsValue => {
  try {
    return parseJcs(ref);
  } catch {
    return ref;
  }
};

const collectTopologyMaps = (reg: EngineRegistry | null) => {
  const outboundSchemas: Record<string, SchemaNode> = {};
  const ioRequestSchemas: Record<string, SchemaNode> = {};
  const topicSubscribers: Record<string, string[]> = {};
  const partitionedByCell: Record<string, string> = {};
  const cellSchemaVers: Record<string, number> = {};
  for (const [cid, entry] of Object.entries(reg?.cells ?? {})) {
    cellSchemaVers[cid] = entry.schemaVer;
    if (entry.concurrency.mode === "partitioned") partitionedByCell[cid] = entry.concurrency.partition_by;
    for (const [m, spec] of Object.entries(entry.messages)) outboundSchemas[`${cid}.${m}`] = spec.schema;
    for (const [topic, sub] of Object.entries(entry.subscribes)) {
      topicSubscribers[topic] = [...(topicSubscribers[topic] ?? []), cid];
      outboundSchemas[topic] = outboundSchemas[topic] ?? sub.schema;
    }
  }
  for (const [rid, res] of Object.entries(reg?.resources ?? {})) {
    for (const [op, spec] of Object.entries(res.operations)) ioRequestSchemas[`${rid}.${op}`] = spec.req;
  }
  return { outboundSchemas, ioRequestSchemas, topicSubscribers, partitionedByCell, cellSchemaVers };
};

const collectPrefetchDefs = (
  bindings: readonly (readonly [string, PrefetchBindingSpec])[],
  resolveViewDef: (viewId: string) => ViewDefinition | null,
): readonly ClaimedPrefetchRequest[] => {
  const out: ClaimedPrefetchRequest[] = [];
  for (const [slot, spec] of bindings) {
    const def = resolveViewDef(spec.view_id);
    if (def !== null) out.push({ slot, def, params: {} });
  }
  return out;
};

const resolveTurnPartitionKey = (parsed: ParsedSignalTarget, concurrency: CellConcurrency | undefined, payloadRef: string): string => {
  if (parsed.kind === "cell" && parsed.partitionKey !== undefined) return parsed.partitionKey;
  if (concurrency?.mode === "singleton") return "_singleton";
  if (concurrency?.mode === "partitioned") {
    const p = parsePayloadRef(payloadRef);
    return isJcsObject(p) ? (extractPartitionKeyFromPayload(concurrency, p) ?? "") : "";
  }
  return "";
};

const resolveTurnSpecs = (signal: SignalRow, parsed: ParsedSignalTarget, reg: EngineRegistry | null) => {
  const cell = parsed.kind === "cell" ? reg?.cells[parsed.cellId] : undefined;
  const subCell = parsed.kind === "topic" && signal.target_cell !== null ? reg?.cells[signal.target_cell] : undefined;
  const activeCell = parsed.kind === "topic" ? subCell : cell;
  const msgSpec = parsed.kind === "cell" ? cell?.messages[parsed.msgName] : undefined;
  const subSpec = parsed.kind === "topic" ? subCell?.subscribes[signal.target] : undefined;
  return { cell, activeCell, msgSpec, subSpec };
};

export function buildClaimedTurnContextCore(
  signal: SignalRow,
  registry: EngineRegistry | null,
  raw: RawTurnRows,
  limits: { readonly max_attempts: number; readonly max_call_egress_bytes: number },
  resolveViewDef: (viewId: string) => ViewDefinition | null = () => null,
): ClaimedTurnContext {
  const reg = resolveRegistry(registry, raw.registryJson);
  const parsed = parseSignalTarget(signal.target);
  const { cell, activeCell, msgSpec, subSpec } = resolveTurnSpecs(signal, parsed, reg);
  const mode = cellModeOf(activeCell?.concurrency);
  const preStateJson = raw.cell !== null && raw.cell.deleted_at === null ? raw.cell.json_state : null;
  const pre = parsePrecondition(signal.precondition_json);
  const maps = collectTopologyMaps(reg);
  const bindings = [...Object.entries(activeCell?.prefetch ?? {}), ...(msgSpec !== undefined ? Object.entries(msgSpec.prefetch) : [])];
  const cellTrans = parsed.kind === "cell" ? cell?.transitions[parsed.msgName] : undefined;
  const activeCellId = parsed.kind === "topic" ? (signal.target_cell ?? "") : cellTypeOf(parsed);
  return {
    cellType: activeCellId,
    cellMode: mode,
    partitionKey: resolveTurnPartitionKey(parsed, activeCell?.concurrency, signal.payload_ref),
    requiredRights: activeCell?.requiredRights ?? [],
    requireClean: msgSpec?.requireClean ?? subSpec?.requireClean ?? false,
    inboundRequireRight: msgSpec?.requireRight,
    cellTaint: raw.cell?.taint ?? "clean",
    cellLastTs: raw.cell?.last_ts ?? 0,
    preStateJson,
    stateSchema: activeCell?.stateSchema ?? null,
    inputSchema: msgSpec?.schema ?? subSpec?.schema ?? null,
    ...maps,
    signalTaint: signal.taint,
    signalScopeKey: signal.scope_key,
    permitScopeKey: raw.permit?.scope_key ?? "",
    permitRights: raw.permit !== null ? parseRightsJsonCore(raw.permit.rights_json) : [],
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
    allowedTransitions: cellTrans ?? msgSpec?.transitions ?? subSpec?.transitions ?? [],
    prefetchDefs: collectPrefetchDefs(bindings, resolveViewDef),
    vaultRefs: resourceVaultRefsOf(reg, signal.target),
  };
}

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
      (from === "*" ||
        from === preStatus ||
        (preStatus === null && (from === "init" || from === "none" || from === "null" || from === ""))),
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

const isSelfTarget = (target: string, selfCellId: string, selfPartitionKey: string): boolean => {
  if (selfCellId.length === 0) return false;
  const p = parseSignalTarget(target);
  if (p.kind !== "cell" || p.cellId !== selfCellId) return false;
  const targetPk = p.partitionKey ?? (selfPartitionKey === "_singleton" ? "_singleton" : "");
  return targetPk === selfPartitionKey;
};

const assertRightForEffect = (e: Effect, requiredRights: readonly string[], selfCellId: string, selfPartitionKey: string): void => {
  let req: string | null = null;
  if (e.kind === "Send") {
    if (isSelfTarget(e.target, selfCellId, selfPartitionKey)) return;
    req = deriveRequiredRightCore(e.target);
  } else if (e.kind === "Io") req = `io:${e.resource_id}.${e.op}`;
  if (req !== null && !matchPermitRightCore(requiredRights, req)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `cell missing declared right ${req}`, "cell");
  }
};

export function assertSignalEffectsAllowedCore(
  effects: readonly Effect[],
  cellMode: CellMode,
  requiredRights: readonly string[],
  selfCellId: string,
  selfPartitionKey: string,
): void {
  let mutates = 0;
  for (const e of effects) {
    if (e.kind === "Mutate") {
      if (cellMode === "stateless") throw createCapcliError("E_CONTRACT_VIOLATION", "stateless cell cannot mutate state", "cell");
      mutates += 1;
      if (mutates > 1) throw createCapcliError("E_CONTRACT_VIOLATION", "at most one Mutate effect per turn", "cell");
      continue;
    }
    assertRightForEffect(e, requiredRights, selfCellId, selfPartitionKey);
  }
}

export function assertPreTurnPermitCore(ctx: ClaimedTurnContext, signal: SignalRow, nowMs: number): void {
  if (ctx.permitRevoked || ctx.rootRevoked) throw createCapcliError("E_PERMIT_REVOKED", "permit revoked", "caller");
  if (ctx.permitExpiresAt !== null && ctx.permitExpiresAt <= nowMs)
    throw createCapcliError(DIAGNOSTIC_CODE_PERMIT_INVALID, "permit expired", "caller");
  if (ctx.permitPausedUntil !== null && ctx.permitPausedUntil > nowMs)
    throw createCapcliError("E_THRASH_COOLDOWN", "permit paused", "caller");
  if (ctx.permitBudget <= 0 || ctx.rootBudget <= 0) throw createCapcliError("E_BUDGET_EXHAUSTED", "permit budget exhausted", "caller");
  narrowScopeKeyCore(ctx.permitScopeKey, signal.scope_key);
  if (ctx.inboundRequireRight !== undefined && !matchPermitRightCore(ctx.permitRights, ctx.inboundRequireRight)) {
    throw createCapcliError("E_PERMISSION_DENIED", `permit missing required right ${ctx.inboundRequireRight}`, "caller");
  }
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

const redactEffect = (e: Effect, ctx: ClaimedTurnContext): Effect => {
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
};

export function redactTurnEffectsCore(effects: readonly Effect[], ctx: ClaimedTurnContext): readonly Effect[] {
  return effects.map((e) => redactEffect(e, ctx));
}
