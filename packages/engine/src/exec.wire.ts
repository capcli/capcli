import {
  type CapcliDomainError,
  type Culprit,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type DiagnosticCode,
  type DispatchCycleResult,
  FROZEN_LIMITS,
  type InstanceConfig,
  type MirrorLease,
  type RegistryJson,
  type SchemaNode,
  type SecretLeakConfidence,
  type SimulateTurnInput,
  type SimulateTurnResult,
  type SystemLimits,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  canonicalizeJcs,
  createCapcliError,
  deriveRequiredRightCore,
  failCore,
  parseJcs,
  parseSignalTarget,
  resolveModuleFieldsCore,
  resolvePartition,
  validateSchemaNode,
} from "@capcli/protocol";
import { hmacSha256Hex, nowMs, writeStderrJsonLog } from "@capcli/runtime";
import {
  assertAdmissionTurnCeilingCore,
  assertCellTurnBudgetCore,
  assertPrivateModuleTargetCore,
  buildAdmissionContextCore,
  buildSyntheticDryRunSignalCore,
  collectPreTurnDenialsCore,
  evaluateAdmissionFenceCore,
  privateModuleDenialCore,
  resolveDryRunMessageMetaCore,
} from "./admit.core.js";
import { readAdmissionRowsStore } from "./admit.wire.js";
import { claimDispatchBatch, preDebitPermitBudget, readTurnRows } from "./claim.wire.js";
import { planTurnCommitCore, planTurnFaultCore } from "./dispatch.core.js";
import type {
  AdmissionContext,
  AdmissionRows,
  ClaimedTurnContext,
  EngineExecDeps,
  EngineStore,
  PreparedTurnContext,
  SignalRow,
  WorkerRunOptions,
} from "./engine.types.js";
import { buildDryRunTurnContextCore, evaluateDryRunWouldDenyCore } from "./exec.core.js";
import {
  assertPreTurnPermitCore,
  buildClaimedTurnContextCore,
  buildTurnInputCore,
  extractFaultInfoCore,
  validateTurnOutputEffects,
} from "./exec.core.js";
import { readActiveRegistry } from "./instance.wire.js";
import { assertMirrorFreshForWrite, shipMirrorForWrite } from "./mirror.wire.js";
import { commitTurnFaultPlan, commitTurnPlan, stageIoProbeOutbox } from "./outbox.wire.js";
import { collectTurnSecretLeafStringsCore } from "./registry.core.js";
import { redactSecrets, scrubSecretLeafStrings } from "./registry.core.js";
import { beginInFlightTurn, endInFlightTurn, mirrorSyncEnabledForStore, readWriteSeq } from "./store.wire.js";
import {
  type ExecutionContext,
  assertVaultScanAvailable,
  cellWorkerPath,
  coldWorkerArgs,
  executeTurnPrefetches,
  loadExecutionContext,
  redactPrefetchedViews,
  redactVaultText,
  resolveFenceViewSha,
  resolveViewDefFromBundle,
  runColdCellWorker,
  upcastFixtureInput,
} from "./worker.wire.js";

export type PreparedLiveTurn =
  | { readonly kind: "staged"; readonly result: DispatchCycleResult }
  | (PreparedTurnContext & { readonly kind: "worker"; readonly workerOpts: WorkerRunOptions });

export type PreparedDryRunTurn =
  | { readonly kind: "dry_run_io"; readonly result: SimulateTurnResult }
  | {
      readonly kind: "dry_run";
      readonly turnCtx: ClaimedTurnContext;
      readonly turnInput: TurnInputEnvelope;
      readonly workerFile: string;
      readonly workerOpts: WorkerRunOptions;
      readonly registry: RegistryJson | null;
      readonly effectiveLimits: SystemLimits;
      readonly preState: SimulateTurnResult["pre_state"];
      readonly preStateSource: SimulateTurnResult["pre_state_source"];
      readonly wouldDeny: readonly DiagnosticCode[];
    };

export interface PrepareLiveTurnInput {
  readonly store: EngineStore;
  readonly bundleDir: string;
  readonly sig: SignalRow;
  readonly turnStart: number;
  readonly limits: SystemLimits;
  readonly markDebited: () => void;
  readonly deps: EngineExecDeps;
}

export interface PrepareDryRunTurnInput {
  readonly store: EngineStore;
  readonly bundleDir: string;
  readonly input: SimulateTurnInput;
  readonly now: number;
  readonly limits?: SystemLimits | undefined;
  readonly deps: EngineExecDeps;
  readonly caller_module?: string | undefined;
}

