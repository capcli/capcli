import {
  CLI_FLAG_SPECS,
  type CapcliVerb,
  type CliFlagSpec,
  type JcsObject,
  type JcsValue,
  TRANSPORT_HEADERS,
  canonicalizeJcs,
  createCapcliError,
  findCliFlagSpec,
  isJcsObject,
  resolveCommandSpec,
  specAppliesToVerb,
  suggestionSuffix,
  validateCliFlagValue,
  validateVerbArgs,
} from "@capcli/protocol";
import type { AxisFlags, TransportInvocationInput } from "@dyffr/contracts";

const contractError = (message: string): Error => createCapcliError("E_CONTRACT_VIOLATION", message, "caller");

const positionalKeysFor = (verb: CapcliVerb): readonly string[] =>
  (resolveCommandSpec(verb)?.positionalKeys ?? []).filter(
    (key) => key !== "arg" || verb === "permit" || verb === "data" || verb === "init",
  );

const specForWireKey = (verb: CapcliVerb, wireKey: string): CliFlagSpec | undefined =>
  CLI_FLAG_SPECS.find((spec) => spec.wireKey === wireKey && spec.cliOnly !== true && specAppliesToVerb(spec, verb));

function assertKnownArgKeys(verb: CapcliVerb, input: TransportInvocationInput): void {
  const allowedKeys = new Set([
    ...positionalKeysFor(verb),
    ...CLI_FLAG_SPECS.filter((spec) => spec.cliOnly !== true && specAppliesToVerb(spec, verb)).map((spec) => spec.wireKey),
  ]);
  for (const key of Object.keys(input.args)) {
    if (!allowedKeys.has(key)) {
      const elsewhere = CLI_FLAG_SPECS.find((spec) => spec.wireKey === key && spec.cliOnly !== true);
      if (elsewhere !== undefined) throw contractError(`flag ${elsewhere.cliFlag} is invalid for ${verb}`);
      throw contractError(`unknown ${verb} argument ${JSON.stringify(key)}${suggestionSuffix(key, [...allowedKeys])}`);
    }
    if (input.args[key] === null) throw contractError(`${verb} argument ${JSON.stringify(key)} must not be null; omit it instead`);
  }
}

function validatedArgs(verb: CapcliVerb, input: TransportInvocationInput): Record<string, JcsValue> {
  const positionalKeys = new Set(positionalKeysFor(verb));
  const wire: Record<string, JcsValue> = {};
  for (const [key, raw] of Object.entries(input.args)) {
    if (raw === undefined) continue;
    const spec = specForWireKey(verb, key);
    if (spec !== undefined && !positionalKeys.has(key)) {
      wire[key] = validateCliFlagValue(spec, raw, verb, { strict: true });
      continue;
    }
    if (typeof raw !== "string" || raw.length === 0)
      throw contractError(`${verb} argument ${JSON.stringify(key)} must be a non-empty string`);
    wire[key] = spec === undefined ? raw : validateCliFlagValue(spec, raw, verb, { strict: true });
  }
  return wire;
}

const REQUIRED_FIRST_POSITIONAL_VERBS: readonly CapcliVerb[] = ["query", "permit", "data", "emit"];

