import {
  DiagCode,
  type DiagnosticCode,
  type EngineStoreHandle,
  type ParsedSignalTarget,
  type SimulateTurnInput,
  type SimulateTurnResult,
  type SystemLimits,
  type TurnInputEnvelope,
  parseJcs,
  parseSignalTarget,
  resolveTargetPartition,
  validateSchemaNode,
} from "@capcli/protocol";
import { buildAdmissionContextCore } from "./dispatch-admission.core.js";
import {
  buildDryRunTurnContextCore,
  buildSyntheticDryRunSignalCore,
  evaluateDryRunWouldDenyCore,
  resolveDryRunMessageMetaCore,
} from "./dispatch-dryrun.core.js";
import { validateTurnOutputEffects } from "./dispatch-finalize.wire.js";
import { executeTurnPrefetches, resolveFenceViewSha, resolveViewDefFromBundle } from "./dispatch-prefetch.wire.js";
import { buildTurnInputCore } from "./dispatch-turn.core.js";
import type { EngineRegistry } from "./driver.types.js";
import type { ExecutionContext } from "./execution-context.wire.js";
import { withEngineDb } from "./sqlite-pool.adapter.js";
import { readAdmissionRowsInTxn, readTurnRows } from "./sqlite-signals-claim.wire.js";
import { cellWorkerPath, runColdCellWorker, upcastFixtureInput } from "./worker.wire.js";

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

export async function simulateCellDryRun(args: {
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
  const syntheticSig = buildSyntheticDryRunSignalCore(input, meta.cellSchemaVer, now);
  const parsedTarget = parseSignalTarget(syntheticSig.target);
  const { cellId, partitionKey } = cellPartsOf(parsedTarget, registry, input.payload);
  const rawAdm = withEngineDb(store, "ro", (db) =>
    readAdmissionRowsInTxn({ db, cell: cellId, pk: partitionKey, scope: input.scopeKey, permit: input.permitId }),
  );
  const adm = buildAdmissionContextCore(config.env, syntheticSig.target, input.payload, registry, rawAdm);
  const rawTurn = readTurnRows(store, syntheticSig);
  const turnCtx = buildDryRunTurnContextCore({
    signal: syntheticSig,
    registry,
    raw: rawTurn,
    preStateOverride: input.preStateOverride,
    limits: effectiveLimits,
    resolveViewDef: resolveViewDefFromBundle(bundleDir, registry),
  });
  const rawPreState = turnCtx.preStateJson !== null ? parseJcs(turnCtx.preStateJson) : null;
  const workerFile = cellWorkerPath(bundleDir, cellId);
  const upcasted = await upcastFixtureInput({
    workerFile,
    fromVer: input.sourceSchemaVer ?? meta.cellSchemaVer,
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
    input.prefetchedOverride ?? executeTurnPrefetches(store, input.scopeKey, turnCtx.prefetchDefs, effectiveLimits.max_prefetch_bytes);
  const fenceOk =
    input.viewFence === undefined ||
    resolveFenceViewSha(store, bundleDir, input.viewFence, input.scopeKey, registry) === input.viewFence.expected_result_sha256;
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
    pre_state_source: input.preStateOverride !== undefined ? (input.preStateSource ?? "override") : "live",
    pre_status: turnCtx.preStateStatus,
    next_status: nextStatus,
    effects: output.effects,
    logs: output.logs,
    would_deny: wouldDeny,
    state_modified: false,
  };
}
