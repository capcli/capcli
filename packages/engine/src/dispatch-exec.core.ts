import {
  CapcliDomainError,
  type CellMode,
  DiagCode,
  type DiagnosticCode,
  type Effect,
  type JcsObject,
  type JcsValue,
  type PrefetchBindingSpec,
  type PrefetchParamBinding,
  type SchemaNode,
  type SimulateTurnInput,
  type TransitionPair,
  type TurnInputEnvelope,
  type TurnViewData,
  canonicalizeJcs,
  cellModeOf,
  cellTypeOf,
  createCapcliError,
  deriveRequiredRightCore,
  fromEntries,
  getDotPath,
  isJcsObject,
  messageOfTarget,
  objectEntries,
  parseJcs,
  parseSignalTarget,
  resolveTargetPartition,
} from "@capcli/protocol";
import {
  type PreTurnPolicyInput,
  assertPreTurnPolicyCore,
  collectPreTurnDenialsCore,
  fenceDenialsCore,
  parsePrecondition,
  resolveRegistry,
  resourceVaultRefsOf,
  statusOfJson,
} from "./dispatch-admit.core.js";
import type {
  AdmissionContext,
  ClaimedPrefetchRequest,
  ClaimedTurnContext,
  EngineRegistry,
  FaultInfo,
  RawTurnRows,
  ResolvedViewEntry,
} from "./driver.types.js";
import { matchPermitRightCore, parseRightsJsonCore } from "./permit.core.js";
import { redactSecrets } from "./secret-leak.core.js";
import type { CellRow, SignalRow } from "./store.types.js";

const parseSignalPayloadRefCore = (ref: string): JcsValue => {
  try {
    return parseJcs(ref);
  } catch {
    return ref;
  }
};

const collectTopologyMaps = (reg: EngineRegistry | null) => {
  const outbound_schemas: Record<string, SchemaNode> = {};
  const io_request_schemas: Record<string, SchemaNode> = {};
  const topicSubscribers: Record<string, string[]> = {};
  const partitionedByCell: Record<string, string> = {};
  const cell_schema_vers: Record<string, number> = {};
  for (const [cid, entry] of objectEntries(reg?.cells ?? {})) {
    cell_schema_vers[cid] = entry.schema_ver;
    if (entry.concurrency.mode === "partitioned") partitionedByCell[cid] = entry.concurrency.partition_by;
    for (const [m, spec] of objectEntries(entry.messages)) outbound_schemas[`${cid}.${m}`] = spec.schema;
    for (const [topic, sub] of objectEntries(entry.subscribes)) {
      topicSubscribers[topic] = [...(topicSubscribers[topic] ?? []), cid];
      outbound_schemas[topic] = outbound_schemas[topic] ?? sub.schema;
    }
  }
  for (const [rid, res] of objectEntries(reg?.resources ?? {})) {
    for (const [op, spec] of objectEntries(res.operations)) io_request_schemas[`${rid}.${op}`] = spec.req;
  }
  return { outbound_schemas, io_request_schemas, topicSubscribers, partitionedByCell, cell_schema_vers };
};

const resolvePrefetchParam = (
  slot: string,
  key: string,
  binding: PrefetchParamBinding,
  payload: JcsValue,
  state: JcsValue | null,
): string | number | boolean | null => {
  if (binding.source === "const") return binding.value;
  const root = binding.source === "payload" ? payload : state;
  const hit = root === null ? { found: false as const } : getDotPath(root, binding.path);
  const value = hit.found ? hit.value : binding.fallback;
  if (value === undefined || (value !== null && typeof value === "object")) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `prefetch ${slot} param ${key} unbound: ${binding.source}.${binding.path} did not resolve to a scalar`,
      culprit: "cell",
    });
  }
  return value;
};

const resolvePrefetchParamsCore = (slot: string, spec: PrefetchBindingSpec, payload: JcsValue, state: JcsValue | null): JcsObject =>
  fromEntries(objectEntries(spec.params ?? {}).map(([key, binding]) => [key, resolvePrefetchParam(slot, key, binding, payload, state)]));

