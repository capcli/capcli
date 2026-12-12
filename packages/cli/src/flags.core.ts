import { BANNED_FLAGS, type Principal, createCapcliError } from "@capcli/protocol";
import type { CapcliVerb, ExtractedShellArgs, ParsedCommand, ScaffoldTargetKind } from "./surface.types";

const VERBS: readonly CapcliVerb[] = [
  "init",
  "status",
  "inspect",
  "query",
  "emit",
  "verify",
  "apply",
  "permit",
  "data",
  "up",
  "down",
  "mcp",
];
const AXIS_FLAGS: readonly string[] = ["--since", "--have", "--repair", "--fields", "--budget", "--after", "--format", "--if-state"];
const HEADER_FLAGS: readonly string[] = [
  "--intent",
  "--corr",
  "--env",
  "--dry-run",
  "--confirm",
  "--pick",
  "--out",
  "--quiet",
  "--no-color",
];
const SCAFFOLD_TO_FLAGS: Readonly<Record<string, ScaffoldTargetKind>> = {
  "--to-cell": "cell",
  "--to-scenario": "scenario",
  "--to-fixture": "fixture",
  "--to-mock": "mock",
};
const BOOL_FLAGS: readonly string[] = [
  "--recovery",
  "--dry-run",
  "--confirm",
  "--quiet",
  "--no-color",
  "--help",
  "--seed",
  "--refresh-surface",
  "--fetch",
  "--attention",
  "--caps",
  "--drift",
  "--receipt",
  "--watch",
  "--fast",
  "--contracts-only",
  "--infer-rights",
  "--no-surface",
  "--stage",
  "--wait",
  "--drop-poison",
  "--to-cell",
  "--to-scenario",
  "--to-fixture",
  "--to-mock",
];
const OPTION_FLAG_MAP: Readonly<Record<string, string>> = {
  "--env": "env",
  "--intent": "intent",
  "--corr": "corrId",
  "--pick": "pick",
  "--out": "out",
  "--dry-run": "dryRun",
  "--confirm": "confirm",
  "--quiet": "quiet",
  "--no-color": "noColor",
  "--help": "help",
  "--recovery": "recovery",
  "--webhook-addr": "webhookAddr",
  "--rpc-addr": "rpcAddr",
  "--slice": "sliceCell",
  "--seed": "seed",
  "--mirror": "mirror",
  "--refresh-surface": "refreshSurface",
  "--from-corr": "fromCorr",
  "--openapi": "openapi",
  "--fetch": "fetchRemote",
  "--attention": "attention",
  "--caps": "caps",
  "--drift": "drift",
  "--receipt": "receipt",
  "--watch": "watch",
  "--fast": "fast",
  "--contracts-only": "contractsOnly",
  "--infer-rights": "inferRights",
  "--no-surface": "noSurface",
  "--bundle-out": "bundleOut",
  "--stage": "stageOnly",
  "--approve": "approveId",
  "--reject": "rejectId",
  "--expected-epoch": "expectedEpoch",
  "--dedup-key": "dedupKey",
  "--wait": "wait",
  "--replay-dlq": "replayDlq",
  "--target": "target",
  "--principal": "principal",
  "--taint": "taint",
  "--budget": "turnBudget",
  "--webhook-resource": "webhookResource",
  "--note": "note",
  "--mime": "mime",
  "--drop-poison": "dropPoison",
  "--resolution": "resolution",
  "--payload-json": "payloadJson",
  "--ops": "ops",
  "--rights": "rights",
  "--infer-from-probe": "inferFromProbe",
};
const POSITIONAL_KEYS: Readonly<Record<CapcliVerb, readonly [string, string]>> = {
  init: ["target", "arg"],
  status: ["target", "arg"],
  inspect: ["target", "arg"],
  query: ["view", "params"],
  emit: ["target", "payload"],
  verify: ["target", "arg"],
  apply: ["target", "arg"],
  permit: ["sub", "arg"],
  data: ["sub", "arg"],
  up: ["target", "arg"],
  down: ["target", "arg"],
  mcp: ["target", "arg"],
};
interface ShellAcc {
  readonly passthrough: readonly string[];
  readonly positional: readonly string[];
  readonly options: Readonly<Record<string, string | boolean | readonly string[] | number>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly permitToken: string | undefined;
}
const EMPTY_ACC: ShellAcc = { passthrough: [], positional: [], options: {}, headers: {}, permitToken: undefined };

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

function readFlagValue(argv: readonly string[], idx: number, name: string): { readonly val: string; readonly step: number } {
  const token = argv[idx] ?? "";
  const eq = token.indexOf("=");
  if (eq !== -1) return { val: token.slice(eq + 1), step: 1 };
  if (BOOL_FLAGS.includes(name)) return { val: "true", step: 1 };
  const next = argv[idx + 1];
  if (next === undefined) throw createCapcliError("E_NEEDS_INPUT", `flag ${name} requires a value`);
  return { val: next, step: 2 };
}

