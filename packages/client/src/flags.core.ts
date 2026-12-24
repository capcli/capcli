import {
  CLI_COMMAND_SPECS,
  CLI_FLAG_SPECS,
  CapcliDomainError,
  type CapcliVerb,
  type CliFlagSpec,
  DiagCode,
  type OutputFormat,
  TRANSPORT_HEADERS,
  acceptedFlagsForVerb,
  coerceCliFlagValue,
  createCapcliError,
  findCliFlagSpec,
  flagNameOfCore,
  fromEntries,
  isOutputFormat,
  readArgvFlagValueCore,
  rejectBannedFlags,
  resolveCommandSpec,
  resolveEmitPositionals,
  shortFlagHintCore,
  suggestionSuffix,
  validateUpTls,
  validateVerbArgs,
} from "@capcli/protocol";
import type { JsonObject, JsonValue } from "@dyffr/contracts";
import { normalizeFlagValue } from "./flag-values.core.js";
import type { ExtractedShellArgs } from "./shell.types.js";

interface ShellAcc {
  readonly passthrough: readonly string[];
  readonly positional: readonly string[];
  readonly wireArgs: JsonObject;
  readonly format: OutputFormat | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly permitToken: string | undefined;
  readonly rawOnly: boolean;
  readonly seen: readonly string[];
}

const EMPTY_ACC: ShellAcc = {
  passthrough: [],
  positional: [],
  wireArgs: {},
  format: undefined,
  headers: {},
  permitToken: undefined,
  rawOnly: false,
  seen: [],
};

const contractError = (message: string, usage?: string): Error =>
  createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: message, culprit: "caller", nextCommand: usage });

const specFor = findCliFlagSpec;

function throwUnknownFlag(verb: CapcliVerb, name: string): never {
  const usage = `capcli ${verb} --help`;
  const elsewhere = CLI_FLAG_SPECS.find((spec) => spec.cliFlag === name);
  if (elsewhere !== undefined) {
    const validOn = elsewhere.verbs === "universal" ? (elsewhere.universalVerbs?.join(", ") ?? "all verbs") : elsewhere.verbs.join(", ");
    throw contractError(`flag ${name} is invalid for ${verb}; valid on: ${validOn}`, usage);
  }
  throw contractError(`unknown flag ${name}${suggestionSuffix(name, [...acceptedFlagsForVerb(verb), "--version"])}`, usage);
}

const nextHeadersForFlag = (
  headers: Readonly<Record<string, string>>,
  spec: CliFlagSpec,
  val: string,
): Readonly<Record<string, string>> => {
  if (spec.cliFlag === "--format") return { ...headers, [TRANSPORT_HEADERS.EXPLICIT_FORMAT]: "1" };
  return spec.headerKey !== undefined ? { ...headers, [spec.headerKey]: val } : headers;
};

function applyToken(verb: CapcliVerb, token: string, name: string, rawVal: string, acc: ShellAcc): ShellAcc {
  if (!token.startsWith("--")) return { ...acc, positional: [...acc.positional, token] };
  const spec = specFor(verb, name);
  if (spec === undefined) throwUnknownFlag(verb, name);
  if (acc.seen.includes(name)) throw contractError(`repeated flag ${name}; supply it once`, `capcli ${verb} --help`);
  const val = normalizeFlagValue(verb, spec, rawVal);
  const wireVal = coerceCliFlagValue(spec, val) ?? val;
  const passthrough =
    spec.headerKey !== undefined || spec.cliFlag === "--permit" || spec.cliOnly === true
      ? acc.passthrough
      : [...acc.passthrough, `--${spec.wireKey}=${val}`];
  return {
    passthrough,
    positional: acc.positional,
    wireArgs: { ...acc.wireArgs, [spec.wireKey]: wireVal },
    format: spec.cliFlag === "--format" && isOutputFormat(val) ? val : acc.format,
    headers: nextHeadersForFlag(acc.headers, spec, val),
    permitToken: spec.cliFlag === "--permit" ? val : acc.permitToken,
    rawOnly: acc.rawOnly,
    seen: [...acc.seen, name],
  };
}

const isPositionalToken = (acc: ShellAcc, token: string): boolean =>
  acc.rawOnly || token === "-" || !token.startsWith("-") || /^-\d/.test(token);

