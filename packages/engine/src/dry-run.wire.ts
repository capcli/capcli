import {
  CapcliDomainError,
  DEFAULT_SYSTEM_LIMITS,
  type DiagnosticCode,
  type EngineStoreHandle,
  type ParsedSignalTarget,
  type SchemaNode,
  type SimulateTurnInput,
  type SimulateTurnResult,
  type SystemLimits,
  type TurnInputEnvelope,
  createCapcliError,
  parseJcs,
  parseSignalTarget,
  resolveCellPartitionKey,
  validateSchemaNode,
} from "@capcli/protocol";
import { buildAdmissionContextCore, deriveRequiredRightCore } from "./dispatch-admission.core.js";
import {
  buildDryRunTurnContextCore,
  buildSyntheticDryRunSignalCore,
  evaluateDryRunWouldDenyCore,
  resolveDryRunMessageMetaCore,
} from "./dispatch-dryrun.core.js";
import { validateTurnOutputEffects } from "./dispatch-exec.wire.js";
import { executeTurnPrefetches, resolveFenceViewSha, resolveViewDefFromBundle } from "./dispatch-prefetch.wire.js";
import { buildTurnInputCore } from "./dispatch-turn.core.js";
import type { EngineRegistry } from "./engine-registry.types.js";
import { readInstanceConfig } from "./instance-sync.wire.js";
import { assertPermitRowActiveCore, canSatisfyTaintCore, matchPermitRightCore } from "./permit.core.js";
import { nowMsAdapter } from "./runtime.adapter.js";
import { withEngineDbAdapter } from "./sqlite-pool.adapter.js";
import { readAdmissionRowsInTxn, readTurnRows } from "./sqlite-signals-claim.wire.js";
import { deriveStateDirFromDbPathCore } from "./store.core.js";
import { readActiveRegistry, readActiveRegistryJson } from "./store.wire.js";
import { resolveVaultSecrets } from "./vault.wire.js";
import { cellWorkerPath, runColdCellWorker, upcastFixtureInput } from "./worker.wire.js";

const cellPartsOf = (
  parsed: ParsedSignalTarget,
  registry: EngineRegistry | null,
  payload: SimulateTurnInput["payload"],
): { readonly cellId: string; readonly partitionKey: string } => {
  if (parsed.kind !== "cell") return { cellId: "", partitionKey: "" };
  const cell = registry?.cells[parsed.cellId];
  const partitionKey =
    cell !== undefined ? resolveCellPartitionKey(cell.concurrency, payload, parsed.partitionKey) : (parsed.partitionKey ?? "");
  return { cellId: parsed.cellId, partitionKey };
};

const ioDryRunWouldDeny = (
  config: ReturnType<typeof readInstanceConfig>,
  adm: ReturnType<typeof buildAdmissionContextCore>,
  rawAdm: ReturnType<typeof readAdmissionRowsInTxn>,
  input: SimulateTurnInput,
  opSpec: { readonly req: SchemaNode },
  now: number,
): DiagnosticCode[] => {
  const wouldDeny: DiagnosticCode[] = [];
  if (config.sim.mode === "prod-only" && config.env !== "prod") wouldDeny.push("E_ENV_MISMATCH");
  if (adm.permitScopeKey !== "*" && adm.permitScopeKey !== input.scopeKey) wouldDeny.push("E_SCOPE_DENIED");
  if (!canSatisfyTaintCore(input.taint, true)) wouldDeny.push("E_TAINT_REJECTED");
  if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) wouldDeny.push("E_PERMISSION_DENIED");
  if (validateSchemaNode(opSpec.req, input.payload).length > 0) wouldDeny.push("E_CONTRACT_VIOLATION");
  try {
    assertPermitRowActiveCore(rawAdm.permit, "permit", now);
  } catch (err) {
    if (err instanceof CapcliDomainError) wouldDeny.push(err.diagnostic.code);
    else throw err;
  }
  return wouldDeny;
};