const collectPrefetchDefs = (
  bindings: readonly (readonly [string, PrefetchBindingSpec])[],
  resolveViewDef: (viewId: string) => ResolvedViewEntry | null,
  payload: JcsValue,
  state: JcsValue | null,
): readonly ClaimedPrefetchRequest[] => {
  const out: ClaimedPrefetchRequest[] = [];
  for (const [slot, spec] of bindings) {
    const def = resolveViewDef(spec.view_id);
    if (def !== null) out.push({ slot, def, params: resolvePrefetchParamsCore(slot, spec, payload, state) });
  }
  return out;
};

const resolveTurnSpecs = (signal: SignalRow, parsed: ReturnType<typeof parseSignalTarget>, reg: EngineRegistry | null) => {
  const cell = parsed.kind === "cell" ? reg?.cells[parsed.cellId] : undefined;
  const subCell = parsed.kind === "topic" && signal.target_cell !== null ? reg?.cells[signal.target_cell] : undefined;
  const activeCell = parsed.kind === "topic" ? subCell : cell;
  const msgSpec = parsed.kind === "cell" ? cell?.messages[parsed.msgName] : undefined;
  const subSpec = parsed.kind === "topic" ? subCell?.subscribes[signal.target] : undefined;
  return { cell, activeCell, msgSpec, subSpec };
};

type TurnSpecs = ReturnType<typeof resolveTurnSpecs>;

const cellContextFields = (specs: TurnSpecs, raw: RawTurnRows, preStateJson: string | null) => ({
  required_rights: specs.activeCell?.required_rights ?? [],
  require_clean: specs.msgSpec?.require_clean ?? specs.subSpec?.require_clean ?? false,
  inboundRequireRight: specs.msgSpec?.require_right,
  cellQuarantined: raw.cell?.status === "quarantined",
  cellTaint: raw.cell?.taint ?? "clean",
  cellLastTs: raw.cell?.last_ts ?? 0,
  preStateJson,
  state_schema: specs.activeCell?.state_schema ?? null,
  input_schema: specs.msgSpec?.schema ?? specs.subSpec?.schema ?? null,
  turn_budget_ceiling: specs.activeCell?.turn_budget_ceiling ?? null,
  liveEpoch: raw.cell?.state_epoch ?? 0,
});

const permitContextFields = (raw: RawTurnRows) => ({
  permitScopeKey: raw.permit?.scope_key ?? "",
  permitRights: raw.permit !== null ? parseRightsJsonCore(raw.permit.rights_json) : [],
  permitRevoked: raw.permit === null || raw.permit.revoked_at !== null,
  permitPausedUntil: raw.permit?.paused_until ?? null,
  permitBudget: raw.permit?.turn_budget ?? 0,
  permitExpiresAt: raw.permit?.expires_at ?? null,
  rootRevoked: raw.rootPermit !== null && raw.rootPermit.revoked_at !== null,
  rootBudget: raw.rootPermit !== null ? raw.rootPermit.turn_budget : (raw.permit?.turn_budget ?? 0),
});

const prefetchBindingsOf = (specs: TurnSpecs): readonly (readonly [string, PrefetchBindingSpec])[] => [
  ...objectEntries(specs.activeCell?.prefetch ?? {}),
  ...(specs.msgSpec !== undefined ? objectEntries(specs.msgSpec.prefetch ?? {}) : []),
];

