import {
  CapcliDomainError,
  type DiagnosticCode,
  EXIT_CODES,
  type ExitCode,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type RegistryJson,
  type RegistryViewEntry,
  TOKEN_CAGE,
  createCapcliError,
  extractPartitionKeyFromPayload,
  getDiagnosticExitCode,
  isOutputFormat,
  parseTargetPrefix,
} from "@capcli/protocol";
import { isJcsObject } from "@capcli/sdk";
import type { ViewOptions } from "@dyffr/codec";
import {
  type AxisFlags,
  type DyffrErrorDetails,
  type TransportCapabilities,
  type TransportErrorPayload,
  type TransportInvocationInput,
  type TransportInvocationResult,
  normalizeDotPath,
} from "@dyffr/contracts";
import type { SurfaceSyncDbConfig } from "./dyffr.types";
import type { CaughtFailure, VerbResult } from "./surface.types";

export const TRANSPORT_CAPABILITIES: TransportCapabilities = { baseline: true, merkle: true, wal: false, gate: false };

export function buildSyncDbConfigCore(stateDir: string): SurfaceSyncDbConfig {
  return {
    dbPath: `${stateDir}/private/surface_sync.db`,
    hmacKeyPath: `${stateDir}/private/keys/dyffr_hmac.key`,
    protocolVer: FROZEN_LIMITS.PROTOCOL_VERSION,
    maxBaselinesPerScope: FROZEN_LIMITS.MAX_SYNC_BASELINES,
  };
}

export function enforceHeadlessBudgetCore(
  budget: number | undefined,
  isTty: boolean,
  hasOut: boolean,
  maxDefault: number = TOKEN_CAGE.L3_LEAF_TOKENS,
): number | undefined {
  if (budget !== undefined && (!Number.isInteger(budget) || budget <= 0)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "--budget must be a positive integer");
  }
  if (isTty || hasOut) return budget;
  return budget === undefined ? maxDefault : Math.min(budget, maxDefault);
}

export function buildSyncViewOptionsCore(sync: AxisFlags): ViewOptions {
  return { format: sync.format, repairPrefix: sync.repair, fields: sync.fields, budget: sync.budget, after: sync.after };
}

export function resolveStateDirCore(envStateDir: string | undefined, workspaceDir: string): string {
  return envStateDir !== undefined && envStateDir.length > 0 ? envStateDir : `${workspaceDir}/.capcli`;
}

function resolvePayloadPath(payload: JcsObject, pathExpr: string): string | undefined {
  const clean = normalizeDotPath(pathExpr.startsWith("$.") ? pathExpr.slice(2) : pathExpr);
  let cur: JcsValue = payload;
  for (const seg of clean.split(".")) {
    if (!isJcsObject(cur)) return undefined;
    const next: JcsValue | undefined = cur[seg];
    if (next === undefined) return undefined;
    cur = next;
  }
  if (typeof cur === "string" && cur.length > 0) return cur;
  return typeof cur === "number" && Number.isFinite(cur) ? String(cur) : undefined;
}

export function extractFenceTargetKeyCore(
  target: string,
  payload: JcsObject,
  viewEntry: RegistryViewEntry,
  registry: RegistryJson | null,
): string {
  if (target.length === 0) return target;
  const parsed = parseTargetPrefix(target);
  if (parsed.kind !== "cell") return target;
  const cell = registry?.cells[parsed.cellId];
  if (viewEntry.key_cell !== undefined && viewEntry.key_cell !== parsed.cellId && cell !== undefined) {
    const refEdge = cell.refs.find((r) => r.target_cell === viewEntry.key_cell);
    const refKey = refEdge !== undefined ? resolvePayloadPath(payload, refEdge.path) : undefined;
    if (refKey !== undefined) return refKey;
  }
  if (parsed.partitionKey !== undefined) return parsed.partitionKey;
  if (cell !== undefined) return extractPartitionKeyFromPayload(cell.concurrency, payload) ?? target;
  return target;
}

const VIEWSIG_DIAG_MAP: Readonly<Record<string, DiagnosticCode>> = {
  CAS_CONFLICT: "E_STALE_FENCE",
  HIDDEN_TARGET: "E_HIDDEN_TARGET",
  FIELD_MASKED: "E_FIELD_MASKED",
  SCOPE_MISMATCH: "E_SCOPE_DENIED",
};

