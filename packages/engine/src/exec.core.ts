import {
  CapcliDomainError,
  type CellMessageManifest,
  type CellMode,
  type CellSubscribeManifest,
  DiagCode,
  type DiagnosticCode,
  type Effect,
  type JcsObject,
  type JcsValue,
  type ParsedSignalTarget,
  type PrefetchBindingSpec,
  type PrefetchParamBinding,
  type RegistryCellEntry,
  type RegistryJson,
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
  deriveRequiredRightCore,
  errorMessageOfCore,
  failCore,
  fromEntries,
  getDotPath,
  isJcsObject,
  messageOfTarget,
  objectEntries,
  parseJcs,
  parseSignalTarget,
  partitionKeyOf,
  resolveModuleFieldsCore,
  validateSchemaNode,
} from "@capcli/protocol";
import {
  assertFenceViewModuleCore,
  assertPreTurnPolicyCore,
  assertPrivateModuleTargetCore,
  collectPreTurnDenialsCore,
  evaluateAdmissionFenceCore,
  moduleTopicOfCore,
} from "./admit.core.js";
import { ioResResolverOf, parsePrecondition, resourceVaultRefsOf, statusOfJson } from "./dispatch.core.js";
import type {
  AdmissionContext,
  CellRow,
  ClaimedPrefetchRequest,
  ClaimedTurnContext,
  FaultInfo,
  PreTurnPolicyInput,
  SignalRow,
  TurnRows,
} from "./engine.types.js";
import { matchPermitRightCore, parseRightsJsonCore } from "./permit.wire.js";
import { resolveRegistry } from "./registry.core.js";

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
    failCore(
      DiagCode.E_CONTRACT_VIOLATION,
      `prefetch ${slot} param ${key} unbound: ${binding.source}.${binding.path} did not resolve to a scalar`,
      "cell",
    );
  }
  return value;
};

const resolvePrefetchParamsCore = (slot: string, spec: PrefetchBindingSpec, payload: JcsValue, state: JcsValue | null): JcsObject =>
  fromEntries(objectEntries(spec.params ?? {}).map(([key, binding]) => [key, resolvePrefetchParam(slot, key, binding, payload, state)]));

const collectPrefetchDefs = (
  registry: RegistryJson | null,
  bindings: readonly (readonly [string, PrefetchBindingSpec])[],
  resolveViewDef: (viewId: string) => ResolvedViewSpec | null,
  payload: JcsValue,
  state: JcsValue | null,
  caller_module: string | undefined,
): readonly ClaimedPrefetchRequest[] => {
  const out: ClaimedPrefetchRequest[] = [];
  for (const [slot, spec] of bindings) {
    const def = resolveViewDef(spec.view_id);
    if (def !== null) {
      const fields = resolveModuleFieldsCore(registry, "views", spec.view_id);
      assertPrivateModuleTargetCore({
        entity: spec.view_id,
        target_module: fields.module,
        visibility: fields.visibility,
        caller_module,
        culprit: "cell",
      });
      out.push({ slot, def, params: resolvePrefetchParamsCore(slot, spec, payload, state) });
    }
  }
  return out;
};

const resolveTurnSpecs = (signal: SignalRow, parsed: ParsedSignalTarget, reg: RegistryJson | null): TurnSpecs => {
  const cell = parsed.kind === "cell" ? reg?.cells[parsed.cell_id] : undefined;
  const subCell = parsed.kind === "topic" && signal.target_cell !== null ? reg?.cells[signal.target_cell] : undefined;
  const activeCell = parsed.kind === "topic" ? subCell : cell;
  const msgSpec = parsed.kind === "cell" ? cell?.messages[parsed.msg_name] : undefined;
  const subSpec = parsed.kind === "topic" ? subCell?.subscribes[signal.target] : undefined;
  return { cell, activeCell, msgSpec, subSpec };
};

interface TurnSpecs {
  readonly cell: RegistryCellEntry | undefined;
  readonly activeCell: RegistryCellEntry | undefined;
  readonly msgSpec: CellMessageManifest | undefined;
  readonly subSpec: CellSubscribeManifest | undefined;
}

