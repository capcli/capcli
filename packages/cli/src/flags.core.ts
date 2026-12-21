import {
  ALL_DYFFR_FLAGS,
  BANNED_FLAGS,
  CLI_COMMAND_SPECS,
  type CapcliVerb,
  type OutputFormat,
  TRANSPORT_HEADERS,
  VIEW_SYNC_FLAGS,
  coerceCliFlagValue,
  createCapcliError,
  findCliFlagSpec,
  isOutputFormat,
  parseBindAddrCore,
  resolveCommandSpec,
} from "@capcli/protocol";
import type { JsonObject, JsonValue } from "@dyffr/contracts";
import type { McpHttpOptions } from "@dyffr/mcp";
import type { ExtractedShellArgs } from "./cli.types";

interface ShellAcc {
  readonly passthrough: readonly string[];
  readonly positional: readonly string[];
  readonly wireArgs: JsonObject;
  readonly format: OutputFormat | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly permitToken: string | undefined;
  readonly rawOnly: boolean;
}

const EMPTY_ACC: ShellAcc = {
  passthrough: [],
  positional: [],
  wireArgs: {},
  format: undefined,
  headers: {},
  permitToken: undefined,
  rawOnly: false,
};

const flagNameOf = (token: string): string => (token.startsWith("--") && token.includes("=") ? token.slice(0, token.indexOf("=")) : token);

const beforeDashDash = (argv: readonly string[]): readonly string[] => {
  const end = argv.indexOf("--");
  return end === -1 ? argv : argv.slice(0, end);
};

export function scanOutputFormatCore(argv: readonly string[]): OutputFormat | undefined {
  let format: OutputFormat | undefined;
  const scanned = beforeDashDash(argv);
  for (let idx = 0; idx < scanned.length; idx++) {
    const token = scanned[idx] ?? "";
    let raw: string | undefined;
    if (token === "--format") raw = scanned[idx + 1];
    else if (token.startsWith("--format=")) raw = token.slice("--format=".length);
    if (raw !== undefined) format = isOutputFormat(raw) ? raw : undefined;
  }
  return format;
}

export const wantsVersionCore = (argv: readonly string[]): boolean =>
  beforeDashDash(argv).some((token) => token === "--version" || token === "-V");

export function rejectBannedFlagsCore(argv: readonly string[]): void {
  const hit = beforeDashDash(argv).find((t) => BANNED_FLAGS.includes(flagNameOf(t)));
  if (hit !== undefined) throw createCapcliError("E_BANNED_FLAG", `banned flag ${hit}`);
}

