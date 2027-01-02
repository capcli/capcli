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
  leakConfidenceOfErrorCore,
  leakKindOfErrorCore,
  matchPermitRightCore,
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
import {
  STATE_STATUS_FIELD,
  ioResResolverOf,
  parsePrecondition,
  resourceVaultRefsOf,
  stateStatusOf,
  statusOfJson,
} from "./dispatch.core.js";
import type {
  AdmissionContext,
  ClaimedPrefetchRequest,
  ClaimedTurnContext,
  FaultInfo,
  PreTurnPolicyInput,
  TurnRows,
} from "./engine.types.js";
import { parseRightsJsonCore } from "./permit.wire.js";
import { resolveRegistry } from "./registry.core.js";
import type { CellRow, SignalRow } from "./store-rows.types.js";

const parseSignalPayloadRefCore = (ref: string): JcsValue => {
  try {
    return parseJcs(ref);
  } catch {
    return ref;
  }
};

const collectTopologyMaps = (reg: RegistryJson | null) => {
  const outbound_schemas: Record<string, SchemaNode> = {};
  const io_request_schemas: Record<string, SchemaNode> = {};
  const topic_subscribers: Record<string, string[]> = {};
  const partitioned_by_cell: Record<string, string> = {};
  const cell_schema_vers: Record<string, number> = {};
  for (const [cid, entry] of objectEntries(reg?.cells ?? {})) {
    cell_schema_vers[cid] = entry.schema_ver;
    if (entry.concurrency.mode === "partitioned") partitioned_by_cell[cid] = entry.concurrency.partition_by;
    for (const [m, spec] of objectEntries(entry.messages)) outbound_schemas[`${cid}.${m}`] = spec.schema;
    for (const [topic, sub] of objectEntries(entry.subscribes)) {
      topic_subscribers[topic] = [...(topic_subscribers[topic] ?? []), cid];
      outbound_schemas[topic] = outbound_schemas[topic] ?? sub.schema;
    }
  }
  for (const [rid, res] of objectEntries(reg?.resources ?? {})) {
    for (const [op, spec] of objectEntries(res.operations)) io_request_schemas[`${rid}.${op}`] = spec.req;
  }
  return { outbound_schemas, io_request_schemas, topic_subscribers, partitioned_by_cell, cell_schema_vers };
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
  const active_cell = parsed.kind === "topic" ? subCell : cell;
  const msg_spec = parsed.kind === "cell" ? cell?.messages[parsed.msg_name] : undefined;
  const sub_spec = parsed.kind === "topic" ? subCell?.subscribes[signal.target] : undefined;
  return { cell, active_cell, msg_spec, sub_spec };
};

interface TurnSpecs {
  readonly cell: RegistryCellEntry | undefined;
  readonly active_cell: RegistryCellEntry | undefined;
  readonly msg_spec: CellMessageManifest | undefined;
  readonly sub_spec: CellSubscribeManifest | undefined;
}

const prefetchBindingsOf = (specs: TurnSpecs): readonly (readonly [string, PrefetchBindingSpec])[] => [
  ...objectEntries(specs.active_cell?.prefetch ?? {}),
  ...(specs.msg_spec !== undefined ? objectEntries(specs.msg_spec.prefetch ?? {}) : []),
];

type TurnLimits = Pick<SystemLimits, "max_attempts" | "max_call_egress_bytes">;

