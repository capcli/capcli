import {
  DiagCode,
  type JcsObject,
  type JcsValue,
  type ParsedSignalTarget,
  type PrefetchBindingSpec,
  type PrefetchParamBinding,
  type SchemaNode,
  type ViewDefinition,
  cellModeOf,
  cellTypeOf,
  createCapcliError,
  fromEntries,
  getDotPath,
  objectEntries,
  parseJcs,
  parseSignalTarget,
  resolveTargetPartition,
} from "@capcli/protocol";
import { parsePrecondition, resolveRegistry, resourceVaultRefsOf, statusOfJson } from "./dispatch-target.core.js";
import type { ClaimedPrefetchRequest, ClaimedTurnContext, RawTurnRows } from "./driver.types.js";
import type { EngineRegistry } from "./driver.types.js";
import { parseRightsJsonCore } from "./permit.core.js";
import type { SignalRow } from "./store.types.js";

export const parseSignalPayloadRefCore = (ref: string): JcsValue => {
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
  for (const [cid, entry] of objectEntries(reg?.cells ?? {})) {
    cellSchemaVers[cid] = entry.schemaVer;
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
  resolveViewDef: (viewId: string) => ViewDefinition | null,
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

const resolveTurnSpecs = (signal: SignalRow, parsed: ParsedSignalTarget, reg: EngineRegistry | null) => {
  const cell = parsed.kind === "cell" ? reg?.cells[parsed.cellId] : undefined;
  const subCell = parsed.kind === "topic" && signal.target_cell !== null ? reg?.cells[signal.target_cell] : undefined;
  const activeCell = parsed.kind === "topic" ? subCell : cell;
  const msgSpec = parsed.kind === "cell" ? cell?.messages[parsed.msgName] : undefined;
  const subSpec = parsed.kind === "topic" ? subCell?.subscribes[signal.target] : undefined;
  return { cell, activeCell, msgSpec, subSpec };
};

type TurnSpecs = ReturnType<typeof resolveTurnSpecs>;

const cellContextFields = (specs: TurnSpecs, raw: RawTurnRows, preStateJson: string | null) => ({
  requiredRights: specs.activeCell?.requiredRights ?? [],
  requireClean: specs.msgSpec?.requireClean ?? specs.subSpec?.requireClean ?? false,
  inboundRequireRight: specs.msgSpec?.requireRight,
  cellQuarantined: raw.cell?.status === "quarantined",
  cellTaint: raw.cell?.taint ?? "clean",
  cellLastTs: raw.cell?.last_ts ?? 0,
  preStateJson,
  stateSchema: specs.activeCell?.stateSchema ?? null,
  inputSchema: specs.msgSpec?.schema ?? specs.subSpec?.schema ?? null,
  turnBudgetCeiling: specs.activeCell?.turnBudgetCeiling ?? null,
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

const turnRoutingFields = (input: {
  readonly signal: SignalRow;
  readonly parsed: ParsedSignalTarget;
  readonly specs: TurnSpecs;
  readonly pre: ReturnType<typeof parsePrecondition>;
  readonly reg: EngineRegistry | null;
  readonly resolveViewDef: (viewId: string) => ViewDefinition | null;
  readonly preStateJson: string | null;
}) => {
  const { signal, parsed, specs, pre, reg, resolveViewDef, preStateJson } = input;
  const bindings = [
    ...objectEntries(specs.activeCell?.prefetch ?? {}),
    ...(specs.msgSpec !== undefined ? objectEntries(specs.msgSpec.prefetch) : []),
  ];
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
    expectedEpoch: pre?.expected_epoch,
    allowedTransitions: cellTrans ?? specs.msgSpec?.transitions ?? specs.subSpec?.transitions ?? [],
    prefetchDefs: collectPrefetchDefs(
      bindings,
      resolveViewDef,
      parseSignalPayloadRefCore(signal.payload_ref),
      preStateJson !== null ? parseJcs(preStateJson) : null,
    ),
    vaultRefs: resourceVaultRefsOf(reg, signal.target),
  };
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
