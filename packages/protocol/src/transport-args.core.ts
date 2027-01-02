import {
  CLI_COMMAND_SPECS,
  CLI_FLAG_SPECS,
  TRANSPORT_FLAG_SPECS,
  isOutputFormat,
  positionalKeysForCore,
  specAppliesToVerb,
  specForWireKeyCore,
} from "./cli-spec.core.js";
import { validateCliFlagValueCore, validateVerbArgs } from "./cli-validate.core.js";
import type { AxisFlagFields, CapcliVerb, CliFlagSpec, CliJsonSchema, TransportCommandSpec } from "./cli.types.js";
import { TRANSPORT_HEADERS } from "./constants.core.js";
import { optField } from "./decode.core.js";
import { contractError, suggestionSuffix } from "./diagnostics.core.js";
import { canonicalizeJcs } from "./jcs.core.js";
import { fromEntries, isArrayOf, isJcsObject, objectEntries, objectValues } from "./record.core.js";
import type { JcsObject, JcsValue, Principal } from "./wire.types.js";

const headerSpecFor = (key: string): CliFlagSpec | undefined => CLI_FLAG_SPECS.find((spec) => spec.header_key === key);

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
  if (!specAppliesToVerb(spec, verb)) throw contractError(`flag ${spec.cli_flag} is invalid for ${verb}`);
  const value = validateCliFlagValueCore(spec, raw, verb);
  const argValue = argsWire[spec.wire_key];
  if (argValue !== undefined && canonicalizeJcs(argValue) !== canonicalizeJcs(value))
    throw contractError(`conflicting ${spec.cli_flag} argument and ${key} header; supply only one value`);
  return [spec.wire_key, value];
}

function validatedHeadersCore(
  verb: CapcliVerb,
  headers: JcsObject | undefined,
  argsWire: Record<string, JcsValue>,
): Record<string, JcsValue> {
  const rawHeaders: unknown = headers ?? {};
  if (!isJcsObject(rawHeaders)) throw contractError("headers must be an object");
  return Object.fromEntries(
    objectEntries(rawHeaders).flatMap(([key, raw]) => {
      const entry = validatedHeaderValue(verb, key, raw, argsWire);
      return entry === undefined ? [] : [entry];
    }),
  );
}

export const SYNC_ARG_KEYS_CORE: Readonly<Record<string, string>> = Object.fromEntries(
  TRANSPORT_FLAG_SPECS.map((spec) => [spec.wire_key, spec.wire_key]),
);

const UNSUPPORTED_SYNC_KEYS: Readonly<Record<"mcp" | "transport", readonly string[]>> = {
  mcp: ["plan", "allow_racy_cas", "op_id", "until", "timeout"],
  transport: ["op_id", "plan", "allow_racy_cas", "until", "timeout_ms", "progress_fd"],
};

export function allowedSyncWireKeysCore(verb: CapcliVerb, kind: string): readonly string[] {
  const keys = ["format", "fields", "budget", "after"];
  if (kind === "query") keys.push("since", "have", "repair");
  if (verb === "emit") keys.push("if_state");
  return keys;
}

