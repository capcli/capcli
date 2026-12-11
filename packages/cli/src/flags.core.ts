import { BANNED_FLAGS, type Principal } from "@capcli/protocol";
import type { CapcliVerb, ParsedCommand, VerbCommandOptions } from "./surface.types";

export class FlagRejection extends Error {
  public readonly code: string;

  public constructor(message: string) {
    super(message);
    this.code = "E_BANNED_FLAG";
  }
}

export function rejectBannedFlagsCore(argv: readonly string[]): void {
  for (const token of argv) {
    if (isBannedFlag(token)) throw new FlagRejection(`banned flag ${token}`);
  }
}

function isBannedFlag(token: string): boolean {
  for (const banned of BANNED_FLAGS) {
    if (banned === token) return true;
  }
  return false;
}

export function resolveEffectiveTtyCore(
  isTty: boolean,
  principal: Principal,
  envVars: Readonly<Record<string, string | undefined>>,
): boolean {
  if (principal === "service") return false;
  const noColor = envVars["NO_COLOR"] !== undefined && envVars["NO_COLOR"] !== "";
  const dumbTerm = envVars["TERM"] === "dumb";
  return isTty && !noColor && !dumbTerm;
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

const BOOL_FLAGS: readonly string[] = ["--dry-run", "--confirm", "--quiet", "--no-color", "--help"];

const OPTION_FLAG_MAP: Readonly<Record<string, string>> = {
  "--slice-cell": "sliceCell",
  "--seed": "seed",
  "--mirror": "mirror",
  "--refresh-surface": "refreshSurface",
  "--from-corr": "fromCorr",
  "--to-kind": "toKind",
  "--openapi": "openapi",
  "--fetch-remote": "fetchRemote",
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
  "--stage-only": "stageOnly",
  "--approve-id": "approveId",
  "--reject-id": "rejectId",
  "--expected-epoch": "expectedEpoch",
  "--dedup-key": "dedupKey",
  "--wait": "wait",
  "--replay-dlq": "replayDlq",
  "--target": "target",
  "--principal": "principal",
  "--taint": "taint",
  "--turn-budget": "turnBudget",
  "--webhook-resource": "webhookResource",
  "--note": "note",
  "--mime": "mime",
  "--drop-poison": "dropPoison",
  "--resolution": "resolution",
  "--payload-json": "payloadJson",
  "--ops": "ops",
  "--rights": "rights",
};

export interface ExtractedShellArgs {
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

function readFlagValue(argv: readonly string[], idx: number): { readonly val: string; readonly step: number } {
  const token = argv[idx] ?? "";
  const eq = token.indexOf("=");
  if (eq !== -1) return { val: token.slice(eq + 1), step: 1 };
  const next = argv[idx + 1];
  if (next === undefined || next.startsWith("--")) return { val: "", step: 1 };
  return { val: next, step: 2 };
}

function headerNameOf(flag: string): string {
  const suffix = flag.slice(2);
  return `x-capcli-${suffix.replaceAll("-", "_")}`;
}

function flagNameOf(token: string): string {
  const eq = token.indexOf("=");
  return eq === -1 ? token : token.slice(0, eq);
}

export function extractCapcliShellArgsCore(argv: readonly string[]): ExtractedShellArgs {
  const verb = resolveVerb(argv[0]);
  const acc = foldTokens(argv, verb, EMPTY_ACC);
  return {
    passthroughArgv: normalizePassthrough(verb, acc.positional, acc.passthrough),
    permitToken: acc.permitToken,
    headers: acc.headers,
    verb,
    positional: acc.positional,
    options: filterUndefinedOptions(acc.options),
  };
}

function foldTokens(argv: readonly string[], verb: CapcliVerb, initial: ShellAcc): ShellAcc {
  let acc = initial;
  for (let idx = 1; idx < argv.length; ) {
    const token = argv[idx];
    if (token === undefined) break;
    const { val, step } = readFlagValue(argv, idx);
    acc = applyToken(token, flagNameOf(token), val, acc, verb);
    idx += step;
  }
  return acc;
}

function applyToken(token: string, name: string, val: string, acc: ShellAcc, verb: CapcliVerb): ShellAcc {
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
  if (AXIS_FLAGS.includes(name)) {
    return { ...acc, passthrough: [...acc.passthrough, val.length > 0 ? `${name}=${val}` : name] };
  }
  if (HEADER_FLAGS.includes(name)) {
    const value = BOOL_FLAGS.includes(name) && val.length === 0 ? "true" : val;
    return { ...acc, headers: { ...acc.headers, [headerNameOf(name)]: value } };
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
  if (BOOL_FLAGS.includes(name)) return true;
  if (optionKey === "expectedEpoch" || optionKey === "turnBudget") {
    const parsed = Number(val);
    return Number.isFinite(parsed) ? parsed : val;
  }
  return val;
}

function filterUndefinedOptions(raw: Readonly<Record<string, string | boolean | readonly string[] | number>>): VerbCommandOptions {
  const out: Record<string, string | boolean | readonly string[] | number> = {};
  for (const [key, value] of Object.entries(raw)) {
    out[key] = value;
  }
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
  if (found === undefined) throw new FlagRejection(`unknown verb ${first ?? ""}`);
  return found;
}
