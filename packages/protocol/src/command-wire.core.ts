import {
  BANNED_FLAGS,
  CLI_FLAG_SPECS,
  findCliFlagSpec,
  resolveCommandSpec,
  specAppliesToVerb,
  validateCliFlagValueCore,
  validateVerbArgs,
} from "./command-contract.core.js";
import { contractError } from "./diagnostics.core.js";
import { TRANSPORT_HEADERS } from "./enums.core.js";
import { canonicalizeJcs } from "./jcs.core.js";
import { isJcsObject, objectEntries, objectValues } from "./object.core.js";
import type { CapcliVerb, CliFlagSpec } from "./protocol.types.js";
import { suggestionSuffix } from "./suggest.core.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

/**
 * Wire/sync/transport argument validation over the declarative command
 * contract specs (command-contract.core). Pure; no argv, no help rendering.
 */

const headerSpecFor = (key: string): CliFlagSpec | undefined => CLI_FLAG_SPECS.find((spec) => spec.headerKey === key);

function validatedHeaderValue(
  verb: CapcliVerb,
  key: string,
  raw: JcsValue,
  argsWire: Record<string, JcsValue>,
): readonly [string, JcsValue] | undefined {
  if (raw === null) throw contractError(`header ${JSON.stringify(key)} must not be null; omit it instead`);
  if (typeof raw !== "string") throw contractError(`header ${JSON.stringify(key)} must be a string`);
  if (key === TRANSPORT_HEADERS.TTY || key === TRANSPORT_HEADERS.EXPLICIT_FORMAT) {
    if (raw !== "0" && raw !== "1") throw contractError(`header ${JSON.stringify(key)} must be "0" or "1"`);
    return undefined;
  }
  const spec = headerSpecFor(key);
  if (spec === undefined)
    throw contractError(`unknown header ${JSON.stringify(key)}${suggestionSuffix(key, objectValues(TRANSPORT_HEADERS))}`);
  if (!specAppliesToVerb(spec, verb)) throw contractError(`flag ${spec.cliFlag} is invalid for ${verb}`);
  const value = validateCliFlagValueCore(spec, raw, verb);
  const argValue = argsWire[spec.wireKey];
  if (argValue !== undefined && canonicalizeJcs(argValue) !== canonicalizeJcs(value))
    throw contractError(`conflicting ${spec.cliFlag} argument and ${key} header; supply only one value`);
  return [spec.wireKey, value];
}

function validatedHeadersCore(
  verb: CapcliVerb,
  headers: JcsObject | undefined,
  argsWire: Record<string, JcsValue>,
): Record<string, JcsValue> {
  const rawHeaders: unknown = headers ?? {};
  if (!isJcsObject(rawHeaders)) throw contractError("headers must be an object");
  const wire: Record<string, JcsValue> = {};
  for (const [key, raw] of objectEntries(rawHeaders)) {
    const entry = validatedHeaderValue(verb, key, raw, argsWire);
    if (entry !== undefined) wire[entry[0]] = entry[1];
  }
  return wire;
}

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