function flagNameOf(token: string): string {
  return token.startsWith("--") && token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
}

export function extractCapcliShellArgsCore(argv: readonly string[]): ExtractedShellArgs {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    return { passthroughArgv: ["--help"], permitToken: undefined, headers: {}, verb: "status", positional: [], options: { help: true } };
  }
  const verb = resolveVerb(argv[0]);
  const acc = foldTokens(argv, verb, EMPTY_ACC);
  const positional = normalizeSubcommandPositionals(verb, acc.positional);
  return {
    passthroughArgv: normalizePassthrough(verb, positional, acc.passthrough),
    permitToken: acc.permitToken,
    headers: acc.headers,
    verb,
    positional,
    options: acc.options,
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
    const { val, step } = token.startsWith("--") ? readFlagValue(argv, idx, name) : { val: "", step: 1 };
    acc = applyToken(verb, token, name, val, acc);
    idx += step;
  }
  return acc;
}

function applyToken(verb: CapcliVerb, token: string, name: string, val: string, acc: ShellAcc): ShellAcc {
  if (!token.startsWith("--")) return { ...acc, positional: [...acc.positional, token] };
  if (name === "--permit") return { ...acc, permitToken: val, options: { ...acc.options, permit: val } };
  if (name === "--scope-key") {
    return { ...acc, options: { ...acc.options, scopeKey: val }, headers: { ...acc.headers, "x-capcli-scope": val } };
  }
  if (verb === "permit" && name === "--budget") {
    const parsed = Number(val);
    return {
      ...acc,
      passthrough: [...acc.passthrough, `--turn_budget=${val}`],
      options: { ...acc.options, turnBudget: Number.isFinite(parsed) ? parsed : 100 },
    };
  }
  if (AXIS_FLAGS.includes(name)) {
    return { ...acc, passthrough: [...acc.passthrough, val.length > 0 ? `${name}=${val}` : name] };
  }
  if (!HEADER_FLAGS.includes(name) && SCAFFOLD_TO_FLAGS[name] === undefined && OPTION_FLAG_MAP[name] === undefined) {
    throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
  }
  return applyFlagTail(name, token, val, applyVerbFlag(name, val, acc));
}

function applyFlagTail(name: string, token: string, val: string, updated: ShellAcc): ShellAcc {
  if (HEADER_FLAGS.includes(name)) {
    const value = BOOL_FLAGS.includes(name) && val.length === 0 ? "true" : val;
    return { ...updated, headers: { ...updated.headers, [`x-capcli-${name.slice(2).replaceAll("-", "_")}`]: value } };
  }
  const passthroughToken = BOOL_FLAGS.includes(name) && !token.includes("=") ? name : `${name}=${val}`;
  return { ...updated, passthrough: [...updated.passthrough, passthroughToken] };
}

function applyVerbFlag(name: string, val: string, acc: ShellAcc): ShellAcc {
  const scaffoldKind = SCAFFOLD_TO_FLAGS[name];
  if (scaffoldKind !== undefined) return { ...acc, options: { ...acc.options, toKind: scaffoldKind } };
  const optionKey = OPTION_FLAG_MAP[name];
  if (optionKey === undefined) return acc;
  const value = optionValue(optionKey, val, name);
  return { ...acc, options: { ...acc.options, [optionKey]: value } };
}

function optionValue(optionKey: string, val: string, name: string): string | boolean | readonly string[] | number {
  if (optionKey === "ops" || optionKey === "rights") return val.split(",").filter((entry) => entry.length > 0);
  if (BOOL_FLAGS.includes(name)) return val !== "false";
  if (optionKey === "expectedEpoch" || optionKey === "turnBudget") {
    const parsed = Number(val);
    return Number.isFinite(parsed) ? parsed : val;
  }
  return val;
}

function normalizePassthrough(verb: CapcliVerb, positional: readonly string[], axisFlags: readonly string[]): readonly string[] {
  if (positional.length > 2) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `unexpected positional argument ${positional[2]}`);
  }
  const keys = POSITIONAL_KEYS[verb];
  const commandArgs = positional.map((value, position) => `--${position === 0 ? keys[0] : keys[1]}=${value}`);
  return [...commandArgs, ...axisFlags];
}

export function parseVerbCommandCore(argv: readonly string[]): ParsedCommand {
  const extracted = extractCapcliShellArgsCore(argv);
  return { verb: extracted.verb, positional: extracted.positional, options: extracted.options };
}

function resolveVerb(first: string | undefined): CapcliVerb {
  const found = VERBS.find((v) => v === first);
  if (found === undefined) throw createCapcliError("E_BANNED_FLAG", `unknown verb ${first ?? ""}`);
  return found;
}
