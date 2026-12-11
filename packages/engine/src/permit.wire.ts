import type { VaultRef } from "@capcli/protocol";
import type { AuthenticatedPermit, PermitAuthContext, PermitGrantInput, PermitGrantResult, PermitSummary } from "./driver.types";
import {
  assertVaultRefsResolvedCore,
  authenticatePermitCore,
  grantPermitCore,
  inspectPermitCore,
  listPermitsCore,
  matchPermitRightCore,
  narrowScopeKeyCore,
  penalizePermitCore,
  revokePermitCore,
} from "./permit.core";
import type { EngineStoreHandle } from "./store.types";

export function authenticatePermit(_store: EngineStoreHandle, ctx: PermitAuthContext): AuthenticatedPermit {
  return authenticatePermitCore(ctx);
}

export function grantPermit(_store: EngineStoreHandle, input: PermitGrantInput): PermitGrantResult {
  narrowScopeKeyCore(input.scope_key);
  return grantPermitCore(input);
}

export function revokePermit(_store: EngineStoreHandle, permitId: string): boolean {
  return revokePermitCore(permitId);
}

export function listPermits(_store: EngineStoreHandle, scopeKey?: string): readonly PermitSummary[] {
  return listPermitsCore(scopeKey);
}

export function inspectPermit(_store: EngineStoreHandle, permitId: string): PermitSummary | null {
  return inspectPermitCore(permitId);
}

export function penalizePermit(_store: EngineStoreHandle, permitId: string, penaltyUnits: number, pausedUntil: number | null): void {
  penalizePermitCore(permitId, penaltyUnits, pausedUntil);
}

export function authorizeRight(grantedRights: readonly string[], requiredRight: string): boolean {
  return matchPermitRightCore(grantedRights, requiredRight);
}

export function resolveVaultSecrets(vaultRefs: readonly VaultRef[]): Readonly<Record<string, string>> {
  return assertVaultRefsResolvedCore(vaultRefs);
}
