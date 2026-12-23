import {
  type AdmissionEmitInput,
  CapcliDomainError,
  DiagCode,
  type DiagnosticCode,
  type HashFn,
  type JcsValue,
  type ParsedSignalTarget,
  type RuntimeEnv,
  type SchemaNode,
  type SignalPrecondition,
  type VaultRef,
  type ViewDefinition,
  admittedTarget,
  cellTypeOf,
  createCapcliError,
  decodePrecondition,
  deriveRequiredRightCore,
  deriveTurnUuid,
  isJcsObject,
  objectValues,
  parseJcs,
  parseSignalTarget,
  resolveTargetPartition,
  safeTargetCellParts,
  validateSchemaNode,
} from "@capcli/protocol";
import type {
  AdmissionContext,
  EngineRegistry,
  PreTurnDenial,
  PreTurnPolicyInput,
  PreTurnPolicyStage,
  RawAdmissionRows,
} from "./driver.types.js";
import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKey, parseRightsJsonCore } from "./permit.core.js";
import { parseEngineRegistryCore } from "./registry.core.js";
import { assertNoVaultLeak } from "./secret-leak.core.js";
import type { JournalRow } from "./store.types.js";

export type { PreTurnPolicyInput } from "./driver.types.js";

const denial = (code: DiagnosticCode, remedy: string, measured?: number, ceiling?: number): PreTurnDenial => ({
  code,
  error: createCapcliError({ code, remedy, culprit: "caller", measured, ceiling }),
});

type IoResSchemaResolver = (resourceId: string, op: string) => SchemaNode | undefined;

export const ioResResolverOf =
  (registry: EngineRegistry | null | undefined): IoResSchemaResolver =>
  (resourceId, op) =>
    registry?.resources[resourceId]?.operations[op]?.res;

export const statusOfJson = (raw: string | null): string | null => {
  if (raw === null) return null;
  const parsed = parseJcs(raw);
  return isJcsObject(parsed) && typeof parsed["status"] === "string" ? parsed["status"] : null;
};

export const resourceVaultRefsOf = (registry: EngineRegistry | null, target: string): readonly VaultRef[] => {
  const parsed = parseSignalTarget(target);
  return parsed.kind !== "io" ? [] : (registry?.resources[parsed.resourceId]?.vault_refs ?? []);
};

export const resolveRegistry = (registry: EngineRegistry | null, rawJson: string | null): EngineRegistry | null =>
  registry ?? (rawJson !== null ? parseEngineRegistryCore(rawJson) : null);

export const parsePrecondition = (raw: string | null): SignalPrecondition | null =>
  raw === null ? null : decodePrecondition(parseJcs(raw), "precondition_json", { code: DiagCode.E_SCHEMA_DRIFT, culprit: "engine" });

export const fenceDenialsCore = (input: PreTurnPolicyInput): readonly (PreTurnDenial | null)[] => [
  input.expectedEpoch !== undefined && input.expectedEpoch !== input.liveEpoch
    ? denial(DiagCode.E_STALE_FENCE, "epoch drifted: expected , live ", input.liveEpoch, input.expectedEpoch)
    : null,
  input.fenceMatch === false ? denial(DiagCode.E_CAS_DRIFT, `view fence ${input.fenceViewId ?? ""} drifted`) : null,
];

function evaluateAdmissionFenceCore(
  precondition: SignalPrecondition | null,
  liveEpoch: number,
  targetKey: string,
  fence_cols: readonly string[],
): void {
  if (precondition?.expected_epoch !== undefined && precondition.expected_epoch !== liveEpoch) {
    throw createCapcliError({
      code: DiagCode.E_STALE_FENCE,
      remedy: `epoch mismatch on ${targetKey} [${fence_cols.join(",")}]`,
      culprit: "caller",
      measured: liveEpoch,
      ceiling: precondition.expected_epoch,
    });
  }
}

const collectCellFenceCols = (reg: EngineRegistry | null, parsed: ParsedSignalTarget): readonly string[] => {
  if (parsed.kind !== "cell") return [];
  return [
    ...new Set(
      objectValues(reg?.views ?? {})
        .filter((v) => v.key_cell === parsed.cellId)
        .flatMap((v) => v.fence_cols),
    ),
  ];
};

const assertAdmissionPermit = (raw: RawAdmissionRows): NonNullable<RawAdmissionRows["permit"]> => {
  if (raw.permit === null) throw createCapcliError({ code: DiagCode.E_PERMIT_INVALID, remedy: "missing permit", culprit: "caller" });
  if (raw.permit.revoked_at !== null)
    throw createCapcliError({ code: DiagCode.E_PERMIT_REVOKED, remedy: "permit revoked", culprit: "caller" });
  if (raw.permit.turn_budget <= 0)
    throw createCapcliError({ code: DiagCode.E_BUDGET_EXHAUSTED, remedy: "permit budget exhausted", culprit: "caller" });
  return raw.permit;
};

