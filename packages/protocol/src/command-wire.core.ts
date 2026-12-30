import {
  BANNED_FLAGS,
  CLI_FLAG_SPECS,
  findCliFlagSpec,
  resolveCommandSpec,
  specAppliesToVerb,
  validateCliFlagValueCore,
} from "./cli-flags.core.js";
import { validateVerbArgs } from "./cli-verbs.core.js";
import { contractError } from "./diagnostics.core.js";
import { TRANSPORT_HEADERS } from "./enums.core.js";
import { canonicalizeJcs } from "./jcs.core.js";
import { isArrayOf, isJcsObject, objectEntries, objectValues } from "./object.core.js";
import type { CapcliVerb, CliFlagSpec, ScaffoldTargetKind, VerifyOptions } from "./protocol.types.js";
import { suggestionSuffix } from "./suggest.core.js";
import type { RuntimeEnv } from "./system.types.js";
import type { JcsObject, JcsValue, JournalOutcome, Principal, Taint } from "./wire.types.js";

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
    (key) =>
      key !== "help" &&
      key !== "format" &&
      key !== "budget" &&
      key !== "after" &&
      !(spec.mode === "mcp" && key === "_sync") &&
      spec.args[key] !== false,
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

export interface SharedCommandOptions {
  readonly env?: RuntimeEnv | undefined;
  readonly permit?: string | undefined;
  readonly scopeKey?: string | undefined;
  readonly intent?: string | undefined;
  readonly corrId?: string | undefined;
  readonly pick?: string | undefined;
  readonly out?: string | undefined;
  readonly dryRun?: boolean | undefined;
  readonly confirm?: boolean | undefined;
  readonly quiet?: boolean | undefined;
  readonly noColor?: boolean | undefined;
  readonly help?: boolean | undefined;
  readonly session?: string | undefined;
}

export interface InitCommandOptions extends SharedCommandOptions {
  readonly sliceCell?: string | undefined;
  readonly seed?: boolean | undefined;
  readonly mirror?: string | undefined;
  readonly refreshSurface?: boolean | undefined;
  readonly fromCorr?: string | undefined;
  readonly toKind?: ScaffoldTargetKind | undefined;
  readonly openapi?: string | undefined;
  readonly ops?: readonly string[] | undefined;
  readonly fetchRemote?: boolean | undefined;
  readonly rpcAddr?: string | undefined;
  readonly profile?: string | undefined;
  readonly template?: string | undefined;
}

export interface UpCommandOptions extends SharedCommandOptions {
  readonly mirror?: string | undefined;
  readonly recovery?: boolean | undefined;
  readonly webhookAddr?: string | undefined;
  readonly rpcAddr?: string | undefined;
}

export interface DownCommandOptions extends SharedCommandOptions {
  readonly mirror?: string | undefined;
}

export interface McpCommandOptions extends SharedCommandOptions {
  readonly mcpAddr?: string | undefined;
}

export interface StatusCommandOptions extends SharedCommandOptions {
  readonly sliceCell?: string | undefined;
  readonly attention?: boolean | undefined;
  readonly caps?: boolean | undefined;
  readonly drift?: boolean | undefined;
  readonly receipt?: boolean | undefined;
  readonly watch?: boolean | undefined;
}

export type InspectCommandOptions = SharedCommandOptions & {
  readonly forPermit?: string | undefined;
  readonly turns?: boolean | undefined;
  readonly within?: string | undefined;
  readonly outcome?: JournalOutcome | undefined;
  readonly limit?: number | undefined;
};

export interface EmitCommandOptions extends SharedCommandOptions {
  readonly target?: string | undefined;
  readonly expectedEpoch?: number | undefined;
  readonly dedupKey?: string | undefined;
  readonly wait?: boolean | undefined;
  readonly replayDlq?: string | undefined;
  readonly fixture?: string | undefined;
  readonly state?: string | undefined;
}

export type VerifyCommandOptions = SharedCommandOptions &
  Pick<VerifyOptions, "sliceCell" | "fast" | "contractsOnly" | "inferRights"> & {
    readonly noSurface?: boolean | undefined;
    readonly bundleOut?: string | undefined;
  };

export interface ApplyCommandOptions extends SharedCommandOptions {
  readonly stageOnly?: boolean | undefined;
  readonly approveId?: string | undefined;
  readonly rejectId?: string | undefined;
}

export interface PermitCommandOptions extends SharedCommandOptions {
  readonly principal?: Principal | undefined;
  readonly taint?: Taint | undefined;
  readonly rights?: readonly string[] | undefined;
  readonly turnBudget?: number | undefined;
  readonly webhook?: string | undefined;
  readonly note?: string | undefined;
  readonly wait?: boolean | undefined;
  readonly dedupKey?: string | undefined;
  readonly secretValue?: string | undefined;
}

