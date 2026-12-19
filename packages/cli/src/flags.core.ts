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
  let url: URL;
  try {
    url = new URL(rawAddr.includes("://") ? rawAddr : rawAddr.startsWith(":") ? `http://127.0.0.1${rawAddr}` : `http://${rawAddr}`);
  } catch {
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --mcp-addr ${rawAddr}`);
  }
  if (url.protocol !== "http:") throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported --mcp-addr protocol ${url.protocol}`);
  const port = Number(url.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --mcp-addr port in ${rawAddr}`);
  }
  const hostname = url.hostname.startsWith("[") && url.hostname.endsWith("]") ? url.hostname.slice(1, -1) : url.hostname;
  return { hostname, port, ...(url.pathname !== "/" ? { path: url.pathname } : {}) };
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
  // Bare `--help`/`-h`/no-verb invocations never reach here (runCliMain handles
  // help before parsing and emits protocol buildHelpText), but keep a benign
  // shell instead of a fabricated {help:true} stub frame.
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    return {
      passthroughArgv: ["status", "--help"],
      permitToken: undefined,
      headers: {},
      verb: "status",
      positional: [],
      wireArgs: {},
    };
  }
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

function foldTokens(argv: readonly string[], verb: CapcliVerb, initial: ShellAcc): ShellAcc {
  let acc = initial;
  for (let idx = 1; idx < argv.length; ) {
    const token = argv[idx];
    if (token === undefined) break;
    if (!acc.rawOnly && token === "--") {
      acc = { ...acc, rawOnly: true };
      idx += 1;
      continue;
    }
    if (acc.rawOnly) {
      acc = { ...acc, positional: [...acc.positional, token] };
      idx += 1;
      continue;
    }
    if (token === "-h") {
      acc = applyToken(verb, "--help", "--help", "true", acc);
      idx += 1;
      continue;
    }
    if (token.startsWith("-") && !token.startsWith("--") && !/^-\d/.test(token)) {
      throw createCapcliError("E_BANNED_FLAG", `unknown flag ${token}`);
    }
    const name = flagNameOf(token);
    const spec = token.startsWith("--") ? findCliFlagSpec(verb, name) : undefined;
    if (token.startsWith("--") && spec === undefined && !ALL_DYFFR_FLAGS.includes(name))
      throw createCapcliError("E_BANNED_FLAG", `unknown flag ${name}`);
    const isBool = spec?.kind === "boolean";
    const { val, step } = token.startsWith("--") ? readFlagValue(argv, idx, name, isBool) : { val: "", step: 1 };
    acc = applyToken(verb, token, name, val, acc);
    idx += step;
  }
  return acc;
}

function applyToken(verb: CapcliVerb, token: string, name: string, val: string, acc: ShellAcc): ShellAcc {
  if (!token.startsWith("--")) return { ...acc, positional: [...acc.positional, token] };
  const spec = findCliFlagSpec(verb, name);
  if (spec === undefined) {
    // Verb gating for --if-state and the other view/sync flags lives in surface
    // assertSyncFlagsAllowedCore (transport dispatch) and the DYFFR_FLAG_SPECS
    // coercion path — no duplicated partial checks here. Budget/limit numeric
    // rules are enforced by protocol coercion + enforceHeadlessBudgetCore.
    if (VIEW_SYNC_FLAGS.includes(name) && verb !== "query" && verb !== "inspect" && verb !== "status") {
      throw createCapcliError("E_BANNED_FLAG", `flag ${name} is invalid for ${verb}`);
    }
    const explicitFmt = name === "--format" ? (isOutputFormat(val) ? val : undefined) : undefined;
    if (name === "--format" && explicitFmt === undefined) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --format value ${val}`);
    }
    const nextHeaders = name === "--format" ? { ...acc.headers, [TRANSPORT_HEADERS.EXPLICIT_FORMAT]: "1" } : acc.headers;
    return {
      ...acc,
      passthrough: [...acc.passthrough, token.includes("=") || val.length === 0 ? token : `${name}=${val}`],
      format: explicitFmt ?? acc.format,
      headers: nextHeaders,
    };
  }
  const wireVal = coerceCliFlagValue(spec, val) ?? val;
  const nextWire = { ...acc.wireArgs, [spec.wireKey]: wireVal };
  const nextPermit = spec.cliFlag === "--permit" ? val : acc.permitToken;
  // --format rides the DYFFR_FLAG_SPECS spec path; keep the shell-level format
  // view in sync so channel renderers see the explicit output format.
  const nextFormat = spec.cliFlag === "--format" && isOutputFormat(val) ? val : acc.format;
  const nextHeaders = spec.headerKey !== undefined ? { ...acc.headers, [spec.headerKey]: val } : acc.headers;
  const passthroughToken = spec.kind === "boolean" && !token.includes("=") ? `--${spec.wireKey}` : `--${spec.wireKey}=${val}`;
  const nextPass = spec.headerKey !== undefined || spec.cliFlag === "--permit" ? acc.passthrough : [...acc.passthrough, passthroughToken];
  return {
    passthrough: nextPass,
    positional: acc.positional,
    wireArgs: nextWire,
    format: nextFormat,
    headers: nextHeaders,
    permitToken: nextPermit,
    rawOnly: acc.rawOnly,
  };
}