export function buildAdmissionContextCore(
  instanceEnv: RuntimeEnv,
  target: string,
  payload: JcsValue,
  registry: EngineRegistry | null,
  raw: RawAdmissionRows,
): AdmissionContext {
  const permit = assertAdmissionPermit(raw);
  const reg = resolveRegistry(registry, raw.registryJson);
  const parsed = parseSignalTarget(target);
  const cell = parsed.kind === "cell" ? reg?.cells[parsed.cellId] : undefined;
  const msgSpec = parsed.kind === "cell" ? cell?.messages[parsed.msgName] : undefined;
  const partitionKey = resolveTargetPartition({ policy: "admission", parsed, concurrency: cell?.concurrency, payload }).partitionKey ?? "";
  if (parsed.kind === "cell" && cell?.concurrency.mode === "partitioned" && partitionKey.length === 0) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `missing partition key ${cell.concurrency.partition_by} for ${parsed.cellId}`,
      culprit: "caller",
    });
  }
  const resolvedTarget = admittedTarget(parsed, target, partitionKey);
  return {
    instanceEnv,
    resolvedTarget,
    cellType: cellTypeOf(parsed),
    partitionKey,
    liveEpoch: raw.liveEpoch,
    fence_cols: collectCellFenceCols(reg, parsed),
    targetKey: partitionKey.length > 0 ? partitionKey : resolvedTarget,
    permitScopeKey: permit.scope_key,
    permitRights: parseRightsJsonCore(permit.rights_json),
    requiredRight: msgSpec?.require_right ?? deriveRequiredRightCore(resolvedTarget),
    rootId: permit.root_id,
    corrTurnCount: raw.corrTurnCount,
    turn_budget_ceiling: cell?.turn_budget_ceiling ?? null,
    queueFull: raw.queueFull,
    vault_refs: resourceVaultRefsOf(reg, target),
  };
}

interface DeniedJournalInput {
  readonly target: string;
  readonly scopeKey: string;
  readonly permitId: string;
  readonly corrId: string;
  readonly signalId: string;
  readonly errorCode: DiagnosticCode;
  readonly inputJson: string;
  readonly auditMetaJson: string | null;
  readonly nowMs: number;
  readonly sha256: HashFn;
}

export function buildDeniedJournalCore(input: DeniedJournalInput): Omit<JournalRow, "seq"> {
  const { target, scopeKey, permitId, corrId, signalId, errorCode, inputJson, auditMetaJson, nowMs, sha256 } = input;
  const { cellType, partitionKey } = safeTargetCellParts(target);
  return {
    turn_id: deriveTurnUuid(permitId, signalId, 0, sha256),
    signal_id: signalId,
    corr_id: corrId,
    target,
    cell_type: cellType,
    partition_key: partitionKey,
    scope_key: scopeKey,
    permit_id: permitId,
    audit_meta_json: auditMetaJson,
    input_json: inputJson,
    pre_state_json: null,
    prefetched_json: null,
    ctx_ts: nowMs,
    outcome: "denied",
    duration_ms: 0,
    attempts: 0,
    budget_spent: 0,
    error_code: errorCode,
    state_diff_json: null,
    effects_json: "[]",
    logs_json: "[]",
    ingest_ts: nowMs,
  };
}