export function buildClaimedTurnContextCore(
  signal: SignalRow,
  registry: RegistryJson | null,
  raw: TurnRows,
  limits: TurnLimits,
  resolveViewDef: (viewId: string) => ResolvedViewSpec | null = () => null,
): ClaimedTurnContext {
  const reg = resolveRegistry(registry, raw.registry_json);
  const parsed = parseSignalTarget(signal.target);
  const specs = resolveTurnSpecs(signal, parsed, reg);
  const pre_state_json = raw.cell !== null && raw.cell.deleted_at === null ? raw.cell.json_state : null;
  const topology = collectTopologyMaps(reg);
  const cellTrans = parsed.kind === "cell" ? specs.cell?.transitions[parsed.msg_name] : undefined;
  const activeCellId = parsed.kind === "topic" ? (signal.target_cell ?? "") : cellTypeOf(parsed);
  const cellFields = resolveModuleFieldsCore(reg, "cells", activeCellId);
  const pre = parsePrecondition(signal.precondition_json);
  return {
    cell_type: activeCellId,
    cell_mode: cellModeOf(specs.active_cell?.concurrency),
    partition_key: partitionKeyOf(parsed, specs.active_cell?.concurrency, parseSignalPayloadRefCore(signal.payload_ref)),
    quarantined: raw.cell?.status === "quarantined",
    cell_taint: raw.cell?.taint ?? "clean",
    last_ts: raw.cell?.last_ts ?? 0,
    pre_state_json,
    pre_state_status: statusOfJson(pre_state_json),
    allowed_transitions: cellTrans ?? specs.msg_spec?.transitions ?? specs.sub_spec?.transitions ?? [],
    cell_module: cellFields.module,
    cell_visibility: cellFields.visibility,
    permit_scope_key: raw.permit?.scope_key ?? "",
    permit_rights: raw.permit !== null ? parseRightsJsonCore(raw.permit.rights_json) : [],
    permit_revoked: raw.permit === null || raw.permit.revoked_at !== null,
    permit_paused_until: raw.permit?.paused_until ?? null,
    permit_budget: raw.permit?.turn_budget ?? 0,
    permit_expires_at: raw.permit?.expires_at ?? null,
    root_revoked: raw.root_permit !== null && raw.root_permit.revoked_at !== null,
    root_budget: raw.root_permit !== null ? raw.root_permit.turn_budget : (raw.permit?.turn_budget ?? 0),
    corr_turn_count: raw.corr_turn_count,
    turn_budget_ceiling: specs.active_cell?.turn_budget_ceiling ?? null,
    max_attempts: limits.max_attempts,
    wire_bytes_ceiling: limits.max_call_egress_bytes,
    fence_spec: pre?.view_fence ?? null,
    live_epoch: raw.live_epoch ?? raw.cell?.state_epoch ?? 0,
    expected_epoch: pre?.expected_epoch,
    state_schema: specs.active_cell?.state_schema ?? null,
    input_schema: specs.msg_spec?.schema ?? specs.sub_spec?.schema ?? null,
    outbound_schemas: topology.outbound_schemas,
    io_request_schemas: topology.io_request_schemas,
    required_rights: specs.active_cell?.required_rights ?? [],
    require_clean: specs.msg_spec?.require_clean ?? specs.sub_spec?.require_clean ?? false,
    inbound_require_right: specs.msg_spec?.require_right,
    signal_taint: signal.taint,
    signal_scope_key: signal.scope_key,
    prefetch_defs: collectPrefetchDefs(
      reg,
      prefetchBindingsOf(specs),
      resolveViewDef,
      parseSignalPayloadRefCore(signal.payload_ref),
      pre_state_json !== null ? parseJcs(pre_state_json) : null,
      cellFields.module,
    ),
    topic_subscribers: topology.topic_subscribers,
    partitioned_by_cell: topology.partitioned_by_cell,
    cell_schema_vers: topology.cell_schema_vers,
    vault_refs: resourceVaultRefsOf(reg, signal.target),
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
    state: ctx.pre_state_json !== null ? parseJcs(ctx.pre_state_json) : null,
    message: messageOfTarget(signal.target),
    payload: parseSignalPayloadRefCore(signal.payload_ref),
    prefetched_views: prefetchedViews,
    ctx: {
      ts: nowMs,
      scope_key: signal.scope_key,
      taint: ctx.signal_taint,
      corr_id: signal.corr_id,
      epoch: ctx.live_epoch,
      partition_key: ctx.partition_key,
      permit_id: signal.permit_id,
      signal_id: signal.id,
    },
  };
}

