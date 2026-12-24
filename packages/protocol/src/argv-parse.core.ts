import { BANNED_FLAGS, CLI_COMMAND_SPECS, CLI_FLAG_SPECS } from "./commands-spec.core.js";
import { isOutputFormat, resolveCommandSpec } from "./commands.core.js";
import { coerceCliFlagValueCore, resolveEmitPositionals, specAppliesToVerb, validateUpTls } from "./commands.core.js";
import { acceptedFlagsForVerb } from "./commands.core.js";
import { CapcliDomainError, contractError, createCapcliError } from "./diagnostics.core.js";
import { DiagCode } from "./diagnostics.core.js";
import { TRANSPORT_HEADERS } from "./enums.core.js";
import { validateCliFlagValueCore } from "./flag-validate.core.js";
import { fromEntries, isArrayOf } from "./primitives.core.js";
import { suggestionSuffix } from "./primitives.core.js";
import type { CapcliVerb, CliFlagSpec } from "./protocol.types.js";
import type { OutputFormat } from "./system.types.js";
import { validateVerbArgs } from "./verb-args.core.js";
import type { JcsValue } from "./wire.types.js";

export type MetaAction =
  | { readonly kind: "help"; readonly verb?: CapcliVerb | undefined; readonly format?: OutputFormat | undefined }
  | { readonly kind: "version"; readonly format?: OutputFormat | undefined }
  | { readonly kind: "run"; readonly argv: readonly string[] };

export const flagNameOfCore = (token: string): string =>
  token.startsWith("--") && token.includes("=") ? token.slice(0, token.indexOf("=")) : token;

export const beforeDashDashCore = (argv: readonly string[]): readonly string[] => {
  const end = argv.indexOf("--");
  return end === -1 ? argv : argv.slice(0, end);
};

export function scanOutputFormat(argv: readonly string[]): OutputFormat | undefined {
  const formats: OutputFormat[] = [];
  const scanned = beforeDashDashCore(argv);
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
  const scanned = beforeDashDashCore(argv);
  return scanned.reduce((json, token, idx) => {
    if (token === "--format") return scanned[idx + 1] === "json";
    if (token.startsWith("--format=")) return token === "--format=json";
    return json;
  }, false);
}

export const wantsVersion = (argv: readonly string[]): boolean =>
  beforeDashDashCore(argv).some((token) => token === "--version" || token === "-V");

export function rejectBannedFlags(argv: readonly string[]): void {
  const hit = beforeDashDashCore(argv).find((token) => BANNED_FLAGS.includes(flagNameOfCore(token)));
  if (hit !== undefined)
    throw createCapcliError({
      code: "E_BANNED_FLAG",
      remedy: `banned flag ${flagNameOfCore(hit)}; banned flags: ${BANNED_FLAGS.join(", ")}`,
    });
}

