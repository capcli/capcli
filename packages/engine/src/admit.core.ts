import {
  type AdmissionEmitInput,
  CapcliDomainError,
  type Culprit,
  DiagCode,
  type DiagnosticCode,
  type EntityVisibility,
  type HmacFn,
  type JcsValue,
  type ParsedSignalTarget,
  type RegistryJson,
  type RuntimeEnv,
  type SchemaNode,
  type SimulateTurnInput,
  type ViewFenceSpec,
  admittedTarget,
  canonicalizeJcs,
  cellTypeOf,
  createCapcliError,
  deriveRequiredRightCore,
  deriveTurnUuid,
  failCore,
  isModuleIdQualifiedCore,
  isPrivateModuleTargetCore,
  objectValues,
  parseSignalTarget,
  resolveModuleFieldsCore,
  resolvePartition,
  safeTargetCellParts,
  validateSchemaNode,
} from "@capcli/protocol";
import { ioResResolverOf, resourceVaultRefsOf } from "./dispatch.core.js";
import type {
  AdmissionContext,
  AdmissionRows,
  JournalInsert,
  PreTurnDenial,
  PreTurnPolicyInput,
  PreTurnPolicyStage,
  SignalRow,
} from "./engine.types.js";
import {
  canSatisfyTaintCore,
  matchPermitRightCore,
  narrowScopeKey,
  parseRightsJsonCore,
  permitLivenessDenialsCore,
} from "./permit.wire.js";
import { resolveRegistry } from "./registry.core.js";

const denial = (code: DiagnosticCode, remedy: string, measured?: number, ceiling?: number, culprit: Culprit = "caller"): PreTurnDenial => ({
  code,
  error: createCapcliError({ code, remedy, culprit, measured, ceiling }),
});

export interface PrivateModuleTargetAuthInput {
  readonly entity: string;
  readonly target_module?: string | undefined;
  readonly visibility?: EntityVisibility | undefined;
  readonly caller_module?: string | undefined;
  readonly culprit?: Culprit | undefined;
}

export function privateModuleDenialCore(input: PrivateModuleTargetAuthInput): PreTurnDenial | null {
  const denied = isPrivateModuleTargetCore({
    target_module: input.target_module,
    visibility: input.visibility,
    caller_module: input.caller_module,
  });
  if (!denied) return null;
  return denial(
    DiagCode.E_CONTRACT_VIOLATION,
    `private module target ${input.entity} is not callable from ${input.caller_module ?? "external"}`,
    undefined,
    undefined,
    input.culprit ?? "caller",
  );
}

export function assertPrivateModuleTargetCore(input: PrivateModuleTargetAuthInput): void {
  const found = privateModuleDenialCore(input);
  if (found !== null) throw found.error;
}

export function assertFenceViewModuleCore(
  registry: RegistryJson | null,
  fenceViewId: string | undefined,
  caller_module: string | undefined,
  culprit?: Culprit | undefined,
): void {
  if (fenceViewId === undefined) return;
  const fields = resolveModuleFieldsCore(registry, "views", fenceViewId);
  assertPrivateModuleTargetCore({
    entity: fenceViewId,
    target_module: fields.module,
    visibility: fields.visibility,
    caller_module,
    culprit,
  });
}

export function moduleTopicOfCore(target: string): string | undefined {
  if (!target.startsWith("topic.")) return undefined;
  const head = target.slice(6).split(".")[0] ?? "";
  if (!isModuleIdQualifiedCore(head)) return undefined;
  return head.slice(0, head.indexOf("__"));
}

type AdmissionFenceInput =
  | {
      readonly kind: "epoch";
      readonly expected_epoch: number | undefined;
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
  if (input.expected_epoch === undefined || input.expected_epoch === input.liveEpoch) return null;
  const remedy =
    input.fenceCols.length > 0
      ? `epoch mismatch on ${input.targetKey} [${input.fenceCols.join(",")}]`
      : `epoch drifted: expected ${input.expected_epoch}, live ${input.liveEpoch}`;
  return denial(DiagCode.E_STALE_FENCE, remedy, input.liveEpoch, input.expected_epoch);
}

const fenceDenialsCore = (input: PreTurnPolicyInput): readonly (PreTurnDenial | null)[] => [
  evaluateAdmissionFenceCore({
    kind: "epoch",
    expected_epoch: input.expected_epoch,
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
        .filter((v) => v.key_cell === parsed.cell_id)
        .flatMap((v) => v.fence_cols),
    ),
  ];
};