const loadExecRegistry = (store: EngineStore, deps: EngineExecDeps) => {
  const exec = loadExecutionContext(store, deps);
  return { exec, registry: exec.registry() };
};

export async function prepareLiveTurn(input: PrepareLiveTurnInput): Promise<PreparedLiveTurn> {
  const { store, bundleDir, sig, turnStart, limits, markDebited, deps } = input;
  const { exec, registry } = loadExecRegistry(store, deps);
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
    if (turnCtx.fenceSpec !== null) {
      const fields = resolveModuleFieldsCore(registry, "views", turnCtx.fenceSpec.view_id);
      assertPrivateModuleTargetCore({
        entity: turnCtx.fenceSpec.view_id,
        target_module: fields.module,
        visibility: fields.visibility,
        caller_module: turnCtx.caller_module,
      });
    }
    const fenceSha =
      turnCtx.fenceSpec !== null ? await resolveFenceViewSha(deps, bundleDir, turnCtx.fenceSpec, sig.scope_key, registry) : null;
    const fenceDenial =
      evaluateAdmissionFenceCore({
        kind: "epoch",
        expected_epoch: turnCtx.expected_epoch,
        liveEpoch: turnCtx.liveEpoch,
        targetKey: sig.target,
        fenceCols: [],
      }) ?? evaluateAdmissionFenceCore({ kind: "view", viewFence: turnCtx.fenceSpec, actualResultSha256: fenceSha });
    if (fenceDenial !== null) throw fenceDenial.error;
  }
  preDebitPermitBudget(store, sig.permit_id, sig.root_id, 1, sig.causation_id === null || sig.permit_id === sig.root_id);
  markDebited();
  if (sig.target.startsWith("io.")) return { kind: "staged", result: stageIoProbeOutbox(store, sig, turnStart) };
  const prefetched = await executeTurnPrefetches(deps, sig.scope_key, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
  return {
    kind: "worker",
    turnCtx,
    turnInput: buildTurnInputCore(sig, turnStart, turnCtx, prefetched),
    prefetched,
    registry,
    workerOpts: exec.workerOpts(),
  };
}

export async function prepareDryRunTurn(args: PrepareDryRunTurnInput): Promise<PreparedDryRunTurn> {
  const { store, bundleDir, input, now, deps } = args;
  const { exec, registry } = loadExecRegistry(store, deps);
  const effectiveLimits = args.limits ?? registry?.limits ?? DEFAULT_SYSTEM_LIMITS;
  if (input.target.startsWith("io.")) return { kind: "dry_run_io", result: simulateIoDryRun(store, input, registry, now, exec) };
  assertVaultScanAvailable(exec);
  const config = exec.config();
  const workerOpts = exec.workerOpts();
  const meta = resolveDryRunMessageMetaCore(registry, input.target);
  const syntheticSig = buildSyntheticDryRunSignalCore(input, meta.cellSchemaVer, now);
  const parsedTarget = parseSignalTarget(syntheticSig.target);
  const resolved = resolvePartition(
    {
      parsed: parsedTarget,
      concurrency: parsedTarget.kind === "cell" ? registry?.cells[parsedTarget.cell_id]?.concurrency : undefined,
      payload: input.payload,
    },
    "dry_run",
  );
  const cellId = resolved.cell_id ?? "";
  const partition_key = resolved.partition_key ?? "";
  const rawAdm = readAdmissionRowsStore(store, cellId, partition_key, input.scope_key, input.permit_id);
  const adm = buildAdmissionContextCore(config.env, syntheticSig.target, input.payload, registry, rawAdm, args.caller_module);
  const rawTurn = readTurnRows(store, syntheticSig);
  const turnCtx = buildDryRunTurnContextCore({
    signal: syntheticSig,
    registry,
    raw: rawTurn,
    preStateOverride: input.pre_state_override,
    limits: effectiveLimits,
    resolveViewDef: resolveViewDefFromBundle(bundleDir, registry),
  });
  const rawPreState = turnCtx.preStateJson !== null ? parseJcs(turnCtx.preStateJson) : null;
  const workerFile = cellWorkerPath(bundleDir, cellId);
  const upcasted = await upcastFixtureInput({
    workerFile,
    fromVer: input.source_schema_ver ?? meta.cellSchemaVer,
    toVer: meta.cellSchemaVer,
    message: meta.msgName,
    state: rawPreState,
    payload: input.payload,
    timeoutMs: effectiveLimits.timeout_ms,
    opts: workerOpts,
  });
  const schemaInvalid =
    validateSchemaNode(meta.schema, upcasted.payload, (rid, op) => registry?.resources[rid]?.operations[op]?.res).length > 0;
  const prefetched =
    input.prefetched_override ??
    (await executeTurnPrefetches(deps, input.scope_key, turnCtx.prefetchDefs, effectiveLimits.max_prefetch_bytes));
  const fenceFields = input.view_fence === undefined ? {} : resolveModuleFieldsCore(registry, "views", input.view_fence.view_id);
  const fenceDenied =
    input.view_fence !== undefined &&
    privateModuleDenialCore({
      entity: input.view_fence.view_id,
      target_module: fenceFields.module,
      visibility: fenceFields.visibility,
      caller_module: args.caller_module,
    }) !== null;
  const actualViewFenceSha256 =
    input.view_fence === undefined || fenceDenied
      ? null
      : await resolveFenceViewSha(deps, bundleDir, input.view_fence, input.scope_key, registry);
  const baseWouldDeny = evaluateDryRunWouldDenyCore({
    input: fenceDenied ? { ...input, view_fence: undefined } : input,
    adm,
    turnCtx,
    signal: syntheticSig,
    rawCell: rawTurn.cell,
    actualViewFenceSha256,
    nowMs: now,
  });
  const wouldDeny =
    (schemaInvalid || fenceDenied) && !baseWouldDeny.includes(DiagCode.E_CONTRACT_VIOLATION)
      ? [...baseWouldDeny, DiagCode.E_CONTRACT_VIOLATION]
      : baseWouldDeny;
  return {
    kind: "dry_run",
    turnCtx,
    turnInput: { ...buildTurnInputCore(syntheticSig, now, turnCtx, prefetched), state: upcasted.state, payload: upcasted.payload },
    workerFile,
    workerOpts,
    registry,
    effectiveLimits,
    preState: upcasted.state,
    preStateSource: input.pre_state_override !== undefined ? (input.pre_state_source ?? "override") : "live",
    wouldDeny,
  };
}

