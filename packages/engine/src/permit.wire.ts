import type {
  AuthenticatedPermit,
  JcsObject,
  RegistryJson,
  EngineStoreHandle,
  MirrorConfig,
  MirrorLease,
  PermitAuthContext,
  PermitGrantInput,
  PermitGrantResult,
  PermitSummary,
  Principal,
  RuntimeEnv,
  VaultRef,
} from "@capcli/protocol";
import { sha256Hex } from "@capcli/sdk";
import { refreshMirrorHeartbeat } from "./mirror.wire";
import {
  assertActivePermitCore,
  assertAgentIntentCore,
  buildNewPermitRecordCore,
  findMatchingApprovalGateCore,
  matchPermitRightCore,
  narrowScopeKeyCore,
} from "./permit.core";
import { newUuidAdapter, nowMsAdapter } from "./runtime.adapter";
import {
  grantPermitFromGrantorAdapter,
  insertPermitAdapter,
  inspectPermitAdapter,
  listPermitsAdapter,
  readActiveCellsAdapter,
  readPermitByHashAdapter,
  revokePermitAdapter,
} from "./sqlite-governance.adapter";
import { resolveVaultSecretsAdapter, writeVaultSecretAdapter } from "./vault.adapter";

export function authenticatePermit(store: EngineStoreHandle, ctx: PermitAuthContext, nowMs: number = nowMsAdapter()): AuthenticatedPermit {
  const hash = ctx.bearerToken !== undefined && ctx.bearerToken.length > 0 ? sha256Hex(ctx.bearerToken) : "";
  const row = hash.length > 0 ? readPermitByHashAdapter(store, hash) : null;
  return assertActivePermitCore(row, ctx, nowMs);
}

export function narrowScopeKey(permitScope: string, requestedScope?: string): string {
  return narrowScopeKeyCore(permitScope, requestedScope);
}

function buildGrantRecord(input: PermitGrantInput): { readonly row: Parameters<typeof insertPermitAdapter>[1]; readonly result: PermitGrantResult } {
  const scopedKey = narrowScopeKeyCore(input.scope_key);
  const permitId = `perm_${newUuidAdapter().replaceAll("-", "").slice(0, 12)}`;
  const rawToken = `cap_${newUuidAdapter().replaceAll("-", "")}`;
  return buildNewPermitRecordCore(input, scopedKey, permitId, rawToken, sha256Hex(rawToken));
}

export function grantPermit(store: EngineStoreHandle, input: PermitGrantInput): PermitGrantResult {
  const built = buildGrantRecord(input);
  return insertPermitAdapter(store, built.row, built.result);
}

/** Section 3C: atomically debit a non-root grantor's turn_budget inside one IMMEDIATE txn. */
export function grantPermitFromGrantor(store: EngineStoreHandle, grantorPermitId: string, input: PermitGrantInput, nowMs: number): PermitGrantResult {
  void nowMs;
  const built = buildGrantRecord(input);
  return grantPermitFromGrantorAdapter(store, grantorPermitId, built);
}

export async function revokePermit(
  store: EngineStoreHandle,
  permitId: string,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
): Promise<boolean> {
  const revoked = revokePermitAdapter(store, permitId, nowMsAdapter());
  if (revoked && mirror !== undefined) await refreshMirrorHeartbeat(mirror.config, mirror.lease);
  return revoked;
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

export function assertAgentIntent(principal: Principal, env: RuntimeEnv, intent: string | undefined, requireInNonDev = true): void {
  assertAgentIntentCore(principal, env, intent, requireInNonDev);
}

export function resolveVaultSecrets(vaultRefs: readonly VaultRef[], stateDir: string): Readonly<Record<string, string>> {
  return resolveVaultSecretsAdapter(vaultRefs, stateDir);
}

export function setVaultSecret(stateDir: string, vaultRef: VaultRef, secretValue: string): void {
  writeVaultSecretAdapter(stateDir, vaultRef, secretValue);
}

export function findApprovalGate(
  store: EngineStoreHandle,
  scopeKey: string,
  gateId: string,
  registry: RegistryJson | null,
  note?: string,
): {
  readonly target: string;
  readonly payload: JcsObject;
  readonly expectedEpoch: number;
  readonly scopeKey: string;
  readonly requireRight: string;
} | null {
  return findMatchingApprovalGateCore(readActiveCellsAdapter(store, scopeKey), gateId, registry, note);
}

