import {
  type AdmissionEmitResult,
  type CapcliDomainError,
  type Culprit,
  DEFAULT_SYSTEM_LIMITS,
  type DiagnosticCode,
  type DispatchCycleResult,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type MirrorConfig,
  type MirrorLease,
  type SystemLimits,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type TurnViewData,
  type ViewDefinition,
  type ViewFenceSpec,
  type WaitStatus,
  createCapcliError,
  parseSignalTarget,
} from "@capcli/protocol";
import { assertStrictJcs, canonicalizeJcs, parseJcs } from "@capcli/sdk";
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
import type { ClaimedPrefetchRequest, ClaimedTurnContext, EngineRegistry } from "./driver.types";
import { evaluatePreTurnFenceCore } from "./fence.core";
import { readOptionalFileTextAdapter } from "./fs-safe.adapter";
import { readFreeDiskPctAdapter } from "./fs-safe.adapter";
import { extractFaultInfoAdapter } from "./isolation.adapter";
import { validateSchemaNodeCore } from "./json-schema.core";
import { refreshMirrorHeartbeat, shipWalChunks } from "./mirror.wire";
import { assertNoVaultLeakCore, redactSecrets } from "./privacy.core";
import { nowMsAdapter, stderrLogAdapter, utf8ByteLengthAdapter } from "./runtime.adapter";
import { stageIoProbeOutboxAdapter } from "./sqlite-outbox.adapter";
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
} from "./sqlite-signals.adapter";
import { assertDiskMarginCore, deriveStateDirFromDbPathCore } from "./store.core";
import type { JournalRow, SignalRow } from "./store.types";
import { readActiveRegistry, readInstanceConfig } from "./store.wire";
import { resolveVaultSecretsAdapter } from "./vault.adapter";
import { computeViewResultHashCore } from "./view.core";
import { executeViewQuery } from "./view.wire";
import { cellWorkerPath, runColdCellWorker, runColdCellWorkerSync } from "./worker.wire";

type PreparedTurn =
  | { readonly kind: "staged"; readonly result: DispatchCycleResult }
  | {
      readonly kind: "worker";
      readonly turnCtx: ClaimedTurnContext;
      readonly turnInput: TurnInputEnvelope;
      readonly prefetched: Readonly<Record<string, TurnViewData>>;
      readonly registry: EngineRegistry | null;
      readonly vaultLiterals: readonly string[];
    };

const targetCellIdOf = (sig: SignalRow): string => {
  if (sig.target_cell !== null && sig.target_cell.length > 0) return sig.target_cell;
  const parsed = parseSignalTarget(sig.target);
  return parsed.kind === "cell" ? parsed.cellId : "";
};

const canonicalizeEnvelopeText = (value: object): string => canonicalizeJcs(assertStrictJcs(value));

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
    totalBytes += utf8ByteLengthAdapter(canonicalizeJcs(assertStrictJcs(entry)));
    if (totalBytes > maxPrefetchBytes) {
      throw createCapcliError("E_PREFETCH_OVERFLOW", `prefetch exceeded ${maxPrefetchBytes} bytes`, "cell", totalBytes, maxPrefetchBytes);
    }
    out[req.slot] = entry;
  }
  return out;
}

/** Strip view columns marked `secret` before the prefetched payload is journalled. */
const redactPrefetchedViews = (prefetched: Readonly<Record<string, TurnViewData>>, registry: EngineRegistry | null): string => {
  const secretColsByView = new Map<string, readonly string[]>(Object.entries(registry?.views ?? {}).map(([id, v]) => [id, v.secretCols]));
  const redacted: Record<string, TurnViewData> = {};
  for (const [slot, view] of Object.entries(prefetched)) {
    const secretCols = new Set(secretColsByView.get(view.view_id) ?? []);
    redacted[slot] = {
      ...view,
      items: view.items.map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => !secretCols.has(k)))),
    };
  }
  return canonicalizeJcs(assertStrictJcs(redacted));
};

/** Resolve the fence view sha. Falls back to an injected default-view SQL resolver (never `""`). */
export function resolveFenceViewSha(
  store: EngineStoreHandle,
  bundleDir: string,
  viewFence: ViewFenceSpec,
  scopeKey: string,
  registry: EngineRegistry | null,
  resolveDefaultViewSql?: (viewId: string) => string | null,
): string {
  const viewId = viewFence.view_id;
  const sql = readOptionalFileTextAdapter(`${bundleDir}/views/${viewId}.sql`) ?? resolveDefaultViewSql?.(viewId) ?? null;
  if (sql === null || sql.length === 0) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `no sql resolvable for fence view ${viewId}`, "caller");
  }
  const def = buildFenceViewDefCore(viewId, sql, registry);
  const win = viewFence.window;
  const envelope = executeViewQuery(store, def, {
    scopeKey,
    params: viewFence.params,
    afterKey: win?.after_key,
    cutKey: win?.cut_key,
  });
  const fields = win?.fields;
  if (fields === undefined || fields.length === 0) return envelope.result_sha256;
  const wanted = new Set(fields);
  const projected: readonly JcsObject[] = envelope.items.map((row) => {
    const out: Record<string, JcsValue> = {};
    for (const [k, v] of Object.entries(row)) if (wanted.has(k)) out[k] = v;
    return out;
  });
  return computeViewResultHashCore(projected, envelope.pagination, def.volatileCols);
}

