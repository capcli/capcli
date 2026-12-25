import {
  BANNED_FLAGS,
  CLI_COMMAND_SPECS,
  CLI_FLAG_SPECS,
  CapcliDomainError,
  DiagCode,
  EXIT_CODES,
  TRANSPORT_HEADERS,
  acceptedFlagsForVerb,
  canonicalizeJcs,
  coerceCliFlagValueCore,
  contractError,
  createCapcliError,
  createDiagnostic,
  fromEntries,
  isArrayOf,
  isJcsObject,
  isOutputFormat,
  parseJsonValue,
  resolveCommandSpec,
  resolveEmitPositionals,
  specAppliesToVerb,
  suggestionSuffix,
  validateCliFlagValueCore,
  validateTransportArgs,
  validateUpTls,
} from "@capcli/protocol";
import type {
  CapcliVerb,
  CliFlagSpec,
  DataSubcommand,
  JcsObject,
  JcsValue,
  JsonSchemaProperty,
  OutputFormat,
  PermitSubcommand,
  TransportCapabilities,
  TransportCommandSpec,
} from "@capcli/protocol";
import { normalizeBindAddr, normalizeRpcAddr } from "./addr.core.js";
import type { AxisFlags } from "./transport.types.js";

/**
 * The single argv/shell parser. Verb/flag specs and verb-arg validation stay
 * in `@capcli/protocol` command-contract (`validateTransportArgs`); this
 * module owns tokenization, shell folding, meta actions, and the
 * discriminated `ShellCommand` (shell stage; surface `ParsedCommand` is
 * the dispatch-canonical shape). Addr-flag grammar (`--rpc-addr`,
 * `--webhook-addr`, `--mcp-addr`) normalizes here by default, so every
 * `parseShellInvocation` caller gets uniform validation.
 */

/** Flag/argv usage error; a capcli domain error, never a dyffr error. */
export class CliFlagError extends CapcliDomainError {
  public readonly flagCode: string;
  public readonly hint: string | undefined;

  public constructor(flagCode: string, message: string, hint?: string) {
    super(
      "CliFlagError",
      EXIT_CODES.ERROR,
      createDiagnostic({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: message, culprit: "caller" }),
      message,
    );
    this.flagCode = flagCode;
    this.hint = hint;
  }
}

