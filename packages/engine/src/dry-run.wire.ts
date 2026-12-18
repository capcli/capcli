import {
  DEFAULT_SYSTEM_LIMITS,
  type DiagnosticCode,
  type EngineStoreHandle,
  type RegistryJson,
  type SimulateTurnInput,
  type SimulateTurnResult,
  type SystemLimits,
  type TurnInputEnvelope,
  createCapcliError,
  parseSignalTarget,
} from "@capcli/protocol";
import { parseJcs } from "@capcli/sdk";
import {
  buildAdmissionContextCore,
  buildDryRunTurnContextCore,
  buildFenceViewDefCore,
  buildSyntheticDryRunSignalCore,
  buildTurnInputCore,
  deriveRequiredRightCore,
  evaluateDryRunWouldDenyCore,
  resolveDryRunMessageMetaCore,
} from "./dispatch.core";
import { executeTurnPrefetches, validateTurnOutputEffects } from "./dispatch.wire";
import { nowMsAdapter, readOptionalEngineTextAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
import { validateSchemaNodeCore } from "./json-schema.core";
import { canSatisfyTaintCore, matchPermitRightCore } from "./permit.core";
import { readAdmissionRowsAdapter, readTurnRowsAdapter } from "./sqlite-ops.adapter";
import { deriveStateDirFromDbPathCore } from "./store.core";
import { readActiveRegistry, readInstanceConfig } from "./store.wire";
import { executeViewQuery } from "./view.wire";
import { runColdCellWorker, upcastFixtureInput } from "./worker.wire";

function simulateIoDryRun(
  store: EngineStoreHandle,
  input: SimulateTurnInput,
  registry: RegistryJson | null,
  now: number,
): SimulateTurnResult {
  const parsed = parseSignalTarget(input.target);
  const opSpec =
    parsed.resourceId !== undefined && parsed.op !== undefined ? registry?.resources[parsed.resourceId]?.operations[parsed.op] : undefined;
  if (opSpec === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown io target ${input.target}`, "caller");
  const config = readInstanceConfig(store);
  const rawAdm = readAdmissionRowsAdapter(store, "", "", input.scopeKey, input.permitId);
  const adm = buildAdmissionContextCore(config.env, input.target, input.payload, registry, rawAdm);
  const wouldDeny: DiagnosticCode[] = [];
  if (config.sim.mode === "prod-only" && config.env !== "prod") wouldDeny.push("E_ENV_MISMATCH");
  if (adm.permitScopeKey !== "*" && adm.permitScopeKey !== input.scopeKey) wouldDeny.push("E_SCOPE_DENIED");
  if (!canSatisfyTaintCore(input.taint, true)) wouldDeny.push("E_TAINT_REJECTED");
  if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) wouldDeny.push("E_CONTRACT_VIOLATION");
  if (validateSchemaNodeCore(opSpec.req, input.payload).length > 0 && !wouldDeny.includes("E_CONTRACT_VIOLATION")) {
    wouldDeny.push("E_CONTRACT_VIOLATION");
  }
  if (
    rawAdm.permit === null ||
    rawAdm.permit.revoked_at !== null ||
    (rawAdm.permit.expires_at !== null && rawAdm.permit.expires_at <= now)
  ) {
    wouldDeny.push(rawAdm.permit !== null && rawAdm.permit.revoked_at !== null ? "E_PERMIT_REVOKED" : "E_PERMIT_INVALID");
  } else if (rawAdm.permit.paused_until !== null && rawAdm.permit.paused_until > now) {
    wouldDeny.push("E_THRASH_COOLDOWN");
  } else if (rawAdm.permit.turn_budget <= 0) {
    wouldDeny.push("E_BUDGET_EXHAUSTED");
  }
  return {
    pre_state: null,
    pre_state_source: "live",
    pre_status: null,
    next_status: null,
    effects: [{ kind: "Io", resource_id: parsed.resourceId ?? "", op: parsed.op ?? "", request: input.payload, reply_to: "" }],
    logs: [],
    would_deny: wouldDeny,
    state_modified: false,
  };
}

function checkDryRunFence(store: EngineStoreHandle, bundleDir: string, input: SimulateTurnInput, registry: RegistryJson | null): boolean {
  if (input.viewFence === undefined) return true;
  const viewSql = readOptionalEngineTextAdapter(`${bundleDir}/views/${input.viewFence.view_id}.sql`) ?? "";
  const fenceDef = buildFenceViewDefCore(input.viewFence.view_id, viewSql, registry);
  const actualSha = executeViewQuery(store, fenceDef, {
    scopeKey: input.scopeKey,
    params: input.viewFence.params,
    afterKey: input.viewFence.window?.after_key,
    cutKey: input.viewFence.window?.cut_key,
  }).result_sha256;
  return actualSha === input.viewFence.expected_result_sha256;
}

export async function simulateTurn(
  store: EngineStoreHandle,
  bundleDir: string,
  input: SimulateTurnInput,
  limits: SystemLimits = DEFAULT_SYSTEM_LIMITS,
): Promise<SimulateTurnResult> {
  const now = input.tsOverride ?? nowMsAdapter();
  const registry = readActiveRegistry(store);
  if (input.target.startsWith("io.")) return simulateIoDryRun(store, input, registry, now);
  const meta = resolveDryRunMessageMetaCore(registry, input.target);
  const syntheticSig = buildSyntheticDryRunSignalCore(input, meta.cellSchemaVer, now);
  const parsedTarget = parseSignalTarget(syntheticSig.target);
  const rawAdm = readAdmissionRowsAdapter(store, parsedTarget.cellId, parsedTarget.partitionKey ?? "", input.scopeKey, input.permitId);
  const adm = buildAdmissionContextCore(readInstanceConfig(store).env, syntheticSig.target, input.payload, registry, rawAdm);
  const rawTurn = readTurnRowsAdapter(store, syntheticSig);
  const turnCtx = buildDryRunTurnContextCore(syntheticSig, registry, rawTurn, input.preStateOverride, limits);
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
  const schemaInvalid = validateSchemaNodeCore(meta.schema, upcasted.payload).length > 0;
  const prefetched =
    input.prefetchedOverride ?? executeTurnPrefetches(store, input.scopeKey, turnCtx.prefetchDefs, limits.max_prefetch_bytes);
  const wouldDenyBase = evaluateDryRunWouldDenyCore(
    input,
    adm,
    turnCtx,
    rawTurn.cell,
    checkDryRunFence(store, bundleDir, input, registry),
    now,
  );
  const wouldDeny =
    schemaInvalid && !wouldDenyBase.includes("E_CONTRACT_VIOLATION") ? [...wouldDenyBase, "E_CONTRACT_VIOLATION" as const] : wouldDenyBase;
  const vaultLiterals = Object.values(resolveVaultSecretsAdapter(turnCtx.vaultRefs, deriveStateDirFromDbPathCore(store.dbPath)));
  const turnInput: TurnInputEnvelope = {
    ...buildTurnInputCore(syntheticSig, now, turnCtx, prefetched),
    state: upcasted.state,
    payload: upcasted.payload,
  };
  const output = await runColdCellWorker(bundleDir, turnInput, limits.timeout_ms, turnCtx.wireBytesCeiling, vaultLiterals);
  const nextStatus = validateTurnOutputEffects(turnCtx, output, vaultLiterals);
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