function simulateIoDryRun(
  store: EngineStoreHandle,
  input: SimulateTurnInput,
  registry: EngineRegistry | null,
  now: number,
): SimulateTurnResult {
  const parsed = parseSignalTarget(input.target);
  const opSpec = parsed.kind === "io" ? registry?.resources[parsed.resourceId]?.operations[parsed.op] : undefined;
  if (parsed.kind !== "io" || opSpec === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown io target ${input.target}`, "caller");
  const config = readInstanceConfig(store);
  const rawAdm = withEngineDbAdapter(store, "ro", (db) => readAdmissionRowsInTxn(db, "", "", input.scopeKey, input.permitId));
  const adm = buildAdmissionContextCore(config.env, input.target, input.payload, registry, rawAdm);
  const wouldDeny = ioDryRunWouldDeny(config, adm, rawAdm, input, opSpec, now);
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

const mergeSchemaViolation = (base: readonly DiagnosticCode[], invalid: boolean): readonly DiagnosticCode[] =>
  invalid && !base.includes("E_CONTRACT_VIOLATION") ? [...base, "E_CONTRACT_VIOLATION"] : base;

export async function simulateTurn(
  store: EngineStoreHandle,
  bundleDir: string,
  input: SimulateTurnInput,
  limits?: SystemLimits,
): Promise<SimulateTurnResult> {
  const now = input.tsOverride ?? nowMsAdapter();
  const config = readInstanceConfig(store);
  const workerOpts = { sandbox: config.worker?.sandbox, env: config.env };
  const registry = readActiveRegistry(store);
  const effectiveLimits = limits ?? readActiveRegistryJson(store)?.limits ?? DEFAULT_SYSTEM_LIMITS;
  if (input.target.startsWith("io.")) return simulateIoDryRun(store, input, registry, now);
  const meta = resolveDryRunMessageMetaCore(registry, input.target);
  const syntheticSig = buildSyntheticDryRunSignalCore(input, meta.cellSchemaVer, now);
  const parsedTarget = parseSignalTarget(syntheticSig.target);
  const { cellId, partitionKey } = cellPartsOf(parsedTarget, registry, input.payload);
  const rawAdm = withEngineDbAdapter(store, "ro", (db) => readAdmissionRowsInTxn(db, cellId, partitionKey, input.scopeKey, input.permitId));
  const adm = buildAdmissionContextCore(config.env, syntheticSig.target, input.payload, registry, rawAdm);
  const rawTurn = readTurnRows(store, syntheticSig);
  const turnCtx = buildDryRunTurnContextCore(
    syntheticSig,
    registry,
    rawTurn,
    input.preStateOverride,
    effectiveLimits,
    resolveViewDefFromBundle(bundleDir, registry),
  );
  const rawPreState = turnCtx.preStateJson !== null ? parseJcs(turnCtx.preStateJson) : null;
  const workerFile = cellWorkerPath(bundleDir, cellId);
  const upcasted = await upcastFixtureInput(
    workerFile,
    input.sourceSchemaVer ?? meta.cellSchemaVer,
    meta.cellSchemaVer,
    meta.msgName,
    rawPreState,
    input.payload,
    effectiveLimits.timeout_ms,
    workerOpts,
  );
  const schemaInvalid =
    validateSchemaNode(meta.schema, upcasted.payload, (rid, op) => registry?.resources[rid]?.operations[op]?.res).length > 0;
  const prefetched =
    input.prefetchedOverride ?? executeTurnPrefetches(store, input.scopeKey, turnCtx.prefetchDefs, effectiveLimits.max_prefetch_bytes);
  const fenceOk =
    input.viewFence === undefined ||
    resolveFenceViewSha(store, bundleDir, input.viewFence, input.scopeKey, registry) === input.viewFence.expected_result_sha256;
  const wouldDeny = mergeSchemaViolation(evaluateDryRunWouldDenyCore(input, adm, turnCtx, rawTurn.cell, fenceOk, now), schemaInvalid);
  const vaultLiterals = Object.values(
    resolveVaultSecrets(turnCtx.vaultRefs, deriveStateDirFromDbPathCore(store.dbPath), now, { backend: config.vault.backend }),
  );
  const turnInput: TurnInputEnvelope = {
    ...buildTurnInputCore(syntheticSig, now, turnCtx, prefetched),
    state: upcasted.state,
    payload: upcasted.payload,
  };
  const output = await runColdCellWorker(
    workerFile,
    turnInput,
    effectiveLimits.timeout_ms,
    turnCtx.wireBytesCeiling,
    vaultLiterals,
    workerOpts,
  );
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
