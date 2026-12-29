import {
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  SYNC_ARG_KEYS_CORE,
  TOKEN_CAGE,
  TRANSPORT_HEADERS,
  assertClosedKeys,
  assertJcsObject,
  contractError,
  objectEntries,
  objectValues,
  optStr,
  reqStr,
  validatedSyncValueCore,
} from "@capcli/protocol";
import type { ViewOptions } from "@dyffr/codec";
import type { TransportInvocationInput } from "@dyffr/contracts";
import { assertBudgetCore } from "./args.core.js";
import type { SurfaceSyncDbConfig } from "./transport.types.js";

export function buildSyncDbConfig(stateDir: string): SurfaceSyncDbConfig {
  return {
    dbPath: `${stateDir}/private/surface_sync.db`,
    hmacKeyPath: `${stateDir}/private/keys/sync_hmac.key`,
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

function toStringRecord(value: JcsValue | undefined): Readonly<Record<string, string>> {
  if (value === undefined) return {};
  if (value === null) throw contractError("headers must not be null; omit it instead");
  const rec = assertJcsObject(value);
  assertClosedKeys(rec, objectValues(TRANSPORT_HEADERS), "header", { style: "key-suggest" });
  const out: Record<string, string> = {};
  for (const k of Object.keys(rec)) {
    if (rec[k] === null) throw contractError(`header ${k} must not be null; omit it instead`);
    out[k] = reqStr(rec, k, { label: `header ${k}` });
  }
  return out;
}

function decodeSyncInput(syncObj: JcsObject): TransportInvocationInput["sync"] {
  assertClosedKeys(syncObj, objectValues(SYNC_ARG_KEYS_CORE), "sync", { style: "key-suggest" });
  const sync: Record<string, JcsValue> = {};
  for (const [key, raw] of objectEntries(syncObj)) {
    if (raw === null) throw contractError(`sync.${key} must not be null; omit it instead`);
    sync[key] = validatedSyncValueCore(key, raw, "sync");
  }
  return sync;
}

export function decodeTransportInput(value: JcsValue | undefined): TransportInvocationInput {
  const obj = assertJcsObject(value ?? null);
  assertClosedKeys(obj, ["command", "args", "headers", "traceId", "authHeader", "sync"], "transport input", { style: "key-suggest" });
  const command = optStr(obj, "command", { label: "command", nullMessage: "command must not be null; omit it instead" });
  if (command === undefined || command.length === 0) throw contractError("command must be a non-empty string");
  if (obj["args"] === null) throw contractError("args must not be null; omit it instead");
  if (obj["sync"] === null) throw contractError("sync must not be null; omit it instead");
  return {
    command,
    args: obj["args"] === undefined ? {} : assertJcsObject(obj["args"]),
    headers: toStringRecord(obj["headers"]),
    traceId: optStr(obj, "traceId", { label: "traceId", nullMessage: "traceId must not be null; omit it instead" }) ?? "",
    authHeader: optStr(obj, "authHeader", {
      label: "authHeader",
      nullable: true,
      nullMessage: "authHeader must not be null; omit it instead",
    }),
    sync: decodeSyncInput(obj["sync"] === undefined ? {} : assertJcsObject(obj["sync"])),
  };
}
