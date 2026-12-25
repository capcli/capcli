import type { AuthenticatedPermit, PermitAuthContext, PermitGrantInput, PermitGrantResult, Principal, RuntimeEnv } from "@capcli/protocol";
import { newTraceId, sha256Hex } from "@capcli/runtime";
import { readActiveCells } from "./cell.repo.js";
import type { ApprovalGateCandidateFact, EngineRegistry, MirrorBinding } from "./driver.types.js";
import { refreshMirrorHeartbeat } from "./mirror.wire.js";
import {
  assertActivePermitCore,
  assertAgentIntentCore,
  buildNewPermitRecordCore,
  findApprovalGateCandidatesCore,
  narrowScopeKey,
} from "./permit.core.js";
import { grantPermitFromGrantorRow, insertPermit, readPermitByHash, revokePermitRow } from "./permit.repo.js";
import type { EngineStore } from "./store.types.js";

export function authenticatePermit(store: EngineStore, ctx: PermitAuthContext, nowMs: number): AuthenticatedPermit {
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

export function grantPermit(store: EngineStore, input: PermitGrantInput): PermitGrantResult {
  const built = buildGrantRecord(input);
  return insertPermit(store, built.row, built.result);
}

export function grantPermitFromGrantor(store: EngineStore, grantorPermitId: string, input: PermitGrantInput): PermitGrantResult {
  const built = buildGrantRecord(input);
  return grantPermitFromGrantorRow(store, grantorPermitId, built);
}

export async function revokePermit(store: EngineStore, permitId: string, nowMs: number, mirror?: MirrorBinding): Promise<boolean> {
  const revoked = revokePermitRow(store, permitId, nowMs);
  if (revoked && mirror !== undefined) await refreshMirrorHeartbeat(mirror.config, mirror.lease, nowMs, mirror.s3);
  return revoked;
}

export function assertAgentIntent(principal: Principal, env: RuntimeEnv, intent: string | undefined, requireInNonDev = true): void {
  assertAgentIntentCore(principal, env, intent, requireInNonDev);
}

/** Candidate facts only; surface filters awaiting status, ranks, and picks. */
export function findApprovalGateCandidates(
  store: EngineStore,
  scopeKey: string,
  gateId: string,
  registry: EngineRegistry | null,
  note?: string,
): readonly ApprovalGateCandidateFact[] {
  return findApprovalGateCandidatesCore(readActiveCells(store, scopeKey), gateId, registry, note);
}
