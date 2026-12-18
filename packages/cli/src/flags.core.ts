import {
  BANNED_FLAGS,
  CLI_COMMAND_SPECS,
  CLI_FLAG_SPECS,
  type CapcliVerb,
  type CliCommandSpec,
  type CliFlagSpec,
  FROZEN_LIMITS,
  type OutputFormat,
  type Principal,
  createCapcliError,
} from "@capcli/protocol";
import type { AxisFlags, JsonObject, JsonSchemaObject, JsonSchemaProperty, JsonValue, TransportCommandSpec } from "@dyffr/contracts";
import type { ExtractedShellArgs, InspectTargetResolution, VerbCommandOptions } from "./surface.types";

const VIEW_SYNC_FLAGS: readonly string[] = ["--since", "--have", "--repair", "--fields", "--budget", "--after"];
const ALL_DYFFR_FLAGS: readonly string[] = [...VIEW_SYNC_FLAGS, "--format", "--if-state"];

interface ShellAcc {
  readonly passthrough: readonly string[];
  readonly positional: readonly string[];
  readonly wireArgs: JsonObject;
  readonly format: OutputFormat | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly permitToken: string | undefined;
}

const EMPTY_ACC: ShellAcc = { passthrough: [], positional: [], wireArgs: {}, format: undefined, headers: {}, permitToken: undefined };

const KIND_TYPE_MAP: Readonly<Record<CliFlagSpec["kind"], string>> = {
  string: "string",
  boolean: "boolean",
  number: "number",
  string_list: "array",
};

const toPropSchema = (spec: CliFlagSpec): JsonSchemaProperty => ({
  type: KIND_TYPE_MAP[spec.kind],
  description: spec.description,
  ...(spec.kind === "string_list" ? { items: { type: "string" } } : {}),
  ...(spec.enumValues !== undefined ? { enum: spec.enumValues } : {}),
});

export function buildTransportCommandsCore(): readonly TransportCommandSpec[] {
  const universalProps = Object.fromEntries(CLI_FLAG_SPECS.filter((s) => s.verbs === "universal").map((s) => [s.wireKey, toPropSchema(s)]));
  return CLI_COMMAND_SPECS.filter((c) => c.kind === "query" || c.kind === "mutate").map((cmd) => {
    const props: Record<string, JsonSchemaProperty> = { ...universalProps };
    for (const k of cmd.positionalKeys) props[k] = { type: "string", description: `${cmd.verb} ${k}` };
    for (const f of CLI_FLAG_SPECS) {
      if (f.verbs !== "universal" && f.verbs.includes(cmd.verb)) props[f.wireKey] = toPropSchema(f);
    }
    const inputSchema: JsonSchemaObject = {
      type: "object",
      properties: props,
      required: cmd.requiredWireKeys,
      additionalProperties: false,
    };
    return {
      name: cmd.verb,
      kind: cmd.kind === "mutate" ? "mutate" : "query",
      description: cmd.description,
      inputSchema,
      requireOpId: false,
      argKeys: Object.keys(props),
    };
  });
}

export function rejectBannedFlagsCore(argv: readonly string[]): void {
  const hit = argv.find((t) => BANNED_FLAGS.includes(t));
  if (hit !== undefined) throw createCapcliError("E_BANNED_FLAG", `banned flag ${hit}`);
}

function isAgentHarnessVar(key: string, val: string | undefined): boolean {
  return val !== undefined && val !== "" && (key.startsWith("CLAUDE_CODE_") || key.startsWith("CODEX_") || key === "CURSOR_AGENT");
}

export function resolveEffectiveTtyCore(
  isTty: boolean,
  principal: Principal,
  envVars: Readonly<Record<string, string | undefined>>,
): boolean {
  if (principal !== "human" || (envVars["CI"] !== undefined && envVars["CI"] !== "")) return false;
  const noColor = envVars["NO_COLOR"] !== undefined && envVars["NO_COLOR"] !== "";
  const dumbTerm = envVars["TERM"] === "dumb";
  return isTty && !noColor && !dumbTerm && !Object.keys(envVars).some((key) => isAgentHarnessVar(key, envVars[key]));
}

function findFlagSpec(verb: CapcliVerb, flagName: string): CliFlagSpec | undefined {
  const scoped = CLI_FLAG_SPECS.find((s) => s.cliFlag === flagName && s.verbs !== "universal" && s.verbs.includes(verb));
  if (scoped !== undefined) return scoped;
  return CLI_FLAG_SPECS.find((s) => s.cliFlag === flagName && s.verbs === "universal");
}

