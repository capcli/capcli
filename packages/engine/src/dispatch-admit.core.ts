import type { RegistryJson } from "@capcli/protocol";
import {
  type AdmissionEmitInput,
  CapcliDomainError,
  DiagCode,
  type DiagnosticCode,
  type HmacFn,
  type JcsValue,
  type ParsedSignalTarget,
  type RuntimeEnv,
  type ViewFenceSpec,
  admittedTarget,
  cellTypeOf,
  createCapcliError,
  deriveRequiredRightCore,
  deriveTurnUuid,
  objectValues,
  parseSignalTarget,
  resolvePartition,
  safeTargetCellParts,
  validateSchemaNode,
} from "@capcli/protocol";
import { ioResResolverOf, resourceVaultRefsOf } from "./dispatch-shared.core.js";
import type { AdmissionContext, PreTurnDenial, PreTurnPolicyInput, PreTurnPolicyStage, RawAdmissionRows } from "./driver.types.js";
import {
  canSatisfyTaintCore,
  matchPermitRightCore,
  narrowScopeKey,
  parseRightsJsonCore,
  permitLivenessDenialsCore,
} from "./permit.core.js";
import { resolveRegistry } from "./registry.core.js";
import type { JournalInsert } from "./store.types.js";

const denial = (code: DiagnosticCode, remedy: string, measured?: number, ceiling?: number): PreTurnDenial => ({
  code,
  error: createCapcliError({ code, remedy, culprit: "caller", measured, ceiling }),
});

type AdmissionFenceInput =
  | {
      readonly kind: "epoch";
      readonly expectedEpoch: number | undefined;
      readonly liveEpoch: number;
      readonly targetKey: string;
      readonly fenceCols: readonly string[];
    }
  | {
      readonly kind: "view";
      readonly viewFence: ViewFenceSpec | null;
      readonly actualResultSha256: string | null;
    };

export function evaluateAdmissionFenceCore(input: AdmissionFenceInput): PreTurnDenial | null {
  if (input.kind === "view") {
    if (input.viewFence === null || input.actualResultSha256 === input.viewFence.expected_result_sha256) return null;
    return denial(DiagCode.E_CAS_DRIFT, `view fence ${input.viewFence.view_id} drifted`);
  }
  if (input.expectedEpoch === undefined || input.expectedEpoch === input.liveEpoch) return null;
  const remedy =
    input.fenceCols.length > 0
      ? `epoch mismatch on ${input.targetKey} [${input.fenceCols.join(",")}]`
      : `epoch drifted: expected ${input.expectedEpoch}, live ${input.liveEpoch}`;
  return denial(DiagCode.E_STALE_FENCE, remedy, input.liveEpoch, input.expectedEpoch);
}

const fenceDenialsCore = (input: PreTurnPolicyInput): readonly (PreTurnDenial | null)[] => [
  evaluateAdmissionFenceCore({
    kind: "epoch",
    expectedEpoch: input.expectedEpoch,
    liveEpoch: input.liveEpoch,
    targetKey: input.target,
    fenceCols: [],
  }),
  input.fenceMatch === false ? denial(DiagCode.E_CAS_DRIFT, `view fence ${input.fenceViewId ?? ""} drifted`) : null,
];

const collectCellFenceCols = (reg: RegistryJson | null, parsed: ParsedSignalTarget): readonly string[] => {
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
  registry: RegistryJson | null,
  raw: RawAdmissionRows,
): AdmissionContext {
  const permit = assertAdmissionPermit(raw);
  const reg = resolveRegistry(registry, raw.registryJson);
  const parsed = parseSignalTarget(target);
  const cell = parsed.kind === "cell" ? reg?.cells[parsed.cellId] : undefined;
  const msgSpec = parsed.kind === "cell" ? cell?.messages[parsed.msgName] : undefined;
  const partitionKey = resolvePartition({ parsed, concurrency: cell?.concurrency, payload }, "admission").partition_key ?? "";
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
    fenceCols: collectCellFenceCols(reg, parsed),
    targetKey: partitionKey.length > 0 ? partitionKey : resolvedTarget,
    permitScopeKey: permit.scope_key,
    permitRights: parseRightsJsonCore(permit.rights_json),
    requiredRight: msgSpec?.require_right ?? deriveRequiredRightCore(resolvedTarget),
    rootId: permit.root_id,
    corrTurnCount: raw.corrTurnCount,
    turnBudgetCeiling: cell?.turn_budget_ceiling ?? null,
    queueFull: raw.queueFull,
    vaultRefs: resourceVaultRefsOf(reg, target),
  };
}