export const mapViewSigCodeCore = (code: string): DiagnosticCode => VIEWSIG_DIAG_MAP[code] ?? "E_CONTRACT_VIOLATION";

const RETRYABLE_DIAGNOSTICS: readonly DiagnosticCode[] = ["E_STALE_FENCE", "E_CAS_DRIFT", "E_IO_RATE_LIMIT", "E_TXN_TIMEOUT"];

export function classifyErrorInstanceCore(
  err: Error | null,
  fallbackMessage: string,
  isViewSig: boolean,
  dyffrError?: { readonly code: string; readonly retryable: boolean; readonly details: DyffrErrorDetails },
): CaughtFailure {
  if (err instanceof CapcliDomainError) return { kind: "capcli", diagnostic: err.diagnostic, exitCode: err.exitCode };
  if (dyffrError !== undefined) {
    const mappedCode = isViewSig ? mapViewSigCodeCore(dyffrError.code) : null;
    return {
      kind: "dyffr",
      mappedCode,
      code: mappedCode ?? dyffrError.code,
      retryable: dyffrError.retryable,
      message: fallbackMessage,
      details: dyffrError.details,
    };
  }
  return { kind: "other", message: fallbackMessage };
}

const buildErr = (
  code: string,
  message: string,
  traceId: string,
  retryable: boolean,
  details?: DyffrErrorDetails,
): TransportErrorPayload => ({
  code,
  retryable,
  trace_id: traceId,
  hint: message,
  ...(details?.retryAfterMs !== undefined ? { retry_after_ms: details.retryAfterMs } : {}),
  ...(details?.expected !== undefined ? { expected: details.expected } : {}),
  ...(details?.actual !== undefined ? { actual: details.actual } : {}),
  ...(details?.opId !== undefined ? { op_id: details.opId } : {}),
});

const formatErrLine = (
  code: string,
  remedy: string,
  span?: { readonly file: string; readonly line: number; readonly col: number },
  nextCmd?: string,
): string => {
  const path = span !== undefined ? ` path="${span.file}:${span.line}:${span.col}"` : "";
  const fullRemedy = nextCmd !== undefined && nextCmd.length > 0 ? `${remedy} (${nextCmd})` : remedy;
  return `! err=${code}${path} remedy=${JSON.stringify(fullRemedy)}`;
};

const failFrame = (text: string, err: TransportErrorPayload) => ({
  kind: "snapshot" as const,
  token: null,
  text,
  json: JSON.stringify(err),
});

export function buildDivergenceConflictCore(
  code: DiagnosticCode,
  message: string,
  divergenceText: string,
  nextToken: string | null,
  traceId: string,
): TransportInvocationResult {
  const remedy = nextToken !== null ? `${message}; retry with --if-state ${nextToken}` : message;
  const error = buildErr(code, remedy, traceId, RETRYABLE_DIAGNOSTICS.includes(code));
  const errLine = formatErrLine(code, remedy);
  const text = divergenceText.length > 0 ? `${divergenceText}\n${errLine}` : errLine;
  return { outcome: "CONFLICT", exitCode: EXIT_CODES.CONFLICT, error, frame: failFrame(text, error) };
}

const EXIT_OUTCOME_MAP: Readonly<Record<ExitCode, (code: DiagnosticCode) => TransportInvocationResult["outcome"]>> = {
  [EXIT_CODES.OK]: () => "OK",
  [EXIT_CODES.ERROR]: () => "ERROR",
  [EXIT_CODES.CONFLICT]: () => "CONFLICT",
  [EXIT_CODES.GATE_OR_LEAK]: (c) => (c === "E_WORKER_TIMEOUT" ? "GATE_TIMEOUT" : "ERROR"),
  [EXIT_CODES.PARKED]: (c) => (c === "E_IO_AMBIGUOUS" ? "AMBIGUOUS_COMMIT" : "ERROR"),
};