const prefetchBindingsOf = (specs: TurnSpecs): readonly (readonly [string, PrefetchBindingSpec])[] => [
  ...objectEntries(specs.activeCell?.prefetch ?? {}),
  ...(specs.msgSpec !== undefined ? objectEntries(specs.msgSpec.prefetch ?? {}) : []),
];

type TurnLimits = Pick<SystemLimits, "max_attempts" | "max_call_egress_bytes">;

export function buildClaimedTurnContextCore(
  signal: SignalRow,
  registry: RegistryJson | null,
  raw: TurnRows,
  limits: TurnLimits,
  resolveViewDef: (viewId: string) => ResolvedViewSpec | null = () => null,
): ClaimedTurnContext {
  const reg = resolveRegistry(registry, raw.registryJson);
  const parsed = parseSignalTarget(signal.target);
  const specs = resolveTurnSpecs(signal, parsed, reg);
  const preStateJson = raw.cell !== null && raw.cell.deleted_at === null ? raw.cell.json_state : null;
  const topology = collectTopologyMaps(reg);
  const cellTrans = parsed.kind === "cell" ? specs.cell?.transitions[parsed.msg_name] : undefined;
  const activeCellId = parsed.kind === "topic" ? (signal.target_cell ?? "") : cellTypeOf(parsed);
  const cellFields = resolveModuleFieldsCore(reg, "cells", activeCellId);
  const pre = parsePrecondition(signal.precondition_json);
  return {
    cell_type: activeCellId,
    cellMode: cellModeOf(specs.activeCell?.concurrency),
    partition_key: partitionKeyOf(parsed, specs.activeCell?.concurrency, parseSignalPayloadRefCore(signal.payload_ref)),
    quarantined: raw.cell?.status === "quarantined",
    cellTaint: raw.cell?.taint ?? "clean",
    lastTs: raw.cell?.last_ts ?? 0,
    preStateJson,
    preStateStatus: statusOfJson(preStateJson),
    allowedTransitions: cellTrans ?? specs.msgSpec?.transitions ?? specs.subSpec?.transitions ?? [],
    cellModule: cellFields.module,
    cellVisibility: cellFields.visibility,
    permitScopeKey: raw.permit?.scope_key ?? "",
    permitRights: raw.permit !== null ? parseRightsJsonCore(raw.permit.rights_json) : [],
    permitRevoked: raw.permit === null || raw.permit.revoked_at !== null,
    permitPausedUntil: raw.permit?.paused_until ?? null,
    permitBudget: raw.permit?.turn_budget ?? 0,
    permitExpiresAt: raw.permit?.expires_at ?? null,
    rootRevoked: raw.rootPermit !== null && raw.rootPermit.revoked_at !== null,
    rootBudget: raw.rootPermit !== null ? raw.rootPermit.turn_budget : (raw.permit?.turn_budget ?? 0),
    corrTurnCount: raw.corrTurnCount,
    turnBudgetCeiling: specs.activeCell?.turn_budget_ceiling ?? null,
    maxAttempts: limits.max_attempts,
    wireBytesCeiling: limits.max_call_egress_bytes,
    fenceSpec: pre?.view_fence ?? null,
    liveEpoch: raw.liveEpoch ?? raw.cell?.state_epoch ?? 0,
    expected_epoch: pre?.expected_epoch,
    stateSchema: specs.activeCell?.state_schema ?? null,
    inputSchema: specs.msgSpec?.schema ?? specs.subSpec?.schema ?? null,
    outboundSchemas: topology.outboundSchemas,
    ioRequestSchemas: topology.ioRequestSchemas,
    requiredRights: specs.activeCell?.required_rights ?? [],
    requireClean: specs.msgSpec?.require_clean ?? specs.subSpec?.require_clean ?? false,
    inboundRequireRight: specs.msgSpec?.require_right,
    signalTaint: signal.taint,
    signalScopeKey: signal.scope_key,
    prefetchDefs: collectPrefetchDefs(
      reg,
      prefetchBindingsOf(specs),
      resolveViewDef,
      parseSignalPayloadRefCore(signal.payload_ref),
      preStateJson !== null ? parseJcs(preStateJson) : null,
      cellFields.module,
    ),
    topicSubscribers: topology.topicSubscribers,
    partitionedByCell: topology.partitionedByCell,
    cellSchemaVers: topology.cellSchemaVers,
    vaultRefs: resourceVaultRefsOf(reg, signal.target),
    caller_module: raw.caller_module,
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
      partition_key: ctx.partition_key,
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
  if (!ok) failCore(DiagCode.E_CONTRACT_VIOLATION, `illegal transition ${preStatus ?? "none"} -> ${nextStatus}`, "cell");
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
  if (p.kind !== "cell" || p.cell_id !== selfCellId) return false;
  const targetPk = p.partition_key ?? (selfPartitionKey === "_singleton" ? "_singleton" : "");
  return targetPk === selfPartitionKey;
};

const assertRightForEffect = (e: Effect, requiredRights: readonly string[], selfCellId: string, selfPartitionKey: string): void => {
  let req: string | null = null;
  if (e.kind === "Send") {
    if (isSelfTarget(e.target, selfCellId, selfPartitionKey)) return;
    req = deriveRequiredRightCore(e.target);
  } else if (e.kind === "Io") req = `io:${e.resource_id}.${e.op}`;
  if (req !== null && !matchPermitRightCore(requiredRights, req)) {
    failCore(DiagCode.E_CONTRACT_VIOLATION, `cell missing declared right ${req}`, "cell");
  }
};

const assertCellTargetModuleCore = (registry: RegistryJson | null, target: string, caller_module: string | undefined): void => {
  const parsed = parseSignalTarget(target);
  if (parsed.kind === "topic") return;
  const fields =
    parsed.kind === "cell"
      ? resolveModuleFieldsCore(registry, "cells", parsed.cell_id)
      : resolveModuleFieldsCore(registry, "resources", parsed.resource_id);
  assertPrivateModuleTargetCore({
    entity: target,
    target_module: fields.module,
    visibility: fields.visibility,
    caller_module,
    culprit: "cell",
  });
};

export function assertEffectsModuleTargetsCore(
  effects: readonly Effect[],
  registry: RegistryJson | null,
  caller_module: string | undefined,
  topicSubscribers: Readonly<Record<string, readonly string[]>>,
): void {
  for (const e of effects) {
    if (e.kind === "Send") {
      const parsed = parseSignalTarget(e.target);
      if (parsed.kind === "topic") {
        const topicModule = moduleTopicOfCore(e.target);
        assertPrivateModuleTargetCore({
          entity: e.target,
          target_module: topicModule,
          visibility: topicModule !== undefined ? "private" : undefined,
          caller_module,
          culprit: "cell",
        });
        for (const subscriberId of topicSubscribers[e.target] ?? []) {
          if (resolveModuleFieldsCore(registry, "cells", subscriberId).module !== topicModule)
            failCore(
              DiagCode.E_CONTRACT_VIOLATION,
              `topic fan-out ${e.target} crosses module boundary at subscriber ${subscriberId}`,
              "cell",
            );
        }
      } else {
        assertCellTargetModuleCore(registry, e.target, caller_module);
      }
      if (e.reply_to !== undefined && e.reply_to.length > 0) assertCellTargetModuleCore(registry, e.reply_to, caller_module);
      assertFenceViewModuleCore(registry, e.precondition?.view_fence?.view_id, caller_module, "cell");
    } else if (e.kind === "Io") {
      const fields = resolveModuleFieldsCore(registry, "resources", e.resource_id);
      assertPrivateModuleTargetCore({
        entity: `io.${e.resource_id}.${e.op}`,
        target_module: fields.module,
        visibility: fields.visibility,
        caller_module,
        culprit: "cell",
      });
      if (e.reply_to.length > 0) assertCellTargetModuleCore(registry, e.reply_to, caller_module);
    }
  }
}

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
      if (cellMode === "stateless") failCore(DiagCode.E_CONTRACT_VIOLATION, "stateless cell cannot mutate state", "cell");
      mutates += 1;
      if (mutates > 1) failCore(DiagCode.E_CONTRACT_VIOLATION, "at most one Mutate effect per turn", "cell");
      continue;
    }
    assertRightForEffect(e, requiredRights, selfCellId, selfPartitionKey);
  }
}

