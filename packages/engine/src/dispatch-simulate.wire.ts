import type { RegistryJson } from "@capcli/protocol";
import {
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type DiagnosticCode,
  type InstanceConfig,
  type ParsedSignalTarget,
  type SchemaNode,
  type SimulateTurnInput,
  type SimulateTurnResult,
  type SystemLimits,
  type TurnInputEnvelope,
  createCapcliError,
  deriveRequiredRightCore,
  parseJcs,
  parseSignalTarget,
  resolveDryRunPartition,
  validateSchemaNode,
} from "@capcli/protocol";
import { buildAdmissionContextCore, collectPreTurnDenialsCore } from "./dispatch-admit.core.js";
import { executeTurnPrefetches, resolveFenceViewSha, resolveViewDefFromBundle } from "./dispatch-claim.wire.js";
import { buildTurnInputCore, validateTurnOutputEffects } from "./dispatch-exec.core.js";
import type { EngineHandleOptions, RawAdmissionRows } from "./driver.types.js";
import {
  buildDryRunTurnContextCore,
  buildSyntheticDryRunSignalCore,
  evaluateDryRunWouldDenyCore,
  resolveDryRunMessageMetaCore,
} from "./dry-run.core.js";
import { type ExecutionContext, assertVaultScanAvailable, loadExecutionContext } from "./execution-context.wire.js";
import { readAdmissionRowsStore } from "./signal-admit.wire.js";
import { readTurnRows } from "./signal-claim.wire.js";
import type { EngineStore } from "./store.types.js";
import { cellWorkerPath, runColdCellWorker, upcastFixtureInput } from "./worker.wire.js";

const cellPartsOf = (
  parsed: ParsedSignalTarget,
  registry: RegistryJson | null,
  payload: SimulateTurnInput["payload"],
): { readonly cellId: string; readonly partitionKey: string } => {
  const resolved = resolveDryRunPartition({
    parsed,
    concurrency: parsed.kind === "cell" ? registry?.cells[parsed.cellId]?.concurrency : undefined,
    payload,
  });
  return { cellId: resolved.cellId ?? "", partitionKey: resolved.partitionKey ?? "" };
};

const mergeSchemaViolation = (base: readonly DiagnosticCode[], invalid: boolean): readonly DiagnosticCode[] =>
  invalid && !base.includes(DiagCode.E_CONTRACT_VIOLATION) ? [...base, DiagCode.E_CONTRACT_VIOLATION] : base;

async function simulateCellDryRun(args: {
  readonly store: EngineStore;
  readonly bundleDir: string;
  readonly input: SimulateTurnInput;
  readonly now: number;
  readonly exec: ExecutionContext;
  readonly registry: RegistryJson | null;
  readonly effectiveLimits: SystemLimits;
  readonly options: EngineHandleOptions;
}): Promise<SimulateTurnResult> {
  const { store, bundleDir, input, now, exec, registry, effectiveLimits, options } = args;
  assertVaultScanAvailable(exec);
  const config = exec.config();
  const workerOpts = exec.workerOpts();
  const meta = resolveDryRunMessageMetaCore(registry, input.target);
  const syntheticSig = buildSyntheticDryRunSignalCore(input, meta.cellSchemaVer, now);
  const parsedTarget = parseSignalTarget(syntheticSig.target);
  const { cellId, partitionKey } = cellPartsOf(parsedTarget, registry, input.payload);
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
  const wouldDeny = mergeSchemaViolation(
    evaluateDryRunWouldDenyCore({ input, adm, turnCtx, signal: syntheticSig, rawCell: rawTurn.cell, fenceMatch: fenceOk, nowMs: now }),
    schemaInvalid,
  );
  const turnInput: TurnInputEnvelope = {
    ...buildTurnInputCore(syntheticSig, now, turnCtx, prefetched),
    state: upcasted.state,
    payload: upcasted.payload,
  };
  const output = await runColdCellWorker({
    workerFile,
    input: turnInput,
    timeoutMs: effectiveLimits.timeout_ms,
    maxEgressBytes: turnCtx.wireBytesCeiling,
    vaultScan: options.vaultScan,
    opts: workerOpts,
  });
  const nextStatus = validateTurnOutputEffects(turnCtx, output, registry);
  return {
    pre_state: upcasted.state,
    pre_state_source: input.pre_state_override !== undefined ? (input.pre_state_source ?? "override") : "live",
    pre_status: turnCtx.preStateStatus,
    next_status: nextStatus,
    effects: output.effects,
    logs: output.logs,
    would_deny: wouldDeny,
    state_modified: false,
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
  const wouldDeny = ioDryRunWouldDeny({ config, adm, rawAdm, input, opSpec, now });
  return {
    pre_state: null,
    pre_state_source: "live",
    pre_status: null,
    next_status: null,
    effects: [{ kind: "Io", resource_id: parsed.resourceId, op: parsed.op, request: input.payload, reply_to: "" }],
    logs: [],
    would_deny: wouldDeny,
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
  const exec = loadExecutionContext(store, options);
  const registry = exec.registry();
  const effectiveLimits = limits ?? registry?.limits ?? DEFAULT_SYSTEM_LIMITS;
  if (input.target.startsWith("io.")) return simulateIoDryRun(store, input, registry, now, exec);
  return simulateCellDryRun({ store, bundleDir, input, now, exec, registry, effectiveLimits, options });
}
