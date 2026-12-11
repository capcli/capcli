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
    if (BANNED_FLAGS.includes(token as (typeof BANNED_FLAGS)[number])) {
      throw new FlagRejection(`banned flag ${token}`);
    }
  }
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

const AXIS_FLAGS: ReadonlySet<string> = new Set([
  "--since",
  "--have",
  "--repair",
  "--fields",
  "--budget",
  "--after",
  "--format",
  "--if-state",
]);

const HEADER_FLAGS: ReadonlySet<string> = new Set(["--intent", "--corr", "--env", "--dry-run", "--confirm"]);

const BOOL_FLAGS: ReadonlySet<string> = new Set(["--dry-run", "--confirm", "--quiet", "--no-color", "--help"]);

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

interface MutableShell {
  readonly passthrough: string[];
  readonly positional: string[];
  readonly options: Record<string, string | boolean | readonly string[] | number | undefined>;
  readonly headers: Record<string, string>;
  permitToken: string | undefined;
}

interface FlagValue {
  readonly val: string;
  readonly step: number;
}

function readFlagValue(rest: readonly string[], idx: number): FlagValue {
  const token = rest[idx] ?? "";
  const eq = token.indexOf("=");
  if (eq !== -1) return { val: token.slice(eq + 1), step: 1 };
  const next = rest[idx + 1];
  if (next === undefined || next.startsWith("--")) return { val: "", step: 1 };
  return { val: next, step: 2 };
}

function pushListOption(sink: MutableShell, key: string, val: string): void {
  sink.options[key] = val.split(",").filter((entry) => entry.length > 0);
}

function pushScalarOption(sink: MutableShell, key: string, val: string): void {
  sink.options[key] = key === "expectedEpoch" || key === "turnBudget" ? Number(val) : val;
}

function consumeAxisFlag(rest: readonly string[], idx: number, sink: MutableShell): number {
  const name = (rest[idx] ?? "").split("=")[0] ?? "";
  const { val, step } = readFlagValue(rest, idx);
  sink.passthrough.push(val.length > 0 ? `${name}=${val}` : name);
  return step;
}

function consumeHeaderFlag(rest: readonly string[], idx: number, sink: MutableShell): number {
  const name = (rest[idx] ?? "").split("=")[0] ?? "";
  const isBool = BOOL_FLAGS.has(name);
  const { val, step } = readFlagValue(rest, idx);
  const headerName = headerNameOf(name);
  sink.headers[headerName] = isBool ? (val.length > 0 ? val : "true") : val;
  return step;
}

function headerNameOf(flag: string): string {
  const suffix = flag.slice(2);
  const normalized = suffix.replaceAll("-", "_");
  return `x-capcli-${normalized}`;
}

function consumeVerbFlag(rest: readonly string[], idx: number, sink: MutableShell): number {
  const name = (rest[idx] ?? "").split("=")[0] ?? "";
  const isBool = BOOL_FLAGS.has(name);
  const { val, step } = readFlagValue(rest, idx);
  const optionKey = OPTION_FLAG_MAP[name];
  if (optionKey === undefined) return 1;
  if (optionKey === "ops" || optionKey === "rights") pushListOption(sink, optionKey, val);
  else if (isBool) sink.options[optionKey] = true;
  else pushScalarOption(sink, optionKey, val);
  return step;
}

export function extractCapcliShellArgsCore(argv: readonly string[]): {
  readonly passthroughArgv: readonly string[];
  readonly permitToken?: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly verb: CapcliVerb;
  readonly positional: readonly string[];
  readonly options: VerbCommandOptions;
} {
  const sink: MutableShell = { passthrough: [], positional: [], options: {}, headers: {}, permitToken: undefined };
  const verb = resolveVerb(argv[0]);
  for (let idx = 1; idx < argv.length; ) {
    const token = argv[idx];
    if (token === undefined) break;
    if (!token.startsWith("--")) {
      sink.positional.push(token);
      idx += 1;
      continue;
    }
    const name = token.split("=")[0] ?? "";
    if (name === "--permit") {
      const { val, step } = readFlagValue(argv, idx);
      sink.permitToken = val;
      sink.options["permit"] = val;
      idx += step;
      continue;
    }
    if (name === "--scope-key") {
      const { val, step } = readFlagValue(argv, idx);
      sink.options["scopeKey"] = val;
      sink.headers["x-capcli-scope"] = val;
      idx += step;
      continue;
    }
    if (AXIS_FLAGS.has(name)) {
      idx += consumeAxisFlag(argv, idx, sink);
      continue;
    }
    if (HEADER_FLAGS.has(name)) {
      idx += consumeHeaderFlag(argv, idx, sink);
      continue;
    }
    idx += consumeVerbFlag(argv, idx, sink);
  }
  return {
    passthroughArgv: normalizePassthrough(verb, sink.positional, sink.passthrough),
    permitToken: sink.permitToken,
    headers: sink.headers,
    verb,
    positional: sink.positional,
    options: { ...sink.options } as VerbCommandOptions,
  };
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