export function mapTransportFailureCore(failure: CaughtFailure, traceId: string): TransportInvocationResult {
  if (failure.kind === "dyffr") {
    const exitCode = failure.mappedCode !== null ? getDiagnosticExitCode(failure.mappedCode) : EXIT_CODES.ERROR;
    const hint = failure.details.hint ?? failure.message;
    const error = buildErr(failure.code, hint, traceId, failure.retryable, failure.details);
    return {
      outcome: exitCode === EXIT_CODES.CONFLICT ? "CONFLICT" : "ERROR",
      exitCode,
      error,
      frame: failFrame(formatErrLine(failure.code, hint), error),
    };
  }
  if (failure.kind === "other") {
    const error = buildErr("E_IO_UPSTREAM", failure.message, traceId, false);
    return {
      outcome: "ERROR",
      exitCode: EXIT_CODES.ERROR,
      error,
      frame: failFrame(formatErrLine("E_IO_UPSTREAM", failure.message), error),
    };
  }
  const nextCmd = failure.diagnostic.next_command;
  const isInspectNext = nextCmd !== undefined && (nextCmd.startsWith("capcli inspect ") || nextCmd.startsWith("inspect "));
  const hint = isInspectNext ? `${nextCmd} for full trace` : failure.diagnostic.remedy;
  const details: DyffrErrorDetails = {
    ...(failure.diagnostic.ceiling !== undefined ? { expected: String(failure.diagnostic.ceiling) } : {}),
    ...(failure.diagnostic.measured !== undefined ? { actual: String(failure.diagnostic.measured) } : {}),
  };
  const err = buildErr(failure.diagnostic.code, hint, traceId, RETRYABLE_DIAGNOSTICS.includes(failure.diagnostic.code), details);
  const frame = failFrame(
    formatErrLine(failure.diagnostic.code, failure.diagnostic.remedy, failure.diagnostic.span, failure.diagnostic.next_command),
    err,
  );
  const outcome = EXIT_OUTCOME_MAP[failure.exitCode]?.(failure.diagnostic.code) ?? "ERROR";
  return { outcome, exitCode: failure.exitCode, error: err, frame };
}

export function buildTransportOkResultCore(result: VerbResult, renderedText: string): TransportInvocationResult {
  if (result.syncFrame !== undefined) {
    return {
      outcome: "OK",
      exitCode: EXIT_CODES.OK,
      frame: result.syncFrame,
      renderEntities: result.entities,
    };
  }
  return {
    outcome: "OK",
    exitCode: EXIT_CODES.OK,
    frame: { kind: "snapshot", token: null, text: renderedText, json: JSON.stringify(result.data) },
    renderEntities: result.entities,
  };
}

export function assertJcsObjectCore(value: JcsValue): JcsObject {
  if (!isJcsObject(value)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "expected JCS object payload");
  }
  return value;
}

function toStringRecord(val: JcsValue | undefined): Readonly<Record<string, string>> {
  if (val === undefined) return {};
  const rec = assertJcsObjectCore(val);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `header ${k} must be string`);
    out[k] = v;
  }
  return out;
}

const optStrField = (rec: JcsObject, key: string): string | undefined => {
  const raw = rec[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be string`);
  return raw;
};
const optNumField = (rec: JcsObject, key: string): number | undefined => {
  const raw = rec[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be finite number`);
  return raw;
};
const strListField = (rec: JcsObject, key: string): readonly string[] | undefined => {
  const raw = rec[key];
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be string[]`);
  const out: string[] = [];
  for (const x of raw) {
    if (typeof x !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be string[]`);
    out.push(x);
  }
  return out;
};

export function decodeTransportInputCore(value: JcsValue | undefined): TransportInvocationInput {
  const obj = assertJcsObjectCore(value ?? null);
  const syncObj = assertJcsObjectCore(obj["sync"] ?? {});
  const argsObj = assertJcsObjectCore(obj["args"] ?? {});
  const formatRaw = syncObj["format"];
  if (formatRaw !== undefined && !isOutputFormat(formatRaw)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid sync format ${String(formatRaw)}`);
  }
  return {
    command: optStrField(obj, "command") ?? "",
    args: argsObj,
    headers: toStringRecord(obj["headers"]),
    traceId: optStrField(obj, "traceId") ?? "",
    authHeader: optStrField(obj, "authHeader"),
    sync: {
      format: formatRaw,
      fields: strListField(syncObj, "fields"),
      since: optStrField(syncObj, "since"),
      have: optStrField(syncObj, "have"),
      repair: optStrField(syncObj, "repair"),
      budget: optNumField(syncObj, "budget"),
      after: optStrField(syncObj, "after"),
      ifState: optStrField(syncObj, "ifState"),
    },
  };
}
