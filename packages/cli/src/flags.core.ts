import {
  CLI_COMMAND_SPECS,
  CLI_FLAG_SPECS,
  CapcliDomainError,
  type CapcliVerb,
  type CliFlagSpec,
  type OutputFormat,
  TRANSPORT_HEADERS,
  coerceCliFlagValue,
  createCapcliError,
  findCliFlagSpec,
  isOutputFormat,
  resolveCommandSpec,
} from "@capcli/protocol";
import { acceptedFlagsForVerbCore, suggestionSuffixCore } from "@capcli/surface";
import type { JsonObject, JsonValue } from "@dyffr/contracts";
import { validateShellArgsCore } from "./args.core";
import type { ExtractedShellArgs } from "./cli.types";
import {
  parseMcpHttpAddrCore,
  rejectBannedFlagsCore,
  scanOutputFormatCore,
  validateFlagValueCore,
  wantsVersionCore,
} from "./flag-values.core";

export { parseMcpHttpAddrCore, rejectBannedFlagsCore, scanOutputFormatCore, wantsVersionCore };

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

const STATE_DIR_SPEC: CliFlagSpec = Object.freeze({
  cliFlag: "--state-dir",
  wireKey: "state_dir",
  kind: "string",
  verbs: "universal",
  description: "state directory",
});

const contractError = (message: string, usage?: string): Error =>
  createCapcliError("E_CONTRACT_VIOLATION", message, "caller", undefined, undefined, usage);

const flagNameOf = (token: string): string => (token.includes("=") ? token.slice(0, token.indexOf("=")) : token);

function specFor(verb: CapcliVerb, name: string): CliFlagSpec | undefined {
  if (name === "--state-dir") return STATE_DIR_SPEC;
  const spec = findCliFlagSpec(verb, name);
  if (spec === undefined) return undefined;
  if (!acceptedFlagsForVerbCore(verb).includes(name)) return undefined;
  return name === "--repair" ? { ...spec, kind: "string" } : spec;
}

function throwUnknownFlag(verb: CapcliVerb, name: string): never {
  const usage = `capcli ${verb} --help`;
  const elsewhere = CLI_FLAG_SPECS.find((spec) => spec.cliFlag === name);
  if (elsewhere !== undefined) {
    const validOn = elsewhere.verbs === "universal" ? "other verbs (not this context)" : elsewhere.verbs.join(", ");
    throw contractError(`flag ${name} is invalid for ${verb}; valid on: ${validOn}`, usage);
  }
  throw contractError(`unknown flag ${name}${suggestionSuffixCore(name, acceptedFlagsForVerbCore(verb))}`, usage);
}

