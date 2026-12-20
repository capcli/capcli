import type {
  AuthenticatedPermit,
  EngineStoreHandle,
  JcsObject,
  MirrorConfig,
  MirrorLease,
  PermitAuthContext,
  PermitGrantInput,
  PermitGrantResult,
  PermitSummary,
  Principal,
  RegistryJson,
  RuntimeEnv,
  VaultRef,
} from "@capcli/protocol";
import { sha256HexAdapter as sha256Hex } from "./crypto.adapter";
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
import { readActiveCells } from "./sqlite-meta.wire";
import {
  grantPermitFromGrantorRow,
  insertPermit,
  inspectPermitRow,
  listPermitsRows,
  readPermitByHash,
  revokePermitRow,
} from "./sqlite-permits.wire";
import { resolveVaultSecrets as resolveVaultSecretsWire, writeVaultSecret } from "./vault.wire";

export function authenticatePermit(store: EngineStoreHandle, ctx: PermitAuthContext, nowMs: number = nowMsAdapter()): AuthenticatedPermit {
  const hash = ctx.bearerToken !== undefined && ctx.bearerToken.length > 0 ? sha256Hex(ctx.bearerToken) : "";
  const row = hash.length > 0 ? readPermitByHash(store, hash) : null;
  return assertActivePermitCore(row, ctx, nowMs);
}

export function narrowScopeKey(permitScope: string, requestedScope?: string): string {
  return narrowScopeKeyCore(permitScope, requestedScope);
}

function buildGrantRecord(input: PermitGrantInput): {
  readonly row: Parameters<typeof insertPermit>[1];
  readonly result: PermitGrantResult;
} {
  const scopedKey = narrowScopeKeyCore(input.scope_key);
  const permitId = `perm_${newUuidAdapter().replaceAll("-", "").slice(0, 12)}`;
  const rawToken = `cap_${newUuidAdapter().replaceAll("-", "")}`;
  return buildNewPermitRecordCore(input, scopedKey, permitId, rawToken, sha256Hex(rawToken));
}

export function grantPermit(store: EngineStoreHandle, input: PermitGrantInput): PermitGrantResult {
  const built = buildGrantRecord(input);
  return insertPermit(store, built.row, built.result);
}

export function grantPermitFromGrantor(store: EngineStoreHandle, grantorPermitId: string, input: PermitGrantInput): PermitGrantResult {
  const built = buildGrantRecord(input);
  return grantPermitFromGrantorRow(store, grantorPermitId, built);
}

export async function revokePermit(
  store: EngineStoreHandle,
  permitId: string,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
): Promise<boolean> {
  const revoked = revokePermitRow(store, permitId, nowMsAdapter());
  if (revoked && mirror !== undefined) await refreshMirrorHeartbeat(mirror.config, mirror.lease);
  return revoked;
}

export function listPermits(store: EngineStoreHandle, scopeKey?: string): readonly PermitSummary[] {
  return listPermitsRows(store, scopeKey);
}

export function inspectPermit(store: EngineStoreHandle, permitId: string): PermitSummary | null {
  return inspectPermitRow(store, permitId);
}

export function authorizeRight(grantedRights: readonly string[], requiredRight: string): boolean {
  return matchPermitRightCore(grantedRights, requiredRight);
}

export function assertAgentIntent(principal: Principal, env: RuntimeEnv, intent: string | undefined, requireInNonDev = true): void {
  assertAgentIntentCore(principal, env, intent, requireInNonDev);
}

export function resolveVaultSecrets(vaultRefs: readonly VaultRef[], stateDir: string): Readonly<Record<string, string>> {
  return resolveVaultSecretsWire(vaultRefs, stateDir);
}

export function setVaultSecret(stateDir: string, vaultRef: VaultRef, secretValue: string): void {
  writeVaultSecret(stateDir, vaultRef, secretValue);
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
  return findMatchingApprovalGateCore(readActiveCells(store, scopeKey), gateId, registry, note);
}