export const wireStr = (wire: Readonly<Record<string, JcsValue>>, key: string): string | undefined => {
  const value = wire[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

export type MetaAction =
  | { readonly kind: "help"; readonly verb?: CapcliVerb | undefined; readonly format?: OutputFormat | undefined }
  | { readonly kind: "version"; readonly format?: OutputFormat | undefined }
  | { readonly kind: "run"; readonly argv: readonly string[] };

export const flagNameOf = (token: string): string =>
  token.startsWith("--") && token.includes("=") ? token.slice(0, token.indexOf("=")) : token;

export const beforeDashDash = (argv: readonly string[]): readonly string[] => {
  const end = argv.indexOf("--");
  return end === -1 ? argv : argv.slice(0, end);
};

export function scanOutputFormat(argv: readonly string[]): OutputFormat | undefined {
  const formats: OutputFormat[] = [];
  const scanned = beforeDashDash(argv);
  for (let idx = 0; idx < scanned.length; idx++) {
    const token = scanned[idx] ?? "";
    let raw: string | undefined;
    if (token === "--format") raw = scanned[idx + 1];
    else if (token.startsWith("--format=")) raw = token.slice("--format=".length);
    if (raw !== undefined && isOutputFormat(raw)) formats.push(raw);
  }
  if (formats.length > 1 && formats.includes("json")) return "json";
  return formats[0];
}

export function wantsJsonFormat(argv: readonly string[]): boolean {
  const scanned = beforeDashDash(argv);
  return scanned.reduce((json, token, idx) => {
    if (token === "--format") return scanned[idx + 1] === "json";
    if (token.startsWith("--format=")) return token === "--format=json";
    return json;
  }, false);
}

export const wantsVersion = (argv: readonly string[]): boolean =>
  beforeDashDash(argv).some((token) => token === "--version" || token === "-V");

export function rejectBannedFlags(argv: readonly string[]): void {
  const hit = beforeDashDash(argv).find((token) => BANNED_FLAGS.includes(flagNameOf(token)));
  if (hit !== undefined)
    throw createCapcliError({
      code: DiagCode.E_BANNED_FLAG,
      remedy: `banned flag ${flagNameOf(hit)}; banned flags: ${BANNED_FLAGS.join(", ")}`,
    });
}

export const shortFlagHint = (name: string): string => {
  if (name === "-v") return "; did you mean -V (--version)?";
  if (name === "-H") return "; did you mean -h (--help)?";
  return "";
};

export interface ArgvFlagValue {
  readonly val: string;
  readonly step: number;
}

const isMissingValue = (next: string | undefined, style: "global" | "verb"): boolean =>
  next === undefined || next.startsWith("--") || (style === "global" ? next.length === 0 : next === "--");

const missingValueError = (name: string, style: "global" | "verb"): CapcliDomainError =>
  createCapcliError({
    code: DiagCode.E_NEEDS_INPUT,
    remedy:
      style === "global" ? `flag ${name} requires a value` : `flag ${name} requires a value; usage: ${name} <value> or ${name}=<value>`,
    culprit: "caller",
    nextCommand: `${name} <value>`,
  });

export function readArgvFlagValue(
  argv: readonly string[],
  idx: number,
  name: string,
  kind: "boolean" | "value",
  style: "global" | "verb",
): ArgvFlagValue {
  const token = argv[idx] ?? "";
  const eq = token.indexOf("=");
  if (eq !== -1) return { val: token.slice(eq + 1), step: 1 };
  const next = argv[idx + 1];
  if (kind === "boolean") return next === "true" || next === "false" ? { val: next, step: 2 } : { val: "true", step: 1 };
  if (isMissingValue(next, style)) throw missingValueError(name, style);
  return { val: next ?? "", step: 2 };
}

const extractBinFormat = (
  argv: readonly string[],
): { readonly rest: readonly string[]; readonly format: OutputFormat | undefined } | null => {
  const isFormatToken = (token: string): boolean => token === "--format" || token.startsWith("--format=");
  const formatIdx = argv.findIndex(isFormatToken);
  if (formatIdx === -1) return { rest: argv, format: undefined };
  if (argv.some((token, idx) => idx !== formatIdx && isFormatToken(token))) return null;
  const token = argv[formatIdx] ?? "";
  const format = token === "--format" ? argv[formatIdx + 1] : token.slice("--format=".length);
  if (format === undefined || !isOutputFormat(format)) return null;
  const rest = argv.filter((_, idx) => idx !== formatIdx && !(token === "--format" && idx === formatIdx + 1));
  return { rest, format };
};

const binVerbTokenOf = (rest: readonly string[]): string | undefined => {
  if (rest[0] === "help") return rest[1];
  return ["--help", "-h"].includes(rest[1] ?? "") ? rest[0] : undefined;
};

/** Lenient bin-level meta scan: only exact help/version shapes intercept. */
export function scanBinMeta(argv: readonly string[]): MetaAction {
  const extracted = extractBinFormat(argv);
  if (extracted === null) return { kind: "run", argv };
  const { rest, format } = extracted;
  const single = rest.length === 1 ? rest[0] : undefined;
  if (rest.length === 0 || ["--help", "-h", "help"].includes(single ?? "")) return { kind: "help", verb: undefined, format };
  if (["--version", "-V"].includes(single ?? "")) return { kind: "version", format };
  const verb = rest.length === 2 ? resolveCommandSpec(binVerbTokenOf(rest))?.verb : undefined;
  return verb === undefined ? { kind: "run", argv } : { kind: "help", verb, format };
}

function validateGlobalFlagValue(name: string, raw: string): void {
  const spec = CLI_FLAG_SPECS.find((candidate) => candidate.cliFlag === name);
  if (spec === undefined) return;
  try {
    validateCliFlagValueCore(spec, raw);
  } catch (err) {
    if (err instanceof CapcliDomainError) throw contractError(err.diagnostic.remedy, "capcli --help");
    throw err;
  }
}

const GLOBAL_VALUE_FLAGS: readonly string[] = CLI_FLAG_SPECS.filter((spec) => spec.globalValue === true).map((spec) => spec.cliFlag);

interface GlobalScan {
  readonly help: boolean | undefined;
  readonly version: boolean;
  readonly format: OutputFormat | undefined;
  readonly rest: readonly string[];
}

function readGlobalValue(argv: readonly string[], idx: number, name: string): { readonly raw: string; readonly step: number } {
  const { val, step } = readArgvFlagValue(argv, idx, name, "value", "global");
  if (name === "--format") validateGlobalFlagValue(name, val);
  return { raw: val, step };
}

function assertNotSeen(seen: readonly string[], name: string): void {
  if (seen.includes(name)) throw contractError(`repeated flag ${name}; supply it once`, "capcli --help");
}

function scanGlobalTokens(argv: readonly string[]): GlobalScan {
  let help: boolean | undefined;
  let version = false;
  let format: OutputFormat | undefined;
  const rest: string[] = [];
  const seen: string[] = [];
  for (let idx = 0; idx < argv.length; idx++) {
    const token = argv[idx] ?? "";
    const name = flagNameOf(token);
    if (name === "--help" || token === "-h") {
      assertNotSeen(seen, "--help");
      seen.push("--help");
      const { val: raw, step } = readArgvFlagValue(argv, idx, "--help", "boolean", "global");
      validateGlobalFlagValue("--help", raw);
      help = raw === "true";
      idx += step - 1;
      continue;
    }
    if (token === "--version" || token === "-V") {
      assertNotSeen(seen, "--version");
      seen.push("--version");
      version = true;
      continue;
    }
    if (GLOBAL_VALUE_FLAGS.includes(name)) {
      assertNotSeen(seen, name);
      seen.push(name);
      const { raw, step } = readGlobalValue(argv, idx, name);
      if (name === "--format" && isOutputFormat(raw)) format = raw;
      idx += step - 1;
      continue;
    }
    rest.push(token);
  }
  return { help, version, format, rest };
}

const validVerbs = (): readonly string[] => CLI_COMMAND_SPECS.map((cmd) => cmd.verb);

const unknownVerbError = (verbToken: string, usage: string): CapcliDomainError =>
  contractError(
    `unknown verb ${JSON.stringify(verbToken)}${suggestionSuffix(verbToken, validVerbs())}; valid verbs: ${validVerbs().join(", ")}`,
    usage,
  );

const unknownGlobalFlagError = (token: string): CapcliDomainError => {
  const name = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
  return contractError(
    `unknown flag ${name}${shortFlagHint(name) || suggestionSuffix(name, ["--help", "--version", "--format", "--state-dir"])}`,
    "capcli --help",
  );
};

function parseHelpVerb(argv: readonly string[]): MetaAction {
  const scan = scanGlobalTokens(argv.slice(1));
  if (scan.version) throw contractError("--version cannot combine with help", "capcli --version");
  const extraFlag = scan.rest.find((token) => token.startsWith("-"));
  if (extraFlag !== undefined)
    throw contractError(
      `--help must be the only action flag besides --format; remove ${extraFlag}`,
      "capcli help [<verb>] [--format <compact|json|human>]",
    );
  if (scan.rest.length > 1)
    throw contractError(`unexpected positional argument ${JSON.stringify(scan.rest[1])} for help`, "capcli help [<verb>]");
  const verbToken = scan.rest[0];
  if (verbToken === undefined) return { kind: "help", format: scan.format };
  const spec = resolveCommandSpec(verbToken);
  if (spec === undefined) throw unknownVerbError(verbToken, "capcli help [<verb>]");
  return { kind: "help", verb: spec.verb, format: scan.format };
}

function parseVerbFirstMeta(argv: readonly string[]): MetaAction | undefined {
  if (resolveCommandSpec(argv[0]) === undefined) return undefined;
  const end = argv.indexOf("--");
  const scanned = end === -1 ? argv : argv.slice(0, end);
  if (scanned.some((token) => token === "--version" || token === "-V"))
    throw contractError("--version takes no verb; usage: capcli --version [--format <compact|json|human>]", "capcli --version");
  return { kind: "run", argv };
}

function parseHelpScan(argv: readonly string[], scan: GlobalScan): MetaAction {
  const firstRest = scan.rest[0] ?? "";
  if (!firstRest.startsWith("-") && resolveCommandSpec(firstRest) === undefined) return { kind: "run", argv };
  if (!firstRest.startsWith("-") && scan.rest.length === 1)
    return { kind: "help", verb: resolveCommandSpec(firstRest)?.verb, format: scan.format };
  throw contractError(
    `--help must be the only action flag besides --format; remove ${firstRest}`,
    "capcli --help [--format <compact|json|human>]",
  );
}

function parseRestMeta(scan: GlobalScan): MetaAction {
  const first = scan.rest[0];
  if (first === undefined || first.length === 0)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: "missing <verb>; usage: capcli <verb> [args] [flags]",
      culprit: "caller",
      nextCommand: "capcli --help",
    });
  if (!first.startsWith("-")) throw unknownVerbError(first, "capcli --help");
  const laterVerb = scan.rest.find((token) => resolveCommandSpec(token) !== undefined);
  const flagName = first.includes("=") ? first.slice(0, first.indexOf("=")) : first;
  const knownFlag = CLI_FLAG_SPECS.some((spec) => spec.cliFlag === flagName);
  if (laterVerb !== undefined && knownFlag)
    throw contractError(
      `flag ${first} must come after the verb; only --format and --state-dir may precede it; usage: capcli ${laterVerb} ${first}`,
      `capcli ${laterVerb} --help`,
    );
  throw unknownGlobalFlagError(first);
}

