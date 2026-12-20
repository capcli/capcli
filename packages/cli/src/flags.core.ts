import {
  ALL_DYFFR_FLAGS,
  BANNED_FLAGS,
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

export function rejectBannedFlagsCore(argv: readonly string[]): void {
  const end = argv.indexOf("--");
  const scanned = end === -1 ? argv : argv.slice(0, end);
  const hit = scanned.find((t) => BANNED_FLAGS.includes(flagNameOf(t)));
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

export function extractCapcliShellArgsCore(argv: readonly string[]): ExtractedShellArgs {
  const cmdSpec = resolveCommandSpec(argv[0]);
  if (cmdSpec === undefined) throw createCapcliError("E_BANNED_FLAG", `unknown verb ${argv[0] ?? ""}`);
  const acc = foldTokens(argv, cmdSpec.verb, EMPTY_ACC);
  const positional = normalizeSubcommandPositionals(cmdSpec.verb, acc.positional);
  const openKeys = cmdSpec.positionalKeys.filter((k) => acc.wireArgs[k] === undefined);
  if (positional.length > openKeys.length) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `unexpected positional argument ${positional[openKeys.length]}`);
  }
  const mapped = positional.map((value, idx) => [openKeys[idx] ?? "", value] as const);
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
    throw createCapcliError("E_BANNED_FLAG", `unknown flag ${token}`);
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
      throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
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

function applyToken(verb: CapcliVerb, token: string, name: string, val: string, acc: ShellAcc): ShellAcc {
  if (!token.startsWith("--")) return { ...acc, positional: [...acc.positional, token] };
  const spec = findCliFlagSpec(verb, name);
  if (spec === undefined) {
    if (VIEW_SYNC_FLAGS.includes(name)) throw createCapcliError("E_BANNED_FLAG", `flag ${name} is invalid for ${verb}`);
    throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
  }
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
