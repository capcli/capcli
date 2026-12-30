import {
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type DiagnosticCode,
  type DispatchCycleResult,
  type InstanceConfig,
  type RegistryJson,
  type SchemaNode,
  type SimulateTurnInput,
  type SimulateTurnResult,
  type SystemLimits,
  type TurnInputEnvelope,
  createCapcliError,
  deriveRequiredRightCore,
  parseJcs,
  parseSignalTarget,
  resolvePartition,
  validateSchemaNode,
} from "@capcli/protocol";
import {
  assertAdmissionTurnCeilingCore,
  assertCellTurnBudgetCore,
  assertPreTurnPolicyCore,
  buildAdmissionContextCore,
  collectPreTurnDenialsCore,
} from "./dispatch-admit.core.js";
import { readAdmissionRowsStore } from "./dispatch-admit.wire.js";
import {
  executeTurnPrefetches,
  preDebitPermitBudget,
  readTurnRows,
  resolveFenceViewSha,
  resolveViewDefFromBundle,
} from "./dispatch-claim.wire.js";
import {
  assertPreTurnPermitCore,
  buildClaimedTurnContextCore,
  buildDryRunTurnContextCore,
  buildSyntheticDryRunSignalCore,
  buildTurnInputCore,
  evaluateDryRunWouldDenyCore,
  preTurnPolicyInputCore,
  resolveDryRunMessageMetaCore,
  validateTurnOutputEffects,
} from "./dispatch-exec.core.js";
import type { ClaimedTurnContext, EngineHandleOptions, PreparedTurnContext, RawAdmissionRows, WorkerRunOptions } from "./driver.types.js";
import { type ExecutionContext, assertVaultScanAvailable, loadExecutionContext } from "./execution-context.wire.js";
import type { EngineStore, SignalRow } from "./store.types.js";
import { stageIoProbeOutbox } from "./turn-commit.wire.js";
import { cellWorkerPath, coldWorkerArgs, runColdCellWorker, upcastFixtureInput } from "./worker.wire.js";

type PreparedLiveTurn =
  | { readonly kind: "staged"; readonly result: DispatchCycleResult }
  | (PreparedTurnContext & { readonly kind: "worker"; readonly workerOpts: WorkerRunOptions });

type PreparedDryRunTurn =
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

type PrepareTurnExecutionInput =
  | {
      readonly mode: "live";
      readonly store: EngineStore;
      readonly bundleDir: string;
      readonly sig: SignalRow;
      readonly turnStart: number;
      readonly limits: SystemLimits;
      readonly markDebited: () => void;
      readonly options?: EngineHandleOptions | undefined;
    }
  | {
      readonly mode: "dry_run";
      readonly store: EngineStore;
      readonly bundleDir: string;
      readonly input: SimulateTurnInput;
      readonly now: number;
      readonly limits?: SystemLimits | undefined;
      readonly options?: EngineHandleOptions | undefined;
    };

const loadExecRegistry = (store: EngineStore, options: EngineHandleOptions) => {
  const exec = loadExecutionContext(store, options);
  return { exec, registry: exec.registry() };
};

export function prepareTurnExecution(input: Extract<PrepareTurnExecutionInput, { mode: "live" }>): Promise<PreparedLiveTurn>;
export function prepareTurnExecution(input: Extract<PrepareTurnExecutionInput, { mode: "dry_run" }>): Promise<PreparedDryRunTurn>;
export async function prepareTurnExecution(input: PrepareTurnExecutionInput): Promise<PreparedLiveTurn | PreparedDryRunTurn> {
  if (input.mode === "dry_run") return prepareDryRunTurn(input);
  const { store, bundleDir, sig, turnStart, limits, markDebited } = input;
  const options = input.options ?? {};
  const { exec, registry } = loadExecRegistry(store, options);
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
    const fenceSha = turnCtx.fence !== null ? await resolveFenceViewSha(options, bundleDir, turnCtx.fence, sig.scope_key, registry) : "";
    assertPreTurnPolicyCore(
      {
        ...preTurnPolicyInputCore(turnCtx, sig, turnStart),
        fenceMatch: turnCtx.fence === null || turnCtx.fence.expected_result_sha256 === fenceSha,
      },
      "fence",
    );
  }
  preDebitPermitBudget(store, sig.permit_id, sig.root_id, 1, sig.causation_id === null || sig.permit_id === sig.root_id);
  markDebited();
  if (sig.target.startsWith("io.")) return { kind: "staged", result: stageIoProbeOutbox(store, sig, turnStart) };
  const prefetched = await executeTurnPrefetches(options, sig.scope_key, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
  return {
    kind: "worker",
    turnCtx,
    turnInput: buildTurnInputCore(sig, turnStart, turnCtx, prefetched),
    prefetched,
    registry,
    workerOpts: exec.workerOpts(),
  };
}