function parseScannedMeta(argv: readonly string[], scan: GlobalScan): MetaAction {
  if (scan.help === true && scan.version) throw contractError("cannot supply both --help and --version", "capcli --help");
  if (scan.version && scan.rest.length > 0)
    throw contractError(
      `--version takes no verb or other flags besides --format; remove ${scan.rest[0]}`,
      "capcli --version [--format <compact|json|human>]",
    );
  if (scan.help === true && scan.rest.length > 0) return parseHelpScan(argv, scan);
  if (scan.help === true) return { kind: "help", format: scan.format };
  if (scan.version) return { kind: "version", format: scan.format };
  return parseRestMeta(scan);
}

export function parseMetaAction(argv: readonly string[]): MetaAction {
  if (argv.length === 0) return { kind: "help" };
  if (argv[0] === "help") return parseHelpVerb(argv);
  const verbFirst = parseVerbFirstMeta(argv);
  if (verbFirst !== undefined) return verbFirst;
  const normalized = normalizeGlobalPrefix(argv);
  if (normalized !== undefined) return { kind: "run", argv: normalized };
  return parseScannedMeta(argv, scanGlobalTokens(argv));
}

function globalPrefixStep(argv: readonly string[], idx: number): number {
  const token = argv[idx] ?? "";
  const eq = token.indexOf("=");
  const name = flagNameOf(token);
  if (token === "-h" || name === "--help") return 1;
  if (!GLOBAL_VALUE_FLAGS.includes(name)) return 0;
  const next = argv[idx + 1];
  return eq === -1 && next !== undefined && !next.startsWith("--") ? 2 : 1;
}