const turnRoutingFields = (input: {
  readonly signal: SignalRow;
  readonly parsed: ReturnType<typeof parseSignalTarget>;
  readonly specs: TurnSpecs;
  readonly pre: ReturnType<typeof parsePrecondition>;
  readonly reg: EngineRegistry | null;
  readonly resolveViewDef: (viewId: string) => ResolvedViewEntry | null;
  readonly preStateJson: string | null;
}) => {
  const { signal, parsed, specs, pre, reg, resolveViewDef, preStateJson } = input;
  const cellTrans = parsed.kind === "cell" ? specs.cell?.transitions[parsed.msgName] : undefined;
  return {
    cellType: parsed.kind === "topic" ? (signal.target_cell ?? "") : cellTypeOf(parsed),
    partitionKey:
      resolveTargetPartition({
        policy: "turn",
        parsed,
        concurrency: specs.activeCell?.concurrency,
        payload: () => parseSignalPayloadRefCore(signal.payload_ref),
      }).partitionKey ?? "",
    fence: pre?.view_fence ?? null,
    expected_epoch: pre?.expected_epoch,
    allowedTransitions: cellTrans ?? specs.msgSpec?.transitions ?? specs.subSpec?.transitions ?? [],
    prefetchDefs: collectPrefetchDefs(
      prefetchBindingsOf(specs),
      resolveViewDef,
      parseSignalPayloadRefCore(signal.payload_ref),
      preStateJson !== null ? parseJcs(preStateJson) : null,
    ),
    vault_refs: resourceVaultRefsOf(reg, signal.target),
  };
};

export function buildClaimedTurnContextCore(
  signal: SignalRow,
  registry: EngineRegistry | null,
  raw: RawTurnRows,
  limits: { readonly max_attempts: number; readonly max_call_egress_bytes: number },
  resolveViewDef: (viewId: string) => ResolvedViewEntry | null = () => null,
): ClaimedTurnContext {
  const reg = resolveRegistry(registry, raw.registryJson);
  const parsed = parseSignalTarget(signal.target);
  const specs = resolveTurnSpecs(signal, parsed, reg);
  const preStateJson = raw.cell !== null && raw.cell.deleted_at === null ? raw.cell.json_state : null;
  return {
    cellMode: cellModeOf(specs.activeCell?.concurrency),
    ...cellContextFields(specs, raw, preStateJson),
    ...collectTopologyMaps(reg),
    signalTaint: signal.taint,
    signalScopeKey: signal.scope_key,
    ...permitContextFields(raw),
    corrTurnCount: raw.corrTurnCount,
    maxAttempts: limits.max_attempts,
    wireBytesCeiling: limits.max_call_egress_bytes,
    preStateStatus: statusOfJson(preStateJson),
    ...turnRoutingFields({ signal, parsed, specs, pre: parsePrecondition(signal.precondition_json), reg, resolveViewDef, preStateJson }),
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
    payload: parseSignalPayloadRefCore(signal.payload_ref),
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
  if (!ok)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `illegal transition ${preStatus ?? "none"} -> ${nextStatus}`,
      culprit: "cell",
    });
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

const assertRightForEffect = (e: Effect, required_rights: readonly string[], selfCellId: string, selfPartitionKey: string): void => {
  let req: string | null = null;
  if (e.kind === "Send") {
    if (isSelfTarget(e.target, selfCellId, selfPartitionKey)) return;
    req = deriveRequiredRightCore(e.target);
  } else if (e.kind === "Io") req = `io:${e.resource_id}.${e.op}`;
  if (req !== null && !matchPermitRightCore(required_rights, req)) {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `cell missing declared right ${req}`, culprit: "cell" });
  }
};

export function assertSignalEffectsAllowedCore(
  effects: readonly Effect[],
  cellMode: CellMode,
  required_rights: readonly string[],
  selfCellId: string,
  selfPartitionKey: string,
): void {
  let mutates = 0;
  for (const e of effects) {
    if (e.kind === "Mutate") {
      if (cellMode === "stateless")
        throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "stateless cell cannot mutate state", culprit: "cell" });
      mutates += 1;
      if (mutates > 1)
        throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "at most one Mutate effect per turn", culprit: "cell" });
      continue;
    }
    assertRightForEffect(e, required_rights, selfCellId, selfPartitionKey);
  }
}

