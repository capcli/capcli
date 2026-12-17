import {
  type AdmissionEmitInput,
  type AdmissionEmitResult,
  CapcliDomainError,
  DEFAULT_SYSTEM_LIMITS,
  type DispatchCycleResult,
  type Effect,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type JcsObject,
  type SimulateTurnInput,
  type SimulateTurnResult,
  type SystemLimits,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type TurnViewData,
  type WaitStatus,
  createCapcliError,
} from "@capcli/protocol";
import { canonicalizeEnvelope, canonicalizeJcs, deriveTurnUuid, isJcsObject, parseJcs } from "@capcli/sdk";
import {
  assertAdmissionQueueSpaceCore,
  assertAdmissionTurnCeilingCore,
  assertCellTurnBudgetCore,
  assertPreTurnPermitCore,
  assertSignalEffectsAllowedCore,
  buildAdmissionContextCore,
  buildClaimedTurnContextCore,
  buildDeniedJournalCore,
  buildDryRunTurnContextCore,
  buildFenceViewDefCore,
  buildSyntheticDryRunSignalCore,
  buildTurnInputCore,
  computeLeaseExpiryCore,
  computeWorkerBatchSizeCore,
  deriveRequiredRightCore,
  evaluateDryRunWouldDenyCore,
  extractEffectOutputChecksCore,
  extractMutatedStatusCore,
  planTurnCommitCore,
  planTurnFaultCore,
  resolveDryRunMessageMetaCore,
  validateDeclaredTransitionsCore,
} from "./dispatch.core";
import type { ClaimedPrefetchRequest, ClaimedTurnContext } from "./driver.types";
import { evaluateAdmissionFenceCore, evaluatePreTurnFenceCore } from "./fence.core";
import {
  newEngineUuidAdapter,
  nowMsAdapter,
  readFreeDiskPctAdapter,
  readOptionalEngineTextAdapter,
  resolveVaultSecretsAdapter,
  utf8ByteLengthAdapter,
} from "./fs-vault.adapter";
import { validateSchemaNodeCore } from "./json-schema.core";
import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
import { assertNoVaultLeakCore, redactSecretsCore } from "./privacy.core";
import {
  cancelSignalAdapter,
  claimNextSignalsAdapter,
  commitTurnFaultPlanAdapter,
  commitTurnPlanAdapter,
  insertAdmittedSignalAdapter,
  insertDeniedJournalAdapter,
  preDebitPermitBudgetAdapter,
  readAdmissionRowsAdapter,
  readJournalByCorrAdapter,
  readTurnRowsAdapter,
  readWaitSignalStatusAdapter,
  reclaimExpiredLeasesAdapter,
  replayDlqSignalAdapter,
  stageIoProbeOutboxAdapter,
} from "./sqlite-ops.adapter";
import { assertDiskMarginCore, assertTxnBudgetCore, deriveStateDirFromDbPathCore, parseCellTargetCore } from "./store.core";
import type { JournalRow, SignalRow } from "./store.types";
import { readActiveBundle, readInstanceConfig } from "./store.wire";
import { executeViewQuery } from "./view.wire";
import { runColdCellWorker, runColdCellWorkerSync, upcastFixtureInput } from "./worker.wire";

type PreparedTurn =
  | { readonly kind: "staged"; readonly result: DispatchCycleResult }
  | {
      readonly kind: "worker";
      readonly turnCtx: ClaimedTurnContext;
      readonly turnInput: TurnInputEnvelope;
      readonly vaultLiterals: readonly string[];
    };

function readParsedRegistry(store: EngineStoreHandle): JcsObject | null {
  const raw = readActiveBundle(store).bundle?.registry_json;
  if (raw === undefined) return null;
  const parsed = parseJcs(raw);
  return isJcsObject(parsed) ? parsed : null;
}

