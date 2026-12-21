import {
  CapcliDomainError,
  type CellConcurrency,
  type CellMode,
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  type DiagnosticCode,
  type HashFn,
  type JcsValue,
  type ParsedSignalTarget,
  type RuntimeEnv,
  type SignalPrecondition,
  type VaultRef,
  type ViewDefinition,
  createCapcliError,
  decodePreconditionCore,
  deriveTurnUuidCore,
  extractPartitionKeyFromPayload,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
  parseTargetPrefix,
} from "@capcli/protocol";
import type { AdmissionContext, RawAdmissionRows } from "./driver.types";
import type { EngineRegistry, FaultInfo } from "./engine-registry.types";
import { parseRightsJsonCore } from "./permit.core";
import { parseEngineRegistryCore } from "./registry.core";
import type { JournalRow } from "./store.types";

export function extractFaultInfoCore(err: CapcliDomainError | Error | null | undefined): FaultInfo {
  if (err instanceof CapcliDomainError) {
    return { code: err.diagnostic.code, culprit: err.diagnostic.culprit, reason: err.diagnostic.remedy, domainError: err };
  }
  return { code: "E_WORKER_CRASH", culprit: "cell", reason: err instanceof Error ? err.message : String(err), domainError: null };
}

export function safeParseTargetCellPartsCore(
  target: string,
  targetCell: string | null = null,
): { readonly cellType: string; readonly partitionKey: string } {
  try {
    const parsed = parseTargetPrefix(target);
    return {
      cellType: targetCell ?? (parsed.kind === "cell" ? parsed.cellId : ""),
      partitionKey: parsed.kind === "cell" ? (parsed.partitionKey ?? "") : "",
    };
  } catch {
    return { cellType: targetCell ?? "", partitionKey: "" };
  }
}

export const cellModeOf = (concurrency: CellConcurrency | undefined): CellMode =>
  concurrency === undefined || concurrency.mode === "partitioned" ? "partitioned" : concurrency.mode;

export const statusOfJson = (raw: string | null): string | null => {
  if (raw === null) return null;
  const parsed = parseJcs(raw);
  return isJcsObject(parsed) && typeof parsed["status"] === "string" ? parsed["status"] : null;
};

export const messageOfTarget = (target: string): string => {
  const parsed = parseSignalTarget(target);
  if (parsed.kind === "cell") return parsed.msgName;
  if (parsed.kind === "topic") return target;
  return parsed.op;
};

export const cellTypeOf = (parsed: ParsedSignalTarget): string => (parsed.kind === "cell" ? parsed.cellId : "");

export const resourceVaultRefsOf = (registry: EngineRegistry | null, target: string): readonly VaultRef[] => {
  const parsed = parseSignalTarget(target);
  return parsed.kind !== "io" ? [] : (registry?.resources[parsed.resourceId]?.vaultRefs ?? []);
};

export const resolveRegistry = (registry: EngineRegistry | null, rawJson: string | null): EngineRegistry | null =>
  registry ?? (rawJson !== null ? parseEngineRegistryCore(rawJson) : null);

export const parsePrecondition = (raw: string | null): SignalPrecondition | null =>
  raw === null ? null : decodePreconditionCore(parseJcs(raw), "precondition_json", { code: "E_SCHEMA_DRIFT", culprit: "engine" });

export function computeLeaseExpiryCore(nowMs: number, leaseTtlMs: number): number {
  if (!Number.isFinite(nowMs) || !Number.isFinite(leaseTtlMs) || leaseTtlMs <= 0) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "invalid lease expiry inputs", "engine");
  }
  return nowMs + leaseTtlMs;
}

export function assertCellTurnBudgetCore(attempts: number, maxAttempts: number): void {
  if (attempts > maxAttempts)
    throw createCapcliError("E_BUDGET_EXHAUSTED", `attempts ${attempts} > ${maxAttempts}`, "cell", attempts, maxAttempts);
}

export function deriveRequiredRightCore(target: string): string {
  const p = parseSignalTarget(target);
  if (p.kind === "io") return `io:${p.resourceId}.${p.op}`;
  return p.kind === "topic" ? `emit:${target}` : `emit:${p.cellId}.${p.msgName}`;
}

export function assertAdmissionQueueSpaceCore(queueFull: boolean): void {
  if (queueFull) throw createCapcliError("E_QUEUE_FULL", "signal queue full", "engine");
}

export function assertAdmissionTurnCeilingCore(corrTurnCount: number, turnBudgetCeiling: number | null): void {
  if (turnBudgetCeiling !== null && corrTurnCount >= turnBudgetCeiling) {
    throw createCapcliError(
      "E_BUDGET_EXHAUSTED",
      `corr turn ceiling ${turnBudgetCeiling} reached`,
      "cell",
      corrTurnCount,
      turnBudgetCeiling,
    );
  }
}

