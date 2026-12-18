import {
  type AuthenticatedPermit,
  FROZEN_LIMITS,
  type JcsObject,
  type PermitAuthContext,
  type PermitGrantInput,
  type PermitGrantResult,
  type Principal,
  type RegistryJson,
  type RuntimeEnv,
  type Taint,
  UnimplementedError,
  createCapcliError,
} from "@capcli/protocol";
import type { CellRow, PermitRow } from "./store.types";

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

export function narrowScopeKeyCore(_permitScope: string, _requestedScope?: string): string {
  throw new UnimplementedError("permit.narrowScopeKey");
}

export function canSatisfyTaintCore(_signalTaint: Taint, _requireClean: boolean): boolean {
  throw new UnimplementedError("permit.canSatisfyTaint");
}

export function validateWebhookScopeCore(resolvedScope: string): string {
  if (resolvedScope.length === 0 || resolvedScope === "*") {
    throw createCapcliError("E_CONTRACT_VIOLATION", "webhook scope_key cannot be empty or wildcard", "caller");
  }
  return resolvedScope;
}

export function assertActivePermitCore(_row: PermitRow | null, _ctx: PermitAuthContext, _nowMs: number): AuthenticatedPermit {
  throw new UnimplementedError("permit.assertActive");
}

export function assertWebhookPermitActiveCore(row: PermitRow | null, nowMs: number): PermitRow {
  if (row === null) throw createCapcliError("E_PERMIT_INVALID", "missing webhook permit", "caller");
  if (row.revoked_at !== null) throw createCapcliError("E_PERMIT_REVOKED", "webhook permit revoked", "caller");
  if (row.expires_at !== null && row.expires_at <= nowMs) throw createCapcliError("E_PERMIT_INVALID", "webhook permit expired", "caller");
  if (row.paused_until !== null && row.paused_until > nowMs)
    throw createCapcliError("E_THRASH_COOLDOWN", "webhook permit paused", "caller");
  if (row.turn_budget <= 0) throw createCapcliError("E_BUDGET_EXHAUSTED", "webhook permit budget exhausted", "caller");
  return row;
}

export function buildNewPermitRecordCore(
  _input: PermitGrantInput,
  _scopedKey: string,
  _permitId: string,
  _rawToken: string,
  _tokenHash: string,
): { readonly row: PermitRow; readonly result: PermitGrantResult } {
  throw new UnimplementedError("permit.buildNewRecord");
}

export function findMatchingApprovalGateCore(
  _cells: readonly CellRow[],
  _gateId: string,
  _registry: RegistryJson | null,
  _note?: string,
): {
  readonly target: string;
  readonly payload: JcsObject;
  readonly expectedEpoch: number;
  readonly scopeKey: string;
  readonly requireRight: string;
} | null {
  throw new UnimplementedError("permit.findApprovalGate");
}
