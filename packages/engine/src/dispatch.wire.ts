import {
  type AdmissionEmitInput,
  type AdmissionEmitResult,
  CapcliDomainError,
  DEFAULT_SYSTEM_LIMITS,
  type DispatchCycleResult,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type SystemLimits,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type TurnViewData,
  type WaitStatus,
  createCapcliError,
} from "@capcli/protocol";
import { canonicalizeEnvelope, canonicalizeJcs, deriveTurnUuid } from "@capcli/sdk";
import {
  assertAdmissionQueueSpaceCore,
  assertAdmissionTurnCeilingCore,
  assertCellTurnBudgetCore,
  assertPreTurnPermitCore,
  assertSignalEffectsAllowedCore,
  buildTurnInputCore,
  computeLeaseExpiryCore,
  computeWorkerBatchSizeCore,
  deriveRequiredRightCore,
  extractMutatedStatusCore,
  validateDeclaredTransitionsCore,
} from "./dispatch.core";
import type { ClaimedPrefetchRequest, ClaimedTurnContext } from "./driver.types";
import { evaluateAdmissionFenceCore, evaluatePreTurnFenceCore } from "./fence.core";
import { nowMsAdapter, readFreeDiskPctAdapter, resolveVaultSecretsAdapter, utf8ByteLengthAdapter } from "./fs-vault.adapter";
import { validateSchemaNodeCore } from "./json-schema.core";
import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
import { assertNoVaultLeakCore, redactSecretsCore } from "./privacy.core";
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
  refundPermitBudgetAdapter,
  replayDlqSignalAdapter,
  stageIoProbeOutboxAdapter,
} from "./sqlite-ops.adapter";
import { assertDiskMarginCore, assertTxnBudgetCore } from "./store.core";
import type { SignalRow } from "./store.types";
import { readInstanceConfig } from "./store.wire";
import { executeViewQuery } from "./view.wire";
import { runColdCellWorker, runColdCellWorkerSync } from "./worker.wire";

type PreparedTurn =
  | { readonly kind: "staged"; readonly result: DispatchCycleResult }
  | {
      readonly kind: "worker";
      readonly turnCtx: ClaimedTurnContext;
      readonly turnInput: TurnInputEnvelope;
      readonly vaultLiterals: readonly string[];
    };