function transportPositional(verb: CapcliVerb, input: TransportInvocationInput): readonly string[] {
  const positional: string[] = [];
  let gap = false;
  for (const key of positionalKeysFor(verb)) {
    const value = input.args[key];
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
    throw contractError(`unknown header ${JSON.stringify(key)}${suggestionSuffix(key, Object.values(TRANSPORT_HEADERS))}`);
  if (!specAppliesToVerb(spec, verb)) throw contractError(`flag ${spec.cliFlag} is invalid for ${verb}`);
  const value = validateCliFlagValue(spec, raw, verb);
  const argValue = argsWire[spec.wireKey];
  if (argValue !== undefined && canonicalizeJcs(argValue) !== canonicalizeJcs(value))
    throw contractError(`conflicting ${spec.cliFlag} argument and ${key} header; supply only one value`);
  return [spec.wireKey, value];
}

function validatedHeaders(verb: CapcliVerb, input: TransportInvocationInput, argsWire: Record<string, JcsValue>): Record<string, JcsValue> {
  const headers = input.headers ?? {};
  if (!isJcsObject(headers)) throw contractError("headers must be an object");
  const wire: Record<string, JcsValue> = {};
  for (const [key, raw] of Object.entries(headers)) {
    const entry = validatedHeaderValue(verb, key, raw, argsWire);
    if (entry !== undefined) wire[entry[0]] = entry[1];
  }
  return wire;
}

const SYNC_ARG_KEYS: Readonly<Record<string, string>> = {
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

const UNSUPPORTED_SYNC_KEYS: readonly string[] = ["opId", "plan", "allowRacyCas", "until", "timeoutMs", "progressFd"];

function validatedSyncValue(syncKey: string, raw: JcsValue): JcsValue {
  const [verb, flag] = SYNC_FLAG_BY_KEY[syncKey] ?? ["query", "--format"];
  const spec = findCliFlagSpec(verb, flag);
  if (spec === undefined) throw contractError(`unknown sync key ${JSON.stringify(syncKey)}`);
  return validateCliFlagValue(spec, raw, verb, { strict: true });
}

function mergedSync(input: TransportInvocationInput, argsWire: Record<string, JcsValue>): AxisFlags {
  const rawSync: object = input.sync ?? {};
  if (!isJcsObject(rawSync)) throw contractError("sync must be an object");
  const sync: Record<string, JcsValue> = {};
  for (const [key, raw] of Object.entries(rawSync)) {
    if (raw === undefined) continue;
    if (raw === null) throw contractError(`sync.${key} must not be null; omit it instead`);
    if (UNSUPPORTED_SYNC_KEYS.includes(key)) throw contractError(`unsupported sync key ${JSON.stringify(key)}`);
    if (SYNC_FLAG_BY_KEY[key] === undefined)
      throw contractError(`unknown sync key ${JSON.stringify(key)}${suggestionSuffix(key, Object.keys(SYNC_FLAG_BY_KEY))}`);
    sync[key] = validatedSyncValue(key, raw);
  }
  for (const [argKey, syncKey] of Object.entries(SYNC_ARG_KEYS)) {
    const raw = argsWire[argKey];
    if (raw === undefined) continue;
    const value = validatedSyncValue(syncKey, raw);
    const existing = sync[syncKey];
    if (existing !== undefined && canonicalizeJcs(existing) !== canonicalizeJcs(value))
      throw contractError(`conflicting ${argKey} argument and sync.${syncKey}; supply only one value`);
    sync[syncKey] = value;
  }
  return sync;
}

function assertHelpOnlyTransport(verb: CapcliVerb, input: TransportInvocationInput): void {
  const extraArg = Object.keys(input.args).find((key) => key !== "help" && key !== "format" && input.args[key] !== false);
  const extraHeader = Object.keys(input.headers ?? {}).find(
    (key) => key !== TRANSPORT_HEADERS.TTY && key !== TRANSPORT_HEADERS.EXPLICIT_FORMAT,
  );
  const rawSync: object = input.sync ?? {};
  const extraSync = isJcsObject(rawSync)
    ? Object.keys(rawSync).find((key) => key !== "format" && key !== "budget" && key !== "after")
    : undefined;
  const offender = extraArg ?? extraHeader ?? (extraSync !== undefined ? `sync.${extraSync}` : undefined);
  if (offender !== undefined)
    throw contractError(
      `--help must be the only action flag besides --format for ${verb}; remove ${offender}; page help with sync.after and sync.budget`,
    );
}

export function assertTransportShapeCore(verb: CapcliVerb, input: TransportInvocationInput): AxisFlags {
  if (!isJcsObject(input.args)) throw contractError(`${verb} arguments must be an object`);
  assertKnownArgKeys(verb, input);
  const argsWire = validatedArgs(verb, input);
  const headerWire = validatedHeaders(verb, input, argsWire);
  const sync = mergedSync(input, argsWire);
  if (input.args["help"] === true) {
    assertHelpOnlyTransport(verb, input);
    return sync;
  }
  if (verb === "emit" && input.args["fixture"] !== undefined && input.args["payload"] !== undefined)
    throw contractError("cannot supply both explicit payload and --fixture; payload comes from the fixture");
  const wire: JcsObject = { ...headerWire, ...argsWire };
  validateVerbArgs(verb, transportPositional(verb, input), wire);
  return sync;
}