const isFlagBoundary = (ch: string | undefined): boolean => ch === undefined || /[\s`"'),(=]/.test(ch);

export function bannedFlagsInText(text: string): readonly string[] {
  const found: string[] = [];
  for (const flag of BANNED_FLAGS) {
    for (let from = 0; ; ) {
      const idx = text.indexOf(flag, from);
      if (idx === -1) break;
      if (isFlagBoundary(text[idx - 1]) && isFlagBoundary(text[idx + flag.length])) {
        found.push(flag);
        break;
      }
      from = idx + flag.length;
    }
  }
  return found;
}

export const shortFlagHintCore = (name: string): string => {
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

const missingValueError = (name: string, style: "global" | "verb"): Error =>
  createCapcliError({
    code: "E_NEEDS_INPUT",
    remedy:
      style === "global" ? `flag ${name} requires a value` : `flag ${name} requires a value; usage: ${name} <value> or ${name}=<value>`,
    culprit: "caller",
    nextCommand: `${name} <value>`,
  });

export function readArgvFlagValueCore(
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

/**
 * Lenient (never-throw) meta scan used by compiled-bin entrypoints: unlike
 * {@link parseMetaAction} it never raises on unexpected argv and instead falls
 * through to `{ kind: "run", argv }` so the verb pipeline owns error reporting.
 */
export function scanBinMetaCore(argv: readonly string[]): MetaAction {
  const extracted = extractBinFormat(argv);
  if (extracted === null) return { kind: "run", argv };
  const { rest, format } = extracted;
  const single = rest.length === 1 ? rest[0] : undefined;
  if (rest.length === 0 || ["--help", "-h", "help"].includes(single ?? "")) return { kind: "help", verb: undefined, format };
  if (["--version", "-V"].includes(single ?? "")) return { kind: "version", format };
  const verb = rest.length === 2 ? resolveCommandSpec(binVerbTokenOf(rest))?.verb : undefined;
  return verb === undefined ? { kind: "run", argv } : { kind: "help", verb, format };
}

// --- meta action parsing (from meta.core.ts) ---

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
  const { val, step } = readArgvFlagValueCore(argv, idx, name, "value", "global");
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
    const name = flagNameOfCore(token);
    if (name === "--help" || token === "-h") {
      assertNotSeen(seen, "--help");
      seen.push("--help");
      const { val: raw, step } = readArgvFlagValueCore(argv, idx, "--help", "boolean", "global");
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

const unknownVerbError = (verbToken: string, usage: string): Error =>
  contractError(
    `unknown verb ${JSON.stringify(verbToken)}${suggestionSuffix(verbToken, validVerbs())}; valid verbs: ${validVerbs().join(", ")}`,
    usage,
  );

const unknownGlobalFlagError = (token: string): Error => {
  const name = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
  return contractError(
    `unknown flag ${name}${shortFlagHintCore(name) || suggestionSuffix(name, ["--help", "--version", "--format", "--state-dir"])}`,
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
      code: "E_NEEDS_INPUT",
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
  const name = flagNameOfCore(token);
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

// --- canonical shell invocation parsing (merged from client flags.core.ts) ---

export interface ShellInvocation {
  readonly passthroughArgv: readonly string[];
  readonly permitToken?: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly verb: CapcliVerb;
  readonly positional: readonly string[];
  readonly wireArgs: Readonly<Record<string, JcsValue>>;
  readonly format?: OutputFormat | undefined;
}

export interface ShellParseOptions {
  readonly allowMissingRequired?: boolean | undefined;
  readonly normalizeFlagValue?: ((verb: CapcliVerb, spec: CliFlagSpec, value: string) => string) | undefined;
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

function applyToken(verb: CapcliVerb, token: string, name: string, rawVal: string, acc: ShellAcc, opts: ShellParseOptions): ShellAcc {
  if (!token.startsWith("--")) return { ...acc, positional: [...acc.positional, token] };
  const spec = CLI_FLAG_SPECS.find((candidate) => candidate.cliFlag === name && specAppliesToVerb(candidate, verb));
  if (spec === undefined) throwUnknownFlag(verb, name);
  if (acc.seen.includes(name)) throw contractError(`repeated flag ${name}; supply it once`, `capcli ${verb} --help`);
  const validated = validateCliFlagValueCore(spec, rawVal, verb);
  const val = isArrayOf(validated) ? validated.join(",") : String(validated);
  const normalized = opts.normalizeFlagValue !== undefined ? opts.normalizeFlagValue(verb, spec, val) : val;
  const wireVal = coerceCliFlagValueCore(spec, normalized) ?? normalized;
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
  if (token === "-h") return [applyToken(verb, "--help", "--help", "true", acc, opts), 1];
  if (!token.startsWith("--"))
    throw contractError(
      `unknown flag ${token}${shortFlagHintCore(token) || suggestionSuffix(token, ["--help", "--version"])}`,
      `capcli ${verb} --help`,
    );
  const name = flagNameOfCore(token);
  const spec = CLI_FLAG_SPECS.find((candidate) => candidate.cliFlag === name && specAppliesToVerb(candidate, verb));
  if (spec === undefined) throwUnknownFlag(verb, name);
  const { val, step } = readArgvFlagValueCore(argv, idx, name, spec.kind === "boolean" ? "boolean" : "value", "verb");
  return [applyToken(verb, token, name, val, acc, opts), step];
}

function foldTokens(argv: readonly string[], verb: CapcliVerb, opts: ShellParseOptions): ShellAcc {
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

export function parseShellInvocation(argv: readonly string[], opts: ShellParseOptions = {}): ShellInvocation {
  rejectBannedFlags(argv);
  const cmdSpec = resolveShellVerb(argv[0]);
  const acc = foldTokens(argv, cmdSpec.verb, opts);
  if (cmdSpec.verb === "up") validateUpTls(acc.wireArgs);
  const positional = resolveEmitPositionals(normalizeSubcommandPositionals(cmdSpec.verb, acc.positional), acc.wireArgs);
  const lenient = opts.allowMissingRequired === true;
  try {
    validateVerbArgs(cmdSpec.verb, positional, acc.wireArgs);
  } catch (err) {
    if (!lenient || !(err instanceof CapcliDomainError) || err.diagnostic.code !== DiagCode.E_NEEDS_INPUT) throw err;
  }
  const openKeys = cmdSpec.positionalKeys.filter((k) => acc.wireArgs[k] === undefined);
  const mapped = positional.slice(0, openKeys.length).map((value, idx) => [openKeys[idx] ?? "", value] as const);
  const wireArgs: Record<string, JcsValue> = { ...acc.wireArgs, ...fromEntries(mapped) };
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
