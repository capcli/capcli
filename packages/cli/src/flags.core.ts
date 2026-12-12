import { BANNED_FLAGS, type Principal, createCapcliError } from "@capcli/protocol";
import type { CapcliVerb, ParsedCommand, VerbCommandOptions } from "./surface.types";

export function rejectBannedFlagsCore(argv: readonly string[]): void {
  for (const token of argv) {
    if (BANNED_FLAGS.some((banned) => banned === token)) throw createCapcliError("E_BANNED_FLAG", `banned flag ${token}`);
  }
}

function isAgentHarnessVar(key: string, val: string | undefined): boolean {
  return val !== undefined && val !== "" && (key.startsWith("CLAUDE_CODE_") || key.startsWith("CODEX_") || key === "CURSOR_AGENT");
}

function hasAgentHarnessEnv(envVars: Readonly<Record<string, string | undefined>>): boolean {
  return Object.keys(envVars).some((key) => isAgentHarnessVar(key, envVars[key]));
}

export function resolveEffectiveTtyCore(
  isTty: boolean,
  principal: Principal,
  envVars: Readonly<Record<string, string | undefined>>,
): boolean {
  if (principal !== "human" || (envVars["CI"] !== undefined && envVars["CI"] !== "")) return false;
  const noColor = envVars["NO_COLOR"] !== undefined && envVars["NO_COLOR"] !== "";
  const dumbTerm = envVars["TERM"] === "dumb";
  return isTty && !noColor && !dumbTerm && !hasAgentHarnessEnv(envVars);
}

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

const HEADER_FLAGS: readonly string[] = ["--intent", "--corr", "--env", "--dry-run", "--confirm"];

const BOOL_FLAGS: readonly string[] = [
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
];

const OPTION_FLAG_MAP: Readonly<Record<string, string>> = {
  "--slice": "sliceCell",
  "--seed": "seed",
  "--mirror": "mirror",
  "--refresh-surface": "refreshSurface",
  "--from-corr": "fromCorr",
  "--to-kind": "toKind",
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
};

interface ExtractedShellArgs {
  readonly passthroughArgv: readonly string[];
  readonly permitToken?: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly verb: CapcliVerb;
  readonly positional: readonly string[];
  readonly options: VerbCommandOptions;
}

interface ShellAcc {
  readonly passthrough: readonly string[];
  readonly positional: readonly string[];
  readonly options: Readonly<Record<string, string | boolean | readonly string[] | number>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly permitToken: string | undefined;
}

const EMPTY_ACC: ShellAcc = { passthrough: [], positional: [], options: {}, headers: {}, permitToken: undefined };

function readFlagValue(argv: readonly string[], idx: number, name: string): { readonly val: string; readonly step: number } {
  const token = argv[idx] ?? "";
  const eq = token.indexOf("=");
  if (eq !== -1) return { val: token.slice(eq + 1), step: 1 };
  if (BOOL_FLAGS.includes(name)) return { val: "true", step: 1 };
  const next = argv[idx + 1];
  if (next === undefined || next.startsWith("--")) return { val: "", step: 1 };
  return { val: next, step: 2 };
}

function flagNameOf(token: string): string {
  const eq = token.indexOf("=");
  return eq === -1 ? token : token.slice(0, eq);
}

export function extractCapcliShellArgsCore(argv: readonly string[]): ExtractedShellArgs {
  const verb = resolveVerb(argv[0]);
  const acc = foldTokens(argv, verb, EMPTY_ACC);
  const positional = normalizeSubcommandPositionals(verb, acc.positional);
  return {
    passthroughArgv: normalizePassthrough(verb, positional, acc.passthrough),
    permitToken: acc.permitToken,
    headers: acc.headers,
    verb,
    positional,
    options: filterUndefinedOptions(acc.options),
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
  if (!token.startsWith("--")) {
    return { ...acc, positional: [...acc.positional, token] };
  }
  if (name === "--permit") {
    return { ...acc, permitToken: val, options: { ...acc.options, permit: val } };
  }
  if (name === "--scope-key") {
    return {
      ...acc,
      options: { ...acc.options, scopeKey: val },
      headers: { ...acc.headers, "x-capcli-scope": val },
    };
  }
  if (AXIS_FLAGS.includes(name) && !(verb === "permit" && name === "--budget")) {
    return { ...acc, passthrough: [...acc.passthrough, val.length > 0 ? `${name}=${val}` : name] };
  }
  if (HEADER_FLAGS.includes(name)) {
    const value = BOOL_FLAGS.includes(name) && val.length === 0 ? "true" : val;
    return { ...acc, headers: { ...acc.headers, [`x-capcli-${name.slice(2).replaceAll("-", "_")}`]: value } };
  }
  return applyVerbFlag(name, val, acc);
}

function applyVerbFlag(name: string, val: string, acc: ShellAcc): ShellAcc {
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

function filterUndefinedOptions(raw: Readonly<Record<string, string | boolean | readonly string[] | number>>): VerbCommandOptions {
  const out: Record<string, string | boolean | readonly string[] | number> = {};
  for (const [key, value] of Object.entries(raw)) out[key] = value;
  return out;
}

function normalizePassthrough(verb: CapcliVerb, positional: readonly string[], axisFlags: readonly string[]): readonly string[] {
  const commandArgs = positional.map((value, position) => `--${positionalKey(verb, position)}=${value}`);
  return [...commandArgs, ...axisFlags];
}

function positionalKey(verb: CapcliVerb, position: number): string {
  if (verb === "emit") return position === 0 ? "target" : "payload";
  if (verb === "query") return "view";
  if (verb === "inspect") return "target";
  if (verb === "permit") return position === 0 ? "sub" : "arg";
  if (verb === "data") return position === 0 ? "sub" : "arg";
  return "target";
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
