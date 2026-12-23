import {
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  DiagCode,
  type DiagnosticCode,
  type HashFn,
  type JcsValue,
  type ParsedSignalTarget,
  type RuntimeEnv,
  type ViewDefinition,
  admittedTarget,
  cellTypeOf,
  createCapcliError,
  deriveRequiredRightCore,
  deriveTurnUuid,
  objectValues,
  parseSignalTarget,
  resolveTargetPartition,
  safeTargetCellParts,
} from "@capcli/protocol";
import { resolveRegistry, resourceVaultRefsOf } from "./dispatch-target.core.js";
import type { AdmissionContext, RawAdmissionRows } from "./driver.types.js";
import type { EngineRegistry } from "./driver.types.js";
import { parseRightsJsonCore } from "./permit.core.js";
import type { JournalRow } from "./store.types.js";

const collectCellFenceCols = (reg: EngineRegistry | null, parsed: ParsedSignalTarget): readonly string[] => {
  if (parsed.kind !== "cell") return [];
  return [
    ...new Set(
      objectValues(reg?.views ?? {})
        .filter((v) => v.keyCell === parsed.cellId)
        .flatMap((v) => v.fenceCols),
    ),
  ];
};
const assertAdmissionPermit = (raw: RawAdmissionRows): NonNullable<RawAdmissionRows["permit"]> => {
  if (raw.permit === null) throw createCapcliError({ code: DIAGNOSTIC_CODE_PERMIT_INVALID, remedy: "missing permit", culprit: "caller" });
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
    fenceCols: collectCellFenceCols(reg, parsed),
    targetKey: partitionKey.length > 0 ? partitionKey : resolvedTarget,
    permitScopeKey: permit.scope_key,
    permitRights: parseRightsJsonCore(permit.rights_json),
    requiredRight: msgSpec?.requireRight ?? deriveRequiredRightCore(resolvedTarget),
    rootId: permit.root_id,
    corrTurnCount: raw.corrTurnCount,
    turnBudgetCeiling: cell?.turnBudgetCeiling ?? null,
    queueFull: raw.queueFull,
    vaultRefs: resourceVaultRefsOf(reg, target),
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
    keyCol: entry.keyCol,
    keyCell: entry.keyCell,
    priorityCol: entry.priorityCol,
    optionalParams: entry.optionalParams,
    ...(entry.params !== undefined ? { params: entry.params } : {}),
    ...(entry.columns !== undefined ? { columns: entry.columns } : {}),
    fenceCols: entry.fenceCols,
    volatileCols: entry.volatileCols,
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
export function assertAdmissionQueueSpaceCore(queueFull: boolean): void {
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
export const computeWorkerBatchSizeCore = (maxWorkers: number): number => Math.max(1, Math.min(64, Math.trunc(maxWorkers)));
