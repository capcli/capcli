import type { RegistryJson } from "@capcli/protocol";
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
  type ResolvedViewSpec,
  type SchemaNode,
  type SimulateTurnInput,
  type SystemLimits,
  type TransitionPair,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type TurnViewData,
  canonicalizeJcs,
  cellModeOf,
  cellTypeOf,
  createCapcliError,
  deriveRequiredRightCore,
  errorMessageOfCore,
  fromEntries,
  getDotPath,
  isJcsObject,
  messageOfTarget,
  objectEntries,
  parseJcs,
  parseSignalTarget,
  resolvePartition,
  validateSchemaNode,
} from "@capcli/protocol";
import { assertPreTurnPolicyCore, collectPreTurnDenialsCore, fenceDenialsCore } from "./dispatch-admit.core.js";
import { ioResResolverOf, parsePrecondition, resourceVaultRefsOf, statusOfJson } from "./dispatch-shared.core.js";
import type {
  AdmissionContext,
  ClaimedPrefetchRequest,
  ClaimedTurnContext,
  FaultInfo,
  PreTurnPolicyInput,
  RawTurnRows,
} from "./driver.types.js";
import { matchPermitRightCore, parseRightsJsonCore } from "./permit.core.js";
import { resolveRegistry } from "./registry.core.js";
import { redactSecrets } from "./schema-redact.core.js";
import type { CellRow, SignalRow } from "./store.types.js";

const parseSignalPayloadRefCore = (ref: string): JcsValue => {
  try {
    return parseJcs(ref);
  } catch {
    return ref;
  }
};

const collectTopologyMaps = (reg: RegistryJson | null) => {
  const outboundSchemas: Record<string, SchemaNode> = {};
  const ioRequestSchemas: Record<string, SchemaNode> = {};
  const topicSubscribers: Record<string, string[]> = {};
  const partitionedByCell: Record<string, string> = {};
  const cellSchemaVers: Record<string, number> = {};
  for (const [cid, entry] of objectEntries(reg?.cells ?? {})) {
    cellSchemaVers[cid] = entry.schema_ver;
    if (entry.concurrency.mode === "partitioned") partitionedByCell[cid] = entry.concurrency.partition_by;
    for (const [m, spec] of objectEntries(entry.messages)) outboundSchemas[`${cid}.${m}`] = spec.schema;
    for (const [topic, sub] of objectEntries(entry.subscribes)) {
      topicSubscribers[topic] = [...(topicSubscribers[topic] ?? []), cid];
      outboundSchemas[topic] = outboundSchemas[topic] ?? sub.schema;
    }
  }
  for (const [rid, res] of objectEntries(reg?.resources ?? {})) {
    for (const [op, spec] of objectEntries(res.operations)) ioRequestSchemas[`${rid}.${op}`] = spec.req;
  }
  return { outboundSchemas, ioRequestSchemas, topicSubscribers, partitionedByCell, cellSchemaVers };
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
  resolveViewDef: (viewId: string) => ResolvedViewSpec | null,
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

const resolveTurnSpecs = (signal: SignalRow, parsed: ReturnType<typeof parseSignalTarget>, reg: RegistryJson | null) => {
  const cell = parsed.kind === "cell" ? reg?.cells[parsed.cellId] : undefined;
  const subCell = parsed.kind === "topic" && signal.target_cell !== null ? reg?.cells[signal.target_cell] : undefined;
  const activeCell = parsed.kind === "topic" ? subCell : cell;
  const msgSpec = parsed.kind === "cell" ? cell?.messages[parsed.msgName] : undefined;
  const subSpec = parsed.kind === "topic" ? subCell?.subscribes[signal.target] : undefined;
  return { cell, activeCell, msgSpec, subSpec };
};

type TurnSpecs = ReturnType<typeof resolveTurnSpecs>;

const cellContextFields = (specs: TurnSpecs, raw: RawTurnRows, preStateJson: string | null) => ({
  requiredRights: specs.activeCell?.required_rights ?? [],
  requireClean: specs.msgSpec?.require_clean ?? specs.subSpec?.require_clean ?? false,
  inboundRequireRight: specs.msgSpec?.require_right,
  cellQuarantined: raw.cell?.status === "quarantined",
  cellTaint: raw.cell?.taint ?? "clean",
  cellLastTs: raw.cell?.last_ts ?? 0,
  preStateJson,
  stateSchema: specs.activeCell?.state_schema ?? null,
  inputSchema: specs.msgSpec?.schema ?? specs.subSpec?.schema ?? null,
  turnBudgetCeiling: specs.activeCell?.turn_budget_ceiling ?? null,
  liveEpoch: raw.liveEpoch ?? raw.cell?.state_epoch ?? 0,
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
  readonly reg: RegistryJson | null;
  readonly resolveViewDef: (viewId: string) => ResolvedViewSpec | null;
  readonly preStateJson: string | null;
}) => {
  const { signal, parsed, specs, pre, reg, resolveViewDef, preStateJson } = input;
  const cellTrans = parsed.kind === "cell" ? specs.cell?.transitions[parsed.msgName] : undefined;
  return {
    cellType: parsed.kind === "topic" ? (signal.target_cell ?? "") : cellTypeOf(parsed),
    partitionKey:
      resolvePartition(
        {
          parsed,
          concurrency: specs.activeCell?.concurrency,
          payload: specs.activeCell?.concurrency?.mode === "partitioned" ? parseSignalPayloadRefCore(signal.payload_ref) : undefined,
        },
        "turn",
      ).partition_key ?? "",
    fence: pre?.view_fence ?? null,
    expectedEpoch: pre?.expected_epoch,
    allowedTransitions: cellTrans ?? specs.msgSpec?.transitions ?? specs.subSpec?.transitions ?? [],
    prefetchDefs: collectPrefetchDefs(
      prefetchBindingsOf(specs),
      resolveViewDef,
      parseSignalPayloadRefCore(signal.payload_ref),
      preStateJson !== null ? parseJcs(preStateJson) : null,
    ),
    vaultRefs: resourceVaultRefsOf(reg, signal.target),
  };
};

export function buildClaimedTurnContextCore(
  signal: SignalRow,
  registry: RegistryJson | null,
  raw: RawTurnRows,
  limits: Pick<SystemLimits, "max_attempts" | "max_call_egress_bytes">,
  resolveViewDef: (viewId: string) => ResolvedViewSpec | null = () => null,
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

function validateDeclaredTransitionsCore(preStatus: string | null, nextStatus: string | null, allowed: readonly TransitionPair[]): void {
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

function extractMutatedStatusCore(effects: readonly Effect[]): string | null {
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
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `cell missing declared right ${req}`, culprit: "cell" });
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
      if (cellMode === "stateless")
        throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "stateless cell cannot mutate state", culprit: "cell" });
      mutates += 1;
      if (mutates > 1)
        throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "at most one Mutate effect per turn", culprit: "cell" });
      continue;
    }
    assertRightForEffect(e, requiredRights, selfCellId, selfPartitionKey);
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
    requiredRight: ctx.inboundRequireRight,
    permitRights: ctx.permitRights,
    taint: ctx.signalTaint,
    requireClean: ctx.requireClean,
    target: signal.target,
    cellQuarantined: ctx.cellQuarantined,
    expectedEpoch: ctx.expectedEpoch,
    liveEpoch: ctx.liveEpoch,
    fenceViewId: ctx.fence?.view_id,
    nowMs,
  };
}

