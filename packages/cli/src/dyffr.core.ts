import {
  CapcliDomainError,
  type DiagnosticCode,
  EXIT_CODES,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type RegistryViewEntry,
  TOKEN_CAGE,
  createCapcliError,
} from "@capcli/protocol";
import { isJcsObject } from "@capcli/sdk";
import type { ViewOptions } from "@dyffr/codec";
import type {
  AxisFlags,
  TransportCapabilities,
  TransportErrorPayload,
  TransportInvocationInput,
  TransportInvocationResult,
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
  if (isTty || hasOut) return budget;
  return Math.min(budget ?? maxDefault, maxDefault);
}

export function buildSyncViewOptionsCore(sync: AxisFlags): ViewOptions {
  return { format: sync.format, repairPrefix: sync.repair, fields: sync.fields, budget: sync.budget, after: sync.after };
}

export function resolveStateDirCore(envStateDir: string | undefined, workspaceDir: string): string {
  return envStateDir !== undefined && envStateDir.length > 0 ? envStateDir : `${workspaceDir}/.capcli`;
}

function resolvePayloadPath(payload: JcsObject, pathExpr: string): string | undefined {
  const clean = pathExpr.startsWith("$.") ? pathExpr.slice(2) : pathExpr;
  let cur: JcsValue = payload;
  for (const seg of clean.split(".")) {
    if (!isJcsObject(cur)) return undefined;
    const next: JcsValue | undefined = cur[seg];
    if (next === undefined) return undefined;
    cur = next;
  }
  return typeof cur === "string" && cur.length > 0 ? cur : undefined;
}

