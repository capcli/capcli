import {
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  TOKEN_CAGE,
  TRANSPORT_HEADERS,
  createCapcliError,
  findCliFlagSpec,
  isJcsObject,
  suggestionSuffix,
  validateCliFlagValue,
} from "@capcli/protocol";
import type { ViewOptions } from "@dyffr/codec";
import type { TransportInvocationInput } from "@dyffr/contracts";
import { assertBudgetCore } from "./args.core.js";
import type { SurfaceSyncDbConfig } from "./dyffr.types.js";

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
  if (budget !== undefined) assertBudgetCore(budget);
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

const contractError = (message: string): Error => createCapcliError("E_CONTRACT_VIOLATION", message, "caller");

const assertKnownKeys = (rec: JcsObject, allowed: readonly string[], label: string): void => {
  for (const key of Object.keys(rec)) {
    if (!allowed.includes(key)) throw contractError(`unknown ${label} key ${JSON.stringify(key)}${suggestionSuffix(key, allowed)}`);
  }
};

const optStrField = (rec: JcsObject, key: string, nullable = false): string | undefined => {
  const raw = rec[key];
  if (raw === undefined || (nullable && raw === null)) return undefined;
  if (raw === null) throw contractError(`${key} must not be null; omit it instead`);
  if (typeof raw !== "string") throw contractError(`${key} must be string`);
  return raw;
};

const optObjectField = (rec: JcsObject, key: string): JcsObject => {
  const raw = rec[key];
  if (raw === undefined) return {};
  if (raw === null) throw contractError(`${key} must not be null; omit it instead`);
  return assertJcsObjectCore(raw);
};

function toStringRecord(value: JcsValue | undefined): Readonly<Record<string, string>> {
  if (value === undefined) return {};
  if (value === null) throw contractError("headers must not be null; omit it instead");
  const rec = assertJcsObjectCore(value);
  assertKnownKeys(rec, Object.values(TRANSPORT_HEADERS), "header");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (v === null) throw contractError(`header ${k} must not be null; omit it instead`);
    if (typeof v !== "string") throw contractError(`header ${k} must be string`);
    out[k] = v;
  }
  return out;
}

const SYNC_DECODE_SPECS: Readonly<Record<string, readonly ["query" | "emit", string]>> = {
  format: ["query", "--format"],
  fields: ["query", "--fields"],
  since: ["query", "--since"],
  have: ["query", "--have"],
  repair: ["query", "--repair"],
  budget: ["query", "--budget"],
  after: ["query", "--after"],
  ifState: ["emit", "--if-state"],
};

function decodeSyncInput(syncObj: JcsObject): TransportInvocationInput["sync"] {
  assertKnownKeys(syncObj, Object.keys(SYNC_DECODE_SPECS), "sync");
  const sync: Record<string, JcsValue> = {};
  for (const [key, raw] of Object.entries(syncObj)) {
    if (raw === null) throw contractError(`sync.${key} must not be null; omit it instead`);
    const [verb, flag] = SYNC_DECODE_SPECS[key] ?? ["query", "--format"];
    const spec = findCliFlagSpec(verb, flag);
    if (spec === undefined) throw contractError(`unknown sync key ${JSON.stringify(key)}`);
    sync[key] = validateCliFlagValue(spec, raw, verb, { strict: true });
  }
  return sync;
}

export function decodeTransportInputCore(value: JcsValue | undefined): TransportInvocationInput {
  const obj = assertJcsObjectCore(value ?? null);
  assertKnownKeys(obj, ["command", "args", "headers", "traceId", "authHeader", "sync"], "transport input");
  const command = optStrField(obj, "command");
  if (command === undefined || command.length === 0) throw contractError("command must be a non-empty string");
  return {
    command,
    args: optObjectField(obj, "args"),
    headers: toStringRecord(obj["headers"]),
    traceId: optStrField(obj, "traceId") ?? "",
    authHeader: optStrField(obj, "authHeader", true),
    sync: decodeSyncInput(optObjectField(obj, "sync")),
  };
}