export function buildFenceViewDefCore(viewId: string, sql: string, registry: EngineRegistry | null): ViewDefinition {
  const entry = registry?.views[viewId];
  if (entry === undefined)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unknown fence view ${viewId}`, culprit: "caller" });
  return {
    id: viewId,
    sql,
    key_col: entry.key_col,
    key_cell: entry.key_cell,
    priority_col: entry.priority_col,
    optional_params: entry.optional_params,
    ...(entry.params !== undefined ? { params: entry.params } : {}),
    ...(entry.columns !== undefined ? { columns: entry.columns } : {}),
    fence_cols: entry.fence_cols,
    volatile_cols: entry.volatile_cols,
  };
}

export function computeLeaseExpiryCore(nowMs: number, leaseTtlMs: number): number {
  if (!Number.isFinite(nowMs) || !Number.isFinite(leaseTtlMs) || leaseTtlMs <= 0) {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "invalid lease expiry inputs", culprit: "engine" });
  }
  return nowMs + leaseTtlMs;
}

export function assertCellTurnBudgetCore(attempts: number, maxAttempts: number): void {
  if (attempts > maxAttempts)
    throw createCapcliError({
      code: DiagCode.E_BUDGET_EXHAUSTED,
      remedy: `attempts ${attempts} > ${maxAttempts}`,
      culprit: "cell",
      measured: attempts,
      ceiling: maxAttempts,
    });
}

function assertAdmissionQueueSpaceCore(queueFull: boolean): void {
  if (queueFull) throw createCapcliError({ code: DiagCode.E_QUEUE_FULL, remedy: "signal queue full", culprit: "engine" });
}

export function assertAdmissionTurnCeilingCore(corrTurnCount: number, turn_budget_ceiling: number | null): void {
  if (turn_budget_ceiling !== null && corrTurnCount >= turn_budget_ceiling) {
    throw createCapcliError({
      code: DiagCode.E_BUDGET_EXHAUSTED,
      remedy: `corr turn ceiling ${turn_budget_ceiling} reached`,
      culprit: "cell",
      measured: corrTurnCount,
      ceiling: turn_budget_ceiling,
    });
  }
}

export const computeWorkerBatchSizeCore = (maxWorkers: number): number => Math.max(1, Math.min(64, Math.trunc(maxWorkers)));

const scopeDenial = (input: PreTurnPolicyInput): PreTurnDenial | null => {
  try {
    narrowScopeKey(input.permitScopeKey, input.scopeKey);
    return null;
  } catch (err) {
    if (err instanceof CapcliDomainError) return { code: err.diagnostic.code, error: err };
    throw err;
  }
};

const permitStateDenials = (input: PreTurnPolicyInput): readonly (PreTurnDenial | null)[] => [
  input.permitRevoked || input.rootRevoked ? denial(DiagCode.E_PERMIT_REVOKED, "permit revoked") : null,
  !input.continuation && input.permitExpiresAt !== null && input.permitExpiresAt <= input.nowMs
    ? denial(DiagCode.E_PERMIT_INVALID, "permit expired")
    : null,
  input.permitPausedUntil !== null && input.permitPausedUntil > input.nowMs ? denial(DiagCode.E_THRASH_COOLDOWN, "permit paused") : null,
  (!input.continuation && input.permitBudget <= 0) || input.rootBudget <= 0
    ? denial(DiagCode.E_BUDGET_EXHAUSTED, "permit budget exhausted")
    : null,
  scopeDenial(input),
];

const contextDenials = (input: PreTurnPolicyInput): readonly (PreTurnDenial | null)[] => [
  input.requiredRight !== undefined && !matchPermitRightCore(input.permitRights, input.requiredRight)
    ? denial(DiagCode.E_PERMISSION_DENIED, `permit missing required right ${input.requiredRight}`)
    : null,
  canSatisfyTaintCore(input.taint, input.require_clean)
    ? null
    : denial(DiagCode.E_TAINT_REJECTED, `untrusted signal rejected by ${input.target}`),
  input.cellQuarantined === true ? denial(DiagCode.E_CONTRACT_VIOLATION, `cell quarantined: ${input.target}`) : null,
];

export function collectPreTurnDenialsCore(input: PreTurnPolicyInput, stage: PreTurnPolicyStage = "all"): readonly PreTurnDenial[] {
  const candidates = [
    ...(stage === "fence" ? [] : [...permitStateDenials(input), ...contextDenials(input)]),
    ...(stage === "permit" ? [] : fenceDenialsCore(input)),
  ];
  const seen = new Set<DiagnosticCode>();
  const out: PreTurnDenial[] = [];
  for (const candidate of candidates) {
    if (candidate === null || seen.has(candidate.code)) continue;
    seen.add(candidate.code);
    out.push(candidate);
  }
  return out;
}

export function assertPreTurnPolicyCore(input: PreTurnPolicyInput, stage: PreTurnPolicyStage = "all"): void {
  const first = collectPreTurnDenialsCore(input, stage)[0];
  if (first !== undefined) throw first.error;
}

export function validateAdmissionChecks(args: {
  readonly input: AdmissionEmitInput;
  readonly adm: AdmissionContext;
  readonly reg: EngineRegistry | null;
  readonly leakScanText: string;
  readonly preVaultSet: ReadonlySet<string>;
  readonly preVaultLiterals: readonly string[];
}): void {
  const { input, adm, reg, leakScanText, preVaultSet, preVaultLiterals } = args;
  const require_clean = (input.requireClean ?? false) || (adm.instanceEnv === "prod" && adm.resolvedTarget.startsWith("io."));
  if (!canSatisfyTaintCore(input.taint, require_clean)) {
    throw createCapcliError({
      code: DiagCode.E_TAINT_REJECTED,
      remedy: `untrusted signal rejected by ${adm.resolvedTarget}`,
      culprit: "caller",
    });
  }
  narrowScopeKey(adm.permitScopeKey, input.scopeKey);
  if (!matchPermitRightCore(adm.permitRights, adm.requiredRight)) {
    throw createCapcliError({
      code: DiagCode.E_PERMISSION_DENIED,
      remedy: `missing right ${adm.requiredRight} for target ${adm.resolvedTarget}`,
      culprit: "caller",
    });
  }
  const schemaErrors = validateSchemaNode(input.schema, input.payload, ioResResolverOf(reg));
  if (schemaErrors.length > 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: schemaErrors[0] ?? "schema mismatch", culprit: "caller" });
  assertAdmissionQueueSpaceCore(adm.queueFull);
  assertAdmissionTurnCeilingCore(adm.corrTurnCount, adm.turn_budget_ceiling);
  evaluateAdmissionFenceCore(input.precondition ?? null, adm.liveEpoch, adm.targetKey, adm.fence_cols);
  if (adm.vault_refs.some((r) => !preVaultSet.has(r))) {
    throw createCapcliError({
      code: DiagCode.E_CAS_DRIFT,
      remedy: "active bundle vault refs changed during admission; retry",
      culprit: "engine",
    });
  }
  assertNoVaultLeak(leakScanText, preVaultLiterals);
}