export function buildAdmissionContextCore(
  instanceEnv: RuntimeEnv,
  target: string,
  payload: JcsValue,
  registry: RegistryJson | null,
  raw: AdmissionRows,
  caller_module?: string,
): AdmissionContext {
  const reg = resolveRegistry(registry, raw.registryJson);
  const parsed = parseSignalTarget(target);
  const cell = parsed.kind === "cell" ? reg?.cells[parsed.cell_id] : undefined;
  const targetFields =
    parsed.kind === "cell"
      ? resolveModuleFieldsCore(reg, "cells", parsed.cell_id)
      : parsed.kind === "io"
        ? resolveModuleFieldsCore(reg, "resources", parsed.resource_id)
        : {};
  const permit = raw.permit;
  const msgSpec = parsed.kind === "cell" ? cell?.messages[parsed.msg_name] : undefined;
  const partition_key = resolvePartition({ parsed, concurrency: cell?.concurrency, payload }, "admission").partition_key ?? "";
  if (parsed.kind === "cell" && cell?.concurrency.mode === "partitioned" && partition_key.length === 0) {
    failCore(DiagCode.E_CONTRACT_VIOLATION, `missing partition key ${cell.concurrency.partition_by} for ${parsed.cell_id}`, "caller");
  }
  const resolved_target = admittedTarget(parsed, target, partition_key);
  return {
    instanceEnv,
    resolved_target,
    cell_type: cellTypeOf(parsed),
    partition_key,
    liveEpoch: raw.liveEpoch,
    fenceCols: collectCellFenceCols(reg, parsed),
    targetKey: partition_key.length > 0 ? partition_key : resolved_target,
    permitScopeKey: permit?.scope_key ?? "",
    permitRights: permit === null ? [] : parseRightsJsonCore(permit.rights_json),
    permitMissing: permit === null,
    permitRevoked: permit?.revoked_at !== null && permit !== null,
    permitBudget: permit?.turn_budget,
    requiredRight: msgSpec?.require_right ?? deriveRequiredRightCore(resolved_target),
    root_id: permit?.root_id ?? "",
    corrTurnCount: raw.corrTurnCount,
    turnBudgetCeiling: cell?.turn_budget_ceiling ?? null,
    queueFull: raw.queueFull,
    vaultRefs: resourceVaultRefsOf(reg, target),
    target_module: parsed.kind === "topic" ? moduleTopicOfCore(target) : targetFields.module,
    target_visibility:
      parsed.kind === "topic" ? (moduleTopicOfCore(target) !== undefined ? "private" : undefined) : targetFields.visibility,
    caller_module,
  };
}

export interface DeniedJournalInput {
  readonly target: string;
  readonly scope_key: string;
  readonly permit_id: string;
  readonly corr_id: string;
  readonly signal_id: string;
  readonly error_code: DiagnosticCode;
  readonly input_json: string;
  readonly audit_meta_json: string | null;
  readonly now_ms: number;
  readonly hmac: HmacFn;
}

