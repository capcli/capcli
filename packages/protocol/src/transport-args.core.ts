import { resolveCommandSpec, specAppliesToVerb, validatedHeadersCore } from "./commands.core.js";
import { CLI_FLAG_SPECS } from "./commands.types.js";
import { createCapcliError } from "./diagnostics.types.js";
import { TRANSPORT_HEADERS } from "./enums.types.js";
import { validateCliFlagValueCore } from "./flag-validate.core.js";
import { isPlainObject, objectEntries, suggestionSuffix } from "./primitives.core.js";
import type { CapcliVerb, CliFlagSpec } from "./protocol.types.js";
import { mergeSyncArgsCore, validateSyncObjectCore } from "./sync-args.core.js";
import { validateVerbArgs } from "./verb-args.core.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

const contractError = (message: string): Error => createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: message, culprit: "caller" });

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
  readonly sync?: object | undefined;
  readonly headers?: JcsObject | undefined;
}

export function validateTransportArgsCore(verb: CapcliVerb, input: TransportArgsInput): Record<string, JcsValue> {
  if (!isPlainObject(input.args)) throw contractError(`${verb} arguments must be an object`);
  const allowedKeys = new Set([
    ...positionalKeysForCore(verb),
    ...CLI_FLAG_SPECS.filter((spec) => spec.cliOnly !== true && specAppliesToVerb(spec, verb)).map((spec) => spec.wireKey),
  ]);
  const argsWire = validateWireArgsCore(verb, input.args, { allowedKeys, skipKeys: [], knownFirst: true });
  const headerWire = validatedHeadersCore(verb, input.headers, argsWire);
  const sync = mergeSyncArgsCore(validateSyncObjectCore({ verb, kind: "", mode: "transport" }, input.sync), argsWire, "transport").sync;
  if (input.args["help"] === true) {
    const rawSync: object = input.sync ?? {};
    assertHelpOnlyWireCore(verb, {
      mode: "transport",
      args: input.args,
      syncKeys: isPlainObject(rawSync) ? Object.keys(rawSync) : [],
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
