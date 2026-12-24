import {
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type DiagnosticCode,
  type DispatchCycleResult,
  type EngineStoreHandle,
  type InstanceConfig,
  type ParsedSignalTarget,
  type SchemaNode,
  type SimulateTurnInput,
  type SimulateTurnResult,
  type SystemLimits,
  type TurnInputEnvelope,
  type TurnViewData,
  createCapcliError,
  deriveRequiredRightCore,
  parseJcs,
  parseSignalTarget,
  resolveTargetPartition,
  validateSchemaNode,
} from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import {
  assertAdmissionTurnCeilingCore,
  assertCellTurnBudgetCore,
  assertPreTurnPolicyCore,
  buildAdmissionContextCore,
  collectPreTurnDenialsCore,
} from "./dispatch-admit.core.js";
import { executeTurnPrefetches, resolveFenceViewSha, resolveViewDefFromBundle } from "./dispatch-claim.wire.js";
import { validateTurnOutputEffects } from "./dispatch-commit.core.js";
import {
  assertPreTurnPermitCore,
  buildClaimedTurnContextCore,
  buildDryRunTurnContextCore,
  buildSyntheticDryRunSignalCore,
  buildTurnInputCore,
  evaluateDryRunWouldDenyCore,
  preTurnPolicyInputCore,
  resolveDryRunMessageMetaCore,
} from "./dispatch-exec.core.js";
import type { ClaimedTurnContext, EngineRegistry, RawAdmissionRows } from "./driver.types.js";
import { type ExecutionContext, loadExecutionContext } from "./execution-context.wire.js";
import { stageIoProbeOutbox } from "./sqlite-outbox.wire.js";
import { preDebitPermitBudget, readAdmissionRowsStore, readTurnRows } from "./sqlite-signals-claim.wire.js";
import type { SignalRow } from "./store.types.js";
import { cellWorkerPath, runColdCellWorker, upcastFixtureInput } from "./worker.wire.js";

type PreparedTurn =
  | { readonly kind: "staged"; readonly result: DispatchCycleResult }
  | {
      readonly kind: "worker";
      readonly turnCtx: ClaimedTurnContext;
      readonly turnInput: TurnInputEnvelope;
      readonly prefetched: Readonly<Record<string, TurnViewData>>;
      readonly registry: EngineRegistry | null;
      readonly vaultLiterals: readonly string[];
      readonly workerOpts: { readonly sandbox?: "required" | "cooperative" | undefined; readonly env: "dev" | "sim" | "prod" };
    };