function preTurnPolicyInputCore(ctx: ClaimedTurnContext, signal: SignalRow, nowMs: number): PreTurnPolicyInput {
  return {
    permitRevoked: ctx.permitRevoked,
    rootRevoked: ctx.rootRevoked,
    permitExpiresAt: ctx.permitExpiresAt,
    permitPausedUntil: ctx.permitPausedUntil,
    permitBudget: ctx.permitBudget,
    rootBudget: ctx.rootBudget,
    continuation: signal.causation_id !== null && signal.permit_id !== signal.root_id,
    permitScopeKey: ctx.permitScopeKey,
    scope_key: signal.scope_key,
    requiredRight: ctx.inboundRequireRight,
    permitRights: ctx.permitRights,
    taint: ctx.signalTaint,
    requireClean: ctx.requireClean,
    target: signal.target,
    cellQuarantined: ctx.quarantined,
    expected_epoch: ctx.expected_epoch,
    liveEpoch: ctx.liveEpoch,
    fenceViewId: ctx.fenceSpec?.view_id,
    nowMs,
    target_module: ctx.cellModule,
    target_visibility: ctx.cellVisibility,
    caller_module: ctx.caller_module,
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
      const schema = outboundSchemas[e.target] ?? (p.kind === "cell" ? outboundSchemas[`${p.cell_id}.${p.msg_name}`] : undefined);
      if (schema !== undefined) return [{ schema, value: e.payload, label: `send.${e.target}` }];
    }
    if (e.kind === "Io") {
      const schema = ioRequestSchemas[`${e.resource_id}.${e.op}`];
      if (schema === undefined) failCore(DiagCode.E_CONTRACT_VIOLATION, `io.${e.resource_id}.${e.op}: unknown io operation`, "cell");
      return [{ schema, value: e.request, label: `io.${e.resource_id}.${e.op}` }];
    }
    return [];
  });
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
  assertEffectsModuleTargetsCore(output.effects, registry, turnCtx.cellModule, turnCtx.topicSubscribers);
  assertSignalEffectsAllowedCore(output.effects, turnCtx.cellMode, turnCtx.requiredRights, turnCtx.cell_type, turnCtx.partition_key);
  for (const check of extractEffectOutputChecksCore(
    output.effects,
    turnCtx.stateSchema,
    turnCtx.outboundSchemas,
    turnCtx.ioRequestSchemas,
  )) {
    const errors = validateSchemaNode(check.schema, check.value, ioResResolverOf(registry));
    if (errors.length > 0) failCore(DiagCode.E_CONTRACT_VIOLATION, `${check.label}: ${errors[0] ?? "schema mismatch"}`, "cell");
  }
  const nextStatus = extractMutatedStatusCore(output.effects);
  validateDeclaredTransitionsCore(turnCtx.preStateStatus, nextStatus, turnCtx.allowedTransitions);
  return nextStatus;
}