export function preTurnPolicyInputCore(ctx: ClaimedTurnContext, signal: SignalRow, nowMs: number): PreTurnPolicyInput {
  return {
    permitRevoked: ctx.permitRevoked,
    rootRevoked: ctx.rootRevoked,
    permitExpiresAt: ctx.permitExpiresAt,
    permitPausedUntil: ctx.permitPausedUntil,
    permitBudget: ctx.permitBudget,
    rootBudget: ctx.rootBudget,
    continuation: signal.causation_id !== null && signal.permit_id !== signal.root_id,
    permitScopeKey: ctx.permitScopeKey,
    scopeKey: signal.scope_key,
    required_right: ctx.inboundRequireRight,
    permitRights: ctx.permitRights,
    taint: ctx.signalTaint,
    require_clean: ctx.require_clean,
    target: signal.target,
    cellQuarantined: ctx.cellQuarantined,
    expected_epoch: ctx.expected_epoch,
    liveEpoch: ctx.liveEpoch,
    fenceViewId: ctx.fence?.view_id,
    nowMs,
  };
}

export function assertPreTurnPermitCore(ctx: ClaimedTurnContext, signal: SignalRow, nowMs: number): void {
  assertPreTurnPolicyCore(preTurnPolicyInputCore(ctx, signal, nowMs), "permit");
}

export function extractEffectOutputChecksCore(
  effects: readonly Effect[],
  state_schema: SchemaNode | null,
  outbound_schemas: Readonly<Record<string, SchemaNode>>,
  io_request_schemas: Readonly<Record<string, SchemaNode>> = {},
): readonly { readonly schema: SchemaNode; readonly value: JcsValue; readonly label: string }[] {
  return effects.flatMap((e) => {
    if (e.kind === "Mutate" && e.mode === "set" && state_schema !== null)
      return [{ schema: state_schema, value: e.next_state, label: "mutate.state" }];
    if (e.kind === "Send") {
      const p = parseSignalTarget(e.target);
      const schema = outbound_schemas[e.target] ?? (p.kind === "cell" ? outbound_schemas[`${p.cellId}.${p.msgName}`] : undefined);
      if (schema !== undefined) return [{ schema, value: e.payload, label: `send.${e.target}` }];
    }
    if (e.kind === "Io") {
      const schema = io_request_schemas[`${e.resource_id}.${e.op}`];
      if (schema === undefined)
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `io.${e.resource_id}.${e.op}: unknown io operation`,
          culprit: "cell",
        });
      return [{ schema, value: e.request, label: `io.${e.resource_id}.${e.op}` }];
    }
    return [];
  });
}

const redactEffect = (e: Effect, ctx: ClaimedTurnContext): Effect => {
  if (e.kind === "Mutate" && e.mode === "set" && ctx.state_schema !== null) {
    return { kind: "Mutate", mode: "set", next_state: redactSecrets(e.next_state, ctx.state_schema) };
  }
  if (e.kind === "Send") {
    const p = parseSignalTarget(e.target);
    const schema = ctx.outbound_schemas[e.target] ?? (p.kind === "cell" ? ctx.outbound_schemas[`${p.cellId}.${p.msgName}`] : undefined);
    return schema !== undefined ? { ...e, payload: redactSecrets(e.payload, schema) } : e;
  }
  if (e.kind === "Io") {
    const schema = ctx.io_request_schemas[`${e.resource_id}.${e.op}`];
    return schema !== undefined ? { ...e, request: redactSecrets(e.request, schema) } : e;
  }
  return e;
};

export function redactTurnEffectsCore(effects: readonly Effect[], ctx: ClaimedTurnContext): readonly Effect[] {
  return effects.map((e) => redactEffect(e, ctx));
}

export function extractFaultInfoCore(err: CapcliDomainError | Error | null | undefined): FaultInfo {
  if (err instanceof CapcliDomainError) {
    return { code: err.diagnostic.code, culprit: err.diagnostic.culprit, reason: err.diagnostic.remedy, domainError: err };
  }
  return { code: DiagCode.E_WORKER_CRASH, culprit: "cell", reason: err instanceof Error ? err.message : String(err), domainError: null };
}

export function assertAllSettledCore<T>(settled: readonly PromiseSettledResult<T>[], label: string): void {
  const reasons: readonly (Error | object | string | number | boolean | null | undefined)[] = settled
    .filter((r): r is PromiseRejectedResult => r.status === "rejected")
    .map((r): Error | object | string | number | boolean | null | undefined => r.reason);
  if (reasons.length === 1) throw reasons[0];
  if (reasons.length > 1) throw new AggregateError(reasons, `${reasons.length} ${label} failures`);
}