export function buildDeniedJournalCore(input: DeniedJournalInput): JournalInsert {
  const { target, scope_key, permit_id, corr_id, signal_id, error_code, input_json, audit_meta_json, now_ms: nowMs, hmac } = input;
  const { cell_type, partition_key } = safeTargetCellParts(target);
  return {
    turn_id: deriveTurnUuid(permit_id, signal_id, 0, hmac),
    signal_id: signal_id,
    corr_id: corr_id,
    target,
    cell_type: cell_type,
    partition_key: partition_key,
    scope_key: scope_key,
    permit_id: permit_id,
    audit_meta_json: audit_meta_json,
    input_json: input_json,
    pre_state_json: null,
    prefetched_json: null,
    ctx_ts: nowMs,
    outcome: "denied",
    duration_ms: 0,
    attempts: 0,
    budget_spent: 0,
    error_code: error_code,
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
    failCore(DiagCode.E_BUDGET_EXHAUSTED, `attempts ${attempts} > ${maxAttempts}`, "cell", { measured: attempts, ceiling: maxAttempts });
}

function assertAdmissionQueueSpaceCore(queueFull: boolean): void {
  if (queueFull) failCore(DiagCode.E_QUEUE_FULL, "signal queue full", "engine");
}

export function assertAdmissionTurnCeilingCore(corrTurnCount: number, turnBudgetCeiling: number | null): void {
  if (turnBudgetCeiling !== null && corrTurnCount >= turnBudgetCeiling) {
    failCore(DiagCode.E_BUDGET_EXHAUSTED, `corr turn ceiling ${turnBudgetCeiling} reached`, "cell", {
      measured: corrTurnCount,
      ceiling: turnBudgetCeiling,
    });
  }
}

const scopeDenial = (input: PreTurnPolicyInput): PreTurnDenial | null => {
  try {
    narrowScopeKey(input.permitScopeKey, input.scope_key);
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
    ...(stage === "fence"
      ? []
      : [
          privateModuleDenialCore({
            entity: input.target,
            target_module: input.target_module,
            visibility: input.target_visibility,
            caller_module: input.caller_module,
          }),
          ...permitStateDenials(input),
          ...contextDenials(input),
        ]),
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
    expected_epoch: input.precondition?.expected_epoch,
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
  if (adm.resolved_target.startsWith("topic."))
    failCore(
      DiagCode.E_CONTRACT_VIOLATION,
      `topic targets are internal fan-out; emit a cell message instead: ${adm.resolved_target}`,
      "caller",
    );
  assertPrivateModuleTargetCore({
    entity: adm.resolved_target,
    target_module: adm.target_module,
    visibility: adm.target_visibility,
    caller_module: adm.caller_module,
  });
  assertFenceViewModuleCore(reg, input.precondition?.view_fence?.view_id, adm.caller_module);
  if (adm.permitMissing === true) failCore(DiagCode.E_PERMIT_INVALID, "missing permit", "caller");
  if (adm.permitRevoked === true) failCore(DiagCode.E_PERMIT_REVOKED, "permit revoked", "caller");
  if (adm.permitBudget !== undefined && adm.permitBudget <= 0) failCore(DiagCode.E_BUDGET_EXHAUSTED, "permit budget exhausted", "caller");
  const requireClean = (input.require_clean ?? false) || (adm.instanceEnv === "prod" && adm.resolved_target.startsWith("io."));
  if (!canSatisfyTaintCore(input.taint, requireClean)) {
    failCore(DiagCode.E_TAINT_REJECTED, `untrusted signal rejected by ${adm.resolved_target}`, "caller");
  }
  narrowScopeKey(adm.permitScopeKey, input.scope_key);
  if (!matchPermitRightCore(adm.permitRights, adm.requiredRight)) {
    failCore(DiagCode.E_PERMISSION_DENIED, `missing right ${adm.requiredRight} for target ${adm.resolved_target}`, "caller");
  }
  const schemaErrors = validateSchemaNode(input.schema, input.payload, ioResResolverOf(reg));
  if (schemaErrors.length > 0) failCore(DiagCode.E_CONTRACT_VIOLATION, schemaErrors[0] ?? "schema mismatch", "caller");
  assertAdmissionQueueSpaceCore(adm.queueFull);
  assertAdmissionTurnCeilingCore(adm.corrTurnCount, adm.turnBudgetCeiling);
  if (adm.vaultRefs.some((r) => !preVaultSet.has(r))) {
    failCore(DiagCode.E_CAS_DRIFT, "active bundle vault refs changed during admission; retry", "engine");
  }
}

export function resolveDryRunMessageMetaCore(
  registry: RegistryJson | null,
  target: string,
): { readonly schema: SchemaNode; readonly cellSchemaVer: number; readonly msgName: string } {
  const p = parseSignalTarget(target);
  if (p.kind !== "cell") failCore(DiagCode.E_NEEDS_INPUT, `unknown dry-run target ${target}`, "caller");
  const cell = registry?.cells[p.cell_id];
  const msg = cell?.messages[p.msg_name];
  if (cell === undefined || msg === undefined) failCore(DiagCode.E_NEEDS_INPUT, `unknown dry-run target ${target}`, "caller");
  return { schema: msg.schema, cellSchemaVer: cell.schema_ver, msgName: p.msg_name };
}

export function buildSyntheticDryRunSignalCore(input: SimulateTurnInput, cellSchemaVer: number, nowMs: number): SignalRow {
  const pre =
    input.expected_epoch !== undefined || input.view_fence !== undefined
      ? canonicalizeJcs({
          ...(input.expected_epoch !== undefined ? { expected_epoch: input.expected_epoch } : {}),
          ...(input.view_fence !== undefined ? { view_fence: input.view_fence } : {}),
        })
      : null;
  return {
    id: "dry_run",
    target: input.target,
    target_cell: null,
    partition_key: null,
    payload_ref: canonicalizeJcs(input.payload),
    permit_id: input.permit_id,
    root_id: input.permit_id,
    scope_key: input.scope_key,
    corr_id: "dry_run",
    causation_id: null,
    cancel_key: null,
    deliver_at: nowMs,
    idempotency_key: "dry_run",
    priority: "WORK",
    schema_ver: cellSchemaVer,
    precondition_json: pre,
    taint: input.taint,
    attempts: 1,
    leased_until: null,
    status: "leased",
    audit_meta_json: null,
  };
}
