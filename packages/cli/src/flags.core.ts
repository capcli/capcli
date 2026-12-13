import {
  AXIS_FLAGS,
  BANNED_FLAGS,
  CLI_COMMAND_SPECS,
  CLI_FLAG_SPECS,
  type CapcliVerb,
  type CliCommandSpec,
  type CliFlagSpec,
  type Principal,
  type RuntimeEnv,
  type ScaffoldTargetKind,
  type Taint,
  createCapcliError,
} from "@capcli/contracts";
import type { JsonSchemaObject, TransportCommandSpec } from "@dyffr/contracts";
import type { ExtractedShellArgs, ParsedCommand, VerbCommandOptions } from "./surface.types";

const ENVS: Readonly<Record<string, RuntimeEnv>> = { dev: "dev", sim: "sim", prod: "prod" };
const PRINCIPALS: Readonly<Record<string, Principal>> = { human: "human", agent: "agent", service: "service" };
const TAINTS: Readonly<Record<string, Taint>> = { clean: "clean", untrusted: "untrusted" };
const RESOLUTIONS: Readonly<Record<string, "ok" | "fail">> = { ok: "ok", fail: "fail" };
const TO_KINDS: Readonly<Record<string, ScaffoldTargetKind>> = { cell: "cell", scenario: "scenario", fixture: "fixture", mock: "mock" };

type RawOptionsMap = Readonly<Record<string, string | boolean | readonly string[] | number>>;

interface ShellAcc {
  readonly passthrough: readonly string[];
  readonly positional: readonly string[];
  readonly options: RawOptionsMap;
  readonly headers: Readonly<Record<string, string>>;
  readonly permitToken: string | undefined;
}

const EMPTY_ACC: ShellAcc = { passthrough: [], positional: [], options: {}, headers: {}, permitToken: undefined };

function schemaTypeOf(kind: CliFlagSpec["kind"]): string {
  if (kind === "boolean") return "boolean";
  if (kind === "number") return "number";
  return "string";
}