export function buildDryRunTurnContextCore(input: {
  readonly signal: SignalRow;
  readonly registry: RegistryJson | null;
  readonly raw: TurnRows;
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
  readonly actualViewFenceSha256: string | null;
  readonly nowMs: number;
}

export const evaluateDryRunWouldDenyCore = (deny: DryRunDenyInput): readonly DiagnosticCode[] => {
  const policyInput = {
    ...preTurnPolicyInputCore(deny.turnCtx, deny.signal, deny.nowMs),
    permitScopeKey: deny.adm.permitScopeKey,
    scope_key: deny.input.scope_key,
    requiredRight: deny.adm.requiredRight,
    taint: deny.input.taint,
    target: deny.input.target,
    cellQuarantined: deny.rawCell?.status === "quarantined",
    target_module: deny.adm.target_module,
    target_visibility: deny.adm.target_visibility,
    caller_module: deny.adm.caller_module,
  };
  const fenceDenials = [
    evaluateAdmissionFenceCore({
      kind: "epoch",
      expected_epoch: deny.input.expected_epoch,
      liveEpoch: deny.turnCtx.liveEpoch,
      targetKey: deny.input.target,
      fenceCols: [],
    }),
    evaluateAdmissionFenceCore({
      kind: "view",
      viewFence: deny.input.view_fence ?? null,
      actualResultSha256: deny.actualViewFenceSha256,
    }),
  ];
  const codes = [
    ...collectPreTurnDenialsCore(policyInput, "permit").map((d) => d.code),
    ...fenceDenials.flatMap((d) => (d === null ? [] : [d.code])),
  ];
  return [...new Set(codes)];
};