export function validateSyncObjectCore(spec: SyncObjectSpec, rawSync: unknown): Record<string, JcsValue> {
  const label = spec.mode === "mcp" ? "_sync" : "sync";
  if (spec.mode === "mcp" && rawSync === undefined) return {};
  if (spec.mode === "mcp" && rawSync === null) throw contractError("_sync must not be null; omit it instead");
  const raw = rawSync ?? {};
  if (!isJcsObject(raw)) throw contractError(`${label} must be an object`);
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

export const positionalKeysForCore = (verb: CapcliVerb): readonly string[] =>
  (resolveCommandSpec(verb)?.positionalKeys ?? []).filter(
    (key) => key !== "arg" || verb === "permit" || verb === "data" || verb === "init",
  );

export const specForWireKeyCore = (verb: CapcliVerb, wireKey: string, includeCliOnly = false): CliFlagSpec | undefined =>
  CLI_FLAG_SPECS.find((spec) => spec.wireKey === wireKey && (includeCliOnly || spec.cliOnly !== true) && specAppliesToVerb(spec, verb));

function assertKnownArgKey(verb: CapcliVerb, key: string, allowed: ReadonlySet<string>): void {
  if (allowed.has(key)) return;
  const elsewhere = CLI_FLAG_SPECS.find((spec) => spec.wireKey === key && spec.cliOnly !== true);
  if (elsewhere !== undefined) throw contractError(`flag ${elsewhere.cliFlag} is invalid for ${verb}`);
  throw contractError(`unknown ${verb} argument ${JSON.stringify(key)}${suggestionSuffix(key, [...allowed])}`);
}

const assertArgNotNull = (verb: CapcliVerb, key: string, raw: JcsValue | undefined): void => {
  if (raw === null) throw contractError(`${verb} argument ${JSON.stringify(key)} must not be null; omit it instead`);
};

function validatedWireValue(verb: CapcliVerb, key: string, raw: JcsValue, positionalKeys: ReadonlySet<string>): JcsValue {
  const spec = specForWireKeyCore(verb, key);
  if (spec !== undefined && !positionalKeys.has(key)) return validateCliFlagValueCore(spec, raw, verb, { strict: true });
  if (typeof raw !== "string" || raw.length === 0)
    throw contractError(`${verb} argument ${JSON.stringify(key)} must be a non-empty string`);
  return spec === undefined ? raw : validateCliFlagValueCore(spec, raw, verb, { strict: true });
}

export interface WireArgsSpec {
  readonly allowedKeys: ReadonlySet<string>;
  readonly skipKeys: readonly string[];
  readonly knownFirst: boolean;
}

export function validateWireArgsCore(verb: CapcliVerb, rawArgs: JcsObject, spec: WireArgsSpec): Record<string, JcsValue> {
  if (spec.knownFirst) {
    for (const key of Object.keys(rawArgs)) {
      assertKnownArgKey(verb, key, spec.allowedKeys);
      assertArgNotNull(verb, key, rawArgs[key]);
    }
  }
  const positionalKeys = new Set(positionalKeysForCore(verb));
  const wire: Record<string, JcsValue> = {};
  for (const [key, raw] of objectEntries(rawArgs)) {
    if (!spec.knownFirst) assertKnownArgKey(verb, key, spec.allowedKeys);
    if (spec.skipKeys.includes(key)) continue;
    if (!spec.knownFirst) assertArgNotNull(verb, key, raw);
    if (spec.knownFirst && raw === undefined) continue;
    wire[key] = validatedWireValue(verb, key, raw, positionalKeys);
  }
  return wire;
}

export interface HelpOnlySpec {
  readonly mode: "mcp" | "transport";
  readonly args: JcsObject;
  readonly syncKeys: readonly string[];
  readonly headerKeys: readonly string[];
}

export function assertHelpOnlyWireCore(verb: CapcliVerb, spec: HelpOnlySpec): void {
  const extraArg = Object.keys(spec.args).find(
    (key) => key !== "help" && key !== "format" && !(spec.mode === "mcp" && key === "_sync") && spec.args[key] !== false,
  );
  const extraHeader = spec.headerKeys.find((key) => key !== TRANSPORT_HEADERS.TTY && key !== TRANSPORT_HEADERS.EXPLICIT_FORMAT);
  const extraSync = spec.syncKeys.find((key) => key !== "format" && key !== "budget" && key !== "after");
  const label = spec.mode === "mcp" ? "_sync" : "sync";
  const offender = extraArg ?? extraHeader ?? (extraSync !== undefined ? `${label}.${extraSync}` : undefined);
  if (offender !== undefined)
    throw contractError(
      `--help must be the only action flag besides --format for ${verb}; remove ${offender}; page help with ${label}.after and ${label}.budget`,
    );
}

const REQUIRED_FIRST_POSITIONAL_VERBS: readonly CapcliVerb[] = ["query", "permit", "data", "emit"];

function transportPositional(verb: CapcliVerb, args: JcsObject): readonly string[] {
  const positional: string[] = [];
  let gap = false;
  for (const key of positionalKeysForCore(verb)) {
    const value = args[key];
    if (value === undefined) {
      gap = true;
      continue;
    }
    if (gap) {
      if (positional.length === 0 && REQUIRED_FIRST_POSITIONAL_VERBS.includes(verb)) return [];
      throw contractError(`missing positional argument before ${JSON.stringify(key)} for ${verb}`);
    }
    if (typeof value === "string" && value.length > 0) positional.push(value);
  }
  return positional;
}

export interface TransportArgsInput {
  readonly args: JcsObject;
  readonly sync?: unknown;
  readonly headers?: JcsObject | undefined;
}

export function validateTransportArgs(verb: CapcliVerb, input: TransportArgsInput): Record<string, JcsValue> {
  if (!isJcsObject(input.args)) throw contractError(`${verb} arguments must be an object`);
  const allowedKeys = new Set([
    ...positionalKeysForCore(verb),
    ...CLI_FLAG_SPECS.filter((spec) => spec.cliOnly !== true && specAppliesToVerb(spec, verb)).map((spec) => spec.wireKey),
  ]);
  const argsWire = validateWireArgsCore(verb, input.args, { allowedKeys, skipKeys: [], knownFirst: true });
  const headerWire = validatedHeadersCore(verb, input.headers, argsWire);
  const sync = mergeSyncArgsCore(validateSyncObjectCore({ verb, kind: "", mode: "transport" }, input.sync), argsWire, "transport").sync;
  if (input.args["help"] === true) {
    const rawSync: unknown = input.sync ?? {};
    assertHelpOnlyWireCore(verb, {
      mode: "transport",
      args: input.args,
      syncKeys: isJcsObject(rawSync) ? Object.keys(rawSync) : [],
      headerKeys: Object.keys(input.headers ?? {}),
    });
    return sync;
  }
  if (verb === "emit" && input.args["fixture"] !== undefined && input.args["payload"] !== undefined)
    throw contractError("cannot supply both explicit payload and --fixture; payload comes from the fixture");
  const wire: JcsObject = { ...headerWire, ...argsWire };
  validateVerbArgs(verb, transportPositional(verb, input.args), wire);
  return sync;
}

export interface McpArgsResult {
  readonly args: Record<string, JcsValue>;
  readonly sync: Record<string, JcsValue>;
}

export function validateMcpArgsCore(verb: CapcliVerb, argKeys: readonly string[], kind: string, rawArgs: JcsObject): McpArgsResult {
  const sync = validateSyncObjectCore({ verb, kind, mode: "mcp" }, rawArgs["_sync"]);
  const validated = validateWireArgsCore(verb, rawArgs, {
    allowedKeys: new Set([...argKeys, "_sync"]),
    skipKeys: ["_sync"],
    knownFirst: false,
  });
  if (validated["help"] === true) assertHelpOnlyWireCore(verb, { mode: "mcp", args: rawArgs, syncKeys: Object.keys(sync), headerKeys: [] });
  return mergeSyncArgsCore(sync, validated, "mcp");
}

const isFlagBoundary = (ch: string | undefined): boolean => ch === undefined || /[\s`"'),(=]/.test(ch);

export function bannedFlagsInText(text: string): readonly string[] {
  const found: string[] = [];
  for (const flag of BANNED_FLAGS) {
    for (let from = 0; ; ) {
      const idx = text.indexOf(flag, from);
      if (idx === -1) break;
      if (isFlagBoundary(text[idx - 1]) && isFlagBoundary(text[idx + flag.length])) {
        found.push(flag);
        break;
      }
      from = idx + flag.length;
    }
  }
  return found;
}