function normalizeGlobalPrefix(argv: readonly string[]): readonly string[] | undefined {
  const prefix: string[] = [];
  let idx = 0;
  for (;;) {
    const step = globalPrefixStep(argv, idx);
    if (step === 0) break;
    prefix.push(...argv.slice(idx, idx + step));
    idx += step;
  }
  if (prefix.length === 0) return undefined;
  const verbToken = argv[idx];
  if (verbToken === undefined || resolveCommandSpec(verbToken) === undefined) return undefined;
  return [verbToken, ...prefix, ...argv.slice(idx + 1)];
}

export interface ShellParseOptions {
  readonly allowMissingRequired?: boolean | undefined;
  readonly normalizeFlagValue?: ((verb: CapcliVerb, spec: CliFlagSpec, value: string) => string) | undefined;
}

export interface ShellInvocation {
  readonly passthroughArgv: readonly string[];
  readonly permitToken?: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly verb: CapcliVerb;
  readonly positional: readonly string[];
  readonly wireArgs: Readonly<Record<string, JcsValue>>;
  readonly format?: OutputFormat | undefined;
}

interface ShellAcc {
  readonly passthrough: readonly string[];
  readonly positional: readonly string[];
  readonly wireArgs: Readonly<Record<string, JcsValue>>;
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

interface ApplyTokenInput {
  readonly verb: CapcliVerb;
  readonly token: string;
  readonly name: string;
  readonly rawVal: string;
  readonly acc: ShellAcc;
  readonly opts: ShellParseOptions;
}

const resolveApplySpec = (input: ApplyTokenInput): CliFlagSpec => {
  const spec = CLI_FLAG_SPECS.find((candidate) => candidate.cliFlag === input.name && specAppliesToVerb(candidate, input.verb));
  if (spec === undefined) throwUnknownFlag(input.verb, input.name);
  if (input.acc.seen.includes(input.name))
    throw contractError(`repeated flag ${input.name}; supply it once`, `capcli ${input.verb} --help`);
  return spec;
};

const ADDR_NORMALIZERS: Readonly<Record<string, (value: string) => string>> = {
  // Grammar only ("init" mode): https stays parseable for `up`, where
  // validateUpTls owns the cert/key combination rule.
  "--rpc-addr": (value) => normalizeRpcAddr(value, "init"),
  "--webhook-addr": (value) => normalizeBindAddr("--webhook-addr", value),
  "--mcp-addr": (value) => normalizeBindAddr("--mcp-addr", value),
};

const normalizedFlagValue = (input: ApplyTokenInput, spec: CliFlagSpec): { readonly normalized: string; readonly wireVal: JcsValue } => {
  const validated = validateCliFlagValueCore(spec, input.rawVal, input.verb);
  const val = isArrayOf(validated) ? validated.join(",") : String(validated);
  const normalize = input.opts.normalizeFlagValue;
  const normalized = normalize !== undefined ? normalize(input.verb, spec, val) : (ADDR_NORMALIZERS[spec.cliFlag]?.(val) ?? val);
  const wireVal = normalized === val ? validated : (coerceCliFlagValueCore(spec, normalized) ?? normalized);
  return { normalized, wireVal };
};

function applyToken(input: ApplyTokenInput): ShellAcc {
  const { token, name, acc } = input;
  if (!token.startsWith("--")) return { ...acc, positional: [...acc.positional, token] };
  const spec = resolveApplySpec(input);
  const { normalized, wireVal } = normalizedFlagValue(input, spec);
  const passthrough =
    spec.headerKey !== undefined || spec.cliFlag === "--permit" || spec.cliOnly === true
      ? acc.passthrough
      : [...acc.passthrough, `--${spec.wireKey}=${normalized}`];
  return {
    passthrough,
    positional: acc.positional,
    wireArgs: { ...acc.wireArgs, [spec.wireKey]: wireVal },
    format: spec.cliFlag === "--format" && isOutputFormat(normalized) ? normalized : acc.format,
    headers: nextHeadersForFlag(acc.headers, spec, normalized),
    permitToken: spec.cliFlag === "--permit" ? normalized : acc.permitToken,
    rawOnly: acc.rawOnly,
    seen: [...acc.seen, name],
  };
}

const isPositionalToken = (acc: ShellAcc, token: string): boolean =>
  acc.rawOnly || token === "-" || !token.startsWith("-") || /^-\d/.test(token);

function foldFlagToken(
  argv: readonly string[],
  idx: number,
  verb: CapcliVerb,
  acc: ShellAcc,
  opts: ShellParseOptions,
): readonly [ShellAcc, number] {
  const token = argv[idx] ?? "";
  if (token === "-h") return [applyToken({ verb, token: "--help", name: "--help", rawVal: "true", acc, opts }), 1];
  if (!token.startsWith("--"))
    throw contractError(
      `unknown flag ${token}${shortFlagHint(token) || suggestionSuffix(token, ["--help", "--version"])}`,
      `capcli ${verb} --help`,
    );
  const name = flagNameOf(token);
  const spec = CLI_FLAG_SPECS.find((candidate) => candidate.cliFlag === name && specAppliesToVerb(candidate, verb));
  if (spec === undefined) throwUnknownFlag(verb, name);
  const { val, step } = readArgvFlagValue(argv, idx, name, spec.kind === "boolean" ? "boolean" : "value", "verb");
  return [applyToken({ verb, token, name, rawVal: val, acc, opts }), step];
}

function foldShellTokens(argv: readonly string[], verb: CapcliVerb, opts: ShellParseOptions): ShellAcc {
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
      const [nextAcc, step] = foldFlagToken(argv, idx, verb, acc, opts);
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

function resolveShellVerb(verbToken: string | undefined): { readonly verb: CapcliVerb; readonly positionalKeys: readonly string[] } {
  const cmdSpec = resolveCommandSpec(verbToken);
  if (cmdSpec !== undefined) return cmdSpec;
  const valid = validVerbs();
  if (verbToken === undefined || verbToken.length === 0)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `missing <verb>; usage: capcli <verb> [args] [flags]; valid verbs: ${valid.join(", ")}`,
      culprit: "caller",
      nextCommand: "capcli --help",
    });
  if (verbToken.startsWith("-"))
    throw contractError(
      `unknown flag ${verbToken}${shortFlagHint(verbToken) || suggestionSuffix(verbToken, ["--help", "--version", "--format", "--state-dir"])}`,
      "capcli --help",
    );
  throw unknownVerbError(verbToken, "capcli --help");
}