function readFlagValue(
  argv: readonly string[],
  idx: number,
  name: string,
  isBool: boolean,
): { readonly val: string; readonly step: number } {
  const token = argv[idx] ?? "";
  const eq = token.indexOf("=");
  if (eq !== -1) return { val: token.slice(eq + 1), step: 1 };
  if (isBool) return { val: "true", step: 1 };
  const next = argv[idx + 1];
  if (next === undefined) throw createCapcliError("E_NEEDS_INPUT", `flag ${name} requires a value`);
  return { val: next, step: 2 };
}

const flagNameOf = (token: string): string => (token.startsWith("--") && token.includes("=") ? token.slice(0, token.indexOf("=")) : token);

export function extractCapcliShellArgsCore(argv: readonly string[]): ExtractedShellArgs {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    return {
      passthroughArgv: ["status", "--help"],
      permitToken: undefined,
      headers: {},
      verb: "status",
      positional: [],
      wireArgs: { help: true },
    };
  }
  const cmdSpec = resolveCommandSpec(argv[0]);
  const acc = foldTokens(argv, cmdSpec.verb, EMPTY_ACC);
  const positional = normalizeSubcommandPositionals(cmdSpec.verb, acc.positional);
  const wireArgs: Record<string, JsonValue> = { ...acc.wireArgs };
  for (const [posIdx, value] of positional.entries()) {
    const posKey = cmdSpec.positionalKeys[posIdx];
    if (posKey !== undefined && wireArgs[posKey] === undefined) wireArgs[posKey] = value;
  }
  return {
    passthroughArgv: normalizePassthrough(cmdSpec, positional, acc.passthrough),
    permitToken: acc.permitToken,
    headers: acc.headers,
    verb: cmdSpec.verb,
    positional,
    wireArgs,
    format: acc.format,
  };
}

function normalizeSubcommandPositionals(verb: CapcliVerb, raw: readonly string[]): readonly string[] {
  const [p0, p1, ...rest] = raw;
  if (verb === "permit" && p0 === "secret" && (p1 === "set" || p1 === "reload")) return [`secret-${p1}`, ...rest];
  if (verb === "data" && p0 === "blob" && (p1 === "put" || p1 === "get")) return [`blob-${p1}`, ...rest];
  return raw;
}

function foldTokens(argv: readonly string[], verb: CapcliVerb, initial: ShellAcc): ShellAcc {
  let acc = initial;
  for (let idx = 1; idx < argv.length; ) {
    const token = argv[idx];
    if (token === undefined) break;
    const name = flagNameOf(token);
    const spec = token.startsWith("--") ? findFlagSpec(verb, name) : undefined;
    const isBool = spec?.kind === "boolean";
    const { val, step } = token.startsWith("--") ? readFlagValue(argv, idx, name, isBool) : { val: "", step: 1 };
    acc = applyToken(verb, token, name, val, acc);
    idx += step;
  }
  return acc;
}

function applyToken(verb: CapcliVerb, token: string, name: string, val: string, acc: ShellAcc): ShellAcc {
  if (!token.startsWith("--")) return { ...acc, positional: [...acc.positional, token] };
  const spec = findFlagSpec(verb, name);
  if (spec === undefined) {
    if (!ALL_DYFFR_FLAGS.includes(name)) throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
    if (name === "--if-state" && verb !== "emit") throw createCapcliError("E_BANNED_FLAG", `--if-state is invalid for ${verb}`);
    if (VIEW_SYNC_FLAGS.includes(name) && verb !== "query" && verb !== "inspect" && verb !== "status") {
      throw createCapcliError("E_BANNED_FLAG", `flag ${name} is invalid for ${verb}`);
    }
    const explicitFmt = name === "--format" && (val === "compact" || val === "json" || val === "human") ? val : undefined;
    const nextHeaders = name === "--format" ? { ...acc.headers, "x-capcli-explicit-format": "1" } : acc.headers;
    return {
      ...acc,
      passthrough: [...acc.passthrough, token.includes("=") || val.length === 0 ? token : `${name}=${val}`],
      format: explicitFmt ?? acc.format,
      headers: nextHeaders,
    };
  }
  const wireVal = wireOptionValue(spec, val);
  const nextWire = { ...acc.wireArgs, [spec.wireKey]: wireVal };
  const nextPermit = spec.cliFlag === "--permit" ? val : acc.permitToken;
  const nextHeaders = spec.headerKey !== undefined ? { ...acc.headers, [spec.headerKey]: val } : acc.headers;
  const passthroughToken = spec.kind === "boolean" && !token.includes("=") ? `--${spec.wireKey}` : `--${spec.wireKey}=${val}`;
  const nextPass = spec.headerKey !== undefined || spec.cliFlag === "--permit" ? acc.passthrough : [...acc.passthrough, passthroughToken];
  return {
    passthrough: nextPass,
    positional: acc.positional,
    wireArgs: nextWire,
    format: acc.format,
    headers: nextHeaders,
    permitToken: nextPermit,
  };
}

