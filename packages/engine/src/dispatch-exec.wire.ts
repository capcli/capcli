import {
  type CapcliDomainError,
  type Culprit,
  type DiagnosticCode,
  type DispatchCycleResult,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type SchemaNode,
  type SystemLimits,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type TurnViewData,
  type ViewDefinition,
  type ViewFenceSpec,
  canonicalizeJcs,
  createCapcliError,
  parseJcs,
} from "@capcli/protocol";
import { sha256HexAdapter } from "./crypto.adapter";
import {
  assertAdmissionTurnCeilingCore,
  assertCellTurnBudgetCore,
  buildFenceViewDefCore,
  computeLeaseExpiryCore,
  computeWorkerBatchSizeCore,
} from "./dispatch-admission.core";
import { planTurnCommitCore, planTurnFaultCore } from "./dispatch-plan.core";
import {
  assertPreTurnPermitCore,
  assertSignalEffectsAllowedCore,
  buildClaimedTurnContextCore,
  buildTurnInputCore,
  extractEffectOutputChecksCore,
  extractMutatedStatusCore,
  validateDeclaredTransitionsCore,
} from "./dispatch-turn.core";
import type { ClaimedPrefetchRequest, ClaimedTurnContext } from "./driver.types";
import type { EngineRegistry } from "./engine-registry.types";
import { evaluatePreTurnFenceCore } from "./fence.core";
import { readFreeDiskPctAdapter, readOptionalFileTextAdapter } from "./fs-safe.adapter";
import { validateSchemaNodeCore } from "./json-schema.core";
import { assertNoVaultLeakCore, redactSecrets } from "./privacy.core";
import { nowMsAdapter, stderrLogAdapter, utf8ByteLengthAdapter } from "./runtime.adapter";
import { stageIoProbeOutbox } from "./sqlite-outbox.wire";
import { claimNextSignals, preDebitPermitBudget, readTurnRows } from "./sqlite-signals-claim.wire";
import { reclaimExpiredLeasesDb } from "./sqlite-signals-lease.wire";
import { commitTurnFaultPlan, commitTurnPlan } from "./sqlite-signals-write.wire";
import { assertDiskMarginCore, deriveStateDirFromDbPathCore } from "./store.core";
import type { SignalRow } from "./store.types";
import { readActiveRegistry, readInstanceConfig } from "./store.wire";
import { resolveVaultSecrets } from "./vault.wire";
import { computeViewResultHashCore } from "./view.core";
import { executeViewQuery } from "./view.wire";

export type PreparedTurn =
  | { readonly kind: "staged"; readonly result: DispatchCycleResult }
  | {
      readonly kind: "worker";
      readonly turnCtx: ClaimedTurnContext;
      readonly turnInput: TurnInputEnvelope;
      readonly prefetched: Readonly<Record<string, TurnViewData>>;
      readonly registry: EngineRegistry | null;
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
    totalBytes += utf8ByteLengthAdapter(canonicalizeJcs(entry));
    if (totalBytes > maxPrefetchBytes) {
      throw createCapcliError("E_PREFETCH_OVERFLOW", `prefetch exceeded ${maxPrefetchBytes} bytes`, "cell", totalBytes, maxPrefetchBytes);
    }
    out[req.slot] = entry;
  }
  return out;
}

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
  return canonicalizeJcs(redacted);
};

export function resolveFenceViewSha(
  store: EngineStoreHandle,
  bundleDir: string,
  viewFence: ViewFenceSpec,
  scopeKey: string,
  registry: EngineRegistry | null,
): string {
  const viewId = viewFence.view_id;
  const sql = readOptionalFileTextAdapter(`${bundleDir}/views/${viewId}.sql`) ?? null;
  if (sql === null || sql.length === 0)
    throw createCapcliError("E_CONTRACT_VIOLATION", `no sql resolvable for fence view ${viewId}`, "caller");
  const def = buildFenceViewDefCore(viewId, sql, registry);
  const win = viewFence.window;
  const envelope = executeViewQuery(store, def, { scopeKey, params: viewFence.params, afterKey: win?.after_key, cutKey: win?.cut_key });
  if (win?.fields === undefined || win.fields.length === 0) return envelope.result_sha256;
  const wanted = new Set(win.fields);
  const projected: readonly JcsObject[] = envelope.items.map((row) => {
    const out: Record<string, JcsValue> = {};
    for (const [k, v] of Object.entries(row)) if (wanted.has(k)) out[k] = v;
    return out;
  });
  return computeViewResultHashCore(projected, envelope.pagination, def.volatileCols, sha256HexAdapter);
}