export function validatedSyncValueCore(syncKey: string, raw: JcsValue, label: "_sync" | "sync"): JcsValue {
  const spec = TRANSPORT_FLAG_SPECS.find((candidate) => candidate.wire_key === syncKey);
  if (spec === undefined) throw contractError(`unknown ${label} key ${JSON.stringify(syncKey)}`);
  return validateCliFlagValueCore(spec, raw, syncKey === "if_state" ? "emit" : "query", { strict: true });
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
    if (SYNC_ARG_KEYS_CORE[key] === undefined)
      throw contractError(`unknown sync key ${JSON.stringify(key)}${suggestionSuffix(key, Object.keys(SYNC_ARG_KEYS_CORE))}`);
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
): ValidatedArgsResult {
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

function assertKnownArgKey(verb: CapcliVerb, key: string, allowed: ReadonlySet<string>): void {
  if (allowed.has(key)) return;
  const elsewhere = CLI_FLAG_SPECS.find((spec) => spec.wire_key === key && spec.cli_only !== true);
  if (elsewhere !== undefined) throw contractError(`flag ${elsewhere.cli_flag} is invalid for ${verb}`);
  throw contractError(`unknown ${verb} argument ${JSON.stringify(key)}${suggestionSuffix(key, [...allowed])}`);
}

const assertArgNotNull = (verb: CapcliVerb, key: string, raw: JcsValue | undefined): void => {
  if (raw === null) throw contractError(`${verb} argument ${JSON.stringify(key)} must not be null; omit it instead`);
};

function validatedWireValue(verb: CapcliVerb, key: string, raw: JcsValue, positional_keys: ReadonlySet<string>): JcsValue {
  const spec = specForWireKeyCore(verb, key);
  if (spec !== undefined && !positional_keys.has(key)) return validateCliFlagValueCore(spec, raw, verb, { strict: true });
  if (typeof raw !== "string" || raw.length === 0)
    throw contractError(`${verb} argument ${JSON.stringify(key)} must be a non-empty string`);
  return spec === undefined ? raw : validateCliFlagValueCore(spec, raw, verb, { strict: true });
}

export interface WireArgsSpec {
  readonly allowed_keys: ReadonlySet<string>;
  readonly skip_keys: readonly string[];
  readonly known_first: boolean;
}

export function validateWireArgsCore(verb: CapcliVerb, rawArgs: JcsObject, spec: WireArgsSpec): Record<string, JcsValue> {
  if (spec.known_first) {
    for (const key of Object.keys(rawArgs)) {
      assertKnownArgKey(verb, key, spec.allowed_keys);
      assertArgNotNull(verb, key, rawArgs[key]);
    }
  }
  const positional_keys = new Set(positionalKeysForCore(verb));
  const wire: Record<string, JcsValue> = {};
  for (const [key, raw] of objectEntries(rawArgs)) {
    if (!spec.known_first) assertKnownArgKey(verb, key, spec.allowed_keys);
    if (spec.skip_keys.includes(key)) continue;
    if (!spec.known_first) assertArgNotNull(verb, key, raw);
    if (spec.known_first && raw === undefined) continue;
    wire[key] = validatedWireValue(verb, key, raw, positional_keys);
  }
  return wire;
}

export interface HelpOnlySpec {
  readonly mode: "mcp" | "transport";
  readonly args: JcsObject;
  readonly sync_keys: readonly string[];
  readonly header_keys: readonly string[];
}

export function assertHelpOnlyWireCore(verb: CapcliVerb, spec: HelpOnlySpec): void {
  const allowedArgs: ReadonlySet<string> = new Set(["help", "format", "budget", "after", ...(spec.mode === "mcp" ? ["_sync"] : [])]);
  const extraArg = Object.keys(spec.args).find((key) => !allowedArgs.has(key) && spec.args[key] !== false);
  const extraHeader = spec.header_keys.find((key) => key !== TRANSPORT_HEADERS.TTY && key !== TRANSPORT_HEADERS.EXPLICIT_FORMAT);
  const extraSync = spec.sync_keys.find((key) => key !== "format" && key !== "budget" && key !== "after");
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

export function validateTransportArgs(verb: CapcliVerb, input: TransportArgsInput): ValidatedArgsResult {
  if (!isJcsObject(input.args)) throw contractError(`${verb} arguments must be an object`);
  const allowed_keys = new Set([
    ...positionalKeysForCore(verb),
    ...CLI_FLAG_SPECS.filter((spec) => spec.cli_only !== true && specAppliesToVerb(spec, verb)).map((spec) => spec.wire_key),
  ]);
  const argsWire = validateWireArgsCore(verb, input.args, { allowed_keys, skip_keys: [], known_first: true });
  const headerWire = validatedHeadersCore(verb, input.headers, argsWire);
  const sync = mergeSyncArgsCore(validateSyncObjectCore({ verb, kind: "", mode: "transport" }, input.sync), argsWire, "transport").sync;
  if (input.args["help"] === true) {
    const rawSync: unknown = input.sync ?? {};
    assertHelpOnlyWireCore(verb, {
      mode: "transport",
      args: input.args,
      sync_keys: isJcsObject(rawSync) ? Object.keys(rawSync) : [],
      header_keys: Object.keys(input.headers ?? {}),
    });
    return { args: { ...headerWire, ...argsWire }, sync };
  }
  if (verb === "emit" && input.args["fixture"] !== undefined && input.args["payload"] !== undefined)
    throw contractError("cannot supply both explicit payload and --fixture; payload comes from the fixture");
  const wire: JcsObject = { ...headerWire, ...argsWire };
  validateVerbArgs(verb, transportPositional(verb, input.args), wire);
  return { args: wire, sync };
}

export interface ValidatedArgsResult {
  readonly args: Record<string, JcsValue>;
  readonly sync: Record<string, JcsValue>;
}

export function validateMcpArgsCore(verb: CapcliVerb, arg_keys: readonly string[], kind: string, rawArgs: JcsObject): ValidatedArgsResult {
  const sync = validateSyncObjectCore({ verb, kind, mode: "mcp" }, rawArgs["_sync"]);
  const validated = validateWireArgsCore(verb, rawArgs, {
    allowed_keys: new Set([...arg_keys, "_sync"]),
    skip_keys: ["_sync"],
    known_first: false,
  });
  if (validated["help"] === true)
    assertHelpOnlyWireCore(verb, { mode: "mcp", args: rawArgs, sync_keys: Object.keys(sync), header_keys: [] });
  return mergeSyncArgsCore(sync, validated, "mcp");
}

const PROP_DESCRIPTIONS: Readonly<Record<string, string>> = {
  format: "output format; honored: json returns JSON text, compact/human return text (same as _sync.format)",
  help: "paged verb help; only action flag besides format; page with _sync.after=<line offset> and _sync.budget=<tokens>",
  budget: "sync frame token budget, integer 1..500 (same as _sync.budget)",
  fields: "selected fields as string[] (same as _sync.fields)",
  params:
    "query params as a JSON object string; params.limit is an integer 1..200; reserved cursor/cursor_priority/offset/after/scope_key/cut_key rejected",
  payload: "emit payload as a JSON object string",
};
const toPropSchema = (spec: CliFlagSpec): CliJsonSchema => ({
  type: spec.integer === true ? "integer" : spec.kind === "string_list" ? "array" : spec.kind,
  description: PROP_DESCRIPTIONS[spec.wire_key] ?? spec.description,
  ...(spec.kind === "string_list" ? { items: { type: "string" } } : {}),
  ...(spec.enum_values !== undefined ? { enum: spec.enum_values } : {}),
});
export function buildTransportCommands(): readonly TransportCommandSpec[] {
  return CLI_COMMAND_SPECS.filter((c) => c.kind === "query" || c.kind === "mutate").map((cmd) => {
    const props: Record<string, CliJsonSchema> = fromEntries([
      ...cmd.positional_keys
        .filter((k) => k !== "arg" || cmd.verb === "permit" || cmd.verb === "data")
        .map((k): readonly [string, CliJsonSchema] => [k, { type: "string", description: PROP_DESCRIPTIONS[k] ?? `${cmd.verb} ${k}` }]),
      ...CLI_FLAG_SPECS.filter((f) => f.cli_only !== true && f.wire_only !== true && specAppliesToVerb(f, cmd.verb)).map(
        (f) => [f.wire_key, toPropSchema(f)] as const,
      ),
    ]);
    return {
      name: cmd.verb,
      kind: cmd.kind === "mutate" ? "mutate" : "query",
      description: cmd.description,
      input_schema: { type: "object", properties: props, required: cmd.required_wire_keys, additionalProperties: false },
      require_op_id: false,
      arg_keys: Object.keys(props),
    };
  });
}

export interface OutFileRequestShape {
  readonly args: Readonly<Record<string, JcsValue>>;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

export function hasRequestedOutFileCore(input: OutFileRequestShape): boolean {
  const outArg = input.args["out"];
  const headerOut = input.headers?.[TRANSPORT_HEADERS.OUT];
  return (typeof outArg === "string" && outArg.length > 0) || (headerOut?.length ?? 0) > 0;
}

const DURATION_FACTORS: Readonly<Record<string, number>> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export function parseDurationMsCore(raw: string): number | null {
  const match = /^([0-9]+)(ms|s|m|h|d)?$/.exec(raw);
  if (match === null) return null;
  const value = Number(match[1]) * (DURATION_FACTORS[match[2] ?? "ms"] ?? 1);
  return Number.isSafeInteger(value) ? value : null;
}

export const axisFlagFieldsCore = (wire: JcsObject): AxisFlagFields => {
  const str = (key: string): string | undefined => (typeof wire[key] === "string" ? wire[key] : undefined);
  const fields = wire["fields"];
  const format = wire["format"];
  return {
    ...(isOutputFormat(format) ? { format } : {}),
    ...optField("since", str("since")),
    ...optField("have", str("have")),
    ...optField("repair", str("repair")),
    ...(isArrayOf(fields) ? { fields: fields.filter((field): field is string => typeof field === "string") } : {}),
    ...(typeof wire["budget"] === "number" ? { budget: wire["budget"] } : {}),
    ...optField("after", str("after")),
    ...optField("if_state", str("if_state")),
  };
};

export interface EffectiveTtyInput {
  readonly is_tty: boolean;
  readonly principal: Principal;
  readonly ci: boolean;
  readonly no_color: boolean;
  readonly dumb_term: boolean;
  readonly agent_harness: boolean;
}

export function resolveEffectiveTty(input: EffectiveTtyInput): boolean {
  return input.is_tty && input.principal === "human" && !input.ci && !input.no_color && !input.dumb_term && !input.agent_harness;
}
