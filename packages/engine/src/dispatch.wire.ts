import {
  type AdmissionEmitResult,
  type CapcliDomainError,
  type Culprit,
  DEFAULT_SYSTEM_LIMITS,
  type DiagnosticCode,
  type DispatchCycleResult,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type MirrorConfig,
  type MirrorLease,
  type RegistryJson,
  type SystemLimits,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type TurnViewData,
  type ViewFenceSpec,
  type WaitStatus,
  createCapcliError,
  parseSignalTarget,
} from "@capcli/protocol";
import { canonicalizeEnvelope, canonicalizeJcs, parseJcs } from "@capcli/sdk";

const targetCellIdOf = (target: string): string => {
  const parsed = parseSignalTarget(target);
  return parsed.kind === "cell" ? parsed.cellId : "";
};
import {
  assertAdmissionTurnCeilingCore,
  assertAllSettledCore,
  assertCellTurnBudgetCore,
  assertPreTurnPermitCore,
  assertSignalEffectsAllowedCore,
  buildClaimedTurnContextCore,
  buildFenceViewDefCore,
  buildTurnInputCore,
  computeLeaseExpiryCore,
  computeWorkerBatchSizeCore,
  extractEffectOutputChecksCore,
  extractMutatedStatusCore,
  planTurnCommitCore,
  planTurnFaultCore,
  validateDeclaredTransitionsCore,
} from "./dispatch.core";
import type { ClaimedPrefetchRequest, ClaimedTurnContext } from "./driver.types";
import { evaluatePreTurnFenceCore } from "./fence.core";
import {
  extractFaultInfoAdapter,
  newEngineUuidAdapter,
  nowMsAdapter,
  readFreeDiskPctAdapter,
  readOptionalEngineTextAdapter,
  resolveVaultSecretsAdapter,
  utf8ByteLengthAdapter,
} from "./fs-vault.adapter";
import { validateSchemaNodeCore } from "./json-schema.core";
import { refreshMirrorHeartbeat, shipWalChunks } from "./mirror.wire";
import { assertNoVaultLeakCore, redactSecretsCore } from "./privacy.core";
import {
  cancelSignalAdapter,
  claimNextSignalsAdapter,
  commitTurnFaultPlanAdapter,
  commitTurnPlanAdapter,
  preDebitPermitBudgetAdapter,
  readJournalByCorrAdapter,
  readTurnRowsAdapter,
  readWaitSignalStatusAdapter,
  reclaimExpiredLeasesAdapter,
  replayDlqSignalAdapter,
  stageIoProbeOutboxAdapter,
} from "./sqlite-ops.adapter";
import { assertDiskMarginCore, assertTxnBudgetCore, deriveStateDirFromDbPathCore } from "./store.core";
import type { JournalRow, SignalRow } from "./store.types";
import { readActiveRegistry, readInstanceConfig } from "./store.wire";
import { executeViewQuery } from "./view.wire";
import { cellWorkerPath, runColdCellWorker, runColdCellWorkerSync } from "./worker.wire";

type PreparedTurn =
  | { readonly kind: "staged"; readonly result: DispatchCycleResult }
  | {
      readonly kind: "worker";
      readonly turnCtx: ClaimedTurnContext;
      readonly turnInput: TurnInputEnvelope;
      readonly vaultLiterals: readonly string[];
    };