export const computeWorkerBatchSizeCore = (maxWorkers: number): number => Math.max(1, Math.min(64, Math.trunc(maxWorkers)));

const resolvePartitionKey = (parsed: ParsedSignalTarget, concurrency: CellConcurrency | undefined, payload: JcsValue): string => {
  if (parsed.kind !== "cell") return "";
  if (parsed.partitionKey !== undefined) return parsed.partitionKey;
  if (concurrency?.mode === "singleton") return "_singleton";
  if (concurrency !== undefined && isJcsObject(payload)) return extractPartitionKeyFromPayload(concurrency, payload) ?? "";
  return "";
};

const collectCellFenceCols = (reg: EngineRegistry | null, parsed: ParsedSignalTarget): readonly string[] => {
  if (parsed.kind !== "cell") return [];
  return [
    ...new Set(
      Object.values(reg?.views ?? {})
        .filter((v) => v.keyCell === parsed.cellId)
        .flatMap((v) => v.fenceCols),
    ),
  ];
};

const resolveAdmittedTarget = (parsed: ParsedSignalTarget, target: string, partitionKey: string): string =>
  parsed.kind === "cell" && parsed.partitionKey === undefined && partitionKey.length > 0 && partitionKey !== "_singleton"
    ? `${parsed.cellId}:${partitionKey}.${parsed.msgName}`
    : target;

export function buildAdmissionContextCore(
  instanceEnv: RuntimeEnv,
  target: string,
  payload: JcsValue,
  registry: EngineRegistry | null,
  raw: RawAdmissionRows,
): AdmissionContext {
  if (raw.permit === null) throw createCapcliError(DIAGNOSTIC_CODE_PERMIT_INVALID, "missing permit", "caller");
  if (raw.permit.revoked_at !== null) throw createCapcliError("E_PERMIT_REVOKED", "permit revoked", "caller");
  if (raw.permit.turn_budget <= 0) throw createCapcliError("E_BUDGET_EXHAUSTED", "permit budget exhausted", "caller");
  const reg = resolveRegistry(registry, raw.registryJson);
  const parsed = parseSignalTarget(target);
  const cell = parsed.kind === "cell" ? reg?.cells[parsed.cellId] : undefined;
  const msgSpec = parsed.kind === "cell" ? cell?.messages[parsed.msgName] : undefined;
  const partitionKey = resolvePartitionKey(parsed, cell?.concurrency, payload);
  if (parsed.kind === "cell" && cell?.concurrency.mode === "partitioned" && partitionKey.length === 0) {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `missing partition key ${cell.concurrency.partition_by} for ${parsed.cellId}`,
      "caller",
    );
  }
  const resolvedTarget = resolveAdmittedTarget(parsed, target, partitionKey);
  return {
    instanceEnv,
    resolvedTarget,
    cellType: cellTypeOf(parsed),
    partitionKey,
    liveEpoch: raw.liveEpoch,
    fenceCols: collectCellFenceCols(reg, parsed),
    targetKey: partitionKey.length > 0 ? partitionKey : resolvedTarget,
    permitScopeKey: raw.permit.scope_key,
    permitRights: parseRightsJsonCore(raw.permit.rights_json),
    requiredRight: msgSpec?.requireRight ?? deriveRequiredRightCore(resolvedTarget),
    rootId: raw.permit.root_id,
    corrTurnCount: raw.corrTurnCount,
    turnBudgetCeiling: cell?.turnBudgetCeiling ?? null,
    queueFull: raw.queueFull,
    vaultRefs: resourceVaultRefsOf(reg, target),
  };
}

export function buildDeniedJournalCore(
  target: string,
  scopeKey: string,
  permitId: string,
  corrId: string,
  signalId: string,
  errorCode: DiagnosticCode,
  inputJson: string,
  auditMetaJson: string | null,
  nowMs: number,
  sha256: HashFn,
): Omit<JournalRow, "seq"> {
  const { cellType, partitionKey } = safeParseTargetCellPartsCore(target);
  return {
    turn_id: deriveTurnUuidCore(permitId, signalId, 0, sha256),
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
  if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown fence view ${viewId}`, "caller");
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

export function assertAllSettledCore<T>(settled: readonly PromiseSettledResult<T>[], label: string): void {
  const reasons = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => r.reason);
  if (reasons.length === 1) throw reasons[0];
  if (reasons.length > 1) throw new AggregateError(reasons, `${reasons.length} ${label} failures`);
}