export interface DeniedJournalInput {
  readonly target: string;
  readonly scopeKey: string;
  readonly permitId: string;
  readonly corrId: string;
  readonly signalId: string;
  readonly errorCode: DiagnosticCode;
  readonly inputJson: string;
  readonly auditMetaJson: string | null;
  readonly nowMs: number;
  readonly hmac: HmacFn;
}

export function buildDeniedJournalCore(input: DeniedJournalInput): JournalInsert {
  const { target, scopeKey, permitId, corrId, signalId, errorCode, inputJson, auditMetaJson, nowMs, hmac } = input;
  const { cell_type: cellType, partition_key: partitionKey } = safeTargetCellParts(target);
  return {
    turn_id: deriveTurnUuid(permitId, signalId, 0, hmac),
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
    state_epoch: 0,
    schema_ver: 1,
    taint: "clean",
    deleted_at: null,
  };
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

export function assertAdmissionTurnCeilingCore(corrTurnCount: number, turnBudgetCeiling: number | null): void {
  if (turnBudgetCeiling !== null && corrTurnCount >= turnBudgetCeiling) {
    throw createCapcliError({
      code: DiagCode.E_BUDGET_EXHAUSTED,
      remedy: `corr turn ceiling ${turnBudgetCeiling} reached`,
      culprit: "cell",
      measured: corrTurnCount,
      ceiling: turnBudgetCeiling,
    });
  }
}

const scopeDenial = (input: PreTurnPolicyInput): PreTurnDenial | null => {
  try {
    narrowScopeKey(input.permitScopeKey, input.scopeKey);
    return null;
  } catch (err) {
    if (err instanceof CapcliDomainError) return { code: err.diagnostic.code, error: err };
    throw err;
  }
};

const permitStateDenials = (input: PreTurnPolicyInput): readonly (PreTurnDenial | null)[] => {
  const leaf = permitLivenessDenialsCore({
    revoked: input.permitRevoked,
    expiresAt: input.permitExpiresAt,
    pausedUntil: input.permitPausedUntil,
    budget: input.permitBudget,
    continuation: input.continuation,
    nowMs: input.nowMs,
  });
  const root = permitLivenessDenialsCore({
    revoked: input.rootRevoked,
    expiresAt: null,
    pausedUntil: null,
    budget: input.rootBudget,
    nowMs: input.nowMs,
  });
  const byCode = new Map([...root, ...leaf].map((d) => [d.code, d]));
  const ordered = [DiagCode.E_PERMIT_REVOKED, DiagCode.E_PERMIT_INVALID, DiagCode.E_THRASH_COOLDOWN, DiagCode.E_BUDGET_EXHAUSTED]
    .map((code) => byCode.get(code))
    .filter((d) => d !== undefined)
    .map((d) => denial(d.code, d.remedy));
  return [...ordered, scopeDenial(input)];
};

const contextDenials = (input: PreTurnPolicyInput): readonly (PreTurnDenial | null)[] => [
  input.requiredRight !== undefined && !matchPermitRightCore(input.permitRights, input.requiredRight)
    ? denial(DiagCode.E_PERMISSION_DENIED, `permit missing required right ${input.requiredRight}`)
    : null,
  canSatisfyTaintCore(input.taint, input.requireClean)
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

export function assertAdmissionFenceCore(input: AdmissionEmitInput, adm: AdmissionContext): void {
  const fenceDenial = evaluateAdmissionFenceCore({
    kind: "epoch",
    expectedEpoch: input.precondition?.expected_epoch,
    liveEpoch: adm.liveEpoch,
    targetKey: adm.targetKey,
    fenceCols: adm.fenceCols,
  });
  if (fenceDenial !== null) throw fenceDenial.error;
}

export function validateAdmissionChecks(args: {
  readonly input: AdmissionEmitInput;
  readonly adm: AdmissionContext;
  readonly reg: RegistryJson | null;
  readonly preVaultSet: ReadonlySet<string>;
}): void {
  const { input, adm, reg, preVaultSet } = args;
  const requireClean = (input.require_clean ?? false) || (adm.instanceEnv === "prod" && adm.resolvedTarget.startsWith("io."));
  if (!canSatisfyTaintCore(input.taint, requireClean)) {
    throw createCapcliError({
      code: DiagCode.E_TAINT_REJECTED,
      remedy: `untrusted signal rejected by ${adm.resolvedTarget}`,
      culprit: "caller",
    });
  }
  narrowScopeKey(adm.permitScopeKey, input.scope_key);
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
  assertAdmissionTurnCeilingCore(adm.corrTurnCount, adm.turnBudgetCeiling);
  if (adm.vaultRefs.some((r) => !preVaultSet.has(r))) {
    throw createCapcliError({
      code: DiagCode.E_CAS_DRIFT,
      remedy: "active bundle vault refs changed during admission; retry",
      culprit: "engine",
    });
  }
}