export function prepareTurnExecution(input: {
  readonly store: EngineStoreHandle;
  readonly bundleDir: string;
  readonly sig: SignalRow;
  readonly turnStart: number;
  readonly limits: SystemLimits;
  readonly markDebited: () => void;
}): PreparedTurn {
  const { store, bundleDir, sig, turnStart, limits, markDebited } = input;
  const exec = loadExecutionContext(store);
  const registry = exec.registry();
  const turnCtx = buildClaimedTurnContextCore(
    sig,
    registry,
    readTurnRows(store, sig),
    limits,
    resolveViewDefFromBundle(bundleDir, registry),
  );
  assertPreTurnPermitCore(turnCtx, sig, turnStart);
  assertCellTurnBudgetCore(sig.attempts, turnCtx.maxAttempts);
  assertAdmissionTurnCeilingCore(turnCtx.corrTurnCount, turnCtx.turn_budget_ceiling);
  if (!sig.target.startsWith("io.")) {
    const fenceSha = turnCtx.fence !== null ? resolveFenceViewSha(store, bundleDir, turnCtx.fence, sig.scope_key, registry) : "";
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
  const prefetched = executeTurnPrefetches(store, sig.scope_key, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
  const vaultLiterals = exec.allVaultLiterals();
  return {
    kind: "worker",
    turnCtx,
    turnInput: buildTurnInputCore(sig, turnStart, turnCtx, prefetched),
    prefetched,
    registry,
    vaultLiterals,
    workerOpts: exec.workerOpts(),
  };
}

const cellPartsOf = (
  parsed: ParsedSignalTarget,
  registry: EngineRegistry | null,
  payload: SimulateTurnInput["payload"],
): { readonly cellId: string; readonly partitionKey: string } => {
  const resolved = resolveTargetPartition({
    policy: "dry-run",
    parsed,
    concurrency: parsed.kind === "cell" ? registry?.cells[parsed.cellId]?.concurrency : undefined,
    payload,
  });
  return { cellId: resolved.cellId ?? "", partitionKey: resolved.partitionKey ?? "" };
};

const mergeSchemaViolation = (base: readonly DiagnosticCode[], invalid: boolean): readonly DiagnosticCode[] =>
  invalid && !base.includes(DiagCode.E_CONTRACT_VIOLATION) ? [...base, DiagCode.E_CONTRACT_VIOLATION] : base;

async function simulateCellDryRun(args: {
  readonly store: EngineStoreHandle;
  readonly bundleDir: string;
  readonly input: SimulateTurnInput;
  readonly now: number;
  readonly exec: ExecutionContext;
  readonly registry: EngineRegistry | null;
  readonly effectiveLimits: SystemLimits;
}): Promise<SimulateTurnResult> {
  const { store, bundleDir, input, now, exec, registry, effectiveLimits } = args;
  const config = exec.config();
  const workerOpts = exec.workerOpts();
  const meta = resolveDryRunMessageMetaCore(registry, input.target);
  const syntheticSig = buildSyntheticDryRunSignalCore(input, meta.cell_schema_ver, now);
  const parsedTarget = parseSignalTarget(syntheticSig.target);
  const { cellId, partitionKey } = cellPartsOf(parsedTarget, registry, input.payload);
  const rawAdm = readAdmissionRowsStore(store, cellId, partitionKey, input.scope_key, input.permit_id);
  const adm = buildAdmissionContextCore(config.env, syntheticSig.target, input.payload, registry, rawAdm);
  const rawTurn = readTurnRows(store, syntheticSig);
  const turnCtx = buildDryRunTurnContextCore({
    signal: syntheticSig,
    registry,
    raw: rawTurn,
    pre_state_override: input.pre_state_override,
    limits: effectiveLimits,
    resolveViewDef: resolveViewDefFromBundle(bundleDir, registry),
  });
  const rawPreState = turnCtx.preStateJson !== null ? parseJcs(turnCtx.preStateJson) : null;
  const workerFile = cellWorkerPath(bundleDir, cellId);
  const upcasted = await upcastFixtureInput({
    workerFile,
    fromVer: input.source_schema_ver ?? meta.cell_schema_ver,
    toVer: meta.cell_schema_ver,
    message: meta.msgName,
    state: rawPreState,
    payload: input.payload,
    timeoutMs: effectiveLimits.timeout_ms,
    opts: workerOpts,
  });
  const schemaInvalid =
    validateSchemaNode(meta.schema, upcasted.payload, (rid, op) => registry?.resources[rid]?.operations[op]?.res).length > 0;
  const prefetched =
    input.prefetched_override ?? executeTurnPrefetches(store, input.scope_key, turnCtx.prefetchDefs, effectiveLimits.max_prefetch_bytes);
  const fenceOk =
    input.view_fence === undefined ||
    resolveFenceViewSha(store, bundleDir, input.view_fence, input.scope_key, registry) === input.view_fence.expected_result_sha256;
  const wouldDeny = mergeSchemaViolation(
    evaluateDryRunWouldDenyCore({ input, adm, turnCtx, signal: syntheticSig, rawCell: rawTurn.cell, fenceMatch: fenceOk, nowMs: now }),
    schemaInvalid,
  );
  const vaultLiterals = exec.allVaultLiterals();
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
    vaultLiterals,
    opts: workerOpts,
  });
  const nextStatus = validateTurnOutputEffects(turnCtx, output, vaultLiterals, registry);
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
          required_right: deriveRequiredRightCore(adm.resolvedTarget),
          permitRights: adm.permitRights,
          taint: input.taint,
          require_clean: true,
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
  store: EngineStoreHandle,
  input: SimulateTurnInput,
  registry: EngineRegistry | null,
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
  store: EngineStoreHandle,
  bundleDir: string,
  input: SimulateTurnInput,
  limits?: SystemLimits,
): Promise<SimulateTurnResult> {
  const now = input.ts_override ?? nowMs();
  const exec = loadExecutionContext(store);
  const registry = exec.registry();
  const effectiveLimits = limits ?? exec.registryJson()?.limits ?? DEFAULT_SYSTEM_LIMITS;
  if (input.target.startsWith("io.")) return simulateIoDryRun(store, input, registry, now, exec);
  return simulateCellDryRun({ store, bundleDir, input, now, exec, registry, effectiveLimits });
}
