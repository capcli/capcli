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
  matchPermitRightCore,
  objectValues,
  parseSignalTarget,
  resolveModuleFieldsCore,
  resolvePartition,
  safeTargetCellParts,
  validateSchemaNode,
} from "@capcli/protocol";
import { ioResResolverOf, resourceVaultRefsOf } from "./dispatch.core.js";
import type { AdmissionContext, AdmissionRows, PreTurnDenial, PreTurnPolicyInput, PreTurnPolicyStage } from "./engine.types.js";
import { canSatisfyTaintCore, narrowScopeKey, parseRightsJsonCore, permitLivenessDenialsCore } from "./permit.wire.js";
import { resolveRegistry } from "./registry.core.js";
import type { JournalInsert, SignalRow } from "./store-rows.types.js";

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
  fence_view_id: string | undefined,
  caller_module: string | undefined,
  culprit?: Culprit | undefined,
): void {
  if (fence_view_id === undefined) return;
  const fields = resolveModuleFieldsCore(registry, "views", fence_view_id);
  assertPrivateModuleTargetCore({
    entity: fence_view_id,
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
      readonly live_epoch: number;
      readonly target_key: string;
      readonly fence_cols: readonly string[];
    }
  | {
      readonly kind: "view";
      readonly view_fence: ViewFenceSpec | null;
      readonly actual_result_sha256: string | null;
    };

export function evaluateAdmissionFenceCore(input: AdmissionFenceInput): PreTurnDenial | null {
  if (input.kind === "view") {
    if (input.view_fence === null || input.actual_result_sha256 === input.view_fence.expected_result_sha256) return null;
    return denial(DiagCode.E_CAS_DRIFT, `view fence ${input.view_fence.view_id} drifted`);
  }
  if (input.expected_epoch === undefined || input.expected_epoch === input.live_epoch) return null;
  const remedy =
    input.fence_cols.length > 0
      ? `epoch mismatch on ${input.target_key} [${input.fence_cols.join(",")}]`
      : `epoch drifted: expected ${input.expected_epoch}, live ${input.live_epoch}`;
  return denial(DiagCode.E_STALE_FENCE, remedy, input.live_epoch, input.expected_epoch);
}

const fenceDenialsCore = (input: PreTurnPolicyInput): readonly (PreTurnDenial | null)[] => [
  evaluateAdmissionFenceCore({
    kind: "epoch",
    expected_epoch: input.expected_epoch,
    live_epoch: input.live_epoch,
    target_key: input.target,
    fence_cols: [],
  }),
  input.fence_match === false ? denial(DiagCode.E_CAS_DRIFT, `view fence ${input.fence_view_id ?? ""} drifted`) : null,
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
  instance_env: RuntimeEnv,
  target: string,
  payload: JcsValue,
  registry: RegistryJson | null,
  raw: AdmissionRows,
  caller_module?: string,
): AdmissionContext {
  const reg = resolveRegistry(registry, raw.registry_json);
  const parsed = parseSignalTarget(target);
  const cell = parsed.kind === "cell" ? reg?.cells[parsed.cell_id] : undefined;
  const targetFields =
    parsed.kind === "cell"
      ? resolveModuleFieldsCore(reg, "cells", parsed.cell_id)
      : parsed.kind === "io"
        ? resolveModuleFieldsCore(reg, "resources", parsed.resource_id)
        : {};
  const permit = raw.permit;
  const msg_spec = parsed.kind === "cell" ? cell?.messages[parsed.msg_name] : undefined;
  const partition_key = resolvePartition({ parsed, concurrency: cell?.concurrency, payload }, "admission").partition_key ?? "";
  if (parsed.kind === "cell" && cell?.concurrency.mode === "partitioned" && partition_key.length === 0) {
    failCore(DiagCode.E_CONTRACT_VIOLATION, `missing partition key ${cell.concurrency.partition_by} for ${parsed.cell_id}`, "caller");
  }
  const resolved_target = admittedTarget(parsed, target, partition_key);
  return {
    instance_env,
    resolved_target,
    cell_type: cellTypeOf(parsed),
    partition_key,
    live_epoch: raw.live_epoch,
    fence_cols: collectCellFenceCols(reg, parsed),
    target_key: partition_key.length > 0 ? partition_key : resolved_target,
    permit_scope_key: permit?.scope_key ?? "",
    permit_rights: permit === null ? [] : parseRightsJsonCore(permit.rights_json),
    permit_missing: permit === null,
    permit_revoked: permit?.revoked_at !== null && permit !== null,
    permit_budget: permit?.turn_budget,
    required_right: msg_spec?.require_right ?? deriveRequiredRightCore(resolved_target),
    root_id: permit?.root_id ?? "",
    corr_turn_count: raw.corr_turn_count,
    turn_budget_ceiling: cell?.turn_budget_ceiling ?? null,
    queue_full: raw.queue_full,
    vault_refs: resourceVaultRefsOf(reg, target),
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

export function assertCellTurnBudgetCore(attempts: number, max_attempts: number): void {
  if (attempts > max_attempts)
    failCore(DiagCode.E_BUDGET_EXHAUSTED, `attempts ${attempts} > ${max_attempts}`, "cell", { measured: attempts, ceiling: max_attempts });
}

function assertAdmissionQueueSpaceCore(queue_full: boolean): void {
  if (queue_full) failCore(DiagCode.E_QUEUE_FULL, "signal queue full", "engine");
}

export function assertAdmissionTurnCeilingCore(corr_turn_count: number, turn_budget_ceiling: number | null): void {
  if (turn_budget_ceiling !== null && corr_turn_count >= turn_budget_ceiling) {
    failCore(DiagCode.E_BUDGET_EXHAUSTED, `corr turn ceiling ${turn_budget_ceiling} reached`, "cell", {
      measured: corr_turn_count,
      ceiling: turn_budget_ceiling,
    });
  }
}

const scopeDenial = (input: PreTurnPolicyInput): PreTurnDenial | null => {
  try {
    narrowScopeKey(input.permit_scope_key, input.scope_key);
    return null;
  } catch (err) {
    if (err instanceof CapcliDomainError) return { code: err.diagnostic.code, error: err };
    throw err;
  }
};

const permitStateDenials = (input: PreTurnPolicyInput): readonly (PreTurnDenial | null)[] => {
  const leaf = permitLivenessDenialsCore({
    revoked: input.permit_revoked,
    expiresAt: input.permit_expires_at,
    pausedUntil: input.permit_paused_until,
    budget: input.permit_budget,
    continuation: input.continuation,
    nowMs: input.nowMs,
  });
  const root = permitLivenessDenialsCore({
    revoked: input.root_revoked,
    expiresAt: null,
    pausedUntil: null,
    budget: input.root_budget,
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
  input.required_right !== undefined && !matchPermitRightCore(input.permit_rights, input.required_right)
    ? denial(DiagCode.E_PERMISSION_DENIED, `permit missing required right ${input.required_right}`)
    : null,
  canSatisfyTaintCore(input.taint, input.require_clean)
    ? null
    : denial(DiagCode.E_TAINT_REJECTED, `untrusted signal rejected by ${input.target}`),
  input.cell_quarantined === true ? denial(DiagCode.E_CONTRACT_VIOLATION, `cell quarantined: ${input.target}`) : null,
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
    live_epoch: adm.live_epoch,
    target_key: adm.target_key,
    fence_cols: adm.fence_cols,
  });
  if (fenceDenial !== null) throw fenceDenial.error;
}

export function validateAdmissionChecks(args: {
  readonly input: AdmissionEmitInput;
  readonly adm: AdmissionContext;
  readonly reg: RegistryJson | null;
  readonly pre_vault_set: ReadonlySet<string>;
}): void {
  const { input, adm, reg, pre_vault_set } = args;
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
  if (adm.permit_missing === true) failCore(DiagCode.E_PERMIT_INVALID, "missing permit", "caller");
  if (adm.permit_revoked === true) failCore(DiagCode.E_PERMIT_REVOKED, "permit revoked", "caller");
  if (adm.permit_budget !== undefined && adm.permit_budget <= 0) failCore(DiagCode.E_BUDGET_EXHAUSTED, "permit budget exhausted", "caller");
  const require_clean = (input.require_clean ?? false) || (adm.instance_env === "prod" && adm.resolved_target.startsWith("io."));
  if (!canSatisfyTaintCore(input.taint, require_clean)) {
    failCore(DiagCode.E_TAINT_REJECTED, `untrusted signal rejected by ${adm.resolved_target}`, "caller");
  }
  narrowScopeKey(adm.permit_scope_key, input.scope_key);
  if (!matchPermitRightCore(adm.permit_rights, adm.required_right)) {
    failCore(DiagCode.E_PERMISSION_DENIED, `missing right ${adm.required_right} for target ${adm.resolved_target}`, "caller");
  }
  const schemaErrors = validateSchemaNode(input.schema, input.payload, ioResResolverOf(reg));
  if (schemaErrors.length > 0) failCore(DiagCode.E_CONTRACT_VIOLATION, schemaErrors[0] ?? "schema mismatch", "caller");
  assertAdmissionQueueSpaceCore(adm.queue_full);
  assertAdmissionTurnCeilingCore(adm.corr_turn_count, adm.turn_budget_ceiling);
  if (adm.vault_refs.some((r) => !pre_vault_set.has(r))) {
    failCore(DiagCode.E_CAS_DRIFT, "active bundle vault refs changed during admission; retry", "engine");
  }
}

export function resolveDryRunMessageMetaCore(
  registry: RegistryJson | null,
  target: string,
): { readonly schema: SchemaNode; readonly cell_schema_ver: number; readonly msg_name: string } {
  const p = parseSignalTarget(target);
  if (p.kind !== "cell") failCore(DiagCode.E_NEEDS_INPUT, `unknown dry-run target ${target}`, "caller");
  const cell = registry?.cells[p.cell_id];
  const msg = cell?.messages[p.msg_name];
  if (cell === undefined || msg === undefined) failCore(DiagCode.E_NEEDS_INPUT, `unknown dry-run target ${target}`, "caller");
  return { schema: msg.schema, cell_schema_ver: cell.schema_ver, msg_name: p.msg_name };
}

export function buildSyntheticDryRunSignalCore(input: SimulateTurnInput, cell_schema_ver: number, nowMs: number): SignalRow {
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
    schema_ver: cell_schema_ver,
    precondition_json: pre,
    taint: input.taint,
    attempts: 1,
    leased_until: null,
    status: "leased",
    audit_meta_json: null,
  };
}