export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const schemaErrors = validateSchemaNodeCore(input.schema, input.payload);
  if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
  const adm = readAdmissionContextAdapter(store, input.target, input.scopeKey, input.permitId, input.corrId, input.precondition);
  const requireClean = (input.requireClean ?? false) || (adm.instanceEnv === "prod" && input.target.startsWith("io."));
  if (!canSatisfyTaintCore(input.taint, requireClean)) {
    throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${input.target}`, "caller");
  }
  narrowScopeKeyCore(adm.permitScopeKey, input.scopeKey);
  if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(input.target))) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `missing right for target ${input.target}`, "caller");
  }
  assertAdmissionQueueSpaceCore(adm.queueFull);
  assertAdmissionTurnCeilingCore(adm.corrTurnCount, adm.turnBudgetCeiling);
  evaluateAdmissionFenceCore(input.precondition ?? null, adm.liveEpoch, adm.targetKey, adm.fenceCols);
  const auditPayload = redactSecretsCore(input.payload, input.schema);
  assertNoVaultLeakCore(canonicalizeJcs(auditPayload), Object.values(resolveVaultSecretsAdapter(adm.vaultRefs)));
  const idempotencyKey = input.dedupKey ?? deriveTurnUuid(input.permitId, input.signalId, 0);
  return insertAdmittedSignalAdapter(store, input, auditPayload, idempotencyKey);
}

function executeTurnPrefetches(
  store: EngineStoreHandle,
  scopeKey: string,
  prefetchDefs: readonly ClaimedPrefetchRequest[],
  maxPrefetchBytes: number,
): Readonly<Record<string, TurnViewData>> {
  const out: Record<string, TurnViewData> = {};
  let totalBytes = 0;
  for (const req of prefetchDefs) {
    const res = executeViewQuery(store, req.def, { scopeKey, params: req.params });
    const entry: TurnViewData = { items: res.items, result_sha256: res.result_sha256, view_id: req.def.id, params: req.params };
    totalBytes += utf8ByteLengthAdapter(canonicalizeEnvelope(entry));
    if (totalBytes > maxPrefetchBytes) {
      throw createCapcliError("E_PREFETCH_OVERFLOW", `prefetch exceeded ${maxPrefetchBytes} bytes`, "cell", totalBytes, maxPrefetchBytes);
    }
    out[req.slot] = entry;
  }
  return out;
}

function prepareTurnExecution(
  store: EngineStoreHandle,
  sig: SignalRow,
  turnStart: number,
  limits: SystemLimits,
  onDebit: () => void,
): PreparedTurn {
  const turnCtx = readSignalTurnContextAdapter(store, sig);
  assertPreTurnPermitCore(turnCtx, sig, turnStart);
  assertCellTurnBudgetCore(sig.attempts, turnCtx.maxAttempts);
  assertAdmissionTurnCeilingCore(turnCtx.corrTurnCount, turnCtx.turnBudgetCeiling);
  if (!sig.target.startsWith("io.")) {
    evaluatePreTurnFenceCore(turnCtx.fence, turnCtx.actualSyncSha256, turnCtx.liveEpoch, turnCtx.expectedEpoch);
  }
  preDebitPermitBudgetAdapter(store, sig.permit_id, 1);
  onDebit();
  if (sig.target.startsWith("io.")) return { kind: "staged", result: stageIoProbeOutboxAdapter(store, sig) };
  const prefetched = executeTurnPrefetches(store, sig.scope_key, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
  const vaultLiterals = Object.values(resolveVaultSecretsAdapter(turnCtx.vaultRefs));
  return { kind: "worker", turnCtx, turnInput: buildTurnInputCore(sig, turnStart, turnCtx, prefetched), vaultLiterals };
}

function finalizeTurnExecution(
  store: EngineStoreHandle,
  sig: SignalRow,
  turnCtx: ClaimedTurnContext,
  output: TurnOutputEnvelope,
  vaultLiterals: readonly string[],
): DispatchCycleResult {
  assertNoVaultLeakCore(canonicalizeEnvelope(output), vaultLiterals);
  assertSignalEffectsAllowedCore(output.effects, turnCtx.cellMode, turnCtx.requiredRights);
  validateDeclaredTransitionsCore(turnCtx.preStateStatus, extractMutatedStatusCore(output.effects), turnCtx.allowedTransitions);
  const txnStart = nowMsAdapter();
  const committed = commitSignalTurnAdapter(store, sig.id, output);
  assertTxnBudgetCore(nowMsAdapter() - txnStart, FROZEN_LIMITS.TXN_CEILING_MS);
  return committed;
}

function recordTurnFailure(store: EngineStoreHandle, sig: SignalRow, debited: boolean, err: unknown): DispatchCycleResult {
  if (err instanceof CapcliDomainError) {
    if (err.diagnostic.culprit === "engine" && debited) {
      refundPermitBudgetAdapter(store, sig.permit_id, 1);
    }
    return recordSignalFaultAdapter(store, sig.id, err.diagnostic.code, err.diagnostic.culprit, err.diagnostic.remedy);
  }
  return recordSignalFaultAdapter(store, sig.id, "E_WORKER_CRASH", "cell", err instanceof Error ? err.message : String(err));
}

async function executeSingleTurn(
  store: EngineStoreHandle,
  bundleDir: string,
  sig: SignalRow,
  turnStart: number,
  limits: SystemLimits,
): Promise<DispatchCycleResult> {
  let debited = false;
  try {
    const prep = prepareTurnExecution(store, sig, turnStart, limits, () => {
      debited = true;
    });
    if (prep.kind === "staged") return prep.result;
    const output = await runColdCellWorker(bundleDir, prep.turnInput, limits.timeout_ms, prep.turnCtx.wireBytesCeiling, prep.vaultLiterals);
    return finalizeTurnExecution(store, sig, prep.turnCtx, output, prep.vaultLiterals);
  } catch (err) {
    return recordTurnFailure(store, sig, debited, err);
  }
}

export async function runDispatchTick(
  store: EngineStoreHandle,
  bundleDir: string,
  nowMs?: number,
  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
): Promise<DispatchCycleResult> {
  const tickNow = nowMs ?? nowMsAdapter();
  reclaimExpiredLeasesAdapter(store, tickNow);
  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const batchSize = computeWorkerBatchSizeCore(readInstanceConfig(store).max_workers);
  const claimed = claimNextSignalsAdapter(store, computeLeaseExpiryCore(tickNow, limits.lease_ttl_ms), batchSize);
  const cycles = await Promise.all(claimed.map((sig) => executeSingleTurn(store, bundleDir, sig, tickNow, limits)));
  return cycles.reduce((acc, c) => ({ claimed: acc.claimed, committed: acc.committed + c.committed, failed: acc.failed + c.failed }), {
    claimed: claimed.length,
    committed: 0,
    failed: 0,
  });
}

export function runDispatchBatchSync(
  store: EngineStoreHandle,
  bundleDir: string,
  nowMs?: number,
  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
): DispatchCycleResult {
  const tickNow = nowMs ?? nowMsAdapter();
  reclaimExpiredLeasesAdapter(store, tickNow);
  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const claimed = claimNextSignalsAdapter(store, computeLeaseExpiryCore(tickNow, limits.lease_ttl_ms), 1);
  let committed = 0;
  let failed = 0;
  for (const sig of claimed) {
    let debited = false;
    try {
      const prep = prepareTurnExecution(store, sig, tickNow, limits, () => {
        debited = true;
      });
      const cycle =
        prep.kind === "staged"
          ? prep.result
          : finalizeTurnExecution(
              store,
              sig,
              prep.turnCtx,
              runColdCellWorkerSync(bundleDir, prep.turnInput, limits.timeout_ms, prep.turnCtx.wireBytesCeiling, prep.vaultLiterals),
              prep.vaultLiterals,
            );
      committed += cycle.committed;
      failed += cycle.failed;
    } catch (err) {
      const fault = recordTurnFailure(store, sig, debited, err);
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
