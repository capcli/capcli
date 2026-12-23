import { findCliFlagSpec } from "./commands.core.js";
import { createCapcliError } from "./diagnostics.types.js";
import { validateCliFlagValueCore } from "./flag-validate.core.js";
import { canonicalizeJcs } from "./jcs.core.js";
import { isPlainObject, objectEntries, suggestionSuffix } from "./primitives.core.js";
import type { CapcliVerb } from "./protocol.types.js";
import type { JcsValue } from "./wire.types.js";

const contractError = (message: string): Error => createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: message, culprit: "caller" });

export const SYNC_ARG_KEYS_CORE: Readonly<Record<string, string>> = {
  format: "format",
  since: "since",
  have: "have",
  repair: "repair",
  fields: "fields",
  budget: "budget",
  after: "after",
  if_state: "ifState",
};

const SYNC_FLAG_BY_KEY: Readonly<Record<string, readonly [CapcliVerb, string]>> = {
  format: ["query", "--format"],
  since: ["query", "--since"],
  have: ["query", "--have"],
  repair: ["query", "--repair"],
  fields: ["query", "--fields"],
  budget: ["query", "--budget"],
  after: ["query", "--after"],
  ifState: ["emit", "--if-state"],
};

const UNSUPPORTED_SYNC_KEYS: Readonly<Record<"mcp" | "transport", readonly string[]>> = {
  mcp: ["plan", "allow_racy_cas", "op_id", "until", "timeout"],
  transport: ["opId", "plan", "allowRacyCas", "until", "timeoutMs", "progressFd"],
};

export function allowedSyncWireKeysCore(verb: CapcliVerb, kind: string): readonly string[] {
  const keys = ["format", "fields", "budget", "after"];
  if (kind === "query") keys.push("since", "have", "repair");
  if (verb === "emit") keys.push("if_state");
  return keys;
}

export function validatedSyncValueCore(syncKey: string, raw: JcsValue, label: "_sync" | "sync"): JcsValue {
  const entry = SYNC_FLAG_BY_KEY[syncKey];
  const spec = entry === undefined ? undefined : findCliFlagSpec(entry[0], entry[1]);
  if (entry === undefined || spec === undefined) throw contractError(`unknown ${label} key ${JSON.stringify(syncKey)}`);
  return validateCliFlagValueCore(spec, raw, entry[0], { strict: true });
}

export interface SyncObjectSpec {
  readonly verb: CapcliVerb;
  readonly kind: string;
  readonly mode: "mcp" | "transport";
}

function assertSyncKeyKnown(spec: SyncObjectSpec, key: string): string {
  if (UNSUPPORTED_SYNC_KEYS[spec.mode].includes(key))
    throw contractError(`unsupported ${spec.mode === "mcp" ? "_sync" : "sync"} key ${JSON.stringify(key)}`);
  if (spec.mode === "transport") {
    if (SYNC_FLAG_BY_KEY[key] === undefined)
      throw contractError(`unknown sync key ${JSON.stringify(key)}${suggestionSuffix(key, Object.keys(SYNC_FLAG_BY_KEY))}`);
    return key;
  }
  const allowed = allowedSyncWireKeysCore(spec.verb, spec.kind);
  if (!allowed.includes(key))
    throw contractError(`unknown _sync key ${JSON.stringify(key)} for ${spec.verb}${suggestionSuffix(key, allowed)}`);
  return SYNC_ARG_KEYS_CORE[key] ?? key;
}

export function validateSyncObjectCore(spec: SyncObjectSpec, rawSync: JcsValue | object | undefined): Record<string, JcsValue> {
  const label = spec.mode === "mcp" ? "_sync" : "sync";
  if (spec.mode === "mcp" && rawSync === undefined) return {};
  if (spec.mode === "mcp" && rawSync === null) throw contractError("_sync must not be null; omit it instead");
  const raw = rawSync ?? {};
  if (!isPlainObject(raw)) throw contractError(`${label} must be an object`);
  const sync: Record<string, JcsValue> = {};
  for (const [key, value] of objectEntries(raw)) {
    if (spec.mode === "transport" && value === undefined) continue;
    if (value === null) throw contractError(`${label}.${key} must not be null; omit it instead`);
    const syncKey = assertSyncKeyKnown(spec, key);
    sync[syncKey] = validatedSyncValueCore(syncKey, value, label);
  }
  return sync;
}

export function mergeSyncArgsCore(
  sync: Record<string, JcsValue>,
  validatedArgs: Record<string, JcsValue>,
  mode: "mcp" | "transport",
): { readonly args: Record<string, JcsValue>; readonly sync: Record<string, JcsValue> } {
  const label = mode === "mcp" ? "_sync" : "sync";
  const merged: Record<string, JcsValue> = { ...sync };
  const args: Record<string, JcsValue> = mode === "mcp" ? {} : validatedArgs;
  const entries: readonly (readonly [string, JcsValue])[] =
    mode === "mcp"
      ? objectEntries(validatedArgs)
      : objectEntries(SYNC_ARG_KEYS_CORE).flatMap(([argKey]) => {
          const raw = validatedArgs[argKey];
          return raw === undefined ? [] : [[argKey, raw] as const];
        });
  for (const [key, raw] of entries) {
    const syncKey = SYNC_ARG_KEYS_CORE[key];
    if (syncKey === undefined) {
      args[key] = raw;
      continue;
    }
    const value = validatedSyncValueCore(syncKey, raw, label);
    const existing = merged[syncKey];
    if (existing !== undefined && canonicalizeJcs(existing) !== canonicalizeJcs(value))
      throw contractError(`conflicting ${key} argument and ${label}.${mode === "mcp" ? key : syncKey}; supply only one value`);
    merged[syncKey] = value;
  }
  return { args, sync: merged };
}
