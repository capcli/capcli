import { FROZEN_LIMITS, type WaitStatus } from "@capcli/protocol";
import { deriveTurnUuid } from "@capcli/sdk";
import type { AdmissionEmitInput, AdmissionEmitResult, DispatchCycleResult } from "./driver.types";
import { assertDiskMarginCore, assertTxnBudgetCore, extractMutatedStatusCore, validateDeclaredTransitionsCore } from "./errors.core";
import {
  assertCellTurnBudgetCore,
  buildTurnInputCore,
  computeLeaseExpiryCore,
  evaluateAdmissionFenceCore,
  evaluatePreTurnFenceCore,
} from "./fence.core";
import { nowMsAdapter, readFreeDiskPctAdapter } from "./fs-vault.adapter";
import { validateSchemaNodeCore } from "./json-schema.core";
import { canSatisfyTaintCore, debitTurnBudgetCore } from "./permit.core";
import { redactSecretsCore } from "./privacy.core";
import {
  cancelSignalAdapter,
  claimNextSignalsAdapter,
  commitSignalTurnAdapter,
  insertAdmittedSignalAdapter,
  readAdmissionContextAdapter,
  readSignalTurnContextAdapter,
  readWaitSignalStatusAdapter,
  reclaimExpiredLeasesAdapter,
  replayDlqSignalAdapter,
} from "./sqlite-ops.adapter";
import type { EngineStoreHandle } from "./store.types";
import { runColdCellWorker } from "./worker.wire";

export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
  validateSchemaNodeCore(input.schema, input.payload);
  canSatisfyTaintCore(input.taint, input.requireClean ?? false);
  const adm = readAdmissionContextAdapter(store, input.target, input.scopeKey, input.precondition);
  evaluateAdmissionFenceCore(input.precondition ?? null, adm.liveEpoch, adm.targetKey, adm.fenceCols);
  redactSecretsCore(input.payload, input.schema);
  return insertAdmittedSignalAdapter(store, input, deriveTurnUuid(input.permitId, input.signalId, 0));
}

export async function runDispatchTick(store: EngineStoreHandle, bundleDir: string, nowMs?: number): Promise<DispatchCycleResult> {
  const tickNow = nowMs ?? nowMsAdapter();
  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const leaseUntil = computeLeaseExpiryCore(tickNow, FROZEN_LIMITS.LEASE_TTL_MS);
  const claimed = claimNextSignalsAdapter(store, bundleDir, leaseUntil);
  let committed = 0;
  let failed = 0;
  for (const sig of claimed) {
    const turnStart = nowMsAdapter();
    const turnCtx = readSignalTurnContextAdapter(store, sig);
    debitTurnBudgetCore(turnCtx.permitBudget, 1);
    assertCellTurnBudgetCore(sig.attempts, FROZEN_LIMITS.MAX_ATTEMPTS);
    evaluatePreTurnFenceCore(turnCtx.fence, turnCtx.actualSyncSha256, turnCtx.liveEpoch, turnCtx.expectedEpoch);
    const output = await runColdCellWorker(
      bundleDir,
      buildTurnInputCore(sig, tickNow, turnCtx),
      FROZEN_LIMITS.TIMEOUT_MS,
      FROZEN_LIMITS.MAX_CALL_EGRESS_BYTES,
      turnCtx.vaultLiterals,
    );
    validateDeclaredTransitionsCore(turnCtx.preStateStatus, extractMutatedStatusCore(output.effects), turnCtx.allowedTransitions);
    assertTxnBudgetCore(nowMsAdapter() - turnStart, FROZEN_LIMITS.TXN_CEILING_MS);
    const cycle = commitSignalTurnAdapter(store, sig.id, output);
    committed += cycle.committed;
    failed += cycle.failed;
  }
  return { claimed: claimed.length, committed, failed };
}

export function reclaimExpiredLeases(store: EngineStoreHandle, nowMs?: number): number {
  return reclaimExpiredLeasesAdapter(store, nowMs ?? nowMsAdapter());
}

export function waitCorrSettled(store: EngineStoreHandle, corrId: string, timeoutMs: number): Promise<WaitStatus> {
  return readWaitSignalStatusAdapter(store, corrId, timeoutMs);
}

export function replayDlqSignal(store: EngineStoreHandle, signalId: string, dryRun: boolean): AdmissionEmitResult {
  return replayDlqSignalAdapter(store, signalId, dryRun);
}

export function cancelSignal(store: EngineStoreHandle, cancelKey: string, scopeKey: string): number {
  return cancelSignalAdapter(store, cancelKey, scopeKey);
}
