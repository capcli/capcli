import {
  AWAITING_APPROVAL_STATUS,
  type AuthenticatedPermit,
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type PermitAuthContext,
  type PermitGrantInput,
  type PermitGrantResult,
  type Principal,
  type RegistryJson,
  type RuntimeEnv,
  type Taint,
  canonicalizeJcs,
  createCapcliError,
  isJcsObject,
  parseJcs,
} from "@capcli/protocol";
import type { CellRow, PermitRow } from "./store.types";

export function parseRightsJsonCore(rightsJson: string): readonly string[] {
  const parsed = parseJcs(rightsJson);
  if (!Array.isArray(parsed) || !parsed.every((r): r is string => typeof r === "string")) {
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt permit rights_json", "engine");
  }
  return parsed;
}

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
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `agent operation requires --intent <= ${FROZEN_LIMITS.MAX_INTENT_CHARS} chars`,
      "caller",
    );
  }
}

export function narrowScopeKeyCore(permitScope: string, requestedScope?: string): string {
  if (permitScope.length === 0) throw createCapcliError("E_SCOPE_DENIED", "empty permit scope", "caller");
  if (requestedScope === undefined) return permitScope;
  if (requestedScope.length === 0) throw createCapcliError("E_SCOPE_DENIED", "empty requested scope", "caller");
  if (permitScope === "*" || requestedScope === permitScope) return requestedScope;
  throw createCapcliError("E_SCOPE_DENIED", `scope ${requestedScope} escapes permit scope ${permitScope}`, "caller");
}

export const canSatisfyTaintCore = (signalTaint: Taint, requireClean: boolean): boolean => !requireClean || signalTaint === "clean";

export function validateWebhookScopeCore(resolvedScope: string): string {
  if (resolvedScope.length === 0 || resolvedScope === "*") {
    throw createCapcliError("E_CONTRACT_VIOLATION", "webhook scope_key cannot be empty or wildcard", "caller");
  }
  return resolvedScope;
}

export function assertActivePermitCore(row: PermitRow | null, ctx: PermitAuthContext, nowMs: number): AuthenticatedPermit {
  if (!ctx.bearerToken) throw createCapcliError(DIAGNOSTIC_CODE_PERMIT_INVALID, "missing permit token", "caller");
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
  if (row === null) throw createCapcliError(DIAGNOSTIC_CODE_PERMIT_INVALID, `missing ${label}`, "caller");
  if (row.revoked_at !== null) throw createCapcliError("E_PERMIT_REVOKED", `${label} revoked`, "caller");
  if (row.expires_at !== null && row.expires_at <= nowMs)
    throw createCapcliError(DIAGNOSTIC_CODE_PERMIT_INVALID, `${label} expired`, "caller");
  if (row.paused_until !== null && row.paused_until > nowMs) throw createCapcliError("E_THRASH_COOLDOWN", `${label} paused`, "caller");
  if (row.turn_budget <= 0) throw createCapcliError("E_BUDGET_EXHAUSTED", `${label} budget exhausted`, "caller");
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
    throw createCapcliError("E_CONTRACT_VIOLATION", "turn_budget must be non-negative int");
  if (scopedKey.length === 0) throw createCapcliError("E_SCOPE_DENIED", "empty scope_key");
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

interface ApprovalGateCandidate {
  readonly target: string;
  readonly payload: Record<string, JcsValue>;
  readonly expectedEpoch: number;
  readonly scopeKey: string;
  readonly requireRight: string;
}

const buildGateCandidate = (cell: CellRow, registry: RegistryJson, gateId: string, note?: string): ApprovalGateCandidate | null => {
  const entry = registry.cells[cell.cell_type];
  if (entry === undefined) return null;
  const gateRank = ([name, spec]: (typeof entry.messages)[string] extends never
    ? never
    : [string, (typeof entry.messages)[string]]): number => {
    const hasGateId = spec.schema.kind === "object" && Object.hasOwn(spec.schema.properties, "gate_id");
    const fromGate = (entry.transitions[name] ?? spec.transitions ?? []).some(([from]) => from === AWAITING_APPROVAL_STATUS);
    if (name === "approve") return 4;
    if (hasGateId && fromGate) return 3;
    if (hasGateId) return 2;
    if (fromGate) return 1;
    return spec.require_right?.startsWith("approve:") ? 0 : -1;
  };
  const msgHit = Object.entries(entry.messages)
    .map((entryPair) => ({ entryPair, rank: gateRank(entryPair) }))
    .filter(({ rank }) => rank >= 0)
    .sort((a, b) => b.rank - a.rank)[0]?.entryPair;
  if (msgHit === undefined) return null;
  const [msgName, msgSpec] = msgHit;
  const partBy = entry.concurrency.mode === "partitioned" ? entry.concurrency.partition_by : null;
  const candidates: Record<string, JcsValue> = {
    gate_id: gateId,
    decision: "approve",
    ...(partBy !== null ? { [partBy]: cell.partition_key } : {}),
    ...(note !== undefined ? { note } : {}),
  };
  const schema = msgSpec.schema;
  const payload =
    schema.kind === "object"
      ? Object.fromEntries(Object.entries(candidates).filter(([k]) => Object.hasOwn(schema.properties, k)))
      : candidates;
  return {
    target: `${cell.cell_type}:${cell.partition_key}.${msgName}`,
    payload,
    expectedEpoch: cell.state_epoch,
    scopeKey: cell.scope_key,
    requireRight: msgSpec.require_right ?? `emit:${cell.cell_type}.${msgName}`,
  };
};

export function findMatchingApprovalGateCore(
  cells: readonly CellRow[],
  gateId: string,
  registry: RegistryJson | null,
  note?: string,
): ApprovalGateCandidate | null {
  if (registry === null) return null;
  for (const cell of cells) {
    if (cell.deleted_at !== null || cell.status !== "active") continue;
    const state = parseJcs(cell.json_state);
    if (!isJcsObject(state) || state["status"] !== AWAITING_APPROVAL_STATUS || !isApprovalGateMatch(cell, state, gateId)) continue;
    const hit = buildGateCandidate(cell, registry, gateId, note);
    if (hit !== null) return hit;
  }
  return null;
}
