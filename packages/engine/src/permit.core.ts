import {
  type AuthenticatedPermit,
  type CellMessageManifest,
  DiagCode,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type PermitAuthContext,
  type PermitGrantInput,
  type PermitGrantResult,
  type Principal,
  type RuntimeEnv,
  type Taint,
  canonicalizeJcs,
  createCapcliError,
  fromEntries,
  isArrayOf,
  isJcsObject,
  objectEntries,
  parseJcs,
} from "@capcli/protocol";
import type { ApprovalGateCandidateFact } from "./driver.types.js";
import type { EngineRegistry, EngineRegistryCell } from "./registry.types.js";
import type { CellRow, PermitRow } from "./store.types.js";

export function parseRightsJsonCore(rightsJson: string): readonly string[] {
  const parsed = parseJcs(rightsJson);
  if (!isArrayOf(parsed) || !parsed.every((r): r is string => typeof r === "string")) {
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt permit rights_json", culprit: "engine" });
  }
  return parsed;
}

/**
 * Kernel IPC rights in the single grant grammar: `view:journal` (changefeed),
 * `view:<provider>.<view>` (external/SQL view query), `outbox:claim:<resource>`
 * (io-server claim), `bundle:swap` (governance cutover). Wildcards follow the
 * same `:*` / `.*` prefix rule as cell rights; exact grants never widen.
 */
export const isKernelRightCore = (right: string): boolean =>
  right === "view:journal" ||
  right === "bundle:swap" ||
  /^view:[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*$/.test(right) ||
  /^outbox:claim:[a-z][a-z0-9_-]*$/.test(right);

export function matchPermitRightCore(grantedRights: readonly string[], requiredRight: string): boolean {
  for (const granted of grantedRights) {
    if (granted === "*" || granted === requiredRight) return true;
    if ((granted.endsWith(".*") || granted.endsWith(":*")) && requiredRight.startsWith(granted.slice(0, -1))) return true;
  }
  return false;
}

export function assertAgentIntentCore(principal: Principal, env: RuntimeEnv, intent: string | undefined, requireInNonDev = true): void {
  if (principal !== "agent") return;
  if (env === "dev" || (env !== "prod" && !requireInNonDev)) return;
  if (intent === undefined || intent.length === 0 || intent.length > FROZEN_LIMITS.MAX_INTENT_CHARS) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `agent operation requires --intent <= ${FROZEN_LIMITS.MAX_INTENT_CHARS} chars`,
      culprit: "caller",
    });
  }
}

export function narrowScopeKey(permitScope: string, requestedScope?: string): string {
  if (permitScope.length === 0) throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "empty permit scope", culprit: "caller" });
  if (requestedScope === undefined) return permitScope;
  if (requestedScope.length === 0)
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "empty requested scope", culprit: "caller" });
  if (permitScope === "*" || requestedScope === permitScope) return requestedScope;
  throw createCapcliError({
    code: DiagCode.E_SCOPE_DENIED,
    remedy: `scope ${requestedScope} escapes permit scope ${permitScope}`,
    culprit: "caller",
  });
}

export const canSatisfyTaintCore = (signalTaint: Taint, requireClean: boolean): boolean => !requireClean || signalTaint === "clean";

export function assertActivePermitCore(row: PermitRow | null, ctx: PermitAuthContext, nowMs: number): AuthenticatedPermit {
  if (!ctx.bearerToken) throw createCapcliError({ code: DiagCode.E_PERMIT_INVALID, remedy: "missing permit token", culprit: "caller" });
  const active = assertPermitRowActiveCore(row, "permit", nowMs);
  const parsedRights = parseRightsJsonCore(active.rights_json);
  return {
    id: active.id,
    root_id: active.root_id,
    principal: active.principal,
    taint: active.taint,
    scope_key: active.scope_key,
    rights: parsedRights,
    turn_budget: active.turn_budget,
  };
}

export function assertPermitRowActiveCore(row: PermitRow | null, label: string, nowMs: number): PermitRow {
  if (row === null) throw createCapcliError({ code: DiagCode.E_PERMIT_INVALID, remedy: `missing ${label}`, culprit: "caller" });
  if (row.revoked_at !== null) throw createCapcliError({ code: DiagCode.E_PERMIT_REVOKED, remedy: `${label} revoked`, culprit: "caller" });
  if (row.expires_at !== null && row.expires_at <= nowMs)
    throw createCapcliError({ code: DiagCode.E_PERMIT_INVALID, remedy: `${label} expired`, culprit: "caller" });
  if (row.paused_until !== null && row.paused_until > nowMs)
    throw createCapcliError({ code: DiagCode.E_THRASH_COOLDOWN, remedy: `${label} paused`, culprit: "caller" });
  if (row.turn_budget <= 0)
    throw createCapcliError({ code: DiagCode.E_BUDGET_EXHAUSTED, remedy: `${label} budget exhausted`, culprit: "caller" });
  return row;
}

export function buildNewPermitRecordCore(
  input: PermitGrantInput,
  scopedKey: string,
  permitId: string,
  rawToken: string,
  tokenHash: string,
): { readonly row: PermitRow; readonly result: PermitGrantResult } {
  if (!Number.isInteger(input.turn_budget) || input.turn_budget < 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "turn_budget must be non-negative int" });
  if (scopedKey.length === 0) throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "empty scope_key" });
  return {
    row: {
      id: permitId,
      root_id: input.root_id === "root" ? permitId : input.root_id,
      token_hash: tokenHash,
      principal: input.principal,
      taint: input.taint,
      scope_key: scopedKey,
      rights_json: canonicalizeJcs([...input.rights]),
      webhook_resource: input.webhook_resource ?? null,
      turn_budget: input.turn_budget,
      paused_until: null,
      expires_at: input.expires_at ?? null,
      revoked_at: null,
    },
    result: {
      permit_id: permitId,
      token: rawToken,
      root_id: input.root_id === "root" ? permitId : input.root_id,
      principal: input.principal,
      taint: input.taint,
      scope_key: scopedKey,
      turn_budget: input.turn_budget,
    },
  };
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

/**
 * Approval-gate candidate facts: one per (gate-matching active cell, message).
 * Engine does not rank or filter by awaiting-approval status; surface filters
 * stateStatus, ranks with protocol rankApprovalGateMessage, and picks.
 */
const approvalFactForMessage = (input: {
  readonly cell: CellRow;
  readonly state: JcsObject;
  readonly gateId: string;
  readonly entry: EngineRegistryCell;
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
  registry: EngineRegistry,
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
  registry: EngineRegistry | null,
  note?: string,
): readonly ApprovalGateCandidateFact[] {
  if (registry === null) return [];
  return cells.flatMap((cell) => approvalFactsForCell(cell, gateId, registry, note));
}