function resolveCellRefKey(cellObj: JcsObject, keyCell: string, payload: JcsObject): string | undefined {
  const refs = cellObj["refs"];
  if (!Array.isArray(refs)) return undefined;
  for (const item of refs) {
    if (isJcsObject(item) && item["target_cell"] === keyCell && typeof item["path"] === "string") {
      const hit = resolvePayloadPath(payload, item["path"]);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

function resolvePartitionField(cellObj: JcsObject, payload: JcsObject): string | undefined {
  const conc = cellObj["concurrency"];
  if (typeof conc !== "string") return undefined;
  const match = /^partitioned(?::|\s+(?:by\s+)?|\()([a-zA-Z0-9_]+)\)?$/.exec(conc);
  const col = match?.[1];
  const val = col !== undefined ? payload[col] : undefined;
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

export function extractFenceTargetKeyCore(
  target: string,
  payload: JcsObject,
  viewEntry: RegistryViewEntry,
  parsedRegistry: JcsObject | null,
): string {
  const dot = target.indexOf(".");
  const cellPart = dot === -1 ? target : target.slice(0, dot);
  const colon = cellPart.indexOf(":");
  const cellId = colon === -1 ? cellPart : cellPart.slice(0, colon);
  const explicitKey = colon === -1 ? undefined : cellPart.slice(colon + 1);
  const cells = parsedRegistry !== null && isJcsObject(parsedRegistry["cells"]) ? parsedRegistry["cells"] : null;
  const cellObj = cells !== null && isJcsObject(cells[cellId]) ? cells[cellId] : null;
  if (viewEntry.key_cell !== undefined && viewEntry.key_cell !== cellId && cellObj !== null) {
    const refKey = resolveCellRefKey(cellObj, viewEntry.key_cell, payload);
    if (refKey !== undefined) return refKey;
  }
  if (explicitKey !== undefined) return explicitKey;
  if (cellObj !== null) {
    const partKey = resolvePartitionField(cellObj, payload);
    if (partKey !== undefined) return partKey;
  }
  return target;
}

function mapViewSigCodeToDiagnostic(code: string): DiagnosticCode {
  if (code === "CAS_CONFLICT") return "E_STALE_FENCE";
  if (code === "HIDDEN_TARGET") return "E_HIDDEN_TARGET";
  if (code === "FIELD_MASKED") return "E_FIELD_MASKED";
  if (code === "SCOPE_MISMATCH") return "E_SCOPE_DENIED";
  return "E_CONTRACT_VIOLATION";
}

export function classifyErrorInstanceCore(
  err: Error | null,
  fallbackMessage: string,
  isViewSig: boolean,
  viewSigCode?: string,
): CaughtFailure {
  if (err instanceof CapcliDomainError) return { kind: "capcli", diagnostic: err.diagnostic, exitCode: err.exitCode };
  if (isViewSig && viewSigCode !== undefined)
    return { kind: "viewsig", code: mapViewSigCodeToDiagnostic(viewSigCode), message: fallbackMessage };
  return { kind: "other", message: fallbackMessage };
}

const buildErr = (code: string, message: string, traceId: string, retryable: boolean): TransportErrorPayload => ({
  code,
  retryable,
  trace_id: traceId,
  hint: message,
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
  const error = buildErr(code, remedy, traceId, code === "E_STALE_FENCE");
  const errLine = formatErrLine(code, remedy);
  const text = divergenceText.length > 0 ? `${divergenceText}\n${errLine}` : errLine;
  return { outcome: "CONFLICT", exitCode: EXIT_CODES.CONFLICT, error, frame: failFrame(text, error) };
}

export function mapTransportFailureCore(failure: CaughtFailure, traceId: string): TransportInvocationResult {
  if (failure.kind === "viewsig") {
    const error = buildErr(failure.code, failure.message, traceId, failure.code === "E_STALE_FENCE");
    return {
      outcome: "CONFLICT",
      exitCode: EXIT_CODES.CONFLICT,
      error,
      frame: failFrame(formatErrLine(failure.code, failure.message), error),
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
  const hint = nextCmd !== undefined && nextCmd.startsWith("inspect ") ? `${nextCmd} for full trace` : failure.diagnostic.remedy;
  const err = buildErr(failure.diagnostic.code, hint, traceId, false);
  const frame = failFrame(
    formatErrLine(failure.diagnostic.code, failure.diagnostic.remedy, failure.diagnostic.span, failure.diagnostic.next_command),
    err,
  );
  if (failure.exitCode === EXIT_CODES.CONFLICT) return { outcome: "CONFLICT", exitCode: EXIT_CODES.CONFLICT, error: err, frame };
  if (failure.exitCode === EXIT_CODES.GATE_OR_LEAK)
    return {
      outcome: failure.diagnostic.code === "E_WORKER_TIMEOUT" ? "GATE_TIMEOUT" : "ERROR",
      exitCode: EXIT_CODES.GATE_OR_LEAK,
      error: err,
      frame,
    };
  if (failure.exitCode === EXIT_CODES.PARKED) {
    const outcome = failure.diagnostic.code === "E_IO_AMBIGUOUS" ? "AMBIGUOUS_COMMIT" : "ERROR";
    return { outcome, exitCode: EXIT_CODES.PARKED, error: err, frame };
  }
  return { outcome: "ERROR", exitCode: EXIT_CODES.ERROR, error: err, frame };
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
  const rec: JcsObject = isJcsObject(val) ? val : {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

const strField = (rec: JcsObject, key: string): string | undefined => (typeof rec[key] === "string" ? rec[key] : undefined);
const numField = (rec: JcsObject, key: string): number | undefined => (typeof rec[key] === "number" ? rec[key] : undefined);
const strListField = (rec: JcsObject, key: string): readonly string[] | undefined => {
  const raw = rec[key];
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : undefined;
};

export function decodeTransportInputCore(value: JcsValue | undefined): TransportInvocationInput {
  const obj = assertJcsObjectCore(value ?? null);
  const syncObj = assertJcsObjectCore(obj["sync"] ?? {});
  const argsObj = assertJcsObjectCore(obj["args"] ?? {});
  const formatRaw = syncObj["format"];
  const format = formatRaw === "compact" || formatRaw === "json" || formatRaw === "human" ? formatRaw : undefined;
  return {
    command: strField(obj, "command") ?? "",
    args: argsObj,
    headers: toStringRecord(obj["headers"]),
    traceId: strField(obj, "traceId") ?? "",
    authHeader: strField(obj, "authHeader"),
    sync: {
      format,
      fields: strListField(syncObj, "fields"),
      since: strField(syncObj, "since"),
      have: strField(syncObj, "have"),
      repair: strField(syncObj, "repair"),
      budget: numField(syncObj, "budget"),
      after: strField(syncObj, "after"),
      ifState: strField(syncObj, "ifState"),
    },
  };
}