async function prepareDryRunTurn(args: Extract<PrepareTurnExecutionInput, { mode: "dry_run" }>): Promise<PreparedDryRunTurn> {
  const { store, bundleDir, input, now } = args;
  const options = args.options ?? {};
  const { exec, registry } = loadExecRegistry(store, options);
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
      concurrency: parsedTarget.kind === "cell" ? registry?.cells[parsedTarget.cellId]?.concurrency : undefined,
      payload: input.payload,
    },
    "dry_run",
  );
  const cellId = resolved.cell_id ?? "";
  const partitionKey = resolved.partition_key ?? "";
  const rawAdm = readAdmissionRowsStore(store, cellId, partitionKey, input.scope_key, input.permit_id);
  const adm = buildAdmissionContextCore(config.env, syntheticSig.target, input.payload, registry, rawAdm);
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
    (await executeTurnPrefetches(options, input.scope_key, turnCtx.prefetchDefs, effectiveLimits.max_prefetch_bytes));
  const fenceOk =
    input.view_fence === undefined ||
    (await resolveFenceViewSha(options, bundleDir, input.view_fence, input.scope_key, registry)) ===
      input.view_fence.expected_result_sha256;
  const baseWouldDeny = evaluateDryRunWouldDenyCore({
    input,
    adm,
    turnCtx,
    signal: syntheticSig,
    rawCell: rawTurn.cell,
    fenceMatch: fenceOk,
    nowMs: now,
  });
  const wouldDeny =
    schemaInvalid && !baseWouldDeny.includes(DiagCode.E_CONTRACT_VIOLATION)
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
  readonly adm: ReturnType<typeof buildAdmissionContextCore>;
  readonly rawAdm: RawAdmissionRows;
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
          scopeKey: input.scope_key,
          requiredRight: deriveRequiredRightCore(adm.resolvedTarget),
          permitRights: adm.permitRights,
          taint: input.taint,
          requireClean: true,
          target: adm.resolvedTarget,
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
  const opSpec = parsed.kind === "io" ? registry?.resources[parsed.resourceId]?.operations[parsed.op] : undefined;
  if (parsed.kind !== "io" || opSpec === undefined)
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `unknown io target ${input.target}`, culprit: "caller" });
  const config = exec.config();
  const rawAdm = readAdmissionRowsStore(store, "", "", input.scope_key, input.permit_id);
  const adm = buildAdmissionContextCore(config.env, input.target, input.payload, registry, rawAdm);
  return {
    pre_state: null,
    pre_state_source: "live",
    pre_status: null,
    next_status: null,
    effects: [{ kind: "Io", resource_id: parsed.resourceId, op: parsed.op, request: input.payload, reply_to: "" }],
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
  limits?: SystemLimits,
  options: EngineHandleOptions = {},
): Promise<SimulateTurnResult> {
  const prep = await prepareTurnExecution({ mode: "dry_run", store, bundleDir, input, now, limits, options });
  if (prep.kind === "dry_run_io") return prep.result;
  const output = await runColdCellWorker(
    coldWorkerArgs(prep, prep.workerFile, prep.turnInput, prep.effectiveLimits.timeout_ms, options.vaultScan),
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