export interface DataCommandOptions extends SharedCommandOptions {
  readonly mime?: string | undefined;
  readonly dropPoison?: boolean | undefined;
  readonly resolution?: "ok" | "fail" | undefined;
  readonly payload?: string | undefined;
}

export type ParsedCommand =
  | { readonly verb: "init"; readonly positional: readonly string[]; readonly options: InitCommandOptions }
  | { readonly verb: "up"; readonly positional: readonly string[]; readonly options: UpCommandOptions }
  | { readonly verb: "down"; readonly positional: readonly string[]; readonly options: DownCommandOptions }
  | { readonly verb: "mcp"; readonly positional: readonly string[]; readonly options: McpCommandOptions }
  | { readonly verb: "status"; readonly positional: readonly string[]; readonly options: StatusCommandOptions }
  | { readonly verb: "inspect"; readonly positional: readonly string[]; readonly options: InspectCommandOptions }
  | { readonly verb: "query"; readonly positional: readonly string[]; readonly options: SharedCommandOptions }
  | { readonly verb: "emit"; readonly positional: readonly string[]; readonly options: EmitCommandOptions }
  | { readonly verb: "verify"; readonly positional: readonly string[]; readonly options: VerifyCommandOptions }
  | { readonly verb: "apply"; readonly positional: readonly string[]; readonly options: ApplyCommandOptions }
  | { readonly verb: "permit"; readonly positional: readonly string[]; readonly options: PermitCommandOptions }
  | { readonly verb: "data"; readonly positional: readonly string[]; readonly options: DataCommandOptions };

export type CommandOptions = ParsedCommand["options"];

const optionOf = <T extends JcsValue>(
  args: JcsObject,
  key: string,
  valid: (value: JcsValue) => value is T,
  expectation: string,
): T | undefined => {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!valid(value)) throw contractError(`argument ${JSON.stringify(key)} must be ${expectation}`);
  return value;
};

const optionStr = (args: JcsObject, key: string): string | undefined =>
  optionOf(args, key, (value): value is string => typeof value === "string" && value.length > 0, "a non-empty string");

const optionBool = (args: JcsObject, key: string): boolean | undefined =>
  optionOf(args, key, (value): value is boolean => typeof value === "boolean", "a boolean");

const optionFlag = (args: JcsObject, key: string): boolean => optionBool(args, key) === true;

const optionNum = (args: JcsObject, key: string): number | undefined =>
  optionOf(
    args,
    key,
    (value): value is number => typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0),
    "a finite number",
  );

const optionList = (args: JcsObject, key: string): readonly string[] | undefined => {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!isArrayOf(value) || !value.every((item): item is string => typeof item === "string"))
    throw contractError(`argument ${JSON.stringify(key)} must be a string array`);
  return value;
};

const optionEnum = <T extends string>(args: JcsObject, key: string, allowed: readonly T[]): T | undefined => {
  const value = optionStr(args, key);
  if (value === undefined) return undefined;
  const hit = allowed.find((candidate) => candidate === value);
  if (hit === undefined) throw contractError(`argument ${JSON.stringify(key)} must be one of: ${allowed.join(", ")}`);
  return hit;
};

const sharedOptionsOf = (args: JcsObject): SharedCommandOptions => ({
  env: optionEnum(args, "env", ["dev", "sim", "prod"] as const),
  permit: optionStr(args, "permit"),
  scopeKey: optionStr(args, "scope_key"),
  intent: optionStr(args, "intent"),
  corrId: optionStr(args, "corr"),
  pick: optionStr(args, "pick"),
  out: optionStr(args, "out"),
  quiet: optionFlag(args, "quiet"),
  noColor: optionFlag(args, "no_color"),
  dryRun: optionFlag(args, "dry_run"),
  confirm: optionFlag(args, "confirm"),
  help: optionBool(args, "help"),
  session: optionStr(args, "session"),
});

const scaffoldKindOf = (args: JcsObject): ScaffoldTargetKind | undefined => {
  const kinds = (
    [
      ["to_cell", "cell"],
      ["to_scenario", "scenario"],
      ["to_fixture", "fixture"],
      ["to_mock", "mock"],
    ] as const
  ).filter(([key]) => optionBool(args, key) === true);
  if (kinds.length > 1) throw contractError("scaffold kind flags are mutually exclusive");
  return kinds[0]?.[1];
};

type ParsedCommandBuilder = (positional: readonly string[], args: JcsObject, shared: SharedCommandOptions) => ParsedCommand;

