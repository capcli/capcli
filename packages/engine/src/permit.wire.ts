import type { VaultRef } from "@capcli/protocol";
import type { AuthenticatedPermit, PermitAuthContext, PermitGrantInput, PermitGrantResult } from "./driver.types";
import {
  assertVaultRefsResolvedCore,
  authenticatePermitCore,
  grantPermitCore,
  matchPermitRightCore,
  narrowScopeKeyCore,
  revokePermitCore,
} from "./permit.core";
import type { EngineStoreHandle } from "./store.types";

export function authenticatePermit(store: EngineStoreHandle, ctx: PermitAuthContext): AuthenticatedPermit {
  return authenticatePermitCore(store.dbPath, ctx);
}

export function grantPermit(store: EngineStoreHandle, input: PermitGrantInput): PermitGrantResult {
  narrowScopeKeyCore(input.scope_key);
  return grantPermitCore(store.dbPath, input);
}

export function revokePermit(store: EngineStoreHandle, permitId: string): boolean {
  return revokePermitCore(store.dbPath, permitId);
}

export function authorizeRight(grantedRights: readonly string[], requiredRight: string): boolean {
  return matchPermitRightCore(grantedRights, requiredRight);
}

export function resolveVaultSecrets(vaultRefs: readonly VaultRef[]): Readonly<Record<string, string>> {
  return assertVaultRefsResolvedCore(vaultRefs);
}