const ioDryRunWouldDeny = (args: {
  readonly config: InstanceConfig;
  readonly adm: AdmissionContext;
  readonly rawAdm: AdmissionRows;
  readonly input: SimulateTurnInput;
  readonly opSpec: { readonly req: SchemaNode };
  readonly now: number;
}): DiagnosticCode[] => {
  const { config, adm, rawAdm, input, opSpec, now } = args;
  const permit = rawAdm.permit;
  const policyCodes =
    permit === null
      ? []
      : collectPreTurnDenialsCore({
          permitRevoked: permit.revoked_at !== null,
          rootRevoked: false,
          permitExpiresAt: permit.expires_at,
          permitPausedUntil: permit.paused_until,
          permitBudget: permit.turn_budget,
          rootBudget: permit.turn_budget,
          continuation: false,
          permitScopeKey: adm.permitScopeKey,
          scope_key: input.scope_key,
          requiredRight: deriveRequiredRightCore(adm.resolved_target),
          permitRights: adm.permitRights,
          taint: input.taint,
          requireClean: true,
          target: adm.resolved_target,
          liveEpoch: adm.liveEpoch,
          nowMs: now,
        }).map((d) => d.code);
  return [
    ...(config.sim.mode === "prod-only" && config.env !== "prod" ? [DiagCode.E_ENV_MISMATCH] : []),
    ...policyCodes,
    ...(validateSchemaNode(opSpec.req, input.payload).length > 0 ? [DiagCode.E_CONTRACT_VIOLATION] : []),
  ];
};

function simulateIoDryRun(
  store: EngineStore,
  input: SimulateTurnInput,
  registry: RegistryJson | null,
  now: number,
  exec: ExecutionContext,
): SimulateTurnResult {
  const parsed = parseSignalTarget(input.target);
  const opSpec = parsed.kind === "io" ? registry?.resources[parsed.resource_id]?.operations[parsed.op] : undefined;
  if (parsed.kind !== "io" || opSpec === undefined) failCore(DiagCode.E_NEEDS_INPUT, `unknown io target ${input.target}`, "caller");
  const config = exec.config();
  const rawAdm = readAdmissionRowsStore(store, "", "", input.scope_key, input.permit_id);
  const adm = buildAdmissionContextCore(config.env, input.target, input.payload, registry, rawAdm);
  return {
    pre_state: null,
    pre_state_source: "live",
    pre_status: null,
    next_status: null,
    effects: [{ kind: "Io", resource_id: parsed.resource_id, op: parsed.op, request: input.payload, reply_to: "" }],
    logs: [],
    would_deny: ioDryRunWouldDeny({ config, adm, rawAdm, input, opSpec, now }),
    state_modified: false,
  };
}

