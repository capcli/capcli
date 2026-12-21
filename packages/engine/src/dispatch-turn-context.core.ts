import {
  type CellConcurrency,
  type JcsValue,
  type ParsedSignalTarget,
  type PrefetchBindingSpec,
  type SchemaNode,
  type ViewDefinition,
  extractPartitionKeyFromPayload,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import { cellModeOf, cellTypeOf, parsePrecondition, resolveRegistry, resourceVaultRefsOf, statusOfJson } from "./dispatch-admission.core";
import type { ClaimedPrefetchRequest, ClaimedTurnContext, RawTurnRows } from "./driver.types";
import type { EngineRegistry } from "./engine-registry.types";
import { parseRightsJsonCore } from "./permit.core";
import type { SignalRow } from "./store.types";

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
    const p = parseSignalPayloadRefCore(payloadRef);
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

type TurnSpecs = ReturnType<typeof resolveTurnSpecs>;

const cellContextFields = (specs: TurnSpecs, raw: RawTurnRows, preStateJson: string | null) => ({
  requiredRights: specs.activeCell?.requiredRights ?? [],
  requireClean: specs.msgSpec?.requireClean ?? specs.subSpec?.requireClean ?? false,
  inboundRequireRight: specs.msgSpec?.requireRight,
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

const turnRoutingFields = (
  signal: SignalRow,
  parsed: ParsedSignalTarget,
  specs: TurnSpecs,
  pre: ReturnType<typeof parsePrecondition>,
  reg: EngineRegistry | null,
  resolveViewDef: (viewId: string) => ViewDefinition | null,
) => {
  const bindings = [
    ...Object.entries(specs.activeCell?.prefetch ?? {}),
    ...(specs.msgSpec !== undefined ? Object.entries(specs.msgSpec.prefetch) : []),
  ];
  const cellTrans = parsed.kind === "cell" ? specs.cell?.transitions[parsed.msgName] : undefined;
  return {
    cellType: parsed.kind === "topic" ? (signal.target_cell ?? "") : cellTypeOf(parsed),
    partitionKey: resolveTurnPartitionKey(parsed, specs.activeCell?.concurrency, signal.payload_ref),
    fence: pre?.view_fence ?? null,
    expectedEpoch: pre?.expected_epoch,
    allowedTransitions: cellTrans ?? specs.msgSpec?.transitions ?? specs.subSpec?.transitions ?? [],
    prefetchDefs: collectPrefetchDefs(bindings, resolveViewDef),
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
    ...turnRoutingFields(signal, parsed, specs, parsePrecondition(signal.precondition_json), reg, resolveViewDef),
  };
}