/**
 * Verb-arg validation delegates to protocol `validateTransportArgs`, which
 * owns init/verb/subcommand rules. Cli-only wire keys (state_dir, rpc
 * endpoint/TLS for remote verbs) are shell-local and stripped first; `up`
 * TLS combos are checked against the full wire args before stripping, so
 * the transport validator never sees a cert-less https bind it would
 * reject. Lenient mode swallows only missing-required diagnostics.
 */
function validateShellArgs(verb: CapcliVerb, wireArgs: JcsObject, headers: Readonly<Record<string, string>>, lenient: boolean): void {
  if (verb === "up") validateUpTls(wireArgs);
  const cliOnlyKeys = new Set(
    CLI_FLAG_SPECS.filter((spec) => spec.cliOnly === true && specAppliesToVerb(spec, verb)).map((spec) => spec.wireKey),
  );
  if (verb === "up") cliOnlyKeys.add("rpc_addr");
  const args: Record<string, JcsValue> = {};
  for (const [key, value] of Object.entries(wireArgs)) {
    if (!cliOnlyKeys.has(key)) args[key] = value;
  }
  try {
    validateTransportArgs(verb, { args, headers });
  } catch (err) {
    if (!lenient || !(err instanceof CapcliDomainError) || err.diagnostic.code !== DiagCode.E_NEEDS_INPUT) throw err;
  }
}

