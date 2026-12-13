import {
  type AdmissionEmitInput,
  type AdmissionEmitResult,
  CapcliDomainError,
  type DispatchCycleResult,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type WaitStatus,
  createCapcliError,
} from "@capcli/contracts";
import { deriveTurnUuid } from "@capcli/sdk";
import {
  assertCellTurnBudgetCore,
  assertPreTurnPermitCore,
  assertSignalEffectsAllowedCore,
  buildTurnInputCore,
  computeLeaseExpiryCore,
  extractMutatedStatusCore,
  validateDeclaredTransitionsCore,
} from "./dispatch.core";
import { evaluateAdmissionFenceCore, evaluatePreTurnFenceCore } from "./fence.core";
import { nowMsAdapter, readFreeDiskPctAdapter } from "./fs-vault.adapter";
import { validateSchemaNodeCore } from "./json-schema.core";
import { canSatisfyTaintCore, debitTurnBudgetCore } from "./permit.core";
import { redactSecretsCore } from "./privacy.core";
import {
  cancelSignalAdapter,
  claimNextSignalsAdapter,
  commitSignalTurnAdapter,
  insertAdmittedSignalAdapter,
  preDebitPermitBudgetAdapter,
  readAdmissionContextAdapter,
  readSignalTurnContextAdapter,
  readWaitSignalStatusAdapter,
  reclaimExpiredLeasesAdapter,
  recordSignalFaultAdapter,
  replayDlqSignalAdapter,
  stageIoProbeOutboxAdapter,
} from "./sqlite-ops.adapter";
import { assertDiskMarginCore, assertTxnBudgetCore } from "./store.core";
import type { SignalRow } from "./store.types";
import { runColdCellWorker } from "./worker.wire";

export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
  const schemaErrors = validateSchemaNodeCore(input.schema, input.payload);
  if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
  if (!canSatisfyTaintCore(input.taint, input.requireClean ?? false)) {
    throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${input.target}`, "caller");
  }
  const adm = readAdmissionContextAdapter(store, input.target, input.scopeKey, input.precondition);
  evaluateAdmissionFenceCore(input.precondition ?? null, adm.liveEpoch, adm.targetKey, adm.fenceCols);
  const auditPayload = redactSecretsCore(input.payload, input.schema);
  return insertAdmittedSignalAdapter(store, input, auditPayload, deriveTurnUuid(input.permitId, input.signalId, 0));
}

async function executeSingleTurn(store: EngineStoreHandle, bundleDir: string, sig: SignalRow): Promise<DispatchCycleResult> {
  const turnStart = nowMsAdapter();
  const turnCtx = readSignalTurnContextAdapter(store, sig);
  assertPreTurnPermitCore(turnCtx, sig, turnStart);
  debitTurnBudgetCore(turnCtx.permitBudget, 1);
  assertCellTurnBudgetCore(sig.attempts, FROZEN_LIMITS.MAX_ATTEMPTS);
  if (!sig.target.startsWith("io.")) evaluatePreTurnFenceCore(turnCtx.fence, turnCtx.actualSyncSha256, turnCtx.liveEpoch, turnCtx.expectedEpoch);
  preDebitPermitBudgetAdapter(store, sig.permit_id, 1);
  if (sig.target.startsWith("io.")) return stageIoProbeOutboxAdapter(store, sig);
  const output = await runColdCellWorker(
    bundleDir,
    buildTurnInputCore(sig, turnStart, turnCtx),
    FROZEN_LIMITS.TIMEOUT_MS,
    FROZEN_LIMITS.MAX_CALL_EGRESS_BYTES,
    turnCtx.vaultLiterals,
  );
  assertSignalEffectsAllowedCore(output.effects, turnCtx.cellMode, turnCtx.requiredRights);
  validateDeclaredTransitionsCore(turnCtx.preStateStatus, extractMutatedStatusCore(output.effects), turnCtx.allowedTransitions);
  assertTxnBudgetCore(nowMsAdapter() - turnStart, FROZEN_LIMITS.TXN_CEILING_MS);
  return commitSignalTurnAdapter(store, sig.id, output);
}

export async function runDispatchTick(store: EngineStoreHandle, bundleDir: string, nowMs?: number): Promise<DispatchCycleResult> {
  const tickNow = nowMs ?? nowMsAdapter();
  reclaimExpiredLeasesAdapter(store, tickNow);
  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const leaseUntil = computeLeaseExpiryCore(tickNow, FROZEN_LIMITS.LEASE_TTL_MS);
  const claimed = claimNextSignalsAdapter(store, bundleDir, leaseUntil);
  let committed = 0;
  let failed = 0;
  for (const sig of claimed) {
    try {
      const cycle = await executeSingleTurn(store, bundleDir, sig);
      committed += cycle.committed;
      failed += cycle.failed;
    } catch (err) {
      if (!(err instanceof CapcliDomainError) || err.diagnostic.culprit === "engine") throw err;
      const fault = recordSignalFaultAdapter(store, sig.id, err.diagnostic.code, err.diagnostic.culprit, err.diagnostic.remedy);
      committed += fault.committed;
      failed += fault.failed;
    }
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