export function buildTransportCommandsCore(): readonly TransportCommandSpec[] {
  const universalProps: Record<string, JsonSchemaObject> = {};
  for (const spec of CLI_FLAG_SPECS) {
    if (spec.verbs === "universal") universalProps[spec.wireKey] = { type: schemaTypeOf(spec.kind), description: spec.description };
  }
  return CLI_COMMAND_SPECS.filter((c) => c.kind !== "lifecycle" && c.verb !== "mcp").map((cmd) => {
    const props: Record<string, JsonSchemaObject> = { ...universalProps };
    for (const k of cmd.positionalKeys) props[k] = { type: "string", description: `${cmd.verb} ${k}` };
    for (const f of CLI_FLAG_SPECS) {
      if (f.verbs !== "universal" && f.verbs.includes(cmd.verb)) {
        props[f.wireKey] = { type: schemaTypeOf(f.kind), description: f.description };
      }
    }
    const inputSchema: JsonSchemaObject = {
      type: "object",
      properties: props,
      required: cmd.requiredWireKeys,
      additionalProperties: false,
    };
    return { name: cmd.verb, kind: cmd.kind === "mutate" ? "mutate" : "query", description: cmd.description, inputSchema, requireOpId: false, argKeys: Object.keys(props) };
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

function readFlagValue(argv: readonly string[], idx: number, name: string, isBool: boolean): { readonly val: string; readonly step: number } {
  const token = argv[idx] ?? "";
  const eq = token.indexOf("=");
  if (eq !== -1) return { val: token.slice(eq + 1), step: 1 };
  if (isBool) return { val: "true", step: 1 };
  const next = argv[idx + 1];
  if (next === undefined) throw createCapcliError("E_NEEDS_INPUT", `flag ${name} requires a value`);
  return { val: next, step: 2 };
}

const rawStr = (m: RawOptionsMap, k: string): string | undefined => (typeof m[k] === "string" ? m[k] : undefined);
const rawBool = (m: RawOptionsMap, k: string): boolean | undefined => (typeof m[k] === "boolean" ? m[k] : undefined);
const rawNum = (m: RawOptionsMap, k: string): number | undefined => (typeof m[k] === "number" ? m[k] : undefined);
const rawList = (m: RawOptionsMap, k: string): readonly string[] | undefined => (Array.isArray(m[k]) ? m[k] : undefined);

function toVerbCommandOptions(m: RawOptionsMap): VerbCommandOptions {
  return {
    env: ENVS[rawStr(m, "env") ?? ""],
    ifState: rawStr(m, "ifState"),
    permit: rawStr(m, "permit"),
    scopeKey: rawStr(m, "scopeKey"),
    intent: rawStr(m, "intent"),
    corrId: rawStr(m, "corrId"),
    pick: rawStr(m, "pick"),
    out: rawStr(m, "out"),
    dryRun: rawBool(m, "dryRun"), confirm: rawBool(m, "confirm"), quiet: rawBool(m, "quiet"), noColor: rawBool(m, "noColor"), help: rawBool(m, "help"),
    sliceCell: rawStr(m, "sliceCell"),
    seed: rawBool(m, "seed"),
    mirror: rawStr(m, "mirror"),
    refreshSurface: rawBool(m, "refreshSurface"),
    fromCorr: rawStr(m, "fromCorr"),
    toKind: TO_KINDS[rawStr(m, "toKind") ?? ""],
    openapi: rawStr(m, "openapi"),
    ops: rawList(m, "ops"),
    fetchRemote: rawBool(m, "fetchRemote"),
    inferFromProbe: rawStr(m, "inferFromProbe"),
    attention: rawBool(m, "attention"), caps: rawBool(m, "caps"), drift: rawBool(m, "drift"), receipt: rawBool(m, "receipt"), watch: rawBool(m, "watch"),
    fast: rawBool(m, "fast"),
    contractsOnly: rawBool(m, "contractsOnly"),
    inferRights: rawBool(m, "inferRights"),
    noSurface: rawBool(m, "noSurface"),
    bundleOut: rawStr(m, "bundleOut"),
    stageOnly: rawBool(m, "stageOnly"),
    approveId: rawStr(m, "approveId"),
    rejectId: rawStr(m, "rejectId"),
    expectedEpoch: rawNum(m, "expectedEpoch"),
    dedupKey: rawStr(m, "dedupKey"),
    wait: rawBool(m, "wait"),
    replayDlq: rawStr(m, "replayDlq"),
    target: rawStr(m, "target"),
    principal: PRINCIPALS[rawStr(m, "principal") ?? ""],
    taint: TAINTS[rawStr(m, "taint") ?? ""],
    rights: rawList(m, "rights"),
    turnBudget: rawNum(m, "turnBudget"),
    webhookResource: rawStr(m, "webhookResource"),
    note: rawStr(m, "note"),
    mime: rawStr(m, "mime"),
    dropPoison: rawBool(m, "dropPoison"),
    resolution: RESOLUTIONS[rawStr(m, "resolution") ?? ""],
    payloadJson: rawStr(m, "payloadJson"),
    recovery: rawBool(m, "recovery"),
    webhookAddr: rawStr(m, "webhookAddr"),
    rpcAddr: rawStr(m, "rpcAddr"),
  };
}

function flagNameOf(token: string): string {
  return token.startsWith("--") && token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
}

export function extractCapcliShellArgsCore(argv: readonly string[]): ExtractedShellArgs {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    return { passthroughArgv: ["--help"], permitToken: undefined, headers: {}, verb: "status", positional: [], options: { help: true } };
  }
  const cmdSpec = resolveCommandSpec(argv[0]);
  const acc = foldTokens(argv, cmdSpec.verb, EMPTY_ACC);
  const positional = normalizeSubcommandPositionals(cmdSpec.verb, acc.positional);
  return {
    passthroughArgv: normalizePassthrough(cmdSpec, positional, acc.passthrough),
    permitToken: acc.permitToken,
    headers: acc.headers,
    verb: cmdSpec.verb,
    positional,
    options: toVerbCommandOptions(acc.options),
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
    if (AXIS_FLAGS.includes(name)) {
      return { ...acc, passthrough: [...acc.passthrough, val.length > 0 ? `${name}=${val}` : name] };
    }
    throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
  }
  const optVal = optionValue(spec, val);
  const nextOptions = spec.scaffoldKind !== undefined ? { ...acc.options, toKind: spec.scaffoldKind } : { ...acc.options, [spec.optionKey]: optVal };
  const nextPermit = spec.cliFlag === "--permit" ? val : acc.permitToken;
  const nextHeaders = spec.headerKey !== undefined ? { ...acc.headers, [spec.headerKey]: val } : acc.headers;
  const passthroughToken = spec.kind === "boolean" && !token.includes("=") ? `--${spec.wireKey}` : `--${spec.wireKey}=${val}`;
  const nextPass = spec.headerKey !== undefined || spec.cliFlag === "--permit" ? acc.passthrough : [...acc.passthrough, passthroughToken];
  return { passthrough: nextPass, positional: acc.positional, options: nextOptions, headers: nextHeaders, permitToken: nextPermit };
}

function optionValue(spec: CliFlagSpec, val: string): string | boolean | readonly string[] | number {
  if (spec.kind === "string_list") return val.split(",").filter((entry) => entry.length > 0);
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
  return [...commandArgs, ...flags];
}

export function parseVerbCommandCore(argv: readonly string[]): ParsedCommand {
  const extracted = extractCapcliShellArgsCore(argv);
  return { verb: extracted.verb, positional: extracted.positional, options: extracted.options };
}

function resolveCommandSpec(first: string | undefined): CliCommandSpec {
  const found = CLI_COMMAND_SPECS.find((c) => c.verb === first);
  if (found === undefined) throw createCapcliError("E_BANNED_FLAG", `unknown verb ${first ?? ""}`);
  return found;
}