function wireOptionValue(spec: CliFlagSpec, val: string): JsonValue {
  if (spec.enumValues !== undefined && !spec.enumValues.includes(val)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${spec.cliFlag} value ${val}`);
  }
  if (spec.kind === "boolean") return val !== "false";
  if (spec.kind === "number") {
    const parsed = Number(val);
    if (!Number.isFinite(parsed)) throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires a finite number`);
    return parsed;
  }
  if (spec.kind === "string_list") return val.split(",").filter((s) => s.length > 0);
  return val;
}

function normalizePassthrough(cmdSpec: CliCommandSpec, positional: readonly string[], flags: readonly string[]): readonly string[] {
  if (positional.length > cmdSpec.positionalKeys.length) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `unexpected positional argument ${positional[cmdSpec.positionalKeys.length]}`);
  }
  const commandArgs = positional.map((value, position) => `--${cmdSpec.positionalKeys[position]}=${value}`);
  return [cmdSpec.verb, ...commandArgs, ...flags];
}

function resolveCommandSpec(first: string | undefined): CliCommandSpec {
  const found = CLI_COMMAND_SPECS.find((c) => c.verb === first);
  if (found === undefined) throw createCapcliError("E_BANNED_FLAG", `unknown verb ${first ?? ""}`);
  return found;
}

export function resolveSessionIdCore(
  explicitSession: string | undefined,
  envVars: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const candidate = explicitSession !== undefined && explicitSession.length > 0 ? explicitSession : envVars["CAPCLI_SESSION"];
  if (candidate === undefined || candidate.length === 0) return undefined;
  if (candidate.length > FROZEN_LIMITS.MAX_SESSION_ID_CHARS) {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `session id exceeds ${FROZEN_LIMITS.MAX_SESSION_ID_CHARS} chars`,
      "caller",
      candidate.length,
      FROZEN_LIMITS.MAX_SESSION_ID_CHARS,
    );
  }
  return candidate;
}

export function parseWithinDurationMsCore(raw: string): number {
  const match = /^(\d+)(ms|s|m|h|d)$/.exec(raw);
  if (match === null) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --within duration ${raw}; expected <N>(ms|s|m|h|d)`);
  const mult: Readonly<Record<string, number>> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  const value = Number(match[1]) * (mult[match[2] ?? ""] ?? 0);
  if (!Number.isFinite(value) || value <= 0) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --within duration ${raw}`);
  return value;
}

export function normalizeTurnsLimitCore(raw: number | undefined): number {
  if (raw === undefined) return FROZEN_LIMITS.DEFAULT_INSPECT_TURNS_LIMIT;
  if (!Number.isInteger(raw) || raw <= 0) throw createCapcliError("E_CONTRACT_VIOLATION", `--limit must be a positive integer`);
  return Math.min(raw, FROZEN_LIMITS.MAX_VIEW_ROWS);
}

const NON_TURN_INSPECT_KINDS: readonly InspectTargetResolution["kind"][] = ["corr", "view", "resource_meta", "view_meta"];

export function assertSyncFlagsAllowedCore(
  verb: CapcliVerb,
  wireArgs: JsonObject,
  sync: AxisFlags,
  inspectKind?: InspectTargetResolution["kind"],
): void {
  if (sync.ifState !== undefined && verb !== "emit") {
    throw createCapcliError("E_BANNED_FLAG", `--if-state is invalid for ${verb}`);
  }
  const hasViewSync = [sync.since, sync.have, sync.repair, sync.fields, sync.budget, sync.after].some((v) => v !== undefined);
  if (!hasViewSync) return;
  if (verb === "query") return;
  if (verb === "status" && (wireArgs["caps"] === true || wireArgs["attention"] === true)) return;
  if (verb === "inspect" && (inspectKind === undefined || inspectKind === "view" || wireArgs["turns"] === true)) return;
  throw createCapcliError("E_BANNED_FLAG", `sync flags are invalid for ${verb}`);
}

export function assertInspectFlagApplicabilityCore(
  kind: InspectTargetResolution["kind"],
  opts: VerbCommandOptions,
  sync?: AxisFlags,
): void {
  if (opts.forPermit !== undefined && kind !== "cell") {
    throw createCapcliError("E_BANNED_FLAG", "--for is only valid on inspect <cell>");
  }
  if (opts.turns && NON_TURN_INSPECT_KINDS.includes(kind)) {
    throw createCapcliError("E_BANNED_FLAG", `--turns is invalid for inspect ${kind} target`);
  }
  if (!opts.turns && (opts.within !== undefined || opts.outcome !== undefined || opts.limit !== undefined)) {
    throw createCapcliError("E_BANNED_FLAG", "--within, --outcome, and --limit require --turns");
  }
  if (sync !== undefined) assertSyncFlagsAllowedCore("inspect", { turns: Boolean(opts.turns) }, sync, kind);
}
