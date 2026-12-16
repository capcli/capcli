import { type AuthenticatedPermit, type PermitAuthContext, type Taint, UnimplementedError, createCapcliError } from "@capcli/protocol";
import type { PermitRow } from "./store.types";

export function matchPermitRightCore(_grantedRights: readonly string[], _requiredRight: string): boolean {
  throw new UnimplementedError("permit.matchRight");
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