function readFlagValue(
  argv: readonly string[],
  idx: number,
  name: string,
  kind: CliFlagSpec["kind"],
): { readonly val: string; readonly step: number } {
  const token = argv[idx] ?? "";
  const eq = token.indexOf("=");
  if (eq !== -1) return { val: token.slice(eq + 1), step: 1 };
  const next = argv[idx + 1];
  if (kind === "boolean") {
    return next === "true" || next === "false" ? { val: next, step: 2 } : { val: "true", step: 1 };
  }
  if (next === undefined || next === "--" || next.startsWith("--"))
    throw createCapcliError(
      "E_NEEDS_INPUT",
      `flag ${name} requires a value; usage: ${name} <value> or ${name}=<value>`,
      "caller",
      undefined,
      undefined,
      `${name} <value>`,
    );
  return { val: next, step: 2 };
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
  const val = validateFlagValueCore(verb, spec, rawVal);
  const wireVal = coerceCliFlagValue(spec, val) ?? val;
  const passthrough =
    spec.headerKey !== undefined || spec.cliFlag === "--permit" || spec.cliFlag === "--state-dir"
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

function foldTokens(argv: readonly string[], verb: CapcliVerb): ShellAcc {
  let acc = EMPTY_ACC;
  for (let idx = 1; idx < argv.length; ) {
    const token = argv[idx];
    if (token === undefined) break;
    if (!acc.rawOnly && token === "--") {
      acc = { ...acc, rawOnly: true };
      idx += 1;
      continue;
    }
    if (acc.rawOnly || token === "-" || !token.startsWith("-") || /^-\d/.test(token)) {
      acc = { ...acc, positional: [...acc.positional, token] };
      idx += 1;
      continue;
    }
    if (token === "-h") {
      acc = applyToken(verb, "--help", "--help", "true", acc);
      idx += 1;
      continue;
    }
    if (!token.startsWith("--"))
      throw contractError(`unknown flag ${token}${suggestionSuffixCore(token, ["-h", "--help", "--version"])}`, `capcli ${verb} --help`);
    const name = flagNameOf(token);
    const spec = specFor(verb, name);
    if (spec === undefined) throwUnknownFlag(verb, name);
    const { val, step } = readFlagValue(argv, idx, name, spec.kind);
    acc = applyToken(verb, token, name, val, acc);
    idx += step;
  }
  return acc;
}

function normalizeSubcommandPositionals(verb: CapcliVerb, raw: readonly string[]): readonly string[] {
  const [p0, p1, ...rest] = raw;
  if (verb === "permit" && p0 === "secret" && (p1 === "set" || p1 === "reload")) return [`secret-${p1}`, ...rest];
  if (verb === "data" && p0 === "blob" && (p1 === "put" || p1 === "get")) return [`blob-${p1}`, ...rest];
  return raw;
}

const looksLikePayload = (value: string): boolean => value.startsWith("{") || value.startsWith("@") || value === "-";

function resolveEmitPositionals(positional: readonly string[], wire: JsonObject): readonly string[] {
  const targetFlag = typeof wire["target"] === "string" ? wire["target"] : undefined;
  if (targetFlag === undefined) return positional;
  const first = positional[0];
  if (first === undefined || looksLikePayload(first)) return positional;
  throw contractError(
    `conflicting emit target: positional ${JSON.stringify(first)} and --target ${JSON.stringify(targetFlag)}; supply only one`,
    "capcli emit <target> [payload-json]",
  );
}

function assertEmitArgs(positional: readonly string[], wire: JsonObject, lenient: boolean): void {
  const usage = "capcli emit <target> [payload-json]";
  if (positional.length > 2) throw contractError(`unexpected positional argument ${JSON.stringify(positional[2])} for emit`, usage);
  if (wire["target"] !== undefined && positional.length > 1)
    throw contractError(`unexpected positional argument ${JSON.stringify(positional[1])} for emit`, usage);
  const hasTarget =
    positional[0] !== undefined || wire["target"] !== undefined || wire["fixture"] !== undefined || wire["replay_dlq"] !== undefined;
  if (!hasTarget && !lenient)
    throw createCapcliError("E_NEEDS_INPUT", `missing <target>; usage: ${usage}`, "caller", undefined, undefined, usage);
}

export function extractCapcliShellArgsCore(
  argv: readonly string[],
  opts?: { readonly allowMissingRequired?: boolean },
): ExtractedShellArgs {
  rejectBannedFlagsCore(argv);
  const verbToken = argv[0];
  const cmdSpec = resolveCommandSpec(verbToken);
  if (cmdSpec === undefined) {
    const valid = CLI_COMMAND_SPECS.map((spec) => spec.verb);
    throw contractError(
      `unknown verb ${JSON.stringify(verbToken ?? "")}${suggestionSuffixCore(verbToken ?? "", valid)}; valid verbs: ${valid.join(", ")}`,
      "capcli --help",
    );
  }
  const acc = foldTokens(argv, cmdSpec.verb);
  const positional = resolveEmitPositionals(normalizeSubcommandPositionals(cmdSpec.verb, acc.positional), acc.wireArgs);
  const lenient = opts?.allowMissingRequired === true;
  try {
    validateShellArgsCore(cmdSpec.verb, positional, acc.wireArgs);
  } catch (err) {
    if (!lenient || !(err instanceof CapcliDomainError) || err.diagnostic.code !== "E_NEEDS_INPUT") throw err;
  }
  if (cmdSpec.verb === "emit") assertEmitArgs(positional, acc.wireArgs, lenient);
  const openKeys = cmdSpec.positionalKeys.filter((k) => acc.wireArgs[k] === undefined);
  const mapped = positional.slice(0, openKeys.length).map((value, idx) => [openKeys[idx] ?? "", value] as const);
  const wireArgs: Record<string, JsonValue> = { ...acc.wireArgs, ...Object.fromEntries(mapped) };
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