export function parseShellInvocation(argv: readonly string[], opts: ShellParseOptions = {}): ShellInvocation {
  rejectBannedFlags(argv);
  const cmdSpec = resolveShellVerb(argv[0]);
  const acc = foldShellTokens(argv, cmdSpec.verb, opts);
  const positional = resolveEmitPositionals(normalizeSubcommandPositionals(cmdSpec.verb, acc.positional), acc.wireArgs);
  const openKeys = cmdSpec.positionalKeys.filter((k) => acc.wireArgs[k] === undefined);
  const mapped = positional.slice(0, openKeys.length).map((value, idx) => [openKeys[idx] ?? "", value] as const);
  const wireArgs: Record<string, JcsValue> = { ...acc.wireArgs, ...fromEntries(mapped) };
  // validateTransportArgs derives positionals from mapped wire keys, so
  // unmapped extras must be rejected here or they would silently drop.
  const maxPositional =
    cmdSpec.verb === "inspect" || cmdSpec.verb === "verify" || cmdSpec.verb === "apply" ? 1 : cmdSpec.positionalKeys.length;
  if (positional.length > maxPositional)
    throw contractError(
      `unexpected positional argument ${JSON.stringify(positional[maxPositional])} for ${cmdSpec.verb}`,
      `capcli ${cmdSpec.verb} --help`,
    );
  if (cmdSpec.verb === "emit" && acc.wireArgs["target"] !== undefined && positional.length > 1)
    throw contractError(`unexpected positional argument ${JSON.stringify(positional[1])} for emit`, "capcli emit <target> [payload-json]");
  validateShellArgs(cmdSpec.verb, wireArgs, acc.headers, opts.allowMissingRequired === true);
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

/**
 * Discriminated parsed command: one variant per verb, named positional
 * fields per variant. References protocol types only.
 */
interface ShellCommandBase {
  readonly passthroughArgv: readonly string[];
  readonly permitToken?: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly positional: readonly string[];
  readonly wireArgs: Readonly<Record<string, JcsValue>>;
  readonly format?: OutputFormat | undefined;
}

export type ShellCommand =
  | (ShellCommandBase & {
      readonly verb: "init";
      readonly target: string | undefined;
      readonly arg: string | undefined;
      readonly name: string | undefined;
    })
  | (ShellCommandBase & { readonly verb: "up" | "down" | "mcp" | "status" })
  | (ShellCommandBase & { readonly verb: "query"; readonly view: string | undefined; readonly params: string | undefined })
  | (ShellCommandBase & { readonly verb: "inspect"; readonly target: string | undefined })
  | (ShellCommandBase & { readonly verb: "emit"; readonly target: string | undefined; readonly payload: string | undefined })
  | (ShellCommandBase & { readonly verb: "verify" | "apply"; readonly target: string | undefined })
  | (ShellCommandBase & {
      readonly verb: "permit";
      readonly subcommand: PermitSubcommand | undefined;
      readonly arg: string | undefined;
    })
  | (ShellCommandBase & { readonly verb: "data"; readonly subcommand: DataSubcommand | undefined; readonly arg: string | undefined });

const PERMIT_SUBS: readonly PermitSubcommand[] = ["list", "inspect", "grant", "revoke", "secret-set", "secret-reload", "approve"];
const DATA_SUBS: readonly DataSubcommand[] = ["backup", "restore", "blob-put", "blob-get", "repair", "reconcile-io"];

type ShellCommandBuilder = (base: ShellCommandBase, shell: ShellInvocation) => ShellCommand;

const SHELL_COMMAND_BUILDERS: Readonly<Record<CapcliVerb, ShellCommandBuilder>> = {
  init: (base, shell) => ({ ...base, verb: "init", target: shell.positional[0], arg: shell.positional[1], name: shell.positional[2] }),
  up: (base) => ({ ...base, verb: "up" }),
  down: (base) => ({ ...base, verb: "down" }),
  mcp: (base) => ({ ...base, verb: "mcp" }),
  status: (base) => ({ ...base, verb: "status" }),
  query: (base, shell) => ({ ...base, verb: "query", view: shell.positional[0], params: shell.positional[1] }),
  inspect: (base, shell) => ({ ...base, verb: "inspect", target: shell.positional[0] }),
  emit: (base, shell) => ({
    ...base,
    verb: "emit",
    target: wireStr(shell.wireArgs, "target") ?? shell.positional[0],
    payload: wireStr(shell.wireArgs, "payload") ?? shell.positional[1],
  }),
  verify: (base, shell) => ({ ...base, verb: "verify", target: shell.positional[0] }),
  apply: (base, shell) => ({ ...base, verb: "apply", target: shell.positional[0] }),
  permit: (base, shell) => ({
    ...base,
    verb: "permit",
    subcommand: PERMIT_SUBS.find((sub) => sub === shell.positional[0]),
    arg: shell.positional[1],
  }),
  data: (base, shell) => ({
    ...base,
    verb: "data",
    subcommand: DATA_SUBS.find((sub) => sub === shell.positional[0]),
    arg: shell.positional[1],
  }),
};

export function toShellCommand(shell: ShellInvocation): ShellCommand {
  const base: ShellCommandBase = {
    passthroughArgv: shell.passthroughArgv,
    permitToken: shell.permitToken,
    headers: shell.headers,
    positional: shell.positional,
    wireArgs: shell.wireArgs,
    format: shell.format,
  };
  return SHELL_COMMAND_BUILDERS[shell.verb](base, shell);
}

export function parseCommand(argv: readonly string[], opts: ShellParseOptions = {}): ShellCommand {
  return toShellCommand(parseShellInvocation(argv, opts));
}

/**
 * Transport-command argv parsing for `serveTransportCli`: a command name
 * plus schema-typed `--flag` tokens and sync-axis flags. This is the same
 * single parser; `cli-serve.wire.ts` only renders and dispatches.
 */

export interface ParsedTransportCommand {
  readonly command: TransportCommandSpec;
  readonly args: JcsObject;
  readonly sync: AxisFlags;
}

export interface TransportCommandCatalog {
  readonly name: string;
  readonly capabilities: TransportCapabilities;
  readonly commands: readonly TransportCommandSpec[];
}

const flagError = (message: string): CliFlagError => new CliFlagError("INVALID_FLAG", message);

function parseDurationMs(raw: string): number | null {
  const match = /^([0-9]+)(ms|s|m)?$/.exec(raw);
  if (match === null) return null;
  const num = Number(match[1]);
  const unit = match[2] ?? "ms";
  if (unit === "s") return num * 1000;
  if (unit === "m") return num * 60_000;
  return num;
}

function parsePositiveInt(raw: string, flagName: string): number {
  if (!/^[1-9][0-9]*$/.test(raw)) throw flagError(`${flagName} requires positive integer`);
  const val = Number(raw);
  if (!Number.isSafeInteger(val)) throw flagError(`${flagName} exceeds safe integer range`);
  return val;
}

const toKebabCase = (name: string): string => name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);

