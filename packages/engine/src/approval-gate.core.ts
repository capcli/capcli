import type { CellMessageManifest, JcsObject, JcsValue, RegistryCellEntry, RegistryJson } from "@capcli/protocol";
import { fromEntries, isJcsObject, objectEntries, parseJcs } from "@capcli/protocol";
import type { ApprovalGateCandidateFact } from "./driver.types.js";
import type { CellRow } from "./store.types.js";

const isApprovalGateMatch = (cell: CellRow, state: JcsObject, gateId: string): boolean => {
  const gate = state["approval_gate"];
  return (
    gateId === `${cell.cell_type}:${cell.partition_key}` ||
    gateId === cell.partition_key ||
    state["gate_id"] === gateId ||
    (isJcsObject(gate) && gate["gate_id"] === gateId)
  );
};

const approvalFactForMessage = (input: {
  readonly cell: CellRow;
  readonly state: JcsObject;
  readonly gateId: string;
  readonly entry: RegistryCellEntry;
  readonly partBy: string | null;
  readonly msgName: string;
  readonly msgSpec: CellMessageManifest;
  readonly note?: string | undefined;
}): ApprovalGateCandidateFact => {
  const { cell, state, gateId, entry, partBy, msgName, msgSpec, note } = input;
  const candidates: Record<string, JcsValue> = {
    gate_id: gateId,
    decision: "approve",
    ...(partBy !== null ? { [partBy]: cell.partition_key } : {}),
    ...(note !== undefined ? { note } : {}),
  };
  const schema = msgSpec.schema;
  const payload =
    schema.kind === "object" ? fromEntries(objectEntries(candidates).filter(([k]) => Object.hasOwn(schema.properties, k))) : candidates;
  return {
    target: `${cell.cell_type}:${cell.partition_key}.${msgName}`,
    payload,
    expectedEpoch: cell.state_epoch,
    scopeKey: cell.scope_key,
    requireRight: msgSpec.require_right ?? `emit:${cell.cell_type}.${msgName}`,
    messageName: msgName,
    messageSpec: msgSpec,
    transitions: entry.transitions[msgName] ?? msgSpec.transitions ?? [],
    stateStatus: typeof state["status"] === "string" ? state["status"] : null,
  };
};

const approvalFactsForCell = (
  cell: CellRow,
  gateId: string,
  registry: RegistryJson,
  note?: string,
): readonly ApprovalGateCandidateFact[] => {
  if (cell.deleted_at !== null || cell.status !== "active") return [];
  const state = parseJcs(cell.json_state);
  if (!isJcsObject(state) || !isApprovalGateMatch(cell, state, gateId)) return [];
  const entry = registry.cells[cell.cell_type];
  if (entry === undefined) return [];
  const partBy = entry.concurrency.mode === "partitioned" ? entry.concurrency.partition_by : null;
  return objectEntries(entry.messages).map(([msgName, msgSpec]) =>
    approvalFactForMessage({ cell, state, gateId, entry, partBy, msgName, msgSpec, note }),
  );
};

export function findApprovalGateCandidatesCore(
  cells: readonly CellRow[],
  gateId: string,
  registry: RegistryJson | null,
  note?: string,
): readonly ApprovalGateCandidateFact[] {
  if (registry === null) return [];
  return cells.flatMap((cell) => approvalFactsForCell(cell, gateId, registry, note));
}