export async function simulateTurn(
  store: EngineStore,
  bundleDir: string,
  input: SimulateTurnInput,
  now: number,
  limits: SystemLimits | undefined,
  deps: EngineExecDeps,
  caller_module?: string,
): Promise<SimulateTurnResult> {
  const prep = await prepareDryRunTurn({ store, bundleDir, input, now, limits, deps, caller_module });
  if (prep.kind === "dry_run_io") return prep.result;
  const output = await runColdCellWorker(
    coldWorkerArgs(prep, prep.workerFile, prep.turnInput, prep.effectiveLimits.timeout_ms, deps.vault_scan),
  );
  return {
    pre_state: prep.preState,
    pre_state_source: prep.preStateSource,
    pre_status: prep.turnCtx.preStateStatus,
    next_status: validateTurnOutputEffects(prep.turnCtx, output, prep.registry),
    effects: output.effects,
    logs: output.logs,
    would_deny: prep.wouldDeny,
    state_modified: false,
  };
}

async function executeSingleTurn(
  store: EngineStore,
  bundleDir: string,
  sig: SignalRow,
  turnStart: number,
  limits: SystemLimits,
  deps: EngineExecDeps,
): Promise<DispatchCycleResult> {
  let budgetDebited = false;
  let inputSchema: SchemaNode | null = null;
  const realStart = nowMs();
  beginInFlightTurn(store);
  try {
    const prep = await prepareLiveTurn({
      store,
      bundleDir,
      sig,
      turnStart,
      limits,
      deps,
      markDebited: () => {
        budgetDebited = true;
      },
    });
    if (prep.kind === "staged") return prep.result;
    inputSchema = prep.turnCtx.inputSchema;
    const exec = loadExecutionContext(store, deps);
    assertVaultScanAvailable(exec);
    const parsedTarget = parseSignalTarget(sig.target);
    let workerCellId = "";
    if (sig.target_cell !== null && sig.target_cell.length > 0) workerCellId = sig.target_cell;
    else if (parsedTarget.kind === "cell") workerCellId = parsedTarget.cell_id;
    const output = await runColdCellWorker(
      coldWorkerArgs(prep, cellWorkerPath(bundleDir, workerCellId), prep.turnInput, limits.timeout_ms, deps.vault_scan),
    );
    return await finalizeTurnExecution({
      store,
      deps,
      sig,
      turnCtx: prep.turnCtx,
      turnInput: prep.turnInput,
      prefetched: prep.prefetched,
      registry: prep.registry,
      output,
      turnStart,
      durationMs: nowMs() - realStart,
    });
  } catch (err) {
    return recordTurnFailure({
      store,
      sig,
      fault: extractFaultInfoCore(err instanceof Error ? err : null),
      turnStart,
      limits,
      budgetDebited,
      inputSchema,
      deps,
      durationMs: nowMs() - realStart,
    });
  } finally {
    endInFlightTurn(store);
  }
}

const assertAllSettledCore = <T>(settled: readonly PromiseSettledResult<T>[], label: string): void => {
  const reasons: readonly unknown[] = settled
    .filter((r): r is PromiseRejectedResult => r.status === "rejected")
    .map((r): unknown => r.reason);
  if (reasons.length === 1) throw reasons[0];
  if (reasons.length > 1) throw new AggregateError(reasons, `${reasons.length} ${label} failures`);
};

export async function runDispatchTick(
  store: EngineStore,
  bundleDir: string,
  tickNow: number,
  limits: SystemLimits | undefined,
  deps: EngineExecDeps,
): Promise<DispatchCycleResult & { readonly mirror?: MirrorLease | undefined }> {
  const mirror = deps.mirror ?? undefined;
  const lease = await assertMirrorFreshForWrite(store, mirror, tickNow);
  const writeSeqBefore = readWriteSeq(store);
  const effectiveLimits = limits ?? readActiveRegistry(store)?.limits ?? DEFAULT_SYSTEM_LIMITS;
  const claimed = claimDispatchBatch(store, tickNow, effectiveLimits);
  const settled = await Promise.allSettled(claimed.map((sig) => executeSingleTurn(store, bundleDir, sig, tickNow, effectiveLimits, deps)));
  const summary = settled.reduce(
    (acc, r) =>
      r.status === "fulfilled"
        ? { claimed: acc.claimed, committed: acc.committed + r.value.committed, failed: acc.failed + r.value.failed }
        : acc,
    { claimed: claimed.length, committed: 0, failed: 0 },
  );
  if (mirrorSyncEnabledForStore(store) && readWriteSeq(store) !== writeSeqBefore) {
    const refreshed = await shipMirrorForWrite(store, mirror, tickNow, lease);
    assertAllSettledCore(settled, "dispatch turn");
    return { ...summary, ...(refreshed !== undefined ? { mirror: refreshed } : {}) };
  }
  assertAllSettledCore(settled, "dispatch turn");
  return summary;
}

