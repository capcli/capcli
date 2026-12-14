import { EXIT_CODES, FROZEN_LIMITS, type JcsObject, type JcsValue, TOKEN_CAGE, createCapcliError } from "@capcli/protocol";
import { isJcsObject } from "@capcli/sdk";
import type {
  AxisFlags,
  TransportCapabilities,
  TransportErrorPayload,
  TransportInvocationInput,
  TransportInvocationResult,
} from "@dyffr/contracts";
import type { SurfaceSyncDbConfig, SyncViewOptions } from "./dyffr.types";
import type { CaughtFailure, VerbResult } from "./surface.types";

export const TRANSPORT_CAPABILITIES: TransportCapabilities = { baseline: true, merkle: true, wal: false, gate: false };

export function buildSyncDbConfigCore(workspaceDir: string, stateDir: string): SurfaceSyncDbConfig {
  return {
    dbPath: `${workspaceDir}/.capcli/worktree/surface_sync.db`,
    hmacKeyPath: `${stateDir}/private/keys/dyffr_hmac.key`,
    protocolVer: FROZEN_LIMITS.PROTOCOL_VERSION,
    maxBaselinesPerScope: FROZEN_LIMITS.MAX_SYNC_BASELINES,
  };
}

export function encodeBase64Core(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(bin);
}

export function decodeBase64Core(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function enforceHeadlessBudgetCore(budget: number | undefined, isTty: boolean, hasOut: boolean): number | undefined {
  if (isTty || hasOut) return budget;
  return Math.min(budget ?? TOKEN_CAGE.L3_LEAF_TOKENS, TOKEN_CAGE.L3_LEAF_TOKENS);
}

export function buildSyncViewOptionsCore(sync: AxisFlags): SyncViewOptions {
  return { format: sync.format, repairPrefix: sync.repair, fields: sync.fields, budget: sync.budget, after: sync.after };
}

export function resolveStateDirCore(envStateDir: string | undefined, workspaceDir: string): string {
  return envStateDir !== undefined && envStateDir.length > 0 ? envStateDir : `${workspaceDir}/.capcli`;
}

export function extractFenceTargetKeyCore(target: string): string {
  const dot = target.indexOf(".");
  const cellPart = dot === -1 ? target : target.slice(0, dot);
  const colon = cellPart.indexOf(":");
  return colon === -1 ? target : cellPart.slice(colon + 1);
}

const buildErr = (code: string, message: string, traceId: string, retryable: boolean): TransportErrorPayload => ({
  code,
  retryable,
  trace_id: traceId,
  hint: message,
});

export function mapTransportFailureCore(failure: CaughtFailure, traceId: string): TransportInvocationResult {
  if (failure.kind === "viewsig")
    return { outcome: "CONFLICT", exitCode: EXIT_CODES.CONFLICT, error: buildErr(failure.code, failure.message, traceId, true) };
  if (failure.kind === "other")
    return { outcome: "ERROR", exitCode: EXIT_CODES.ERROR, error: buildErr("E_IO_UPSTREAM", failure.message, traceId, false) };
  const err = buildErr(failure.diagnostic.code, failure.diagnostic.remedy, traceId, false);
  if (failure.exitCode === EXIT_CODES.CONFLICT) return { outcome: "CONFLICT", exitCode: EXIT_CODES.CONFLICT, error: err };
  if (failure.exitCode === EXIT_CODES.GATE_OR_LEAK)
    return {
      outcome: failure.diagnostic.code === "E_WORKER_TIMEOUT" ? "GATE_TIMEOUT" : "ERROR",
      exitCode: EXIT_CODES.GATE_OR_LEAK,
      error: err,
    };
  if (failure.exitCode === EXIT_CODES.PARKED) {
    const outcome = failure.diagnostic.code === "E_IO_AMBIGUOUS" ? "AMBIGUOUS_COMMIT" : "NEEDS_INPUT";
    return { outcome, exitCode: EXIT_CODES.PARKED, error: err };
  }
  return { outcome: "ERROR", exitCode: EXIT_CODES.ERROR, error: err };
}

export function buildTransportOkResultCore(result: VerbResult, renderedText: string): TransportInvocationResult {
  if (result.syncFrame !== undefined) {
    return {
      outcome: "OK",
      exitCode: EXIT_CODES.OK,
      frame: { kind: result.syncFrame.kind, token: result.syncFrame.token, text: result.syncFrame.text, json: result.syncFrame.json },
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