function foldFlagToken(argv: readonly string[], idx: number, verb: CapcliVerb, acc: ShellAcc): readonly [ShellAcc, number] {
  const token = argv[idx] ?? "";
  if (token === "-h") return [applyToken(verb, "--help", "--help", "true", acc), 1];
  if (!token.startsWith("--"))
    throw contractError(
      `unknown flag ${token}${shortFlagHintCore(token) || suggestionSuffix(token, ["--help", "--version"])}`,
      `capcli ${verb} --help`,
    );
  const name = flagNameOfCore(token);
  const spec = specFor(verb, name);
  if (spec === undefined) throwUnknownFlag(verb, name);
  const { val, step } = readArgvFlagValueCore(argv, idx, name, spec.kind === "boolean" ? "boolean" : "value", "verb");
  return [applyToken(verb, token, name, val, acc), step];
}

function foldTokens(argv: readonly string[], verb: CapcliVerb): ShellAcc {
  let acc = EMPTY_ACC;
  for (let idx = 1; idx < argv.length; ) {
    const token = argv[idx];
    if (token === undefined) break;
    if (!acc.rawOnly && token === "--") {
      acc = { ...acc, rawOnly: true };
      idx += 1;
    } else if (isPositionalToken(acc, token)) {
      acc = { ...acc, positional: [...acc.positional, token] };
      idx += 1;
    } else {
      const [nextAcc, step] = foldFlagToken(argv, idx, verb, acc);
      acc = nextAcc;
      idx += step;
    }
  }
  return acc;
}

function normalizeSubcommandPositionals(verb: CapcliVerb, raw: readonly string[]): readonly string[] {
  const [p0, p1, ...rest] = raw;
  if (verb === "permit" && p0 === "secret" && (p1 === "set" || p1 === "reload")) return [`secret-${p1}`, ...rest];
  if (verb === "data" && p0 === "blob" && (p1 === "put" || p1 === "get")) return [`blob-${p1}`, ...rest];
  return raw;
}

function resolveShellVerb(verbToken: string | undefined) {
  const cmdSpec = resolveCommandSpec(verbToken);
  if (cmdSpec !== undefined) return cmdSpec;
  const valid = CLI_COMMAND_SPECS.map((spec) => spec.verb);
  if (verbToken === undefined || verbToken.length === 0)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `missing <verb>; usage: capcli <verb> [args] [flags]; valid verbs: ${valid.join(", ")}`,
      culprit: "caller",
      nextCommand: "capcli --help",
    });
  if (verbToken.startsWith("-"))
    throw contractError(
      `unknown flag ${verbToken}${shortFlagHintCore(verbToken) || suggestionSuffix(verbToken, ["--help", "--version", "--format", "--state-dir"])}`,
      "capcli --help",
    );
  throw contractError(
    `unknown verb ${JSON.stringify(verbToken)}${suggestionSuffix(verbToken, valid)}; valid verbs: ${valid.join(", ")}`,
    "capcli --help",
  );
}

export function extractCapcliShellArgs(argv: readonly string[], opts?: { readonly allowMissingRequired?: boolean }): ExtractedShellArgs {
  rejectBannedFlags(argv);
  const cmdSpec = resolveShellVerb(argv[0]);
  const acc = foldTokens(argv, cmdSpec.verb);
  if (cmdSpec.verb === "up") validateUpTls(acc.wireArgs);
  const positional = resolveEmitPositionals(normalizeSubcommandPositionals(cmdSpec.verb, acc.positional), acc.wireArgs);
  const lenient = opts?.allowMissingRequired === true;
  try {
    validateVerbArgs(cmdSpec.verb, positional, acc.wireArgs);
  } catch (err) {
    if (!lenient || !(err instanceof CapcliDomainError) || err.diagnostic.code !== DiagCode.E_NEEDS_INPUT) throw err;
  }
  const openKeys = cmdSpec.positionalKeys.filter((k) => acc.wireArgs[k] === undefined);
  const mapped = positional.slice(0, openKeys.length).map((value, idx) => [openKeys[idx] ?? "", value] as const);
  const wireArgs: Record<string, JsonValue> = { ...acc.wireArgs, ...fromEntries(mapped) };
  return {
    passthroughArgv: [cmdSpec.verb, ...mapped.map(([k, v]) => `--${k}=${v}`), ...acc.passthrough],
    permitToken: acc.permitToken,
    headers: acc.headers,
    verb: cmdSpec.verb,
    positional,
    wireArgs,
    format: acc.format,
  };
}
