import {
  AXIS_FLAGS,
  BANNED_FLAGS,
  CLI_COMMAND_SPECS,
  CLI_FLAG_SPECS,
  type CapcliVerb,
  type CliCommandSpec,
  type CliFlagSpec,
  type Principal,
  createCapcliError,
} from "@capcli/protocol";
import type { AxisFlags, JsonSchemaObject, JsonValue, TransportCommandSpec } from "@dyffr/contracts";
import type { ExtractedShellArgs } from "./surface.types";

interface ShellAcc {
  readonly passthrough: readonly string[];
  readonly positional: readonly string[];
  readonly wireArgs: Readonly<Record<string, JsonValue | undefined>>;
  readonly syncFlags: AxisFlags;
  readonly headers: Readonly<Record<string, string>>;
  readonly permitToken: string | undefined;
}

const EMPTY_ACC: ShellAcc = { passthrough: [], positional: [], wireArgs: {}, syncFlags: {}, headers: {}, permitToken: undefined };

function schemaTypeOf(kind: CliFlagSpec["kind"]): string {
  if (kind === "boolean") return "boolean";
  if (kind === "number") return "number";
  if (kind === "string_list") return "array";
  return "string";
}

function toPropSchema(spec: CliFlagSpec): JsonSchemaObject {
  return {
    type: schemaTypeOf(spec.kind),
    description: spec.description,
    ...(spec.enumValues !== undefined ? { enum: spec.enumValues } : {}),
  };
}

export function buildTransportCommandsCore(): readonly TransportCommandSpec[] {
  const universalProps: Record<string, JsonSchemaObject> = {};
  for (const spec of CLI_FLAG_SPECS) {
    if (spec.verbs === "universal") universalProps[spec.wireKey] = toPropSchema(spec);
  }
  return CLI_COMMAND_SPECS.filter((c) => c.kind === "query" || c.kind === "mutate").map((cmd) => {
    const props: Record<string, JsonSchemaObject> = { ...universalProps };
    for (const k of cmd.positionalKeys) props[k] = { type: "string", description: `${cmd.verb} ${k}` };
    for (const f of CLI_FLAG_SPECS) {
      if (f.verbs !== "universal" && f.verbs.includes(cmd.verb)) {
        props[f.wireKey] = toPropSchema(f);
      }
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
  for (const token of argv) {
    if (BANNED_FLAGS.some((banned) => banned === token)) throw createCapcliError("E_BANNED_FLAG", `banned flag ${token}`);
  }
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

function flagNameOf(token: string): string {
  return token.startsWith("--") && token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
}

export function extractCapcliShellArgsCore(argv: readonly string[]): ExtractedShellArgs {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    return {
      passthroughArgv: ["status", "--help"],
      permitToken: undefined,
      headers: {},
      verb: "status",
      positional: [],
      wireArgs: { help: true },
      syncFlags: {},
    };
  }
  const cmdSpec = resolveCommandSpec(argv[0]);
  const acc = foldTokens(argv, cmdSpec.verb, EMPTY_ACC);
  const positional = normalizeSubcommandPositionals(cmdSpec.verb, acc.positional);
  const wireArgs: Record<string, JsonValue | undefined> = { ...acc.wireArgs };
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
    syncFlags: acc.syncFlags,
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

function applyFormatFlag(val: string, syncFlags: AxisFlags): AxisFlags {
  if (val === "compact" || val === "json" || val === "human") return { ...syncFlags, format: val };
  return syncFlags;
}

function applyAxisFlag(name: string, val: string, syncFlags: AxisFlags): AxisFlags {
  if (name === "--format") return applyFormatFlag(val, syncFlags);
  if (name === "--since") return { ...syncFlags, since: val };
  if (name === "--have") return { ...syncFlags, have: val };
  if (name === "--repair") return { ...syncFlags, repair: val };
  if (name === "--fields") return { ...syncFlags, fields: val.split(",").filter((s) => s.length > 0) };
  if (name === "--budget") return { ...syncFlags, budget: Number.isFinite(Number(val)) ? Number(val) : undefined };
  if (name === "--after") return { ...syncFlags, after: val };
  if (name === "--if-state") return { ...syncFlags, ifState: val };
  return syncFlags;
}

function applyToken(verb: CapcliVerb, token: string, name: string, val: string, acc: ShellAcc): ShellAcc {
  if (!token.startsWith("--")) return { ...acc, positional: [...acc.positional, token] };
  const spec = findFlagSpec(verb, name);
  if (spec === undefined) {
    if (AXIS_FLAGS.includes(name)) {
      const extraHdr = name === "--format" ? { "x-capcli-explicit-format": "1" } : {};
      return {
        ...acc,
        passthrough: [...acc.passthrough, val.length > 0 ? `${name}=${val}` : name],
        syncFlags: applyAxisFlag(name, val, acc.syncFlags),
        headers: { ...acc.headers, ...extraHdr },
      };
    }
    throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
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
    syncFlags: acc.syncFlags,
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