interface FinalizeTurnInput extends PreparedTurnContext {
  readonly store: EngineStore;
  readonly deps: EngineExecDeps;
  readonly sig: SignalRow;
  readonly output: TurnOutputEnvelope;
  readonly turnStart: number;
  readonly durationMs: number;
}

export async function finalizeTurnExecution(input: FinalizeTurnInput): Promise<DispatchCycleResult> {
  const { store, deps, sig, turnCtx, turnInput, prefetched, registry, output, turnStart, durationMs } = input;
  validateTurnOutputEffects(turnCtx, output, registry);
  const rawPreState = turnCtx.preStateJson !== null ? parseJcs(turnCtx.preStateJson) : null;
  const redactedState = rawPreState !== null && turnCtx.stateSchema !== null ? redactSecrets(rawPreState, turnCtx.stateSchema) : null;
  const redactedInput = canonicalizeJcs({
    ...turnInput,
    state: redactedState,
    payload: turnCtx.inputSchema !== null ? redactSecrets(turnInput.payload, turnCtx.inputSchema) : turnInput.payload,
  });
  const secretLeaves = collectTurnSecretLeafStringsCore(turnCtx, turnInput.payload, turnInput.state, output.effects);
  const exec = loadExecutionContext(store, deps);
  const redactedLogs: string[] = [];
  for (const log of output.logs) {
    let vaultRedacted: string;
    try {
      vaultRedacted = await redactVaultText(exec, log);
    } catch {
      vaultRedacted = "[REDACTED]";
    }
    redactedLogs.push(scrubSecretLeafStrings(vaultRedacted, secretLeaves));
  }
  const plan = planTurnCommitCore({
    signal: sig,
    ctx: turnCtx,
    output,
    redactedInputJson: redactedInput,
    redactedPrefetchedJson: redactPrefetchedViews(prefetched, registry),
    redactedPreStateJson: redactedState !== null ? canonicalizeJcs(redactedState) : null,
    redactedLogs,
    nowMs: turnStart,
    durationMs,
    hmac: hmacSha256Hex,
  });
  const txnStart = nowMs();
  const committed = commitTurnPlan(store, plan);
  const elapsed = nowMs() - txnStart;
  if (elapsed > FROZEN_LIMITS.TXN_CEILING_MS) {
    writeStderrJsonLog("txn_budget_exceeded", {
      op: "turn_commit",
      signal_id: sig.id,
      elapsed_ms: elapsed,
      ceiling_ms: FROZEN_LIMITS.TXN_CEILING_MS,
    });
  }
  return committed;
}

interface RecordTurnFailureInput {
  readonly store: EngineStore;
  readonly sig: SignalRow;
  readonly fault: {
    readonly code: DiagnosticCode;
    readonly culprit: Culprit;
    readonly reason: string;
    readonly domainError: CapcliDomainError | null;
    readonly leakConfidence?: SecretLeakConfidence | null | undefined;
  };
  readonly turnStart: number;
  readonly limits: SystemLimits;
  readonly budgetDebited: boolean;
  readonly inputSchema?: SchemaNode | null | undefined;
  readonly durationMs?: number | undefined;
  readonly deps: EngineExecDeps;
}

async function recordTurnFailure(input: RecordTurnFailureInput): Promise<DispatchCycleResult> {
  const { store, sig, fault, turnStart, limits, budgetDebited } = input;
  const inputSchema = input.inputSchema ?? null;
  const durationMs = input.durationMs ?? 0;
  const redactedInputJson = inputSchema !== null ? canonicalizeJcs(redactSecrets(parseJcs(sig.payload_ref), inputSchema)) : sig.payload_ref;
  const exec = loadExecutionContext(store, input.deps);
  let reason = fault.reason;
  try {
    reason = await redactVaultText(exec, fault.reason);
  } catch {
    reason = "[REDACTED]";
  }
  const plan = planTurnFaultCore({
    signal: sig,
    error_code: fault.code,
    culprit: fault.culprit,
    reason,
    nowMs: turnStart,
    durationMs,
    maxAttempts: limits.max_attempts,
    budgetDebited,
    hmac: hmacSha256Hex,
    redactedInputJson,
    leakConfidence: fault.leakConfidence ?? undefined,
  });
  const res = commitTurnFaultPlan(store, plan);
  if (plan.pauseEngineDispatch)
    throw fault.domainError ?? createCapcliError({ code: fault.code, remedy: fault.reason, culprit: fault.culprit });
  return res;
}