export function assertPreTurnPermitCore(ctx: ClaimedTurnContext, signal: SignalRow, nowMs: number): void {
  assertPreTurnPolicyCore(preTurnPolicyInputCore(ctx, signal, nowMs), "permit");
}

function extractEffectOutputChecksCore(
  effects: readonly Effect[],
  stateSchema: SchemaNode | null,
  outboundSchemas: Readonly<Record<string, SchemaNode>>,
  ioRequestSchemas: Readonly<Record<string, SchemaNode>> = {},
): readonly { readonly schema: SchemaNode; readonly value: JcsValue; readonly label: string }[] {
  return effects.flatMap((e) => {
    if (e.kind === "Mutate" && e.mode === "set" && stateSchema !== null)
      return [{ schema: stateSchema, value: e.next_state, label: "mutate.state" }];
    if (e.kind === "Send") {
      const p = parseSignalTarget(e.target);
      const schema = outboundSchemas[e.target] ?? (p.kind === "cell" ? outboundSchemas[`${p.cellId}.${p.msgName}`] : undefined);
      if (schema !== undefined) return [{ schema, value: e.payload, label: `send.${e.target}` }];
    }
    if (e.kind === "Io") {
      const schema = ioRequestSchemas[`${e.resource_id}.${e.op}`];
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

export function extractFaultInfoCore(err: CapcliDomainError | Error | null | undefined): FaultInfo {
  if (err instanceof CapcliDomainError) {
    return { code: err.diagnostic.code, culprit: err.diagnostic.culprit, reason: err.diagnostic.remedy, domainError: err };
  }
  return { code: DiagCode.E_WORKER_CRASH, culprit: "cell", reason: errorMessageOfCore(err), domainError: null };
}

export function validateTurnOutputEffects(
  turnCtx: ClaimedTurnContext,
  output: TurnOutputEnvelope,
  registry: RegistryJson | null,
): string | null {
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

export function resolveDryRunMessageMetaCore(
  registry: RegistryJson | null,
  target: string,
): { readonly schema: SchemaNode; readonly cellSchemaVer: number; readonly msgName: string } {
  const p = parseSignalTarget(target);
  if (p.kind !== "cell")
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `unknown dry-run target ${target}`, culprit: "caller" });
  const cell = registry?.cells[p.cellId];
  const msg = cell?.messages[p.msgName];
  if (cell === undefined || msg === undefined)
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `unknown dry-run target ${target}`, culprit: "caller" });
  return { schema: msg.schema, cellSchemaVer: cell.schema_ver, msgName: p.msgName };
}

export function buildSyntheticDryRunSignalCore(input: SimulateTurnInput, cellSchemaVer: number, nowMs: number): SignalRow {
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
    schema_ver: cellSchemaVer,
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
  readonly registry: RegistryJson | null;
  readonly raw: RawTurnRows;
  readonly preStateOverride: JcsValue | null | undefined;
  readonly limits: Pick<SystemLimits, "max_attempts" | "max_call_egress_bytes">;
  readonly resolveViewDef?: (viewId: string) => ResolvedViewSpec | null | undefined;
}): ClaimedTurnContext {
  const { signal, registry, raw, preStateOverride, limits, resolveViewDef = () => null } = input;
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
    requiredRight: deny.adm.requiredRight,
    taint: deny.input.taint,
    target: deny.input.target,
    cellQuarantined: deny.rawCell?.status === "quarantined",
    expectedEpoch: deny.input.expected_epoch,
    fenceViewId: deny.input.view_fence?.view_id,
    fenceMatch: deny.fenceMatch,
  };
  const codes = [
    ...collectPreTurnDenialsCore(policyInput, "permit").map((d) => d.code),
    ...fenceDenialsCore(policyInput).flatMap((d) => (d === null ? [] : [d.code])),
  ];
  return [...new Set(codes)];
};