export function executeTurnPrefetches(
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

export function resolveFenceViewSha(
  store: EngineStoreHandle,
  bundleDir: string,
  viewFence: ViewFenceSpec,
  scopeKey: string,
  registry: RegistryJson | null,
): string {
  const viewSql = readOptionalEngineTextAdapter(`${bundleDir}/views/${viewFence.view_id}.sql`) ?? "";
  return executeViewQuery(store, buildFenceViewDefCore(viewFence.view_id, viewSql, registry), {
    scopeKey,
    params: viewFence.params,
    afterKey: viewFence.window?.after_key,
    cutKey: viewFence.window?.cut_key,
  }).result_sha256;
}

function prepareTurnExecution(
  store: EngineStoreHandle,
  bundleDir: string,
  sig: SignalRow,
  turnStart: number,
  limits: SystemLimits,
): PreparedTurn {
  const registry = readActiveRegistry(store);
  const turnCtx = buildClaimedTurnContextCore(sig, registry, readTurnRowsAdapter(store, sig), limits);
  assertPreTurnPermitCore(turnCtx, sig, turnStart);
  assertCellTurnBudgetCore(sig.attempts, turnCtx.maxAttempts);
  assertAdmissionTurnCeilingCore(turnCtx.corrTurnCount, turnCtx.turnBudgetCeiling);
  if (!sig.target.startsWith("io.")) {
    const fenceSha = turnCtx.fence !== null ? resolveFenceViewSha(store, bundleDir, turnCtx.fence, sig.scope_key, registry) : "";
    evaluatePreTurnFenceCore(turnCtx.fence, fenceSha, turnCtx.liveEpoch, turnCtx.expectedEpoch);
  }
  preDebitPermitBudgetAdapter(store, sig.permit_id, 1);
  if (sig.target.startsWith("io.")) return { kind: "staged", result: stageIoProbeOutboxAdapter(store, sig) };
  const prefetched = executeTurnPrefetches(store, sig.scope_key, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
  const vaultLiterals = Object.values(resolveVaultSecretsAdapter(turnCtx.vaultRefs, deriveStateDirFromDbPathCore(store.dbPath)));
  return { kind: "worker", turnCtx, turnInput: buildTurnInputCore(sig, turnStart, turnCtx, prefetched), vaultLiterals };
}

export function validateTurnOutputEffects(
  turnCtx: ClaimedTurnContext,
  output: TurnOutputEnvelope,
  vaultLiterals: readonly string[],
): string | null {
  assertNoVaultLeakCore(canonicalizeEnvelope(output), vaultLiterals);
  assertSignalEffectsAllowedCore(output.effects, turnCtx.cellMode, turnCtx.requiredRights);
  for (const check of extractEffectOutputChecksCore(output.effects, turnCtx.stateSchema, turnCtx.outboundSchemas)) {
    const errors = validateSchemaNodeCore(check.schema, check.value);
    if (errors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", `${check.label}: ${errors[0] ?? "schema mismatch"}`, "cell");
  }
  const nextStatus = extractMutatedStatusCore(output.effects);
  validateDeclaredTransitionsCore(turnCtx.preStateStatus, nextStatus, turnCtx.allowedTransitions);
  return nextStatus;
}

function finalizeTurnExecution(
  store: EngineStoreHandle,
  sig: SignalRow,
  turnCtx: ClaimedTurnContext,
  turnInput: TurnInputEnvelope,
  output: TurnOutputEnvelope,
  vaultLiterals: readonly string[],
  turnStart: number,
  dedupTtlMs: number,
): DispatchCycleResult {
  validateTurnOutputEffects(turnCtx, output, vaultLiterals);
  const rawPreState = turnCtx.preStateJson !== null ? parseJcs(turnCtx.preStateJson) : null;
  const redactedState = rawPreState !== null ? redactSecretsCore(rawPreState, turnCtx.stateSchema) : null;
  const redactedInput = canonicalizeEnvelope({
    ...turnInput,
    state: redactedState,
    payload: redactSecretsCore(turnInput.payload, turnCtx.inputSchema),
  });
  const derivedIds = output.effects.map(() => newEngineUuidAdapter());
  const now = nowMsAdapter();
  const plan = planTurnCommitCore(
    sig,
    turnCtx,
    output,
    redactedInput,
    null,
    redactedState !== null ? canonicalizeJcs(redactedState) : null,
    derivedIds,
    now,
    now - turnStart,
    dedupTtlMs,
  );
  const txnStart = nowMsAdapter();
  const committed = commitTurnPlanAdapter(store, plan);
  try {
    assertTxnBudgetCore(nowMsAdapter() - txnStart, FROZEN_LIMITS.TXN_CEILING_MS);
  } catch (err) {
    process.stderr.write(`${JSON.stringify({ event: "txn_budget_exceeded", op: "turn_commit", signal_id: sig.id, msg: String(err) })}\n`);
  }
  return committed;
}

function recordTurnFailure(
  store: EngineStoreHandle,
  sig: SignalRow,
  fault: {
    readonly code: DiagnosticCode;
    readonly culprit: Culprit;
    readonly reason: string;
    readonly domainError: CapcliDomainError | null;
  },
  turnStart: number,
): DispatchCycleResult {
  const now = nowMsAdapter();
  const plan = planTurnFaultCore(sig, fault.code, fault.culprit, fault.reason, now, now - turnStart);
  const res = commitTurnFaultPlanAdapter(store, plan);
  if (plan.pauseEngineDispatch) {
    throw fault.domainError ?? createCapcliError(fault.code, fault.reason, fault.culprit);
  }
  return res;
}

function claimDispatchBatch(store: EngineStoreHandle, tickNow: number, limits: SystemLimits, maxBatch?: number): readonly SignalRow[] {
  reclaimExpiredLeasesAdapter(store, tickNow);
  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const batchSize = maxBatch ?? computeWorkerBatchSizeCore(readInstanceConfig(store).max_workers);
  return claimNextSignalsAdapter(store, computeLeaseExpiryCore(tickNow, limits.lease_ttl_ms), batchSize);
}

async function executeSingleTurn(
  store: EngineStoreHandle,
  bundleDir: string,
  sig: SignalRow,
  turnStart: number,
  limits: SystemLimits,
): Promise<DispatchCycleResult> {
  try {
    const prep = prepareTurnExecution(store, bundleDir, sig, turnStart, limits);
    if (prep.kind === "staged") return prep.result;
    const output = await runColdCellWorker(
      cellWorkerPath(bundleDir, targetCellIdOf(sig.target)),
      prep.turnInput,
      limits.timeout_ms,
      prep.turnCtx.wireBytesCeiling,
      prep.vaultLiterals,
    );
    return finalizeTurnExecution(store, sig, prep.turnCtx, prep.turnInput, output, prep.vaultLiterals, turnStart, limits.dedup_ttl_ms);
  } catch (err) {
    return recordTurnFailure(store, sig, extractFaultInfoAdapter(err), turnStart);
  }
}

export async function runDispatchTick(
  store: EngineStoreHandle,
  bundleDir: string,
  nowMs?: number,
  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
): Promise<DispatchCycleResult & { readonly mirror?: MirrorLease | undefined }> {
  const tickNow = nowMs ?? nowMsAdapter();
  const claimed = claimDispatchBatch(store, tickNow, limits);
  const settled = await Promise.allSettled(claimed.map((sig) => executeSingleTurn(store, bundleDir, sig, tickNow, limits)));
  const summary = settled.reduce(
    (acc, r) =>
      r.status === "fulfilled"
        ? { claimed: acc.claimed, committed: acc.committed + r.value.committed, failed: acc.failed + r.value.failed }
        : acc,
    { claimed: claimed.length, committed: 0, failed: 0 },
  );
  if (mirror !== undefined && (summary.committed > 0 || summary.failed > 0) && readInstanceConfig(store).mirror_sync) {
    const shipped = await shipWalChunks(mirror.config, store.dbPath, mirror.lease, tickNow);
    const refreshed = await refreshMirrorHeartbeat(mirror.config, shipped, tickNow);
    assertAllSettledCore(settled, "dispatch turn");
    return { ...summary, mirror: refreshed };
  }
  assertAllSettledCore(settled, "dispatch turn");
  return summary;
}

export function runDispatchBatchSync(
  store: EngineStoreHandle,
  bundleDir: string,
  nowMs?: number,
  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
): DispatchCycleResult {
  const tickNow = nowMs ?? nowMsAdapter();
  const claimed = claimDispatchBatch(store, tickNow, limits, 1);
  let committed = 0;
  let failed = 0;
  for (const sig of claimed) {
    try {
      const prep = prepareTurnExecution(store, bundleDir, sig, tickNow, limits);
      const cycle =
        prep.kind === "staged"
          ? prep.result
          : finalizeTurnExecution(
              store,
              sig,
              prep.turnCtx,
              prep.turnInput,
              runColdCellWorkerSync(
                cellWorkerPath(bundleDir, targetCellIdOf(sig.target)),
                prep.turnInput,
                limits.timeout_ms,
                prep.turnCtx.wireBytesCeiling,
                prep.vaultLiterals,
              ),
              prep.vaultLiterals,
              tickNow,
              limits.dedup_ttl_ms,
            );
      committed += cycle.committed;
      failed += cycle.failed;
    } catch (err) {
      const fault = recordTurnFailure(store, sig, extractFaultInfoAdapter(err), tickNow);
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

export function readJournalByCorr(store: EngineStoreHandle, corrId: string): readonly JournalRow[] {
  return readJournalByCorrAdapter(store, corrId);
}