export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
  const auditPayload = redactSecretsCore(input.payload, input.schema);
  try {
    assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
    const schemaErrors = validateSchemaNodeCore(input.schema, input.payload);
    if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
    const parsedTarget =
      input.target.startsWith("io.") || input.target.startsWith("topic.")
        ? { cellType: "", partitionKey: "" }
        : parseCellTargetCore(input.target);
    const rawAdm = readAdmissionRowsAdapter(
      store,
      parsedTarget.cellType,
      parsedTarget.partitionKey,
      input.scopeKey,
      input.permitId,
      input.corrId,
    );
    const adm = buildAdmissionContextCore(readInstanceConfig(store).env, input.target, input.payload, readParsedRegistry(store), rawAdm);
    const requireClean = (input.requireClean ?? false) || (adm.instanceEnv === "prod" && adm.resolvedTarget.startsWith("io."));
    if (!canSatisfyTaintCore(input.taint, requireClean)) {
      throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${adm.resolvedTarget}`, "caller");
    }
    narrowScopeKeyCore(adm.permitScopeKey, input.scopeKey);
    if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `missing right for target ${adm.resolvedTarget}`, "caller");
    }
    assertAdmissionQueueSpaceCore(adm.queueFull);
    assertAdmissionTurnCeilingCore(adm.corrTurnCount, adm.turnBudgetCeiling);
    evaluateAdmissionFenceCore(input.precondition ?? null, adm.liveEpoch, adm.targetKey, adm.fenceCols);
    const stateDir = deriveStateDirFromDbPathCore(store.dbPath);
    assertNoVaultLeakCore(canonicalizeJcs(auditPayload), Object.values(resolveVaultSecretsAdapter(adm.vaultRefs, stateDir)));
    const idempotencyKey = input.dedupKey ?? deriveTurnUuid(input.permitId, input.signalId, 0);
    return insertAdmittedSignalAdapter(store, input, adm.resolvedTarget, auditPayload, idempotencyKey);
  } catch (err) {
    if (err instanceof CapcliDomainError) {
      const denied = buildDeniedJournalCore(
        input.target,
        input.scopeKey,
        input.permitId,
        input.corrId ?? input.signalId,
        input.signalId,
        err.diagnostic.code,
        canonicalizeJcs(auditPayload),
        input.auditMetaJson ?? null,
        nowMsAdapter(),
      );
      insertDeniedJournalAdapter(store, denied);
      throw new CapcliDomainError(
        err.name,
        err.exitCode,
        { ...err.diagnostic, next_command: err.diagnostic.next_command ?? `inspect ${denied.turn_id}` },
        err.message,
      );
    }
    throw err;
  }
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
  bundleDir: string,
  sig: SignalRow,
  turnStart: number,
  limits: SystemLimits,
  onDebit: () => void,
): PreparedTurn {
  const parsedRegistry = readParsedRegistry(store);
  const turnCtx = buildClaimedTurnContextCore(sig, parsedRegistry, readTurnRowsAdapter(store, sig), limits);
  assertPreTurnPermitCore(turnCtx, sig, turnStart);
  assertCellTurnBudgetCore(sig.attempts, turnCtx.maxAttempts);
  assertAdmissionTurnCeilingCore(turnCtx.corrTurnCount, turnCtx.turnBudgetCeiling);
  if (!sig.target.startsWith("io.")) {
    let fenceSha = "";
    if (turnCtx.fence !== null) {
      const viewSql = readOptionalEngineTextAdapter(`${bundleDir}/views/${turnCtx.fence.view_id}.sql`) ?? "";
      const fenceDef = buildFenceViewDefCore(turnCtx.fence.view_id, viewSql, parsedRegistry);
      fenceSha = executeViewQuery(store, fenceDef, {
        scopeKey: sig.scope_key,
        params: turnCtx.fence.params,
        afterKey: turnCtx.fence.window?.after_key,
        cutKey: turnCtx.fence.window?.cut_key,
      }).result_sha256;
    }
    evaluatePreTurnFenceCore(turnCtx.fence, fenceSha, turnCtx.liveEpoch, turnCtx.expectedEpoch);
  }
  preDebitPermitBudgetAdapter(store, sig.permit_id, 1);
  onDebit();
  if (sig.target.startsWith("io.")) return { kind: "staged", result: stageIoProbeOutboxAdapter(store, sig) };
  const prefetched = executeTurnPrefetches(store, sig.scope_key, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
  const vaultLiterals = Object.values(resolveVaultSecretsAdapter(turnCtx.vaultRefs, deriveStateDirFromDbPathCore(store.dbPath)));
  return { kind: "worker", turnCtx, turnInput: buildTurnInputCore(sig, turnStart, turnCtx, prefetched), vaultLiterals };
}

function validateTurnOutputEffects(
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
  const redactedInput = canonicalizeJcs(redactSecretsCore(parseJcs(canonicalizeEnvelope(turnInput)), null));
  const derivedIds = output.effects.map(() => newEngineUuidAdapter());
  const now = nowMsAdapter();
  const plan = planTurnCommitCore(
    sig,
    turnCtx,
    output,
    redactedInput,
    null,
    turnCtx.preStateJson,
    derivedIds,
    now,
    now - turnStart,
    dedupTtlMs,
  );
  const txnStart = nowMsAdapter();
  const committed = commitTurnPlanAdapter(store, plan);
  assertTxnBudgetCore(nowMsAdapter() - txnStart, FROZEN_LIMITS.TXN_CEILING_MS);
  return committed;
}

function recordTurnFailure(store: EngineStoreHandle, sig: SignalRow, err: unknown, turnStart: number): DispatchCycleResult {
  const now = nowMsAdapter();
  const code = err instanceof CapcliDomainError ? err.diagnostic.code : "E_WORKER_CRASH";
  const culprit = err instanceof CapcliDomainError ? err.diagnostic.culprit : "cell";
  let reason = err instanceof Error ? err.message : String(err);
  if (err instanceof CapcliDomainError) reason = err.diagnostic.remedy;
  const plan = planTurnFaultCore(sig, code, culprit, reason, now, now - turnStart);
  const res = commitTurnFaultPlanAdapter(store, plan);
  if (plan.pauseEngineDispatch) throw err;
  return res;
}

async function executeSingleTurn(
  store: EngineStoreHandle,
  bundleDir: string,
  sig: SignalRow,
  turnStart: number,
  limits: SystemLimits,
): Promise<DispatchCycleResult> {
  try {
    const prep = prepareTurnExecution(store, bundleDir, sig, turnStart, limits, () => undefined);
    if (prep.kind === "staged") return prep.result;
    const output = await runColdCellWorker(bundleDir, prep.turnInput, limits.timeout_ms, prep.turnCtx.wireBytesCeiling, prep.vaultLiterals);
    return finalizeTurnExecution(store, sig, prep.turnCtx, prep.turnInput, output, prep.vaultLiterals, turnStart, limits.dedup_ttl_ms);
  } catch (err) {
    return recordTurnFailure(store, sig, err, turnStart);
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
    try {
      const prep = prepareTurnExecution(store, bundleDir, sig, tickNow, limits, () => undefined);
      const cycle =
        prep.kind === "staged"
          ? prep.result
          : finalizeTurnExecution(
              store,
              sig,
              prep.turnCtx,
              prep.turnInput,
              runColdCellWorkerSync(bundleDir, prep.turnInput, limits.timeout_ms, prep.turnCtx.wireBytesCeiling, prep.vaultLiterals),
              prep.vaultLiterals,
              tickNow,
              limits.dedup_ttl_ms,
            );
      committed += cycle.committed;
      failed += cycle.failed;
    } catch (err) {
      const fault = recordTurnFailure(store, sig, err, tickNow);
      committed += fault.committed;
      failed += fault.failed;
    }
  }
  return { claimed: claimed.length, committed, failed };
}

export async function simulateTurn(
  store: EngineStoreHandle,
  bundleDir: string,
  input: SimulateTurnInput,
  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
): Promise<SimulateTurnResult> {
  const now = input.tsOverride ?? nowMsAdapter();
  const parsedRegistry = readParsedRegistry(store);
  if (input.target.startsWith("io.")) {
    const rawAdm = readAdmissionRowsAdapter(store, "", "", input.scopeKey, input.permitId);
    const adm = buildAdmissionContextCore(readInstanceConfig(store).env, input.target, input.payload, parsedRegistry, rawAdm);
    const wouldDeny =
      matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget)) && canSatisfyTaintCore(input.taint, true)
        ? []
        : (["E_CONTRACT_VIOLATION"] as const);
    const [, resourceId = "", op = ""] = input.target.split(".");
    const effects: readonly Effect[] = [{ kind: "Io", resource_id: resourceId, op, request: input.payload, reply_to: "" }];
    return {
      pre_state: null,
      pre_state_source: "live",
      pre_status: null,
      next_status: null,
      effects,
      logs: [],
      would_deny: wouldDeny,
      state_modified: false,
    };
  }
  const meta = resolveDryRunMessageMetaCore(parsedRegistry, input.target);
  const syntheticSig = buildSyntheticDryRunSignalCore(input, meta.cellSchemaVer, now);
  const parsedTarget = parseCellTargetCore(syntheticSig.target);
  const rawAdm = readAdmissionRowsAdapter(store, parsedTarget.cellType, parsedTarget.partitionKey, input.scopeKey, input.permitId);
  const adm = buildAdmissionContextCore(readInstanceConfig(store).env, syntheticSig.target, input.payload, parsedRegistry, rawAdm);
  const rawTurn = readTurnRowsAdapter(store, syntheticSig);
  const turnCtx = buildDryRunTurnContextCore(syntheticSig, parsedRegistry, rawTurn, input.preStateOverride, limits);
  const rawPreState = turnCtx.preStateJson !== null ? parseJcs(turnCtx.preStateJson) : null;
  const upcasted = await upcastFixtureInput(
    bundleDir,
    input.sourceSchemaVer ?? meta.cellSchemaVer,
    meta.cellSchemaVer,
    meta.msgName,
    rawPreState,
    input.payload,
    limits.timeout_ms,
  );
  const schemaErrors = validateSchemaNodeCore(meta.schema, upcasted.payload);
  if (schemaErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", schemaErrors[0] ?? "schema mismatch", "caller");
  const prefetched =
    input.prefetchedOverride ?? executeTurnPrefetches(store, input.scopeKey, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
  let fenceMatch = true;
  if (input.viewFence !== undefined) {
    const viewSql = readOptionalEngineTextAdapter(`${bundleDir}/views/${input.viewFence.view_id}.sql`) ?? "";
    const fenceDef = buildFenceViewDefCore(input.viewFence.view_id, viewSql, parsedRegistry);
    const actualSha = executeViewQuery(store, fenceDef, {
      scopeKey: input.scopeKey,
      params: input.viewFence.params,
      afterKey: input.viewFence.window?.after_key,
      cutKey: input.viewFence.window?.cut_key,
    }).result_sha256;
    fenceMatch = actualSha === input.viewFence.expected_result_sha256;
  }
  const wouldDeny = evaluateDryRunWouldDenyCore(input, adm, turnCtx, rawTurn.cell, fenceMatch, now);
  const vaultLiterals = Object.values(resolveVaultSecretsAdapter(turnCtx.vaultRefs, deriveStateDirFromDbPathCore(store.dbPath)));
  const turnInput: TurnInputEnvelope = {
    ...buildTurnInputCore(syntheticSig, now, turnCtx, prefetched),
    state: upcasted.state,
    payload: upcasted.payload,
  };
  const output = await runColdCellWorker(bundleDir, turnInput, limits.timeout_ms, turnCtx.wireBytesCeiling, vaultLiterals);
  const nextStatus = validateTurnOutputEffects(turnCtx, output, vaultLiterals);
  const preStateSource = input.preStateOverride !== undefined ? (input.preStateSource ?? "override") : "live";
  return {
    pre_state: upcasted.state,
    pre_state_source: preStateSource,
    pre_status: turnCtx.preStateStatus,
    next_status: nextStatus,
    effects: output.effects,
    logs: output.logs,
    would_deny: wouldDeny,
    state_modified: false,
  };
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
