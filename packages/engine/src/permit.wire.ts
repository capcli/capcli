import type {
  AuthenticatedPermit,
  EngineStoreHandle,
  JcsObject,
  MirrorConfig,
  MirrorLease,
  PermitAuthContext,
  PermitGrantInput,
  PermitGrantResult,
  Principal,
  RegistryJson,
  RuntimeEnv,
} from "@capcli/protocol";
import { nowMs as readNowMs } from "@capcli/runtime";
import { sha256Hex } from "@capcli/runtime";
import { newTraceId } from "@capcli/runtime";
import { refreshMirrorHeartbeat } from "./mirror.wire.js";
import {
  assertActivePermitCore,
  assertAgentIntentCore,
  buildNewPermitRecordCore,
  findMatchingApprovalGateCore,
  narrowScopeKey,
} from "./permit.core.js";
import { readActiveCells } from "./sqlite-cells.wire.js";
import { grantPermitFromGrantorRow, insertPermit, readPermitByHash, revokePermitRow } from "./sqlite-permits.wire.js";

export function authenticatePermit(store: EngineStoreHandle, ctx: PermitAuthContext, nowMs: number = readNowMs()): AuthenticatedPermit {
  const hash = ctx.bearerToken !== undefined && ctx.bearerToken.length > 0 ? sha256Hex(ctx.bearerToken) : "";
  const row = hash.length > 0 ? readPermitByHash(store, hash) : null;
  return assertActivePermitCore(row, ctx, nowMs);
}

function buildGrantRecord(input: PermitGrantInput): {
  readonly row: Parameters<typeof insertPermit>[1];
  readonly result: PermitGrantResult;
} {
  const scopedKey = narrowScopeKey(input.scope_key);
  const permitId = `perm_${newTraceId().replaceAll("-", "").slice(0, 12)}`;
  const rawToken = `cap_${newTraceId().replaceAll("-", "")}`;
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
  const revoked = revokePermitRow(store, permitId, readNowMs());
  if (revoked && mirror !== undefined) await refreshMirrorHeartbeat(mirror.config, mirror.lease);
  return revoked;
}

export function assertAgentIntent(principal: Principal, env: RuntimeEnv, intent: string | undefined, requireInNonDev = true): void {
  assertAgentIntentCore(principal, env, intent, requireInNonDev);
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
  readonly expected_epoch: number;
  readonly scope_key: string;
  readonly require_right: string;
} | null {
  return findMatchingApprovalGateCore(readActiveCells(store, scopeKey), gateId, registry, note);
}