const assertStateStatusFieldDeclaredCore = (ctx: ClaimedTurnContext): void => {
  if (ctx.allowed_transitions.length === 0 || ctx.state_schema === null) return;
  const schema = ctx.state_schema;
  if (schema.kind === "object" && !Object.hasOwn(schema.properties, STATE_STATUS_FIELD))
    failCore(
      DiagCode.E_CONTRACT_VIOLATION,
      `cell ${ctx.cell_type} declares transitions but its state schema has no ${STATE_STATUS_FIELD} field`,
      "cell",
    );
};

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
    if (e?.kind === "Mutate" && e.mode === "set") {
      const status = stateStatusOf(e.next_state);
      if (status !== null) return status;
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

const assertRightForEffect = (e: Effect, required_rights: readonly string[], selfCellId: string, selfPartitionKey: string): void => {
  let req: string | null = null;
  if (e.kind === "Send") {
    if (isSelfTarget(e.target, selfCellId, selfPartitionKey)) return;
    req = deriveRequiredRightCore(e.target);
  } else if (e.kind === "Io") req = `io:${e.resource_id}.${e.op}`;
  if (req !== null && !matchPermitRightCore(required_rights, req)) {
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
  topic_subscribers: Readonly<Record<string, readonly string[]>>,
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
        for (const subscriberId of topic_subscribers[e.target] ?? []) {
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
  cell_mode: CellMode,
  required_rights: readonly string[],
  selfCellId: string,
  selfPartitionKey: string,
): void {
  let mutates = 0;
  for (const e of effects) {
    if (e.kind === "Mutate") {
      if (cell_mode === "stateless") failCore(DiagCode.E_CONTRACT_VIOLATION, "stateless cell cannot mutate state", "cell");
      mutates += 1;
      if (mutates > 1) failCore(DiagCode.E_CONTRACT_VIOLATION, "at most one Mutate effect per turn", "cell");
      continue;
    }
    assertRightForEffect(e, required_rights, selfCellId, selfPartitionKey);
  }
}

function preTurnPolicyInputCore(ctx: ClaimedTurnContext, signal: SignalRow, nowMs: number): PreTurnPolicyInput {
  return {
    permit_revoked: ctx.permit_revoked,
    root_revoked: ctx.root_revoked,
    permit_expires_at: ctx.permit_expires_at,
    permit_paused_until: ctx.permit_paused_until,
    permit_budget: ctx.permit_budget,
    root_budget: ctx.root_budget,
    continuation: signal.causation_id !== null && signal.permit_id !== signal.root_id,
    permit_scope_key: ctx.permit_scope_key,
    scope_key: signal.scope_key,
    required_right: ctx.inbound_require_right,
    permit_rights: ctx.permit_rights,
    taint: ctx.signal_taint,
    require_clean: ctx.require_clean,
    target: signal.target,
    cell_quarantined: ctx.quarantined,
    expected_epoch: ctx.expected_epoch,
    live_epoch: ctx.live_epoch,
    fence_view_id: ctx.fence_spec?.view_id,
    nowMs,
    target_module: ctx.cell_module,
    target_visibility: ctx.cell_visibility,
    caller_module: ctx.caller_module,
  };
}

export function assertPreTurnPermitCore(ctx: ClaimedTurnContext, signal: SignalRow, nowMs: number): void {
  assertPreTurnPolicyCore(preTurnPolicyInputCore(ctx, signal, nowMs), "permit");
}

function extractEffectOutputChecksCore(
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
      const schema = outbound_schemas[e.target] ?? (p.kind === "cell" ? outbound_schemas[`${p.cell_id}.${p.msg_name}`] : undefined);
      if (schema !== undefined) return [{ schema, value: e.payload, label: `send.${e.target}` }];
    }
    if (e.kind === "Io") {
      const schema = io_request_schemas[`${e.resource_id}.${e.op}`];
      if (schema === undefined) failCore(DiagCode.E_CONTRACT_VIOLATION, `io.${e.resource_id}.${e.op}: unknown io operation`, "cell");
      return [{ schema, value: e.request, label: `io.${e.resource_id}.${e.op}` }];
    }
    return [];
  });
}