export function resolveDryRunMessageMetaCore(
  registry: EngineRegistry | null,
  target: string,
): { readonly schema: SchemaNode; readonly cell_schema_ver: number; readonly msgName: string } {
  const p = parseSignalTarget(target);
  if (p.kind !== "cell")
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `unknown dry-run target ${target}`, culprit: "caller" });
  const cell = registry?.cells[p.cellId];
  const msg = cell?.messages[p.msgName];
  if (cell === undefined || msg === undefined)
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `unknown dry-run target ${target}`, culprit: "caller" });
  return { schema: msg.schema, cell_schema_ver: cell.schema_ver, msgName: p.msgName };
}

export function buildSyntheticDryRunSignalCore(input: SimulateTurnInput, cell_schema_ver: number, nowMs: number): SignalRow {
  const pre =
    input.expected_epoch !== undefined || input.view_fence !== undefined
      ? canonicalizeJcs({
          ...(input.expected_epoch !== undefined ? { expected_epoch: input.expected_epoch } : {}),
          ...(input.view_fence !== undefined ? { view_fence: input.view_fence } : {}),
        })
      : null;
  return {
    id: "dry_run",
    target: input.target,
    target_cell: null,
    partition_key: null,
    payload_ref: canonicalizeJcs(input.payload),
    permit_id: input.permit_id,
    root_id: input.permit_id,
    scope_key: input.scope_key,
    corr_id: "dry_run",
    causation_id: null,
    cancel_key: null,
    deliver_at: nowMs,
    idempotency_key: "dry_run",
    priority: "WORK",
    schema_ver: cell_schema_ver,
    precondition_json: pre,
    taint: input.taint,
    attempts: 1,
    leased_until: null,
    status: "leased",
    audit_meta_json: null,
  };
}

export function buildDryRunTurnContextCore(input: {
  readonly signal: SignalRow;
  readonly registry: EngineRegistry | null;
  readonly raw: RawTurnRows;
  readonly pre_state_override: JcsValue | null | undefined;
  readonly limits: { readonly max_attempts: number; readonly max_call_egress_bytes: number };
  readonly resolveViewDef?: (viewId: string) => ResolvedViewEntry | null | undefined;
}): ClaimedTurnContext {
  const { signal, registry, raw, pre_state_override: preStateOverride, limits, resolveViewDef = () => null } = input;
  const base = buildClaimedTurnContextCore(signal, registry, raw, limits, (viewId) => resolveViewDef(viewId) ?? null);
  if (preStateOverride === undefined) return base;
  const preStateJson = preStateOverride === null ? null : canonicalizeJcs(preStateOverride);
  return { ...base, preStateJson, preStateStatus: statusOfJson(preStateJson) };
}

interface DryRunDenyInput {
  readonly input: SimulateTurnInput;
  readonly adm: AdmissionContext;
  readonly turnCtx: ClaimedTurnContext;
  readonly signal: SignalRow;
  readonly rawCell: CellRow | null;
  readonly fenceMatch: boolean;
  readonly nowMs: number;
}

export const evaluateDryRunWouldDenyCore = (deny: DryRunDenyInput): readonly DiagnosticCode[] => {
  const policyInput = {
    ...preTurnPolicyInputCore(deny.turnCtx, deny.signal, deny.nowMs),
    permitScopeKey: deny.adm.permitScopeKey,
    scopeKey: deny.input.scope_key,
    required_right: deny.adm.required_right,
    taint: deny.input.taint,
    target: deny.input.target,
    cellQuarantined: deny.rawCell?.status === "quarantined",
    expected_epoch: deny.input.expected_epoch,
    fenceViewId: deny.input.view_fence?.view_id,
    fenceMatch: deny.fenceMatch,
  };
  const codes = [
    ...collectPreTurnDenialsCore(policyInput, "permit").map((d) => d.code),
    ...fenceDenialsCore(policyInput).flatMap((d) => (d === null ? [] : [d.code])),
  ];
  return [...new Set(codes)];
};