function readNextValue(
  argv: readonly string[],
  idx: number,
  flag: string,
  inlineVal: string | undefined,
): { readonly val: string; readonly step: number } {
  if (inlineVal !== undefined) return { val: inlineVal, step: 0 };
  const next = argv[idx + 1];
  if (next === undefined) throw flagError(`Flag "${flag}" requires a value`);
  return { val: next, step: 1 };
}

function coerceScalarArg(prop: JsonSchemaProperty, raw: string, flagName: string): JcsValue {
  if (prop.type === "integer") {
    if (!/^-?[0-9]+$/.test(raw)) throw flagError(`Flag "${flagName}" expects integer`);
    return Number(raw);
  }
  if (prop.type === "number") {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw flagError(`Flag "${flagName}" expects number`);
    return n;
  }
  if (prop.type === "boolean") {
    if (raw === "true" || raw === "1") return true;
    if (raw === "false" || raw === "0") return false;
    throw flagError(`Flag "${flagName}" expects boolean`);
  }
  return raw;
}

function coerceSchemaArg(prop: JsonSchemaProperty, raw: string, flagName: string): JcsValue {
  let value: JcsValue;
  if (prop.type === "array") {
    value = raw.length === 0 ? [] : raw.split(",");
  } else if (prop.type === "object") {
    let parsed: JcsValue;
    try {
      parsed = parseJsonValue(raw);
    } catch {
      throw flagError(`Flag "${flagName}" expects JSON object`);
    }
    if (!isJcsObject(parsed)) throw flagError(`Flag "${flagName}" expects JSON object`);
    value = parsed;
  } else {
    value = coerceScalarArg(prop, raw, flagName);
  }
  if (prop.enum !== undefined && !prop.enum.some((opt) => canonicalizeJcs(opt) === canonicalizeJcs(value))) {
    throw flagError(`Flag "${flagName}" must be one of: ${prop.enum.map(String).join(", ")}`);
  }
  return value;
}

type SyncAcc = { -readonly [K in keyof AxisFlags]: AxisFlags[K] };
type AxisPatch = (val: string) => Partial<SyncAcc>;

const AXIS_PATCHES: Readonly<Record<string, AxisPatch>> = {
  since: (val) => ({ since: val }),
  have: (val) => {
    if (!/^[^:\s]+:(0|[1-9][0-9]*)$/.test(val)) throw flagError(`Invalid --have attestation "${val}"`);
    return { have: val };
  },
  repair: (val) => ({ repair: val }),
  fields: (val) => {
    const list = val.split(",").filter((s) => s.length > 0);
    if (list.length === 0) throw flagError("--fields requires at least one field");
    return { fields: list };
  },
  budget: (val) => ({ budget: parsePositiveInt(val, "--budget") }),
  after: (val) => ({ after: val }),
  format: (val) => {
    if (!isOutputFormat(val)) throw flagError(`Invalid format "${val}"`);
    return { format: val };
  },
  "if-state": (val) => ({ ifState: val }),
  "op-id": (val) => ({ opId: val }),
  until: (val) => ({ until: val }),
  timeout: (val) => {
    const ms = parseDurationMs(val);
    if (ms === null) throw flagError(`Invalid duration "${val}"`);
    return { timeoutMs: ms };
  },
  "progress-fd": (val) => ({ progressFd: parsePositiveInt(val, "--progress-fd") }),
};

interface TransportParseState {
  readonly command: TransportCommandSpec;
  readonly sync: SyncAcc;
  readonly args: Readonly<Record<string, JcsValue>>;
}

interface TokenResult {
  readonly state: TransportParseState;
  readonly step: number;
}

function applyAxisFlag(
  name: string,
  argv: readonly string[],
  idx: number,
  inlineVal: string | undefined,
  state: TransportParseState,
): TokenResult | null {
  if (name === "plan") return { state: { ...state, sync: { ...state.sync, plan: true } }, step: 0 };
  if (name === "allow-racy-cas") return { state: { ...state, sync: { ...state.sync, allowRacyCas: true } }, step: 0 };
  const patch = AXIS_PATCHES[name];
  if (patch === undefined) return null;
  const { val, step } = readNextValue(argv, idx, `--${name}`, inlineVal);
  return { state: { ...state, sync: { ...state.sync, ...patch(val) } }, step };
}

function findArgKey(cmd: TransportCommandSpec, flagName: string): string | null {
  for (const key of cmd.argKeys) {
    if (key === flagName || toKebabCase(key) === flagName) return key;
  }
  return null;
}

