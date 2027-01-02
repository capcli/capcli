import {
  type CellMessageManifest,
  DiagCode,
  type DiagnosticCode,
  type JcsObject,
  type JcsValue,
  type OutboxAuthorizeResponse,
  type RegistryCellEntry,
  type RegistryJson,
  fromEntries,
  isJcsObject,
  objectEntries,
  parseJcs,
} from "@capcli/protocol";
import { readActiveCells } from "./cell.wire.js";
import { stateStatusOf } from "./dispatch.core.js";
import type { ApprovalGateCandidateFact, EngineStore } from "./engine.types.js";
import { permitLivenessDenialsCore } from "./permit.wire.js";
import type { CellRow } from "./store-rows.types.js";
import { assertMirrorNotFenced, withStoreDb } from "./store.wire.js";

export function findApprovalGateCandidates(
  store: EngineStore,
  scope_key: string,
  gateId: string,
  registry: RegistryJson | null,
  note?: string,
): readonly ApprovalGateCandidateFact[] {
  return findApprovalGateCandidatesCore(readActiveCells(store, scope_key), gateId, registry, note);
}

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
  readonly msg_name: string;
  readonly msg_spec: CellMessageManifest;
  readonly note?: string | undefined;
}): ApprovalGateCandidateFact => {
  const { cell, state, gateId, entry, partBy, msg_name, msg_spec, note } = input;
  const candidates: Record<string, JcsValue> = {
    gate_id: gateId,
    decision: "approve",
    ...(partBy !== null ? { [partBy]: cell.partition_key } : {}),
    ...(note !== undefined ? { note } : {}),
  };
  const schema = msg_spec.schema;
  const payload =
    schema.kind === "object" ? fromEntries(objectEntries(candidates).filter(([k]) => Object.hasOwn(schema.properties, k))) : candidates;
  return {
    target: `${cell.cell_type}:${cell.partition_key}.${msg_name}`,
    payload,
    expected_epoch: cell.state_epoch,
    scope_key: cell.scope_key,
    require_right: msg_spec.require_right ?? `emit:${cell.cell_type}.${msg_name}`,
    message_name: msg_name,
    message_spec: msg_spec,
    transitions: entry.transitions[msg_name] ?? msg_spec.transitions ?? [],
    state_status: stateStatusOf(state),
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
  return objectEntries(entry.messages).map(([msg_name, msg_spec]) =>
    approvalFactForMessage({ cell, state, gateId, entry, partBy, msg_name, msg_spec, note }),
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

interface OutboxAuthorizeRow {
  readonly status: string;
  readonly resource_id: string;
  readonly leased_until: number | null;
  readonly leaf_id: string | null;
  readonly leaf_revoked_at: number | null;
  readonly leaf_paused_until: number | null;
  readonly leaf_expires_at: number | null;
  readonly root_id: string | null;
  readonly root_revoked_at: number | null;
  readonly root_paused_until: number | null;
  readonly root_expires_at: number | null;
}

const outboxAuthorizeDenial = (row: OutboxAuthorizeRow, nowMs: number): DiagnosticCode | null => {
  if (row.status !== "in_flight") return DiagCode.E_CONTRACT_VIOLATION;
  if (row.leased_until === null || row.leased_until <= nowMs) return DiagCode.E_LEASE_RECLAIMED;
  const leaf = permitLivenessDenialsCore({
    revoked: row.leaf_id === null || row.leaf_revoked_at !== null,
    expiresAt: row.leaf_expires_at,
    pausedUntil: row.leaf_paused_until,
    budget: null,
    nowMs,
  });
  const root = permitLivenessDenialsCore({
    revoked: row.root_id === null || row.root_revoked_at !== null,
    expiresAt: row.root_expires_at,
    pausedUntil: row.root_paused_until,
    budget: null,
    nowMs,
  });
  const codes = new Set([...leaf, ...root].map((d) => d.code));
  for (const code of [DiagCode.E_PERMIT_REVOKED, DiagCode.E_PERMIT_INVALID, DiagCode.E_THRASH_COOLDOWN]) {
    if (codes.has(code)) return code;
  }
  return null;
};

export function authorizeOutbox(
  store: EngineStore,
  ioId: string,
  nowMs: number,
): OutboxAuthorizeResponse & { readonly resource_id: string | null } {
  assertMirrorNotFenced(store);
  return withStoreDb(store, "ro", (db) => {
    const row = db.get<OutboxAuthorizeRow>(
      `SELECT o.status AS status, o.resource_id AS resource_id, o.leased_until AS leased_until,
              leaf.id AS leaf_id, leaf.revoked_at AS leaf_revoked_at, leaf.paused_until AS leaf_paused_until,
              leaf.expires_at AS leaf_expires_at,
              root.id AS root_id, root.revoked_at AS root_revoked_at, root.paused_until AS root_paused_until,
              root.expires_at AS root_expires_at
       FROM io_outbox o
       LEFT JOIN permits leaf ON leaf.id = o.permit_id
       LEFT JOIN permits root ON root.id = leaf.root_id
       WHERE o.id = ? LIMIT 1`,
      [ioId],
    );
    if (row === null) return { authorized: false, error_code: DiagCode.E_CONTRACT_VIOLATION, resource_id: null };
    const denied = outboxAuthorizeDenial(row, nowMs);
    if (denied !== null) return { authorized: false, error_code: denied, resource_id: row.resource_id };
    return { authorized: true, resource_id: row.resource_id };
  });
}