export function parseMcpHttpAddrCore(rawAddr: string): McpHttpOptions {
  try {
    const parsed = parseBindAddrCore(rawAddr);
    return { hostname: parsed.hostname, port: parsed.port, ...(parsed.path !== "/" ? { path: parsed.path } : {}) };
  } catch {
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --mcp-addr ${rawAddr}`);
  }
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
  if (next === undefined || (next.startsWith("--") && next !== "--"))
    throw createCapcliError("E_NEEDS_INPUT", `flag ${name} requires a value`);
  return { val: next, step: 2 };
}

const USAGE_BY_VERB: Readonly<Partial<Record<CapcliVerb, string>>> = {
  query: "capcli query <view> [params-json]",
  inspect: "capcli inspect <target>",
  emit: "capcli emit <target> [payload-json]",
  permit: "capcli permit <subcommand>",
  data: "capcli data <subcommand>",
};

const ARG_LABEL: Readonly<Record<string, string>> = { view: "<view>", target: "<target>", sub: "<subcommand>" };

const isMissingArg = (value: JsonValue | undefined): boolean => value === undefined || value === "";

function assertRequiredArgs(verb: CapcliVerb, requiredKeys: readonly string[], wireArgs: JsonObject): void {
  const usage = USAGE_BY_VERB[verb] ?? `capcli ${verb}`;
  for (const key of requiredKeys) {
    if (isMissingArg(wireArgs[key]))
      throw createCapcliError(
        "E_NEEDS_INPUT",
        `missing ${ARG_LABEL[key] ?? `<${key}>`}; usage: ${usage}`,
        "caller",
        undefined,
        undefined,
        usage,
      );
  }
  if (verb === "emit" && isMissingArg(wireArgs["target"]) && isMissingArg(wireArgs["fixture"]) && isMissingArg(wireArgs["replay_dlq"]))
    throw createCapcliError("E_NEEDS_INPUT", `missing <target>; usage: ${usage}`, "caller", undefined, undefined, usage);
}

export function extractCapcliShellArgsCore(argv: readonly string[]): ExtractedShellArgs {
  const cmdSpec = resolveCommandSpec(argv[0]);
  if (cmdSpec === undefined) {
    const valid = CLI_COMMAND_SPECS.map((spec) => spec.verb).join(", ");
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `unknown verb ${argv[0] ?? ""}; valid verbs: ${valid}`,
      "caller",
      undefined,
      undefined,
      "capcli --help",
    );
  }
  const acc = foldTokens(argv, cmdSpec.verb, EMPTY_ACC);
  const positional = normalizeSubcommandPositionals(cmdSpec.verb, acc.positional);
  const openKeys = cmdSpec.positionalKeys.filter((k) => acc.wireArgs[k] === undefined);
  if (positional.length > openKeys.length) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `unexpected positional argument ${positional[openKeys.length]}`);
  }
  const mapped = positional.map((value, idx) => [openKeys[idx] ?? "", value] as const);
  const wireArgs: Record<string, JsonValue> = { ...acc.wireArgs, ...Object.fromEntries(mapped) };
  assertRequiredArgs(cmdSpec.verb, cmdSpec.requiredWireKeys, wireArgs);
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

function normalizeSubcommandPositionals(verb: CapcliVerb, raw: readonly string[]): readonly string[] {
  const [p0, p1, ...rest] = raw;
  if (verb === "permit" && p0 === "secret" && (p1 === "set" || p1 === "reload")) return [`secret-${p1}`, ...rest];
  if (verb === "data" && p0 === "blob" && (p1 === "put" || p1 === "get")) return [`blob-${p1}`, ...rest];
  return raw;
}

const handleRawOrHelp = (
  argv: readonly string[],
  idx: number,
  verb: CapcliVerb,
  acc: ShellAcc,
): { readonly acc: ShellAcc; readonly step: number } | null => {
  const token = argv[idx] ?? "";
  if (!acc.rawOnly && token === "--") return { acc: { ...acc, rawOnly: true }, step: 1 };
  if (acc.rawOnly) return { acc: { ...acc, positional: [...acc.positional, token] }, step: 1 };
  if (token === "-h") return { acc: applyToken(verb, "--help", "--help", "true", acc), step: 1 };
  if (token.startsWith("-") && !token.startsWith("--") && !/^-\d/.test(token))
    throw createCapcliError("E_CONTRACT_VIOLATION", `unknown flag ${token}`, "caller", undefined, undefined, `capcli ${verb} --help`);
  return null;
};

function foldTokens(argv: readonly string[], verb: CapcliVerb, initial: ShellAcc): ShellAcc {
  let acc = initial;
  for (let idx = 1; idx < argv.length; ) {
    const token = argv[idx];
    if (token === undefined) break;
    const handled = handleRawOrHelp(argv, idx, verb, acc);
    if (handled !== null) {
      acc = handled.acc;
      idx += handled.step;
      continue;
    }
    const name = flagNameOf(token);
    const spec = token.startsWith("--") ? findCliFlagSpec(verb, name) : undefined;
    if (token.startsWith("--") && spec === undefined && !ALL_DYFFR_FLAGS.includes(name))
      throw createCapcliError("E_CONTRACT_VIOLATION", `unknown flag ${name}`, "caller", undefined, undefined, `capcli ${verb} --help`);
    const { val, step } = token.startsWith("--") ? readFlagValue(argv, idx, name, spec?.kind === "boolean") : { val: "", step: 1 };
    acc = applyToken(verb, token, name, val, acc);
    idx += step;
  }
  return acc;
}

const nextHeadersForFlag = (
  headers: Readonly<Record<string, string>>,
  cliFlag: string,
  headerKey: string | undefined,
  val: string,
): Readonly<Record<string, string>> => {
  if (cliFlag === "--format") return { ...headers, [TRANSPORT_HEADERS.EXPLICIT_FORMAT]: "1" };
  return headerKey !== undefined ? { ...headers, [headerKey]: val } : headers;
};

function throwUnknownFlag(verb: CapcliVerb, name: string): never {
  if (VIEW_SYNC_FLAGS.includes(name)) throw createCapcliError("E_BANNED_FLAG", `flag ${name} is invalid for ${verb}`);
  const remedy = ALL_DYFFR_FLAGS.includes(name) ? `flag ${name} is invalid for ${verb}` : `unknown flag ${name}`;
  throw createCapcliError("E_CONTRACT_VIOLATION", remedy, "caller", undefined, undefined, `capcli ${verb} --help`);
}

function applyToken(verb: CapcliVerb, token: string, name: string, val: string, acc: ShellAcc): ShellAcc {
  if (!token.startsWith("--")) return { ...acc, positional: [...acc.positional, token] };
  const spec = findCliFlagSpec(verb, name);
  if (spec === undefined) throwUnknownFlag(verb, name);
  const wireVal = coerceCliFlagValue(spec, val) ?? val;
  const passthroughToken = spec.kind === "boolean" && !token.includes("=") ? `--${spec.wireKey}` : `--${spec.wireKey}=${val}`;
  return {
    passthrough: spec.headerKey !== undefined || spec.cliFlag === "--permit" ? acc.passthrough : [...acc.passthrough, passthroughToken],
    positional: acc.positional,
    wireArgs: { ...acc.wireArgs, [spec.wireKey]: wireVal },
    format: spec.cliFlag === "--format" && isOutputFormat(val) ? val : acc.format,
    headers: nextHeadersForFlag(acc.headers, spec.cliFlag, spec.headerKey, val),
    permitToken: spec.cliFlag === "--permit" ? val : acc.permitToken,
    rawOnly: acc.rawOnly,
  };
}