const PARSED_COMMAND_BUILDERS: Readonly<Record<CapcliVerb, ParsedCommandBuilder>> = {
  init: (positional, args, shared) => ({
    verb: "init",
    positional,
    options: {
      ...shared,
      sliceCell: optionStr(args, "slice"),
      seed: optionBool(args, "seed"),
      mirror: optionStr(args, "mirror"),
      refreshSurface: optionBool(args, "refresh_surface"),
      fromCorr: optionStr(args, "from_corr"),
      toKind: scaffoldKindOf(args),
      openapi: optionStr(args, "openapi"),
      ops: optionList(args, "ops"),
      fetchRemote: optionBool(args, "fetch"),
      rpcAddr: optionStr(args, "rpc_addr"),
      profile: optionStr(args, "profile"),
      template: optionStr(args, "template"),
    },
  }),
  up: (positional, args, shared) => ({
    verb: "up",
    positional,
    options: {
      ...shared,
      mirror: optionStr(args, "mirror"),
      recovery: optionBool(args, "recovery"),
      webhookAddr: optionStr(args, "webhook_addr"),
      rpcAddr: optionStr(args, "rpc_addr"),
    },
  }),
  down: (positional, args, shared) => ({ verb: "down", positional, options: { ...shared, mirror: optionStr(args, "mirror") } }),
  mcp: (positional, args, shared) => ({ verb: "mcp", positional, options: { ...shared, mcpAddr: optionStr(args, "mcp_addr") } }),
  status: (positional, args, shared) => ({
    verb: "status",
    positional,
    options: {
      ...shared,
      sliceCell: optionStr(args, "slice"),
      attention: optionBool(args, "attention"),
      caps: optionBool(args, "caps"),
      drift: optionBool(args, "drift"),
      receipt: optionBool(args, "receipt"),
      watch: optionBool(args, "watch"),
    },
  }),
  inspect: (positional, args, shared) => ({
    verb: "inspect",
    positional,
    options: {
      ...shared,
      forPermit: optionStr(args, "for"),
      turns: optionBool(args, "turns"),
      within: optionStr(args, "within"),
      outcome: optionEnum(args, "outcome", [
        "committed",
        "denied",
        "cell_fault",
        "engine_fault",
        "cancelled",
        "cancelled_revoked",
        "dlq",
        "expired",
        "ambiguous",
      ] as const),
      limit: optionNum(args, "limit"),
    },
  }),
  query: (positional, _args, shared) => ({ verb: "query", positional, options: shared }),
  emit: (positional, args, shared) => ({
    verb: "emit",
    positional,
    options: {
      ...shared,
      target: optionStr(args, "target"),
      expectedEpoch: optionNum(args, "expected_epoch"),
      dedupKey: optionStr(args, "dedup_key"),
      wait: optionBool(args, "wait"),
      replayDlq: optionStr(args, "replay_dlq"),
      fixture: optionStr(args, "fixture"),
      state: optionStr(args, "state"),
    },
  }),
  verify: (positional, args, shared) => ({
    verb: "verify",
    positional,
    options: {
      ...shared,
      sliceCell: optionStr(args, "slice"),
      fast: optionBool(args, "fast"),
      contractsOnly: optionBool(args, "contracts_only"),
      inferRights: optionBool(args, "infer_rights"),
      noSurface: optionBool(args, "no_surface"),
      bundleOut: optionStr(args, "bundle_out"),
    },
  }),
  apply: (positional, args, shared) => ({
    verb: "apply",
    positional,
    options: {
      ...shared,
      stageOnly: optionBool(args, "stage"),
      approveId: optionStr(args, "approve"),
      rejectId: optionStr(args, "reject"),
    },
  }),
  permit: (positional, args, shared) => ({
    verb: "permit",
    positional,
    options: {
      ...shared,
      principal: optionEnum(args, "principal", ["human", "agent", "service"] as const),
      taint: optionEnum(args, "taint", ["clean", "untrusted"] as const),
      rights: optionList(args, "rights"),
      turnBudget: optionNum(args, "turn_budget"),
      webhook: optionStr(args, "webhook"),
      note: optionStr(args, "note"),
      wait: optionBool(args, "wait"),
      dedupKey: optionStr(args, "dedup_key"),
      secretValue: optionStr(args, "secret_value"),
    },
  }),
  data: (positional, args, shared) => ({
    verb: "data",
    positional,
    options: {
      ...shared,
      mime: optionStr(args, "mime"),
      dropPoison: optionBool(args, "drop_poison"),
      resolution: optionEnum(args, "resolution", ["ok", "fail"] as const),
      payload: optionStr(args, "payload"),
    },
  }),
};

export function parsedCommandOfWireCore(verb: CapcliVerb, positional: readonly string[], args: JcsObject): ParsedCommand {
  return PARSED_COMMAND_BUILDERS[verb](positional, args, sharedOptionsOf(args));
}