export const resolveViewDefFromBundle =
  (bundleDir: string, registry: EngineRegistry | null): ((viewId: string) => ViewDefinition | null) =>
  (viewId: string) => {
    const sql = readOptionalFileTextAdapter(`${bundleDir}/views/${viewId}.sql`);
    return sql === null || sql.length === 0 || registry?.views[viewId] === undefined ? null : buildFenceViewDefCore(viewId, sql, registry);
  };

export function prepareTurnExecution(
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
    readTurnRows(store, sig),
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
  preDebitPermitBudget(store, sig.permit_id, sig.root_id, 1);
  markDebited();
  if (sig.target.startsWith("io.")) return { kind: "staged", result: stageIoProbeOutbox(store, sig, turnStart) };
  const prefetched = executeTurnPrefetches(store, sig.scope_key, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
  const vaultLiterals = Object.values(resolveVaultSecrets(turnCtx.vaultRefs, deriveStateDirFromDbPathCore(store.dbPath)));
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
  registry: EngineRegistry | null,
): string | null {
  assertNoVaultLeakCore(canonicalizeJcs(output), vaultLiterals);
  assertSignalEffectsAllowedCore(output.effects, turnCtx.cellMode, turnCtx.requiredRights, turnCtx.cellType, turnCtx.partitionKey);
  const resolveIoRes = (rid: string, op: string) => registry?.resources[rid]?.operations[op]?.res;
  for (const check of extractEffectOutputChecksCore(output.effects, turnCtx.stateSchema, turnCtx.outboundSchemas)) {
    const errors = validateSchemaNodeCore(check.schema, check.value, resolveIoRes);
    if (errors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", `${check.label}: ${errors[0] ?? "schema mismatch"}`, "cell");
  }
  const nextStatus = extractMutatedStatusCore(output.effects);
  validateDeclaredTransitionsCore(turnCtx.preStateStatus, nextStatus, turnCtx.allowedTransitions);
  return nextStatus;
}

export function finalizeTurnExecution(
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
  validateTurnOutputEffects(turnCtx, output, vaultLiterals, registry);
  const rawPreState = turnCtx.preStateJson !== null ? parseJcs(turnCtx.preStateJson) : null;
  const redactedState = rawPreState !== null && turnCtx.stateSchema !== null ? redactSecrets(rawPreState, turnCtx.stateSchema) : null;
  const redactedInput = canonicalizeJcs({
    ...turnInput,
    state: redactedState,
    payload: turnCtx.inputSchema !== null ? redactSecrets(turnInput.payload, turnCtx.inputSchema) : turnInput.payload,
  });
  const now = nowMsAdapter();
  const plan = planTurnCommitCore(
    sig,
    turnCtx,
    output,
    redactedInput,
    redactPrefetchedViews(prefetched, registry),
    redactedState !== null ? canonicalizeJcs(redactedState) : null,
    now,
    now - turnStart,
    sha256HexAdapter,
  );
  const txnStart = nowMsAdapter();
  const committed = commitTurnPlan(store, plan);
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

export function recordTurnFailure(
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
  inputSchema: SchemaNode | null = null,
): DispatchCycleResult {
  const now = nowMsAdapter();
  const redactedInputJson = inputSchema !== null ? canonicalizeJcs(redactSecrets(parseJcs(sig.payload_ref), inputSchema)) : sig.payload_ref;
  const plan = planTurnFaultCore(
    sig,
    fault.code,
    fault.culprit,
    fault.reason,
    now,
    now - turnStart,
    limits.max_attempts,
    budgetDebited,
    sha256HexAdapter,
    redactedInputJson,
  );
  const res = commitTurnFaultPlan(store, plan);
  if (plan.pauseEngineDispatch) throw fault.domainError ?? createCapcliError(fault.code, fault.reason, fault.culprit);
  return res;
}

export function claimDispatchBatch(
  store: EngineStoreHandle,
  tickNow: number,
  limits: SystemLimits,
  maxBatch?: number,
): readonly SignalRow[] {
  reclaimExpiredLeasesDb(store, tickNow, "E_LEASE_RECLAIMED");
  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const batchSize = maxBatch ?? computeWorkerBatchSizeCore(readInstanceConfig(store).max_workers);
  return claimNextSignals(store, computeLeaseExpiryCore(tickNow, limits.lease_ttl_ms), batchSize, tickNow);
}
