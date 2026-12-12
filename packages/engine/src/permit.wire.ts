import type { VaultRef } from "@capcli/protocol";
import type { AuthenticatedPermit, PermitAuthContext, PermitGrantInput, PermitGrantResult, PermitSummary } from "./driver.types";
import { nowMsAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
import { assertActivePermitCore, hashPermitTokenCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
import {
  insertPermitAdapter,
  inspectPermitAdapter,
  listPermitsAdapter,
  penalizePermitAdapter,
  readPermitByHashAdapter,
  revokePermitAdapter,
} from "./sqlite-store.adapter";
import type { EngineStoreHandle } from "./store.types";

export function authenticatePermit(store: EngineStoreHandle, ctx: PermitAuthContext): AuthenticatedPermit {
  const hash = ctx.bearerToken !== undefined ? hashPermitTokenCore(ctx.bearerToken) : "";
  const row = hash.length > 0 ? readPermitByHashAdapter(store, hash) : null;
  return assertActivePermitCore(row, ctx, nowMsAdapter());
}

export function grantPermit(store: EngineStoreHandle, input: PermitGrantInput): PermitGrantResult {
  const scopedKey = narrowScopeKeyCore(input.scope_key);
  return insertPermitAdapter(store, input, scopedKey);
}

export function revokePermit(store: EngineStoreHandle, permitId: string): boolean {
  return revokePermitAdapter(store, permitId);
}

export function listPermits(store: EngineStoreHandle, scopeKey?: string): readonly PermitSummary[] {
  return listPermitsAdapter(store, scopeKey);
}

export function inspectPermit(store: EngineStoreHandle, permitId: string): PermitSummary | null {
  return inspectPermitAdapter(store, permitId);
}

export function penalizePermit(store: EngineStoreHandle, permitId: string, penaltyUnits: number, pausedUntil: number | null): void {
  penalizePermitAdapter(store, permitId, penaltyUnits, pausedUntil);
}

export function authorizeRight(grantedRights: readonly string[], requiredRight: string): boolean {
  return matchPermitRightCore(grantedRights, requiredRight);
}

export function resolveVaultSecrets(vaultRefs: readonly VaultRef[]): Readonly<Record<string, string>> {
  return resolveVaultSecretsAdapter(vaultRefs);
}
