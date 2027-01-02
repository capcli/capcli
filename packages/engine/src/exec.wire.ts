import {
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type DiagnosticCode,
  type DispatchCycleResult,
  FROZEN_LIMITS,
  type InstanceConfig,
  type MirrorLease,
  type RegistryJson,
  type SchemaNode,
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
  FaultInfo,
  PreparedTurnContext,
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
import type { SignalRow } from "./store-rows.types.js";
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
  | (PreparedTurnContext & { readonly kind: "worker"; readonly worker_opts: WorkerRunOptions });

export type PreparedDryRunTurn =
  | { readonly kind: "dry_run_io"; readonly result: SimulateTurnResult }
  | {
      readonly kind: "dry_run";
      readonly turn_ctx: ClaimedTurnContext;
      readonly turn_input: TurnInputEnvelope;
      readonly workerFile: string;
      readonly worker_opts: WorkerRunOptions;
      readonly registry: RegistryJson | null;
      readonly effective_limits: SystemLimits;
      readonly pre_state: SimulateTurnResult["pre_state"];
      readonly pre_state_source: SimulateTurnResult["pre_state_source"];
      readonly would_deny: readonly DiagnosticCode[];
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
  const turn_ctx = buildClaimedTurnContextCore(
    sig,
    registry,
    readTurnRows(store, sig),
    limits,
    resolveViewDefFromBundle(bundleDir, registry),
  );
  assertPreTurnPermitCore(turn_ctx, sig, turnStart);
  assertCellTurnBudgetCore(sig.attempts, turn_ctx.max_attempts);
  assertAdmissionTurnCeilingCore(turn_ctx.corr_turn_count, turn_ctx.turn_budget_ceiling);
  if (!sig.target.startsWith("io.")) {
    if (turn_ctx.fence_spec !== null) {
      const fields = resolveModuleFieldsCore(registry, "views", turn_ctx.fence_spec.view_id);
      assertPrivateModuleTargetCore({
        entity: turn_ctx.fence_spec.view_id,
        target_module: fields.module,
        visibility: fields.visibility,
        caller_module: turn_ctx.caller_module,
      });
    }
    const fenceSha =
      turn_ctx.fence_spec !== null ? await resolveFenceViewSha(deps, bundleDir, turn_ctx.fence_spec, sig.scope_key, registry) : null;
    const fenceDenial =
      evaluateAdmissionFenceCore({
        kind: "epoch",
        expected_epoch: turn_ctx.expected_epoch,
        live_epoch: turn_ctx.live_epoch,
        target_key: sig.target,
        fence_cols: [],
      }) ?? evaluateAdmissionFenceCore({ kind: "view", view_fence: turn_ctx.fence_spec, actual_result_sha256: fenceSha });
    if (fenceDenial !== null) throw fenceDenial.error;
  }
  preDebitPermitBudget(store, sig.permit_id, sig.root_id, 1, sig.causation_id === null || sig.permit_id === sig.root_id);
  markDebited();
  if (sig.target.startsWith("io.")) return { kind: "staged", result: stageIoProbeOutbox(store, sig, turnStart) };
  const prefetched = await executeTurnPrefetches(deps, sig.scope_key, turn_ctx.prefetch_defs, limits.max_prefetch_bytes);
  return {
    kind: "worker",
    turn_ctx,
    turn_input: buildTurnInputCore(sig, turnStart, turn_ctx, prefetched),
    prefetched,
    registry,
    worker_opts: exec.worker_opts(),
  };
}

export async function prepareDryRunTurn(args: PrepareDryRunTurnInput): Promise<PreparedDryRunTurn> {
  const { store, bundleDir, input, now, deps } = args;
  const { exec, registry } = loadExecRegistry(store, deps);
  const effective_limits = args.limits ?? registry?.limits ?? DEFAULT_SYSTEM_LIMITS;
  if (input.target.startsWith("io.")) return { kind: "dry_run_io", result: simulateIoDryRun(store, input, registry, now, exec) };
  assertVaultScanAvailable(exec);
  const config = exec.config();
  const worker_opts = exec.worker_opts();
  const meta = resolveDryRunMessageMetaCore(registry, input.target);
  const syntheticSig = buildSyntheticDryRunSignalCore(input, meta.cell_schema_ver, now);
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
  const turn_ctx = buildDryRunTurnContextCore({
    signal: syntheticSig,
    registry,
    raw: rawTurn,
    preStateOverride: input.pre_state_override,
    limits: effective_limits,
    resolveViewDef: resolveViewDefFromBundle(bundleDir, registry),
  });
  const rawPreState = turn_ctx.pre_state_json !== null ? parseJcs(turn_ctx.pre_state_json) : null;
  const workerFile = cellWorkerPath(bundleDir, cellId);
  const upcasted = await upcastFixtureInput({
    workerFile,
    fromVer: input.source_schema_ver ?? meta.cell_schema_ver,
    toVer: meta.cell_schema_ver,
    message: meta.msg_name,
    state: rawPreState,
    payload: input.payload,
    timeoutMs: effective_limits.timeout_ms,
    opts: worker_opts,
  });
  const schemaInvalid =
    validateSchemaNode(meta.schema, upcasted.payload, (rid, op) => registry?.resources[rid]?.operations[op]?.res).length > 0;
  const prefetched =
    input.prefetched_override ??
    (await executeTurnPrefetches(deps, input.scope_key, turn_ctx.prefetch_defs, effective_limits.max_prefetch_bytes));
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
    turn_ctx,
    signal: syntheticSig,
    rawCell: rawTurn.cell,
    actualViewFenceSha256,
    nowMs: now,
  });
  const would_deny =
    (schemaInvalid || fenceDenied) && !baseWouldDeny.includes(DiagCode.E_CONTRACT_VIOLATION)
      ? [...baseWouldDeny, DiagCode.E_CONTRACT_VIOLATION]
      : baseWouldDeny;
  return {
    kind: "dry_run",
    turn_ctx,
    turn_input: { ...buildTurnInputCore(syntheticSig, now, turn_ctx, prefetched), state: upcasted.state, payload: upcasted.payload },
    workerFile,
    worker_opts,
    registry,
    effective_limits,
    pre_state: upcasted.state,
    pre_state_source: input.pre_state_override !== undefined ? (input.pre_state_source ?? "override") : "live",
    would_deny,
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
          permit_revoked: permit.revoked_at !== null,
          root_revoked: false,
          permit_expires_at: permit.expires_at,
          permit_paused_until: permit.paused_until,
          permit_budget: permit.turn_budget,
          root_budget: permit.turn_budget,
          continuation: false,
          permit_scope_key: adm.permit_scope_key,
          scope_key: input.scope_key,
          required_right: deriveRequiredRightCore(adm.resolved_target),
          permit_rights: adm.permit_rights,
          taint: input.taint,
          require_clean: true,
          target: adm.resolved_target,
          live_epoch: adm.live_epoch,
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
    coldWorkerArgs(prep, prep.workerFile, prep.turn_input, prep.effective_limits.timeout_ms, deps.vault_scan),
  );
  return {
    pre_state: prep.pre_state,
    pre_state_source: prep.pre_state_source,
    pre_status: prep.turn_ctx.pre_state_status,
    next_status: validateTurnOutputEffects(prep.turn_ctx, output, prep.registry),
    effects: output.effects,
    logs: output.logs,
    would_deny: prep.would_deny,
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
  let budget_debited = false;
  let input_schema: SchemaNode | null = null;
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
        budget_debited = true;
      },
    });
    if (prep.kind === "staged") return prep.result;
    input_schema = prep.turn_ctx.input_schema;
    const exec = loadExecutionContext(store, deps);
    assertVaultScanAvailable(exec);
    const parsedTarget = parseSignalTarget(sig.target);
    let workerCellId = "";
    if (sig.target_cell !== null && sig.target_cell.length > 0) workerCellId = sig.target_cell;
    else if (parsedTarget.kind === "cell") workerCellId = parsedTarget.cell_id;
    const output = await runColdCellWorker(
      coldWorkerArgs(prep, cellWorkerPath(bundleDir, workerCellId), prep.turn_input, limits.timeout_ms, deps.vault_scan),
    );
    return await finalizeTurnExecution({
      store,
      deps,
      sig,
      turn_ctx: prep.turn_ctx,
      turn_input: prep.turn_input,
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
      budget_debited,
      input_schema,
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
  const effective_limits = limits ?? readActiveRegistry(store)?.limits ?? DEFAULT_SYSTEM_LIMITS;
  const claimed = claimDispatchBatch(store, tickNow, effective_limits);
  const settled = await Promise.allSettled(claimed.map((sig) => executeSingleTurn(store, bundleDir, sig, tickNow, effective_limits, deps)));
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
  const { store, deps, sig, turn_ctx, turn_input, prefetched, registry, output, turnStart, durationMs } = input;
  validateTurnOutputEffects(turn_ctx, output, registry);
  const rawPreState = turn_ctx.pre_state_json !== null ? parseJcs(turn_ctx.pre_state_json) : null;
  const redactedState = rawPreState !== null && turn_ctx.state_schema !== null ? redactSecrets(rawPreState, turn_ctx.state_schema) : null;
  const redactedInput = canonicalizeJcs({
    ...turn_input,
    state: redactedState,
    payload: turn_ctx.input_schema !== null ? redactSecrets(turn_input.payload, turn_ctx.input_schema) : turn_input.payload,
  });
  const secretLeaves = collectTurnSecretLeafStringsCore(turn_ctx, turn_input.payload, turn_input.state, output.effects);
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
    ctx: turn_ctx,
    output,
    redacted_input_json: redactedInput,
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
  readonly fault: FaultInfo;
  readonly turnStart: number;
  readonly limits: SystemLimits;
  readonly budget_debited: boolean;
  readonly input_schema?: SchemaNode | null | undefined;
  readonly durationMs?: number | undefined;
  readonly deps: EngineExecDeps;
}

async function recordTurnFailure(input: RecordTurnFailureInput): Promise<DispatchCycleResult> {
  const { store, sig, fault, turnStart, limits, budget_debited } = input;
  const input_schema = input.input_schema ?? null;
  const durationMs = input.durationMs ?? 0;
  const redacted_input_json =
    input_schema !== null ? canonicalizeJcs(redactSecrets(parseJcs(sig.payload_ref), input_schema)) : sig.payload_ref;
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
    max_attempts: limits.max_attempts,
    budget_debited,
    hmac: hmacSha256Hex,
    redacted_input_json,
    leak_confidence: fault.leak_confidence,
  });
  const res = commitTurnFaultPlan(store, plan);
  if (plan.pause_engine_dispatch)
    throw fault.domain_error ?? createCapcliError({ code: fault.code, remedy: fault.reason, culprit: fault.culprit });
  return res;
}
