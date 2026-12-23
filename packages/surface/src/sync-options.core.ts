import {
  type DecodeFail,
  DiagCode,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  TOKEN_CAGE,
  TRANSPORT_HEADERS,
  assertClosedKeys,
  assertJcsObject,
  createCapcliError,
  findCliFlagSpec,
  objectEntries,
  objectValues,
  optStrField,
  reqStrField,
  validateCliFlagValue,
} from "@capcli/protocol";
import type { ViewOptions } from "@dyffr/codec";
import type { TransportInvocationInput } from "@dyffr/contracts";
import { assertBudgetCore } from "./args.core.js";
import type { SurfaceSyncDbConfig } from "./dyffr.types.js";

export function buildSyncDbConfig(stateDir: string): SurfaceSyncDbConfig {
  return {
    dbPath: `${stateDir}/private/surface_sync.db`,
    hmacKeyPath: `${stateDir}/private/keys/dyffr_hmac.key`,
    protocolVer: FROZEN_LIMITS.PROTOCOL_VERSION,
    maxBaselinesPerScope: FROZEN_LIMITS.MAX_SYNC_BASELINES,
  };
}

export function enforceHeadlessBudget(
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

const contractError = (message: string): Error =>
  createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: message, culprit: "caller" });
const contractFail: DecodeFail = (message: string): never => {
  throw contractError(message);
};

const assertKnownKeys = (rec: JcsObject, allowed: readonly string[], label: string): void =>
  assertClosedKeys(rec, allowed, label, contractFail, "key-suggest");

const optSyncStrField = (rec: JcsObject, key: string, nullable = false): string | undefined =>
  optStrField(rec, key, key, contractFail, { article: false, nullable, nullMessage: `${key} must not be null; omit it instead` });

const optObjectField = (rec: JcsObject, key: string): JcsObject => {
  const raw = rec[key];
  if (raw === undefined) return {};
  if (raw === null) throw contractError(`${key} must not be null; omit it instead`);
  return assertJcsObject(raw);
};

function toStringRecord(value: JcsValue | undefined): Readonly<Record<string, string>> {
  if (value === undefined) return {};
  if (value === null) throw contractError("headers must not be null; omit it instead");
  const rec = assertJcsObject(value);
  assertKnownKeys(rec, objectValues(TRANSPORT_HEADERS), "header");
  const out: Record<string, string> = {};
  for (const k of Object.keys(rec)) {
    if (rec[k] === null) throw contractError(`header ${k} must not be null; omit it instead`);
    out[k] = reqStrField(rec, k, `header ${k}`, contractFail, { article: false });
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
  for (const [key, raw] of objectEntries(syncObj)) {
    if (raw === null) throw contractError(`sync.${key} must not be null; omit it instead`);
    const [verb, flag] = SYNC_DECODE_SPECS[key] ?? ["query", "--format"];
    const spec = findCliFlagSpec(verb, flag);
    if (spec === undefined) throw contractError(`unknown sync key ${JSON.stringify(key)}`);
    sync[key] = validateCliFlagValue(spec, raw, verb, { strict: true });
  }
  return sync;
}

export function decodeTransportInput(value: JcsValue | undefined): TransportInvocationInput {
  const obj = assertJcsObject(value ?? null);
  assertKnownKeys(obj, ["command", "args", "headers", "traceId", "authHeader", "sync"], "transport input");
  const command = optSyncStrField(obj, "command");
  if (command === undefined || command.length === 0) throw contractError("command must be a non-empty string");
  return {
    command,
    args: optObjectField(obj, "args"),
    headers: toStringRecord(obj["headers"]),
    traceId: optSyncStrField(obj, "traceId") ?? "",
    authHeader: optSyncStrField(obj, "authHeader", true),
    sync: decodeSyncInput(optObjectField(obj, "sync")),
  };
}