/** Bundle-file-backed view resolver wiring actual `cell.prefetch` / `msg.prefetch` bindings. */
export function resolveViewDefFromBundle(bundleDir: string, registry: EngineRegistry | null): (viewId: string) => ViewDefinition | null {
  return (viewId: string) => {
    const sql = readOptionalFileTextAdapter(`${bundleDir}/views/${viewId}.sql`);
    if (sql === null || sql.length === 0 || registry?.views[viewId] === undefined) return null;
    return buildFenceViewDefCore(viewId, sql, registry);
  };
}

function prepareTurnExecution(
  store: EngineStoreHandle,
  bundleDir: string,
  sig: SignalRow,
  turnStart: number,
  limits: SystemLimits,
  markDebited: () => void,
): PreparedTurn {
  const registry = readActiveRegistry(store);
  const turnCtx = buildClaimedTurnContextCore(
    sig,
    registry,
    readTurnRowsAdapter(store, sig),
    limits,
    resolveViewDefFromBundle(bundleDir, registry),
  );
  assertPreTurnPermitCore(turnCtx, sig, turnStart);
  assertCellTurnBudgetCore(sig.attempts, turnCtx.maxAttempts);
  assertAdmissionTurnCeilingCore(turnCtx.corrTurnCount, turnCtx.turnBudgetCeiling);
  if (!sig.target.startsWith("io.")) {
    const fenceSha = turnCtx.fence !== null ? resolveFenceViewSha(store, bundleDir, turnCtx.fence, sig.scope_key, registry) : "";
    evaluatePreTurnFenceCore(turnCtx.fence, fenceSha, turnCtx.liveEpoch, turnCtx.expectedEpoch);
  }
  preDebitPermitBudgetAdapter(store, sig.permit_id, sig.root_id, 1);
  markDebited();
  if (sig.target.startsWith("io.")) {
    return { kind: "staged", result: stageIoProbeOutboxAdapter(store, sig, turnStart) };
  }
  const prefetched = executeTurnPrefetches(store, sig.scope_key, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
  const vaultLiterals = Object.values(resolveVaultSecretsAdapter(turnCtx.vaultRefs, deriveStateDirFromDbPathCore(store.dbPath)));
  return {
    kind: "worker",
    turnCtx,
    turnInput: buildTurnInputCore(sig, turnStart, turnCtx, prefetched),
    prefetched,
    registry,
    vaultLiterals,
  };
}

export function validateTurnOutputEffects(
  turnCtx: ClaimedTurnContext,
  output: TurnOutputEnvelope,
  vaultLiterals: readonly string[],
): string | null {
  assertNoVaultLeakCore(canonicalizeEnvelopeText(output), vaultLiterals);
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
  prefetched: Readonly<Record<string, TurnViewData>>,
  registry: EngineRegistry | null,
  output: TurnOutputEnvelope,
  vaultLiterals: readonly string[],
  turnStart: number,
): DispatchCycleResult {
  validateTurnOutputEffects(turnCtx, output, vaultLiterals);
  const rawPreState = turnCtx.preStateJson !== null ? parseJcs(turnCtx.preStateJson) : null;
  const redactedState = rawPreState !== null && turnCtx.stateSchema !== null ? redactSecrets(rawPreState, turnCtx.stateSchema) : null;
  const redactedInput = canonicalizeEnvelopeText({
    ...turnInput,
    state: redactedState,
    payload: turnCtx.inputSchema !== null ? redactSecrets(turnInput.payload, turnCtx.inputSchema) : turnInput.payload,
  });
  const redactedPrefetchedJson = redactPrefetchedViews(prefetched, registry);

  const now = nowMsAdapter();
  const plan = planTurnCommitCore(
    sig,
    turnCtx,
    output,
    redactedInput,
    redactedPrefetchedJson,
    redactedState !== null ? canonicalizeJcs(redactedState) : null,
    now,
    now - turnStart,
  );
  const txnStart = nowMsAdapter();
  const committed = commitTurnPlanAdapter(store, plan);
  const elapsed = nowMsAdapter() - txnStart;
  if (elapsed > FROZEN_LIMITS.TXN_CEILING_MS) {
    stderrLogAdapter("txn_budget_exceeded", {
      op: "turn_commit",
      signal_id: sig.id,
      elapsed_ms: elapsed,
      ceiling_ms: FROZEN_LIMITS.TXN_CEILING_MS,
    });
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
  limits: SystemLimits,
  budgetDebited: boolean,
): DispatchCycleResult {
  const now = nowMsAdapter();
  const plan = planTurnFaultCore(sig, fault.code, fault.culprit, fault.reason, now, now - turnStart, limits.max_attempts, budgetDebited);
  const res = commitTurnFaultPlanAdapter(store, plan);
  if (plan.pauseEngineDispatch) {
    throw fault.domainError ?? createCapcliError(fault.code, fault.reason, fault.culprit);
  }
  return res;
}

function claimDispatchBatch(store: EngineStoreHandle, tickNow: number, limits: SystemLimits, maxBatch?: number): readonly SignalRow[] {
  reclaimExpiredLeasesAdapter(store, tickNow, "E_LEASE_RECLAIMED");
  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const batchSize = maxBatch ?? computeWorkerBatchSizeCore(readInstanceConfig(store).max_workers);
  return claimNextSignalsAdapter(store, computeLeaseExpiryCore(tickNow, limits.lease_ttl_ms), batchSize, tickNow);
}

async function executeSingleTurn(
  store: EngineStoreHandle,
  bundleDir: string,
  sig: SignalRow,
  turnStart: number,
  limits: SystemLimits,
): Promise<DispatchCycleResult> {
  let budgetDebited = false;
  try {
    const prep = prepareTurnExecution(store, bundleDir, sig, turnStart, limits, () => {
      budgetDebited = true;
    });
    if (prep.kind === "staged") return prep.result;
    const output = await runColdCellWorker(
      cellWorkerPath(bundleDir, targetCellIdOf(sig)),
      prep.turnInput,
      limits.timeout_ms,
      prep.turnCtx.wireBytesCeiling,
      prep.vaultLiterals,
    );
    return finalizeTurnExecution(
      store,
      sig,
      prep.turnCtx,
      prep.turnInput,
      prep.prefetched,
      prep.registry,
      output,
      prep.vaultLiterals,
      turnStart,
    );
  } catch (err) {
    return recordTurnFailure(store, sig, extractFaultInfoAdapter(err instanceof Error ? err : null), turnStart, limits, budgetDebited);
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
    let budgetDebited = false;
    try {
      const prep = prepareTurnExecution(store, bundleDir, sig, tickNow, limits, () => {
        budgetDebited = true;
      });
      const cycle =
        prep.kind === "staged"
          ? prep.result
          : finalizeTurnExecution(
              store,
              sig,
              prep.turnCtx,
              prep.turnInput,
              prep.prefetched,
              prep.registry,
              runColdCellWorkerSync(
                cellWorkerPath(bundleDir, targetCellIdOf(sig)),
                prep.turnInput,
                limits.timeout_ms,
                prep.turnCtx.wireBytesCeiling,
                prep.vaultLiterals,
              ),
              prep.vaultLiterals,
              tickNow,
            );
      committed += cycle.committed;
      failed += cycle.failed;
    } catch (err) {
      const fault = recordTurnFailure(
        store,
        sig,
        extractFaultInfoAdapter(err instanceof Error ? err : null),
        tickNow,
        limits,
        budgetDebited,
      );
      committed += fault.committed;
      failed += fault.failed;
    }
  }
  return { claimed: claimed.length, committed, failed };
}

export function reclaimExpiredLeases(store: EngineStoreHandle, nowMs?: number): number {
  return reclaimExpiredLeasesAdapter(store, nowMs ?? nowMsAdapter(), "E_LEASE_RECLAIMED");
}

export function waitCorrSettled(store: EngineStoreHandle, corrId: string, timeoutMs: number): Promise<WaitStatus> {
  return readWaitSignalStatusAdapter(store, corrId, timeoutMs, nowMsAdapter);
}

export function replayDlqSignal(store: EngineStoreHandle, signalId: string, dryRun: boolean): AdmissionEmitResult {
  return replayDlqSignalAdapter(store, signalId, dryRun, nowMsAdapter());
}

export function cancelSignal(store: EngineStoreHandle, cancelKey: string, scopeKey: string): number {
  return cancelSignalAdapter(store, cancelKey, scopeKey);
}

export function readJournalByCorr(store: EngineStoreHandle, corrId: string): readonly JournalRow[] {
  return readJournalByCorrAdapter(store, corrId);
}