function consumeFlagToken(
  argv: readonly string[],
  idx: number,
  flagName: string,
  inlineVal: string | undefined,
  state: TransportParseState,
): TokenResult {
  const axisRes = applyAxisFlag(flagName, argv, idx, inlineVal, state);
  if (axisRes !== null) return axisRes;
  const argKey = findArgKey(state.command, flagName);
  if (argKey === null) throw new CliFlagError("UNKNOWN_FLAG", `Unknown flag "--${flagName}"`);
  const prop = state.command.inputSchema.properties[argKey] ?? {};
  if (prop.type === "boolean" && inlineVal === undefined && (argv[idx + 1] === undefined || argv[idx + 1]?.startsWith("--"))) {
    return { state: { ...state, args: { ...state.args, [argKey]: true } }, step: 0 };
  }
  const { val, step } = readNextValue(argv, idx, `--${flagName}`, inlineVal);
  return { state: { ...state, args: { ...state.args, [argKey]: coerceSchemaArg(prop, val, `--${flagName}`) } }, step };
}

function consumeArgvTokens(argv: readonly string[], initial: TransportParseState): TransportParseState {
  let state = initial;
  for (let i = 1; i < argv.length; i++) {
    const rawTok = argv[i];
    if (rawTok === undefined || !rawTok.startsWith("--")) {
      throw flagError(`Unexpected positional argument "${rawTok ?? ""}"`);
    }
    const eqIdx = rawTok.indexOf("=");
    const flagName = eqIdx === -1 ? rawTok.slice(2) : rawTok.slice(2, eqIdx);
    const inlineVal = eqIdx === -1 ? undefined : rawTok.slice(eqIdx + 1);
    const result = consumeFlagToken(argv, i, flagName, inlineVal, state);
    state = result.state;
    i += result.step;
  }
  return state;
}

interface AxisCapabilityCheck {
  readonly disabled: (caps: TransportCapabilities) => boolean;
  readonly present: (sync: AxisFlags) => boolean;
  readonly message: string;
}

const AXIS_CAPABILITY_CHECKS: readonly AxisCapabilityCheck[] = [
  { disabled: (caps) => !caps.baseline, present: (sync) => sync.since !== undefined, message: "--since disabled" },
  {
    disabled: (caps) => !caps.merkle,
    present: (sync) => sync.have !== undefined || sync.repair !== undefined,
    message: "--have/--repair disabled",
  },
  { disabled: (caps) => !caps.wal, present: (sync) => sync.opId !== undefined, message: "--op-id disabled" },
  {
    disabled: (caps) => !caps.gate,
    present: (sync) => sync.until !== undefined || sync.timeoutMs !== undefined || sync.progressFd !== undefined,
    message: "gate flags disabled",
  },
];

const hasBaselineSync = (sync: AxisFlags): boolean => sync.since !== undefined || sync.have !== undefined || sync.repair !== undefined;

const hasIntentOrGate = (sync: AxisFlags): boolean =>
  sync.ifState !== undefined ||
  sync.opId !== undefined ||
  sync.plan === true ||
  sync.allowRacyCas === true ||
  sync.until !== undefined ||
  sync.timeoutMs !== undefined ||
  sync.progressFd !== undefined;

/** Capability and query/mutate axis gating, mirroring the dyffr axis rules. */
export function validateAxisRequest(
  caps: TransportCapabilities,
  kind: "query" | "mutate" | null,
  sync: AxisFlags,
): { readonly code: string; readonly message: string } | null {
  for (const check of AXIS_CAPABILITY_CHECKS) {
    if (check.disabled(caps) && check.present(sync)) return { code: "CAPABILITY_DISABLED", message: check.message };
  }
  if (kind === "query" && hasIntentOrGate(sync)) return { code: "AXIS_VIOLATION", message: "Intent/gate flags invalid on query command" };
  if (kind === "mutate" && hasBaselineSync(sync)) return { code: "AXIS_VIOLATION", message: "Baseline flags invalid on mutate command" };
  return null;
}

export function parseTransportCommandArgv(
  catalog: TransportCommandCatalog,
  argv: readonly string[],
  isTty: boolean,
): ParsedTransportCommand {
  const cmdName = argv[0];
  if (cmdName === undefined || cmdName.startsWith("-")) {
    throw flagError(`Unknown or missing command for app "${catalog.name}"`);
  }
  const command = catalog.commands.find((c) => c.name === cmdName);
  if (command === undefined) throw new CliFlagError("UNKNOWN_COMMAND", `Unknown command "${cmdName}"`);
  const state = consumeArgvTokens(argv, { command, sync: { format: isTty ? "human" : "compact" }, args: {} });
  const axisErr = validateAxisRequest(catalog.capabilities, command.kind, state.sync);
  if (axisErr !== null) throw new CliFlagError(axisErr.code, axisErr.message);
  for (const req of command.inputSchema.required ?? []) {
    if (!Object.hasOwn(state.args, req)) throw flagError(`Missing required flag "--${toKebabCase(req)}"`);
  }
  return { command, args: state.args, sync: state.sync };
}
