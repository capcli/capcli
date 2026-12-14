import type {
  AuthenticatedPermit,
  EngineStoreHandle,
  PermitAuthContext,
  PermitGrantInput,
  PermitGrantResult,
  PermitSummary,
  VaultRef,
} from "@capcli/protocol";
import { sha256Hex } from "@capcli/sdk";
import { nowMsAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
import { assertActivePermitCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
import {
  insertPermitAdapter,
  inspectPermitAdapter,
  listPermitsAdapter,
  readPermitByHashAdapter,
  revokePermitAdapter,
} from "./sqlite-store.adapter";

export function authenticatePermit(store: EngineStoreHandle, ctx: PermitAuthContext, nowMs: number = nowMsAdapter()): AuthenticatedPermit {
  const hash = ctx.bearerToken !== undefined && ctx.bearerToken.length > 0 ? sha256Hex(ctx.bearerToken) : "";
  const row = hash.length > 0 ? readPermitByHashAdapter(store, hash) : null;
  return assertActivePermitCore(row, ctx, nowMs);
}

export function narrowScopeKey(permitScope: string, requestedScope?: string): string {
  return narrowScopeKeyCore(permitScope, requestedScope);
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

export function authorizeRight(grantedRights: readonly string[], requiredRight: string): boolean {
  return matchPermitRightCore(grantedRights, requiredRight);
}

export function resolveVaultSecrets(vaultRefs: readonly VaultRef[]): Readonly<Record<string, string>> {
  return resolveVaultSecretsAdapter(vaultRefs);
}