export function extractFaultInfoCore(err: CapcliDomainError | Error | null | undefined): FaultInfo {
  if (err instanceof CapcliDomainError) {
    return {
      code: err.diagnostic.code,
      culprit: err.diagnostic.culprit,
      reason: err.diagnostic.remedy,
      domain_error: err,
      leak_confidence: leakConfidenceOfErrorCore(err),
      leak_kind: leakKindOfErrorCore(err),
    };
  }
  return {
    code: DiagCode.E_WORKER_CRASH,
    culprit: "cell",
    reason: errorMessageOfCore(err),
    domain_error: null,
    leak_confidence: null,
    leak_kind: null,
  };
}

export function validateTurnOutputEffects(
  turn_ctx: ClaimedTurnContext,
  output: TurnOutputEnvelope,
  registry: RegistryJson | null,
): string | null {
  assertEffectsModuleTargetsCore(output.effects, registry, turn_ctx.cell_module, turn_ctx.topic_subscribers);
  assertSignalEffectsAllowedCore(output.effects, turn_ctx.cell_mode, turn_ctx.required_rights, turn_ctx.cell_type, turn_ctx.partition_key);
  for (const check of extractEffectOutputChecksCore(
    output.effects,
    turn_ctx.state_schema,
    turn_ctx.outbound_schemas,
    turn_ctx.io_request_schemas,
  )) {
    const errors = validateSchemaNode(check.schema, check.value, ioResResolverOf(registry));
    if (errors.length > 0) failCore(DiagCode.E_CONTRACT_VIOLATION, `${check.label}: ${errors[0] ?? "schema mismatch"}`, "cell");
  }
  const nextStatus = extractMutatedStatusCore(output.effects);
  assertStateStatusFieldDeclaredCore(turn_ctx);
  validateDeclaredTransitionsCore(turn_ctx.pre_state_status, nextStatus, turn_ctx.allowed_transitions);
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
  const pre_state_json = preStateOverride === null ? null : canonicalizeJcs(preStateOverride);
  return { ...base, pre_state_json, pre_state_status: statusOfJson(pre_state_json) };
}

interface DryRunDenyInput {
  readonly input: SimulateTurnInput;
  readonly adm: AdmissionContext;
  readonly turn_ctx: ClaimedTurnContext;
  readonly signal: SignalRow;
  readonly rawCell: CellRow | null;
  readonly actualViewFenceSha256: string | null;
  readonly nowMs: number;
}

export const evaluateDryRunWouldDenyCore = (deny: DryRunDenyInput): readonly DiagnosticCode[] => {
  const policyInput = {
    ...preTurnPolicyInputCore(deny.turn_ctx, deny.signal, deny.nowMs),
    permit_scope_key: deny.adm.permit_scope_key,
    scope_key: deny.input.scope_key,
    required_right: deny.adm.required_right,
    taint: deny.input.taint,
    target: deny.input.target,
    cell_quarantined: deny.rawCell?.status === "quarantined",
    target_module: deny.adm.target_module,
    target_visibility: deny.adm.target_visibility,
    caller_module: deny.adm.caller_module,
  };
  const fenceDenials = [
    evaluateAdmissionFenceCore({
      kind: "epoch",
      expected_epoch: deny.input.expected_epoch,
      live_epoch: deny.turn_ctx.live_epoch,
      target_key: deny.input.target,
      fence_cols: [],
    }),
    evaluateAdmissionFenceCore({
      kind: "view",
      view_fence: deny.input.view_fence ?? null,
      actual_result_sha256: deny.actualViewFenceSha256,
    }),
  ];
  const codes = [
    ...collectPreTurnDenialsCore(policyInput, "permit").map((d) => d.code),
    ...fenceDenials.flatMap((d) => (d === null ? [] : [d.code])),
  ];
  return [...new Set(codes)];
};
