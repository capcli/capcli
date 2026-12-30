import type { RegistryJson } from "@capcli/protocol";
import type { AuthenticatedPermit, PermitAuthContext, PermitGrantInput, PermitGrantResult, Principal, RuntimeEnv } from "@capcli/protocol";
import { newTraceId, sha256Hex } from "@capcli/runtime";
import { findApprovalGateCandidatesCore } from "./approval-gate.core.js";
import { readActiveCells } from "./cell.wire.js";
import type { ApprovalGateCandidateFact, MirrorBinding } from "./driver.types.js";
import { assertMirrorFreshForWrite, shipMirrorForWrite } from "./mirror.wire.js";
import { grantPermitFromGrantorRow, insertPermit, readPermitByHash, revokePermitRowInTxn } from "./permit-table.wire.js";
import { assertActivePermitCore, assertAgentIntentCore, buildNewPermitRecordCore, narrowScopeKey } from "./permit.core.js";
import { cancelQueuedSignalsForPermitInTxn } from "./signal-store.wire.js";
import { assertMirrorSyncVerifiableSync } from "./store-policy.core.js";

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
  assertMirrorSyncVerifiableSync(store);
  const built = buildGrantRecord(input);
  return insertPermit(store, built.row, built.result);
}

export function grantPermitFromGrantor(store: EngineStore, grantorPermitId: string, input: PermitGrantInput): PermitGrantResult {
  assertMirrorSyncVerifiableSync(store);
  const built = buildGrantRecord(input);
  return grantPermitFromGrantorRow(store, grantorPermitId, built);
}

export function revokePermitRow(store: EngineStore, permitId: string, nowMs: number): boolean {
  return store.txn.inImmediate((db) => {
    const revoked = revokePermitRowInTxn(db, permitId, nowMs);
    if (revoked) {
      cancelQueuedSignalsForPermitInTxn(db, permitId);
      store.txn.bumpSeq(db, "meta");
    }
    return revoked;
  });
}

export async function revokePermit(store: EngineStore, permitId: string, nowMs: number, mirror?: MirrorBinding): Promise<boolean> {
  const lease = await assertMirrorFreshForWrite(store, mirror, nowMs);
  const revoked = revokePermitRow(store, permitId, nowMs);
  if (revoked) await shipMirrorForWrite(store, mirror, nowMs, lease);
  return revoked;
}

export function assertAgentIntent(principal: Principal, env: RuntimeEnv, intent: string | undefined, requireInNonDev = true): void {
  assertAgentIntentCore(principal, env, intent, requireInNonDev);
}

export function findApprovalGateCandidates(
  store: EngineStore,
  scopeKey: string,
  gateId: string,
  registry: RegistryJson | null,
  note?: string,
): readonly ApprovalGateCandidateFact[] {
  return findApprovalGateCandidatesCore(readActiveCells(store, scopeKey), gateId, registry, note);
}
