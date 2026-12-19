import {
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  TOKEN_CAGE,
  TRANSPORT_HEADERS,
  createCapcliError,
  isOutputFormat,
} from "@capcli/protocol";
import { isJcsObject } from "@capcli/sdk";
import type { ViewOptions } from "@dyffr/codec";
import type { TransportCapabilities, TransportInvocationInput } from "@dyffr/contracts";
import type { SurfaceSyncDbConfig } from "./dyffr.types";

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

export function buildSyncViewOptionsCore(sync: TransportInvocationInput["sync"]): ViewOptions {
  return { format: sync.format, repairPrefix: sync.repair, fields: sync.fields, budget: sync.budget, after: sync.after };
}

export function resolveStateDirCore(envStateDir: string | undefined, workspaceDir: string): string {
  return envStateDir !== undefined && envStateDir.length > 0 ? envStateDir : `${workspaceDir}/.capcli`;
}

export function assertJcsObjectCore(value: JcsValue | null): JcsObject {
  if (!isJcsObject(value)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "expected JCS object payload");
  }
  return value;
}

export function hasRequestedOutFileCore(input: TransportInvocationInput): boolean {
  const outArg = input.args["out"];
  const headerOut = input.headers?.[TRANSPORT_HEADERS.OUT];
  return (typeof outArg === "string" && outArg.length > 0) || (headerOut?.length ?? 0) > 0;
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
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string")) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be string[]`);
  }
  return raw;
};

function toStringRecord(value: JcsValue | undefined): Readonly<Record<string, string>> {
  if (value === undefined) return {};
  const rec = assertJcsObjectCore(value);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `header ${k} must be string`);
    out[k] = v;
  }
  return out;
}

function decodeSyncInput(syncObj: JcsObject): TransportInvocationInput["sync"] {
  const formatRaw = syncObj["format"];
  let format: TransportInvocationInput["sync"]["format"];
  if (formatRaw !== undefined && formatRaw !== null) {
    if (typeof formatRaw !== "string" || !isOutputFormat(formatRaw)) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid sync format ${String(formatRaw)}`);
    }
    format = formatRaw;
  }
  return {
    format,
    fields: strListField(syncObj, "fields"),
    since: optStrField(syncObj, "since"),
    have: optStrField(syncObj, "have"),
    repair: optStrField(syncObj, "repair"),
    budget: optNumField(syncObj, "budget"),
    after: optStrField(syncObj, "after"),
    ifState: optStrField(syncObj, "ifState"),
  };
}

export function decodeTransportInputCore(value: JcsValue | undefined): TransportInvocationInput {
  const obj = assertJcsObjectCore(value ?? null);
  const syncObj = assertJcsObjectCore(obj["sync"] ?? {});
  const argsObj = assertJcsObjectCore(obj["args"] ?? {});
  return {
    command: optStrField(obj, "command") ?? "",
    args: argsObj,
    headers: toStringRecord(obj["headers"]),
    traceId: optStrField(obj, "traceId") ?? "",
    authHeader: optStrField(obj, "authHeader"),
    sync: decodeSyncInput(syncObj),
  };
}
